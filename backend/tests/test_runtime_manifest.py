from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from httpx import ASGITransport
from pydantic import ValidationError
from sqlalchemy import event, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.auth import AuthContext, get_auth
from app.core.config import settings
from app.core.database import (
    RuntimeManifestSessions,
    get_control_session,
    get_runtime_manifest_sessions,
    get_session,
)
from app.core.database import engine as runtime_engine
from app.main import app
from app.models.agent_plugin import (
    AgentPluginInstallation,
    PluginCatalogEntry,
    PluginCatalogSnapshot,
)
from app.models.agent_project_binding import AgentProjectBinding
from app.models.ai_provider import AiProvider, AiProviderAuthPayload
from app.models.api_key import ApiKey
from app.models.audit import ControlPlaneAuditEvent
from app.models.channel import (
    BINDING_STATUS_ACTIVE,
    ChannelAccount,
    ChannelAgentCredential,
    ChannelBinding,
    ChannelBotAgentLink,
    ChannelWhatsAppAuthCert,
)
from app.models.hosted_runtime import (
    HostedRuntimeConfigObservation,
    HostedRuntimeSecret,
    HostedRuntimeState,
)
from app.models.principal_lifecycle import PrincipalLifecycle
from app.models.project import PROJECT_KIND_WORKSPACE, Project
from app.models.project_membership import ProjectMembership
from app.models.runtime_observation import V2RuntimeEnvironmentFence
from app.models.session import AgentEnvironment
from app.models.skill import SKILL_AUTHORITY_CLOUD, Skill
from app.models.user import User
from app.routes import runtime as runtime_routes
from app.routes.admin import _admin_upsert_runtime_state
from app.routes.sessions import (
    _runtime_observed_desired,
    _runtime_observed_health,
    _runtime_observed_provider_health,
)
from app.schemas.admin import AdminRuntimeStateUpsert
from app.schemas.runtime import (
    HostedEgressEngine,
    HostedEgressProfiles,
    HostedRuntimeMcp,
    HostedRuntimeSkills,
    validate_clawdi_cli_package_spec,
)
from app.services import sync_events
from app.services.agent_lifecycle import archive_agent_and_project, reactivate_agent_and_project
from app.services.audit import _sanitize_audit_details
from app.services.channels import channel_runtime_account_key, channel_runtime_placeholder_token
from app.services.managed_ai_provider import CLAWDI_MANAGED_PROVIDER_ID
from app.services.principal_lifecycle import complete_principal_cleanup
from app.services.runtime_source import (
    RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
    RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
    RUNTIME_BUNDLE_V2_MEDIA_TYPE,
    RUNTIME_CAPABILITIES_HEADER,
    expected_runtime_bundle_v2_etag,
    load_runtime_source_batch,
    render_runtime_source,
    runtime_manifest_issued_at,
    vault_key_identity,
)
from app.services.runtime_source_revision import refresh_runtime_source_revisions
from app.services.vault_crypto import decrypt, encrypt
from scripts.seed_dashboard_dev import (
    _create_hosted_runtime_graph,
    _seed_ai_provider,
    _seed_codex_provider_graph,
)
from tests.conftest import create_env_with_project
from tests.hosted_runtime_fixtures import (
    CANONICAL_CODEX_TOOL_PROVIDER_ID,
    canonical_hosted_runtime_state,
)
from tests.hosted_runtime_fixtures import (
    CANONICAL_CODEX_TOOLS as TEST_CODEX_TOOLS,
)
from tests.hosted_runtime_fixtures import (
    canonical_codex_tool_provider_graph as _managed_codex_provider_graph,
)
from tests.hosted_runtime_fixtures import (
    filebrowser_companion as _filebrowser_companion,
)

pytestmark = pytest.mark.committed_db

_ADMIN_KEY = "runtime-state-admin-secret"
_AUTH = {"X-Admin-Key": _ADMIN_KEY}
TEST_LOCALE = {"language": "en", "timezone": "America/Los_Angeles"}
TEST_SYSTEM = {}
TEST_EGRESS_ENGINE_PIN = {
    "type": "mitmproxy",
    "version": "12.2.3",
    "url": "https://downloads.mitmproxy.org/12.2.3/mitmproxy-12.2.3-linux-x86_64.tar.gz",
    "sha256": "2e95286b618fa6fd33e5e62a78c2e5112571d85f42ec2bac29b97ee242bdb5c5",
}
TEST_INVALID_EGRESS_ENGINE_URLS = (
    "https://exa mple.com/a",
    "https://.example.com/a",
    "https://user:pass@example.com/a",
    "http://example.com/a",
    "https://example.com:bad/a",
)
TEST_EGRESS_PROFILES = {
    "profiles": [
        {
            "id": "managed-provider",
            "enabled": True,
            "kind": "provider",
            "match": {
                "scheme": "https",
                "host": "ai-gateway.example.test",
                "headers": {},
                "query": {},
            },
            "rewrite": {
                "preservePath": True,
                "setHeaders": {
                    "authorization": {
                        "type": "secretRef",
                        "secretRef": "secret://provider.default.apiKey",
                        "prefix": "Bearer ",
                    }
                },
            },
            "logging": {
                "redactHeaders": ["authorization"],
                "redactUrlPatterns": [],
            },
            "priority": 80,
            "owner": "provider-projection",
        }
    ]
}
TEST_HERMES_DASHBOARD_AUTH = {
    "mode": "oidc",
    "provider": "self-hosted",
    "deploymentId": "hdep_hermesfixture",
    "issuer": "https://api.example.test/v2/hermes/oidc",
    "clientId": "clawdi-hermes-hdep_hermesfixture-r1",
    "accessRevision": 1,
    "publicUrl": "https://agent.example.test/hermes",
    "trustedProxies": ["10.173.0.1"],
    "activation": {
        "enabled": True,
        "capability": "hermes-self-hosted-oidc-v1",
    },
}


def test_hosted_filebrowser_companion_enforces_source_and_auth_binding() -> None:
    files_deployment_id = "hdep_files_contract"
    companion = _filebrowser_companion(files_deployment_id)
    body = _runtime_state_body(
        str(uuid4()),
        companions=companion,
    )

    assert body["deployment_id"] != files_deployment_id

    validated = AdminRuntimeStateUpsert.model_validate(body)
    assert validated.companions is not None
    assert validated.companions.model_dump(mode="json") == companion

    legacy_alias = json.loads(json.dumps(body))
    legacy_alias["companions"] = {"files": legacy_alias["companions"]["filebrowser"]}
    with pytest.raises(ValidationError):
        AdminRuntimeStateUpsert.model_validate(legacy_alias)

    redundant_kind = json.loads(json.dumps(body))
    redundant_kind["companions"]["filebrowser"]["kind"] = "filebrowser"
    with pytest.raises(ValidationError):
        AdminRuntimeStateUpsert.model_validate(redundant_kind)

    for field, value in (
        ("audience", "clawdi-files:hdep_other"),
        ("subject", "deployment:hdep_other:owner"),
        ("requiredGroup", f"clawdi-files:{files_deployment_id}:{'b' * 64}"),
    ):
        invalid = json.loads(json.dumps(body))
        invalid["companions"]["filebrowser"]["auth"][field] = value
        with pytest.raises(ValidationError, match="Files authentication fields must reference"):
            AdminRuntimeStateUpsert.model_validate(invalid)

    next_release = json.loads(json.dumps(body))
    next_release["companions"]["filebrowser"]["version"] = "v1.6.0-stable"
    next_release["companions"]["filebrowser"]["commit"] = "c" * 40
    for architecture in ("amd64", "arm64"):
        asset = next_release["companions"]["filebrowser"]["assets"][architecture]
        asset["url"] = (
            "https://github.com/gtsteffaniak/filebrowser/releases/download/"
            f"v1.6.0-stable/linux-{architecture}-filebrowser"
        )
        asset["sha256"] = "d" * 64
    AdminRuntimeStateUpsert.model_validate(next_release)

    mismatched = json.loads(json.dumps(next_release))
    mismatched["companions"]["filebrowser"]["assets"]["amd64"]["url"] = (
        "https://github.com/gtsteffaniak/filebrowser/releases/download/"
        "v1.5.0-stable/linux-amd64-filebrowser"
    )
    with pytest.raises(ValidationError, match="must match its release"):
        AdminRuntimeStateUpsert.model_validate(mismatched)


def test_hosted_runtime_skills_retain_exact_repository_root_source() -> None:
    source = {
        "type": "github",
        "url": "https://github.com/Clawdi-AI/store",
        "path": "",
        "commit": "a" * 40,
    }
    skills = HostedRuntimeSkills.model_validate(
        {"entries": {"review-pr": {"enabled": True, "source": source}}}
    )

    assert skills.model_dump(mode="json") == {
        "entries": {"review-pr": {"enabled": True, "source": source}}
    }


@pytest.mark.parametrize(
    "source_override",
    [
        {"commit": "main"},
        {"commit": "A" * 40},
        {"url": "https://github.com/Clawdi-AI/store/"},
        {"url": f"https://github.com/Clawdi-AI/store/tree/{'a' * 40}"},
        {"path": "skills/../review-pr"},
    ],
)
def test_hosted_runtime_skills_reject_mutable_or_noncanonical_source(
    source_override: dict[str, str],
) -> None:
    with pytest.raises(ValidationError):
        HostedRuntimeSkills.model_validate(
            {
                "entries": {
                    "review-pr": {
                        "enabled": True,
                        "source": {
                            "type": "github",
                            "url": "https://github.com/Clawdi-AI/store",
                            "path": "skills/review-pr",
                            "commit": "a" * 40,
                            **source_override,
                        },
                    }
                }
            }
        )


OPTIONAL_RUNTIME_STATE_FIELDS = (
    "egress_engine",
    "companions",
    "egress_profiles",
    "mcp",
    "skills",
)
TEST_CLI_PACKAGE_SPEC = "clawdi@1.2.3-test"
TEST_HOSTED_INTEGRATIONS_CLI_PACKAGE_SPEC = "clawdi@1.2.5-test"


@pytest.mark.parametrize(
    ("secret_ref", "accepted"),
    [
        ("secret://provider.default.apiKey", True),
        ("secret://clawdi/auth-token", True),
        ("secret://", False),
        ("env://", False),
        ("env://INVALID-NAME", False),
        ("env://9TOKEN", False),
    ],
)
def test_hosted_mcp_and_egress_share_canonical_secret_ref_semantics(
    secret_ref: str,
    accepted: bool,
) -> None:
    mcp = {
        "servers": {
            "remote": {
                "url": "https://cloud-api.test/v1/mcp/remote",
                "transport": "streamable-http",
                "headers": {"Authorization": {"secretRef": secret_ref}},
            }
        }
    }
    egress = json.loads(json.dumps(TEST_EGRESS_PROFILES))
    egress["profiles"][0]["rewrite"]["setHeaders"]["authorization"]["secretRef"] = secret_ref
    if accepted:
        HostedRuntimeMcp.model_validate(mcp)
        HostedEgressProfiles.model_validate(egress)
        return
    with pytest.raises(ValidationError):
        HostedRuntimeMcp.model_validate(mcp)
    with pytest.raises(ValidationError):
        HostedEgressProfiles.model_validate(egress)


@pytest.mark.parametrize(
    "header_name",
    [
        "Authorization",
        "aUtHoRiZaTiOn",
        "Proxy-Authorization",
        "COOKIE",
        "X-API-Key",
        "X-Client-Token",
        "X-Service-Secret",
        "X-Access-Credential",
    ],
)
def test_hosted_mcp_rejects_literal_credential_headers(header_name: str) -> None:
    with pytest.raises(ValidationError, match="must use secretRef"):
        HostedRuntimeMcp.model_validate(
            {
                "servers": {
                    "remote": {
                        "url": "https://mcp.example.test/server",
                        "transport": "streamable-http",
                        "headers": {header_name: "literal-value"},
                    }
                }
            }
        )


def test_hosted_mcp_accepts_public_literals_and_secret_ref_credentials() -> None:
    HostedRuntimeMcp.model_validate(
        {
            "servers": {
                "remote": {
                    "url": "https://mcp.example.test/server",
                    "transport": "streamable-http",
                    "headers": {
                        "Accept": "application/json",
                        "X-Client-Version": "2026-07-28",
                        "Authorization": {
                            "secretRef": "secret://mcp.remote.token",
                            "prefix": "Bearer ",
                        },
                    },
                }
            }
        }
    )


def test_hosted_platform_mcp_keeps_secret_ref_header_boundary() -> None:
    server = {
        "platform": "clawdi",
        "transport": "streamable-http",
        "headers": {
            "Authorization": {
                "secretRef": "secret://clawdi/auth-token",
                "prefix": "Bearer ",
            }
        },
    }
    HostedRuntimeMcp.model_validate({"servers": {"clawdi": server}})
    server["headers"] = {"Authorization": "literal-token"}
    with pytest.raises(ValidationError, match="must use secretRef"):
        HostedRuntimeMcp.model_validate({"servers": {"clawdi": server}})


async def _create_bundle_runtime(admin_client, db_session, seed_user):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"bundle-runtime-{uuid4().hex[:8]}",
        machine_name="Bundle runtime",
        agent_type="openclaw",
    )
    provider, payload = _managed_codex_provider_graph(
        seed_user,
        api_key="sk-bundle-provider",
    )
    provider.label = "Bundle provider"
    account = ChannelAccount(
        user_id=seed_user.id,
        provider="telegram",
        name="Bundle Telegram",
        status="active",
        visibility="private",
        webhook_secret_hash="bundle-webhook-hash",
    )
    db_session.add_all([provider, payload, account])
    await db_session.flush()
    token_ciphertext, token_nonce = encrypt("123456789:bundle-agent-token")
    link = ChannelBotAgentLink(
        account_id=account.id,
        user_id=seed_user.id,
        agent_id=env.id,
        status="active",
        encrypted_agent_token=token_ciphertext,
        agent_token_nonce=token_nonce,
    )
    db_session.add(link)
    await db_session.commit()
    state_body = await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(provider_ids=[provider.provider_id]),
    )
    db_session.add(
        V2RuntimeEnvironmentFence(
            environment_id=env.id,
            owner_id=seed_user.id,
            deployment_id=state_body["deployment_id"],
        )
    )
    await db_session.commit()
    return env, provider, payload, account, link


def test_runtime_manifest_issued_at_falls_back_to_desired_created_at() -> None:
    created_at = datetime(2026, 7, 13, 1, 2, 3, tzinfo=UTC)
    state = SimpleNamespace(updated_at=None, created_at=created_at)

    assert runtime_manifest_issued_at(state) == created_at.isoformat()


def _live_sync(environment_id: str, agent_type: str = "openclaw") -> dict:
    return {
        "enabled": True,
        "agents": [{"agentType": agent_type, "environmentId": environment_id}],
    }


@pytest_asyncio.fixture
async def admin_client(db_session) -> AsyncIterator[httpx.AsyncClient]:
    async def _override_get_session():
        yield db_session

    original_admin_key = settings.admin_api_key
    original_clerk_issuer = settings.clerk_jwt_issuer
    settings.admin_api_key = _ADMIN_KEY
    settings.clerk_jwt_issuer = "https://runtime-manifest.clerk.example.test"
    app.dependency_overrides[get_control_session] = _override_get_session
    app.dependency_overrides[get_session] = _override_get_session
    try:
        transport = ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            yield ac
    finally:
        app.dependency_overrides.clear()
        settings.admin_api_key = original_admin_key
        settings.clerk_jwt_issuer = original_clerk_issuer


async def _runtime_client(db_session, seed_user, api_key: ApiKey | None):
    provider = await db_session.scalar(
        select(AiProvider).where(
            AiProvider.owner_user_id == seed_user.id,
            AiProvider.provider_id == CANONICAL_CODEX_TOOL_PROVIDER_ID,
        )
    )
    if provider is None:
        provider, payload = _managed_codex_provider_graph(seed_user)
        db_session.add_all([provider, payload])
        # This module uses the committed-db lane because runtime requests may
        # open independent sessions. Commit the fixture graph so its User FK
        # lock cannot block a later User-first runtime-state mutation.
        await db_session.commit()

    async def _override_get_session():
        yield db_session

    async def _override_get_auth():
        return AuthContext(user=seed_user, api_key=api_key)

    async def _override_manifest_sessions():
        yield RuntimeManifestSessions(
            auth=db_session,
            snapshots=async_sessionmaker(runtime_engine, expire_on_commit=False),
        )

    app.dependency_overrides[get_control_session] = _override_get_session
    app.dependency_overrides[get_session] = _override_get_session
    app.dependency_overrides[get_auth] = _override_get_auth
    app.dependency_overrides[runtime_routes._get_runtime_manifest_auth] = _override_get_auth
    app.dependency_overrides[get_runtime_manifest_sessions] = _override_manifest_sessions
    transport = ASGITransport(app=app)
    return httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
        headers={
            "Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE,
            RUNTIME_CAPABILITIES_HEADER: ", ".join(
                (
                    "provider-identity-v1",
                    RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
                    RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
                )
            ),
        },
    )


@asynccontextmanager
async def _isolated_admin_client(engine) -> AsyncIterator[httpx.AsyncClient]:
    sessionmaker = async_sessionmaker(engine, expire_on_commit=False)

    async def _override_get_session():
        async with sessionmaker() as session:
            yield session

    original_admin_key = settings.admin_api_key
    settings.admin_api_key = _ADMIN_KEY
    app.dependency_overrides[get_control_session] = _override_get_session
    app.dependency_overrides[get_session] = _override_get_session
    try:
        async with httpx.AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://test",
        ) as client:
            yield client
    finally:
        app.dependency_overrides.clear()
        settings.admin_api_key = original_admin_key


async def _concurrent_initial_runtime_state_responses(
    engine,
    client: httpx.AsyncClient,
    environment_id,
    bodies: tuple[dict, dict],
) -> list[httpx.Response]:
    sessionmaker = async_sessionmaker(engine, expire_on_commit=False)
    async with sessionmaker() as blocker:
        await blocker.execute(
            select(AgentEnvironment).where(AgentEnvironment.id == environment_id).with_for_update()
        )
        requests = [
            asyncio.create_task(
                client.put(
                    f"/v1/admin/environments/{environment_id}/runtime-state",
                    headers=_AUTH,
                    json=body,
                )
            )
            for body in bodies
        ]
        done, _ = await asyncio.wait(requests, timeout=0.1)
        both_waited_for_parent_lock = not done
        await blocker.commit()

    responses = await asyncio.gather(*requests)
    assert both_waited_for_parent_lock
    return responses


def _runtime_state(
    runtime_name: str = "openclaw",
    *,
    provider_mode: str = "configured",
    provider_ids: list[str] | None = None,
    primary_model: dict | None = None,
    **overrides,
) -> dict:
    selected_provider_ids = (
        ([] if provider_mode == "unmanaged" else [CANONICAL_CODEX_TOOL_PROVIDER_ID])
        if provider_ids is None
        else provider_ids
    )
    runtime = {
        "enabled": True,
        "providerMode": provider_mode,
        "provider_ids": selected_provider_ids,
        "install": {"source": "official"},
        "run": {"args": ["gateway", "run"]},
        "services": {},
    }
    if provider_mode == "configured" or primary_model is not None:
        runtime["primary_model"] = primary_model or {
            "provider_id": selected_provider_ids[0],
            "model": "gpt-5.5",
        }
    runtime.update(overrides)
    if runtime_name == "hermes" and "services" not in overrides:
        runtime["services"] = {
            "dashboard": {
                "args": [
                    "dashboard",
                    "--host",
                    "0.0.0.0",
                    "--port",
                    "9119",
                    "--no-open",
                ]
            }
        }
    return {runtime_name: runtime}


def _runtime_state_body(environment_id: str, **overrides) -> dict:
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "cli_package_spec": TEST_CLI_PACKAGE_SPEC,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
        "live_sync": _live_sync(environment_id),
        "recovery": {"cacheManifest": True, "allowOfflineBoot": True},
        "tools": TEST_CODEX_TOOLS,
        "secretValues": {},
    }
    body.update(overrides)
    if set(body["runtimes"]) == {"hermes"} and "system" not in overrides:
        body["system"] = {**TEST_SYSTEM, "hermesDashboardAuth": TEST_HERMES_DASHBOARD_AUTH}
    return body


def test_hermes_runtime_source_requires_one_exact_listener() -> None:
    from app.services.runtime_source import RuntimeSourceError, _runtime

    dashboard = _runtime_state("hermes")["hermes"]["services"]
    webapp = {"webapp": {"host": "0.0.0.0", "port": 9119}}
    for services in (dashboard, webapp):
        assert _runtime(_runtime_state("hermes", services=services))[1]["services"] == services
    for services in (
        {},
        {**dashboard, **webapp},
        {"webapp": {**webapp["webapp"], "port": 9120}},
        {"webapp": {**webapp["webapp"], "host": "localhost"}},
        {"webapp": {**webapp["webapp"], "enabled": True}},
        {"dashboard": {**dashboard["dashboard"], "env": {}}},
    ):
        with pytest.raises(RuntimeSourceError):
            _runtime(_runtime_state("hermes", services=services))


def test_hermes_oidc_client_binds_explicit_hosted_deployment() -> None:
    hosted_deployment_id = "hdep_K8fJ3pQm"
    system = {
        "hermesDashboardAuth": {
            "mode": "oidc",
            "provider": "self-hosted",
            "deploymentId": hosted_deployment_id,
            "issuer": "https://api.example.test/v2/hermes/oidc",
            "clientId": f"clawdi-hermes-{hosted_deployment_id}-r7",
            "accessRevision": 7,
            "publicUrl": "https://hermes.example.test",
            "trustedProxies": ["10.173.0.1"],
            "activation": {
                "enabled": True,
                "capability": "hermes-self-hosted-oidc-v1",
            },
        }
    }
    body = _runtime_state_body(
        str(uuid4()),
        deployment_id="hri_runtime_instance",
        system=system,
        runtimes=_runtime_state("hermes"),
    )
    AdminRuntimeStateUpsert.model_validate(body)

    body["system"]["hermesDashboardAuth"]["deploymentId"] = "hdep_Q9mN4sTr"
    with pytest.raises(ValidationError, match="must bind deploymentId"):
        AdminRuntimeStateUpsert.model_validate(body)


@pytest.mark.asyncio
async def test_workspace_skill_write_rejects_disabled_linked_project_key(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"disabled-project-conflict-{uuid4().hex[:8]}",
        machine_name="Disabled Project conflict",
        agent_type="openclaw",
    )
    initial_body = await _write_runtime_state(admin_client, str(env.id))
    project = Project(
        user_id=seed_user.id,
        name="Linked conflict Project",
        slug=f"linked-conflict-{uuid4().hex[:8]}",
        kind=PROJECT_KIND_WORKSPACE,
    )
    db_session.add(project)
    await db_session.flush()
    db_session.add_all(
        [
            AgentProjectBinding(
                agent_id=env.id,
                project_id=project.id,
                binding_type="context",
                priority=1,
                default_write_enabled=False,
                created_by_user_id=seed_user.id,
            ),
            Skill(
                user_id=seed_user.id,
                project_id=project.id,
                skill_key="reserved-name",
                name="Reserved name",
                description="A disabled Workspace copy would still reserve this key",
                content_hash="d" * 64,
                authority=SKILL_AUTHORITY_CLOUD,
            ),
        ]
    )
    await db_session.commit()

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            **initial_body,
            "generation": initial_body["generation"] + 1,
            "skills": {"entries": {"reserved-name": {"enabled": False, "version": 1}}},
        },
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == ("agent_workspace_project_skill_name_conflict")
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.skills is None


@pytest.mark.asyncio
@pytest.mark.parametrize("runtime_name", ["openclaw", "hermes"])
async def test_runtime_only_bundle_is_explicitly_unmanaged(
    admin_client,
    db_session,
    seed_user,
    runtime_name,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-only-{runtime_name}-{uuid4().hex[:8]}",
        machine_name=f"Runtime only {runtime_name}",
        agent_type=runtime_name,
    )
    codex_provider, codex_payload = _managed_codex_provider_graph(seed_user)
    db_session.add_all([codex_provider, codex_payload])
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(runtime_name, provider_mode="unmanaged"),
        live_sync=_live_sync(str(env.id), runtime_name),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="runtime-only")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    bundle = response.json()
    runtime = bundle["manifest"]["runtimes"][runtime_name]
    assert runtime["providerMode"] == "unmanaged"
    assert runtime["provider_ids"] == []
    assert "primary_model" not in runtime
    assert bundle["manifest"]["providers"] == {}
    assert bundle["manifest"]["terminalTooling"]["codex"]["provider_id"] == (
        CLAWDI_MANAGED_PROVIDER_ID
    )
    assert bundle["channelBindings"] == []
    assert bundle["secretValues"] == {"secret://tool.codex.apiKey": "sk-codex-tool"}


@pytest.mark.parametrize(
    "runtime",
    [
        {**next(iter(_runtime_state().values())), "providerMode": "unmanaged"},
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "provider_ids": ["managed"],
        },
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "primary_model": {"provider_id": "managed", "model": "gpt-5.5"},
        },
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "primary_model": None,
        },
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "run": {"env": {"OPENAI_API_KEY": "clawdi-egress-placeholder"}},
        },
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "run": {"secretEnv": {"OPENAI_API_KEY": "secret://provider.clawdi-managed-v2.apiKey"}},
        },
        {
            **next(iter(_runtime_state(provider_mode="unmanaged").values())),
            "services": {"helper": {"secretEnv": {"TOKEN": "secret://provider.runtime.apiKey"}}},
        },
        {
            **next(iter(_runtime_state().values())),
            "provider_ids": [],
        },
        {
            **next(iter(_runtime_state().values())),
            "provider_ids": ["primary", "secondary", "tertiary"],
            "primary_model": {"provider_id": "primary", "model": "gpt-5.5"},
        },
        {
            **next(iter(_runtime_state().values())),
            "provider_ids": ["primary", "primary"],
            "primary_model": {"provider_id": "primary", "model": "gpt-5.5"},
        },
        {
            key: value
            for key, value in next(iter(_runtime_state().values())).items()
            if key != "providerMode"
        },
    ],
)
def test_runtime_provider_mode_rejects_mixed_contracts(runtime):
    with pytest.raises(ValidationError):
        AdminRuntimeStateUpsert.model_validate(
            _runtime_state_body(str(uuid4()), runtimes={"openclaw": runtime})
        )


def test_configured_runtime_accepts_primary_and_capability_providers():
    runtime = {
        **next(iter(_runtime_state().values())),
        "provider_ids": ["primary", "capability"],
        "primary_model": {"provider_id": "primary", "model": "gpt-5.5"},
    }

    state = AdminRuntimeStateUpsert.model_validate(
        _runtime_state_body(str(uuid4()), runtimes={"openclaw": runtime})
    )

    assert state.runtimes["openclaw"].provider_ids == ["primary", "capability"]


def test_unmanaged_runtime_allows_explicit_user_vault_backed_service_secret_ref():
    runtime = {
        **next(iter(_runtime_state(provider_mode="unmanaged").values())),
        "services": {"helper": {"secretEnv": {"TOKEN": "clawdi://default/key"}}},
    }

    state = AdminRuntimeStateUpsert.model_validate(
        _runtime_state_body(str(uuid4()), runtimes={"openclaw": runtime})
    )

    assert state.runtimes["openclaw"].services["helper"].secretEnv == {
        "TOKEN": "clawdi://default/key"
    }


def test_unmanaged_health_requires_exact_empty_applied_provider_set():
    now = datetime.now(UTC)
    source_revision = "d" * 64
    etag = expected_runtime_bundle_v2_etag(source_revision)
    state = SimpleNamespace(
        deployment_id="dep-unmanaged-health",
        instance_id="hri-unmanaged-health",
        generation=3,
        cli_package_spec=TEST_CLI_PACKAGE_SPEC,
        runtimes=_runtime_state(provider_mode="unmanaged"),
    )
    env = SimpleNamespace(last_sync_error=None, last_sync_at=now)

    def observation(applied_provider_ids):
        return SimpleNamespace(
            observed_at=now,
            observed_config_generation=3,
            observed_manifest_etag=etag,
            observed_source_revision=source_revision,
            diagnostics={
                "schemaVersion": "clawdi.hostedRuntimeObserved.v2",
                "reportedAt": now.isoformat(),
                "runtimeMode": "hosted",
                "status": "ok",
                "activeCliVersion": TEST_CLI_PACKAGE_SPEC.split("@", 1)[1],
                "applied": {
                    "etag": etag,
                    "sourceRevision": source_revision,
                    "generation": 3,
                    "instanceId": "hri-unmanaged-health",
                    "appliedProviderIds": applied_provider_ids,
                },
                "boot": None,
                "cli": None,
            },
        )

    exact = _runtime_observed_health(
        env,
        state,
        observation([]),
        desired_source_revision=source_revision,
        desired_cli_package_spec=TEST_CLI_PACKAGE_SPEC,
    )
    stale = _runtime_observed_health(
        env,
        state,
        observation(["stale-managed"]),
        desired_source_revision=source_revision,
        desired_cli_package_spec=TEST_CLI_PACKAGE_SPEC,
    )
    malformed_runtime = dict(next(iter(state.runtimes.values())))
    malformed_runtime.pop("providerMode")
    state.runtimes = {"openclaw": malformed_runtime}
    malformed = _runtime_observed_health(
        env,
        state,
        observation([]),
        desired_source_revision=source_revision,
        desired_cli_package_spec=TEST_CLI_PACKAGE_SPEC,
    )

    assert exact.status == "ok"
    assert exact.reasons == []
    assert stale.status == "unknown"
    assert "applied_provider_ids_extra" in stale.reasons
    assert malformed.status == "unknown"
    assert "desired_provider_contract_invalid" in malformed.reasons


def test_managed_health_compares_agent_facing_provider_ids():
    now = datetime.now(UTC)
    source_revision = "e" * 64
    etag = expected_runtime_bundle_v2_etag(source_revision)
    state = SimpleNamespace(
        deployment_id="42",
        instance_id="hri-managed-health",
        generation=3,
        cli_package_spec=TEST_CLI_PACKAGE_SPEC,
        updated_at=now,
        runtimes=_runtime_state(provider_ids=[CLAWDI_MANAGED_PROVIDER_ID]),
        mcp=None,
        tools=None,
    )
    env = SimpleNamespace(last_sync_error=None, last_sync_at=now)
    observation = SimpleNamespace(
        observed_at=now,
        observed_config_generation=3,
        observed_manifest_etag=etag,
        observed_source_revision=source_revision,
        diagnostics={
            "schemaVersion": "clawdi.hostedRuntimeObserved.v2",
            "reportedAt": now.isoformat(),
            "runtimeMode": "hosted",
            "status": "ok",
            "activeCliVersion": TEST_CLI_PACKAGE_SPEC.split("@", 1)[1],
            "applied": {
                "etag": etag,
                "sourceRevision": source_revision,
                "generation": 3,
                "instanceId": "hri-managed-health",
                "appliedProviderIds": [CLAWDI_MANAGED_PROVIDER_ID],
            },
            "boot": None,
            "cli": None,
            "providers": {
                CLAWDI_MANAGED_PROVIDER_ID: {
                    "status": "ok",
                    "configured": True,
                    "secretAvailable": True,
                }
            },
        },
    )

    health = _runtime_observed_health(
        env,
        state,
        observation,
        desired_source_revision=source_revision,
        desired_cli_package_spec=TEST_CLI_PACKAGE_SPEC,
    )
    provider_health = _runtime_observed_provider_health(state, observation)

    assert _runtime_observed_desired(state).provider_id == CLAWDI_MANAGED_PROVIDER_ID
    assert health.status == "ok"
    assert health.reasons == []
    assert [provider.provider_id for provider in provider_health] == [CLAWDI_MANAGED_PROVIDER_ID]
    assert provider_health[0].status == "ok"
    assert provider_health[0].desired == {"selected": True, "primary": True}


async def _write_runtime_state(admin_client: httpx.AsyncClient, environment_id: str, **overrides):
    body = _runtime_state_body(environment_id, **overrides)
    response = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert response.status_code == 200, response.text
    return body


async def _runtime_state_audit_count(db: AsyncSession, environment_id) -> int:
    return int(
        (
            await db.execute(
                select(func.count())
                .select_from(ControlPlaneAuditEvent)
                .where(
                    ControlPlaneAuditEvent.resource_type == "hosted_runtime_state",
                    ControlPlaneAuditEvent.environment_id == environment_id,
                )
            )
        ).scalar_one()
    )


@pytest.mark.parametrize(
    ("cli_package_spec", "accepted"),
    [
        ("clawdi@0.0.1-test", True),
        ("clawdi@1.2.3-test.1", True),
        ("clawdi@1.2.3-rc-1.2", True),
        ("clawdi@1.2.3-beta..1", False),
        ("clawdi@1.2.3-beta.", False),
        ("clawdi@1.2.3-.beta", False),
        ("clawdi@1.2.3-01", False),
        ("clawdi@1.2.3-1٢", False),
        ("clawdi@1.2.3+build.1", False),
    ],
)
def test_cli_package_spec_semver_contract_vectors(cli_package_spec, accepted):
    if accepted:
        assert validate_clawdi_cli_package_spec(cli_package_spec) == cli_package_spec
        return
    with pytest.raises(ValueError):
        validate_clawdi_cli_package_spec(cli_package_spec)


@pytest.mark.parametrize("url", TEST_INVALID_EGRESS_ENGINE_URLS)
def test_hosted_egress_engine_rejects_unsupported_urls(url):
    with pytest.raises(ValidationError):
        HostedEgressEngine.model_validate({**TEST_EGRESS_ENGINE_PIN, "url": url})


@pytest.mark.asyncio
@pytest.mark.parametrize("runtime", ["openclaw", "hermes"])
async def test_dashboard_dev_seed_runtime_state_validates_and_serves_manifest(
    db_session,
    seed_user,
    workspace_project,
    runtime,
):
    _, env = await _create_hosted_runtime_graph(
        db_session,
        user=seed_user,
        workspace=workspace_project,
        clerk_id=seed_user.clerk_id,
        runtime=runtime,
        now=datetime.now(UTC),
        sort_order=1,
    )
    codex_provider, codex_payload = _seed_codex_provider_graph(seed_user)
    db_session.add_all([_seed_ai_provider(seed_user), codex_provider, codex_payload])
    await db_session.commit()

    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    validated = AdminRuntimeStateUpsert.model_validate(
        {
            "deployment_id": state.deployment_id,
            "instance_id": state.instance_id,
            "generation": state.generation,
            "cli_package_spec": state.cli_package_spec,
            "locale": state.locale,
            "system": state.system,
            "egress_engine": state.egress_engine,
            "runtimes": state.runtimes,
            "live_sync": state.live_sync,
            "recovery": state.recovery,
            "egress_profiles": state.egress_profiles,
            "mcp": state.mcp,
            "tools": state.tools,
            "secretValues": {},
        }
    )
    assert validated.live_sync.model_dump(mode="json") == {
        "enabled": True,
        "agents": [{"agentType": runtime, "environmentId": str(env.id)}],
    }
    assert validated.recovery.model_dump(mode="json") == {
        "cacheManifest": True,
        "allowOfflineBoot": True,
    }
    if runtime == "hermes":
        assert validated.system.hermesDashboardAuth is not None
        assert validated.system.hermesDashboardAuth.provider == "self-hosted"
        assert validated.system.hermesDashboardAuth.activation.enabled is True

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == RUNTIME_BUNDLE_V2_MEDIA_TYPE
    payload = response.json()
    assert payload["schemaVersion"] == "clawdi.hosted-runtime.bundle.v2"
    manifest = payload["manifest"]
    assert manifest["runtime"] == runtime
    assert "bridge" not in manifest
    assert manifest["liveSync"] == {
        "enabled": True,
        "agents": [{"agentType": runtime, "environmentId": str(env.id)}],
    }
    if runtime == "hermes":
        assert manifest["system"]["hermesDashboardAuth"] == {
            "mode": "oidc",
            "provider": "self-hosted",
            "deploymentId": "hdep_devsidebar",
            "issuer": "https://api.example.test/v2/hermes/oidc",
            "clientId": "clawdi-hermes-hdep_devsidebar-r1",
            "accessRevision": 1,
            "publicUrl": "https://hermes.dev-preview.local",
            "trustedProxies": ["10.0.0.1"],
            "activation": {
                "enabled": True,
                "capability": "hermes-self-hosted-oidc-v1",
            },
        }
        assert manifest["runtimes"]["hermes"]["services"]["dashboard"]["args"] == [
            "dashboard",
            "--host",
            "0.0.0.0",
            "--port",
            "9119",
            "--no-open",
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("runtime_entry", "error_field"),
    [
        (
            {
                key: value
                for key, value in next(iter(_runtime_state().values())).items()
                if key != "install"
            },
            "install",
        ),
        (
            {
                **next(iter(_runtime_state().values())),
                "install": {"source": "official", "channel": "stable"},
            },
            "channel",
        ),
        (
            {
                **next(iter(_runtime_state().values())),
                "install": {"source": "official", "args": []},
            },
            "args",
        ),
    ],
)
async def test_admin_runtime_state_requires_only_official_install_source(
    admin_client,
    db_session,
    seed_user,
    runtime_entry,
    error_field,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"required-install-{uuid4().hex[:8]}",
        machine_name="Runtime required install",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            "deployment_id": f"dep_{uuid4().hex}",
            "instance_id": f"hri_{uuid4().hex}",
            "generation": 7,
            "locale": TEST_LOCALE,
            "system": TEST_SYSTEM,
            "runtimes": {"openclaw": runtime_entry},
            "live_sync": _live_sync(str(env.id)),
            "recovery": {"cacheManifest": True, "allowOfflineBoot": True},
        },
    )

    assert response.status_code == 422, response.text
    assert error_field in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cli_package_spec",
    [
        "clawdi@agent-v2",
        "clawdi@latest",
        "clawdi@beta",
        "clawdi@^1.2.3",
        "clawdi@1.2.x",
        "clawdi@1.2.3+build.1",
        "file:/tmp/clawdi.tgz",
        "/tmp/clawdi.tgz",
        "clawdi",
        "1.2.3",
    ],
)
async def test_admin_runtime_state_rejects_non_exact_cli_package_spec(
    admin_client,
    db_session,
    seed_user,
    cli_package_spec,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-cli-invalid-{uuid4().hex[:8]}",
        machine_name="Runtime CLI invalid",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(str(env.id), cli_package_spec=cli_package_spec),
    )

    assert response.status_code == 422, response.text
    assert "cli_package_spec" in response.text
    assert "exact" in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cli_package_spec",
    [
        "clawdi@0.0.1-test",
        "clawdi@1.2.3-test.1",
        "clawdi@1.2.3-rc.1",
        "clawdi@1.2.3",
        "clawdi@2.0.0",
    ],
)
async def test_admin_runtime_state_accepts_exact_cli_package_spec(
    admin_client,
    db_session,
    seed_user,
    cli_package_spec,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-cli-valid-{uuid4().hex[:8]}",
        machine_name="Runtime CLI valid",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(str(env.id), cli_package_spec=cli_package_spec),
    )

    assert response.status_code == 200, response.text
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.cli_package_spec == cli_package_spec


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["source", "registry"])
async def test_admin_runtime_state_rejects_cli_manifest_authority_injection(
    admin_client,
    db_session,
    seed_user,
    field,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-cli-injection-{uuid4().hex[:8]}",
        machine_name="Runtime CLI injection",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id))
    body[field] = "https://registry.example" if field == "registry" else "npm:other"
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text
    assert field in response.text


@pytest.mark.asyncio
async def test_admin_upsert_runtime_state_and_manifest_omit_channels(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-{uuid4().hex[:8]}",
        machine_name="Runtime v2",
        agent_type="openclaw",
    )
    expected = await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    etag = response.headers.get("etag")
    assert etag is not None
    assert response.headers["cache-control"] == "no-store, no-transform"
    payload = response.json()
    manifest = payload["manifest"]
    assert manifest["schemaVersion"] == "clawdi.hosted-runtime.manifest.v1"
    assert manifest["runtime"] == "openclaw"
    assert set(manifest["runtimes"]) == {"openclaw"}
    assert manifest["locale"] == TEST_LOCALE
    assert set(manifest["locale"]) == {"language", "timezone"}
    assert manifest["system"] == TEST_SYSTEM
    expected_runtime = expected["runtimes"]["openclaw"]
    assert expected_runtime["provider_ids"] == [CANONICAL_CODEX_TOOL_PROVIDER_ID]
    assert manifest["runtimes"]["openclaw"] == {
        **expected_runtime,
        "provider_ids": [CLAWDI_MANAGED_PROVIDER_ID],
        "primary_model": {
            **expected_runtime["primary_model"],
            "provider_id": CLAWDI_MANAGED_PROVIDER_ID,
        },
    }
    assert "personality" not in manifest
    assert manifest["clawdiCli"] == {
        "source": "npm:clawdi",
        "packageSpec": TEST_CLI_PACKAGE_SPEC,
        "registry": "https://registry.npmjs.org",
    }
    assert manifest["deploymentId"] == expected["deployment_id"]
    assert manifest["environmentId"] == str(env.id)
    assert manifest["instanceId"] == expected["instance_id"]
    assert manifest["generation"] == expected["generation"]
    assert manifest["controlPlane"] == {
        "cloudApiUrl": settings.public_api_url.rstrip("/"),
    }
    assert manifest["liveSync"]["agents"] == [
        {"agentType": "openclaw", "environmentId": str(env.id)}
    ]
    assert "appId" not in manifest
    assert "channels" not in manifest
    assert payload["secretValues"] == {"secret://tool.codex.apiKey": "sk-codex-tool"}
    assert etag == expected_runtime_bundle_v2_etag(payload["sourceRevision"])

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": etag},
        )
    app.dependency_overrides.clear()

    assert not_modified.status_code == 304
    assert not_modified.headers["etag"] == etag
    assert not_modified.headers["cache-control"] == "no-store, no-transform"
    assert not_modified.content == b""


@pytest.mark.asyncio
async def test_runtime_selection_changes_manifest_and_etag(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-selection-{uuid4().hex[:8]}",
        machine_name="Runtime selection",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        first = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()
    assert first.status_code == 200, first.text

    body["runtimes"] = _runtime_state("hermes")
    body["system"] = {**TEST_SYSTEM, "hermesDashboardAuth": TEST_HERMES_DASHBOARD_AUTH}
    body["live_sync"] = _live_sync(str(env.id), "hermes")
    body["generation"] = 8
    updated = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert updated.status_code == 200, updated.text

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        second = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert second.status_code == 200, second.text
    assert first.json()["manifest"]["runtime"] == "openclaw"
    assert second.json()["manifest"]["runtime"] == "hermes"
    assert set(second.json()["manifest"]["runtimes"]) == {"hermes"}
    assert second.headers["etag"] != first.headers["etag"]


@pytest.mark.asyncio
async def test_unchanged_runtime_state_upsert_does_not_emit_invalidation(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-unchanged-{uuid4().hex[:8]}",
        machine_name="Runtime unchanged",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    audit_count = await _runtime_state_audit_count(db_session, env.id)
    queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=env.id,
    )
    try:
        response = await admin_client.put(
            f"/v1/admin/environments/{env.id}/runtime-state",
            headers=_AUTH,
            json=body,
        )

        assert response.status_code == 200, response.text
        await asyncio.sleep(0)
        assert queue.empty()
        assert await _runtime_state_audit_count(db_session, env.id) == audit_count
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_stale_runtime_state_generation_returns_current_generation_without_side_effects(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-stale-{uuid4().hex[:8]}",
        machine_name="Runtime stale generation",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    environment_id = env.id
    user_id = seed_user.id
    audit_count = await _runtime_state_audit_count(db_session, environment_id)
    queue = sync_events.subscribe(user_id, frozenset(), environment_id=environment_id)
    try:
        response = await admin_client.put(
            f"/v1/admin/environments/{environment_id}/runtime-state",
            headers=_AUTH,
            json={
                **body,
                "generation": 6,
                "cli_package_spec": "clawdi@1.2.3-test",
            },
        )

        assert response.status_code == 409, response.text
        assert response.json() == {"detail": {"code": "stale_generation", "current_generation": 7}}
        await asyncio.sleep(0)
        assert queue.empty()
        assert await _runtime_state_audit_count(db_session, environment_id) == audit_count
        state = await db_session.get(HostedRuntimeState, environment_id)
        assert state is not None
        assert state.generation == 7
        assert state.cli_package_spec == TEST_CLI_PACKAGE_SPEC
    finally:
        sync_events.unsubscribe(user_id, queue)


@pytest.mark.asyncio
async def test_equal_generation_material_conflict_returns_current_generation_without_side_effects(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-conflict-{uuid4().hex[:8]}",
        machine_name="Runtime generation conflict",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    environment_id = env.id
    user_id = seed_user.id
    audit_count = await _runtime_state_audit_count(db_session, environment_id)
    queue = sync_events.subscribe(user_id, frozenset(), environment_id=environment_id)
    try:
        response = await admin_client.put(
            f"/v1/admin/environments/{environment_id}/runtime-state",
            headers=_AUTH,
            json={**body, "cli_package_spec": "clawdi@1.2.4-test"},
        )

        assert response.status_code == 409, response.text
        assert response.json() == {
            "detail": {"code": "generation_conflict", "current_generation": 7}
        }
        await asyncio.sleep(0)
        assert queue.empty()
        assert await _runtime_state_audit_count(db_session, environment_id) == audit_count
        state = await db_session.get(HostedRuntimeState, environment_id)
        assert state is not None
        assert state.generation == 7
        assert state.cli_package_spec == TEST_CLI_PACKAGE_SPEC
    finally:
        sync_events.unsubscribe(user_id, queue)


@pytest.mark.asyncio
async def test_admin_runtime_state_binds_and_advances_apply_generation_at_same_checkpoint(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-apply-generation-{uuid4().hex[:8]}",
        machine_name="Runtime apply generation",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id), generation=2)
    environment_id = env.id
    invalid = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json={**body, "apply_generation": 0},
    )
    assert invalid.status_code == 422, invalid.text

    initial = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert initial.status_code == 200, initial.text
    assert initial.json()["apply_generation"] is None

    explicit_null = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json={**body, "apply_generation": None},
    )
    assert explicit_null.status_code == 409, explicit_null.text
    assert explicit_null.json() == {
        "detail": {
            "code": "apply_generation_conflict",
            "current_apply_generation": None,
        }
    }

    for apply_generation in (1, 2, 3):
        bound = await admin_client.put(
            f"/v1/admin/environments/{environment_id}/runtime-state",
            headers=_AUTH,
            json={**body, "apply_generation": apply_generation},
        )
        assert bound.status_code == 200, bound.text
        assert bound.json()["generation"] == 2
        assert bound.json()["apply_generation"] == apply_generation

    for apply_generation, code in (
        (2, "stale_apply_generation"),
        (None, "apply_generation_conflict"),
    ):
        rejected = await admin_client.put(
            f"/v1/admin/environments/{environment_id}/runtime-state",
            headers=_AUTH,
            json={**body, "apply_generation": apply_generation},
        )
        assert rejected.status_code == 409, rejected.text
        assert rejected.json() == {
            "detail": {
                "code": code,
                "current_apply_generation": 3,
            }
        }

    checkpoint_runtimes = _runtime_state()
    checkpoint_runtimes["openclaw"]["primary_model"]["model"] = "gpt-checkpoint-next"
    checkpoint_only = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json={
            **body,
            "generation": 4,
            "cli_package_spec": "clawdi@1.2.4-test",
            "runtimes": checkpoint_runtimes,
            "mcp": {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}},
            "skills": {"entries": {"clawdi": {"enabled": True, "version": 2}}},
        },
    )
    assert checkpoint_only.status_code == 200, checkpoint_only.text
    assert checkpoint_only.json()["apply_generation"] == 3
    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    assert state.generation == 4
    assert state.apply_generation == 3
    assert state.cli_package_spec == "clawdi@1.2.4-test"
    assert state.runtimes["openclaw"]["primary_model"]["model"] == "gpt-checkpoint-next"
    assert state.mcp == {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}}
    assert state.skills == {"entries": {"clawdi": {"enabled": True, "version": 2}}}


@pytest.mark.asyncio
async def test_concurrent_same_generation_runtime_state_updates_allow_one_winner(
    admin_client,
    db_session,
    engine,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-concurrent-{uuid4().hex[:8]}",
        machine_name="Runtime concurrent generation",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    audit_count = await _runtime_state_audit_count(db_session, env.id)
    queue = sync_events.subscribe(seed_user.id, frozenset(), environment_id=env.id)
    sessionmaker = async_sessionmaker(engine, expire_on_commit=False)
    try:
        candidate_specs = (
            "clawdi@1.2.3-test",
            "clawdi@1.2.4-test",
        )
        candidate_bodies = [
            AdminRuntimeStateUpsert.model_validate(
                {**body, "generation": 8, "cli_package_spec": cli_package_spec}
            )
            for cli_package_spec in candidate_specs
        ]
        async with sessionmaker() as session_a, sessionmaker() as session_b:
            results = await asyncio.gather(
                _admin_upsert_runtime_state(env.id, candidate_bodies[0], session_a),
                _admin_upsert_runtime_state(env.id, candidate_bodies[1], session_b),
                return_exceptions=True,
            )

        failures = [result for result in results if isinstance(result, HTTPException)]
        successes = [result for result in results if not isinstance(result, BaseException)]
        assert len(successes) == 1
        assert len(failures) == 1
        assert failures[0].status_code == 409
        assert failures[0].detail == {
            "code": "generation_conflict",
            "current_generation": 8,
        }
        assert queue.get_nowait() == {
            "type": "runtime_manifest_changed",
            "environment_id": str(env.id),
        }
        assert queue.empty()

        async with sessionmaker() as verify_db:
            state = await verify_db.get(HostedRuntimeState, env.id)
            assert state is not None
            assert state.generation == 8
            assert state.cli_package_spec in candidate_specs
            assert await _runtime_state_audit_count(verify_db, env.id) == audit_count + 1
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_concurrent_initial_identical_runtime_state_upserts_are_idempotent(
    db_session,
    engine,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-concurrent-create-idempotent-{uuid4().hex[:8]}",
        machine_name="Runtime concurrent initial idempotent",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id))
    audit_count = await _runtime_state_audit_count(db_session, env.id)
    queue = sync_events.subscribe(seed_user.id, frozenset(), environment_id=env.id)
    try:
        async with _isolated_admin_client(engine) as client:
            responses = await _concurrent_initial_runtime_state_responses(
                engine,
                client,
                env.id,
                (body, body),
            )

        assert [response.status_code for response in responses] == [200, 200]
        assert responses[0].json() == responses[1].json()
        assert queue.get_nowait() == {
            "type": "runtime_manifest_changed",
            "environment_id": str(env.id),
        }
        assert queue.empty()
        assert await _runtime_state_audit_count(db_session, env.id) == audit_count + 1
        states = (
            (
                await db_session.execute(
                    select(HostedRuntimeState).where(HostedRuntimeState.environment_id == env.id)
                )
            )
            .scalars()
            .all()
        )
        assert len(states) == 1
        assert states[0].generation == body["generation"]
        assert states[0].cli_package_spec == body["cli_package_spec"]
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_concurrent_initial_conflicting_runtime_state_upserts_return_generation_conflict(
    db_session,
    engine,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-concurrent-create-conflict-{uuid4().hex[:8]}",
        machine_name="Runtime concurrent initial conflict",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id))
    candidate_specs = (
        "clawdi@1.2.3-test",
        "clawdi@1.2.4-test",
    )
    audit_count = await _runtime_state_audit_count(db_session, env.id)
    queue = sync_events.subscribe(seed_user.id, frozenset(), environment_id=env.id)
    try:
        async with _isolated_admin_client(engine) as client:
            responses = await _concurrent_initial_runtime_state_responses(
                engine,
                client,
                env.id,
                tuple(
                    {**body, "cli_package_spec": cli_package_spec}
                    for cli_package_spec in candidate_specs
                ),
            )

        assert sorted(response.status_code for response in responses) == [200, 409]
        conflict = next(response for response in responses if response.status_code == 409)
        assert conflict.json() == {
            "detail": {
                "code": "generation_conflict",
                "current_generation": body["generation"],
            }
        }
        assert queue.get_nowait() == {
            "type": "runtime_manifest_changed",
            "environment_id": str(env.id),
        }
        assert queue.empty()
        assert await _runtime_state_audit_count(db_session, env.id) == audit_count + 1
        states = (
            (
                await db_session.execute(
                    select(HostedRuntimeState).where(HostedRuntimeState.environment_id == env.id)
                )
            )
            .scalars()
            .all()
        )
        assert len(states) == 1
        assert states[0].generation == body["generation"]
        assert states[0].cli_package_spec in candidate_specs
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_cli_package_spec_change_updates_etag_audit_and_invalidation(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-cli-change-{uuid4().hex[:8]}",
        machine_name="Runtime CLI change",
        agent_type="openclaw",
    )
    body = await _write_runtime_state(admin_client, str(env.id))
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()
    assert initial.status_code == 200, initial.text

    queue = sync_events.subscribe(seed_user.id, frozenset(), environment_id=env.id)
    try:
        updated_spec = "clawdi@1.2.4-test"
        updated = await admin_client.put(
            f"/v1/admin/environments/{env.id}/runtime-state",
            headers=_AUTH,
            json={**body, "generation": 8, "cli_package_spec": updated_spec},
        )
        assert updated.status_code == 200, updated.text
        assert queue.get_nowait() == {
            "type": "runtime_manifest_changed",
            "environment_id": str(env.id),
        }
    finally:
        sync_events.unsubscribe(seed_user.id, queue)

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        changed = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": initial.headers["etag"]},
        )
        audit = await client.get(
            "/v1/audit/events",
            params={
                "resource_type": "hosted_runtime_state",
                "environment_id": str(env.id),
            },
        )
    app.dependency_overrides.clear()

    assert changed.status_code == 200, changed.text
    assert changed.headers["etag"] != initial.headers["etag"]
    assert changed.json()["manifest"]["generation"] == 8
    assert changed.json()["manifest"]["clawdiCli"]["packageSpec"] == updated_spec
    latest = audit.json()["items"][0]
    assert latest["details"]["cli_package_spec"] == updated_spec
    assert latest["details"]["previous_generation"] == 7
    assert latest["details"]["changed_fields"] == ["generation", "cli_package_spec"]


@pytest.mark.asyncio
async def test_agent_type_refresh_does_not_invalidate_explicit_live_sync_manifest(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-agent-type-{uuid4().hex[:8]}",
        machine_name="Runtime agent type",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))
    queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=env.id,
    )
    try:
        response = await admin_client.post(
            "/v1/admin/agents",
            headers=_AUTH,
            json={
                "target_clerk_id": seed_user.clerk_id,
                "agent_id": str(env.id),
                "machine_id": env.machine_id,
                "machine_name": env.machine_name,
                "agent_type": "hermes",
                "agent_version": "test",
                "os_name": env.os,
            },
        )

        assert response.status_code == 200, response.text
        await asyncio.sleep(0)
        assert queue.empty()
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_environment_delete_invalidates_cascaded_runtime_manifest(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-delete-env-{uuid4().hex[:8]}",
        machine_name="Runtime delete environment",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))
    queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=env.id,
    )
    try:
        response = await admin_client.delete(
            f"/v1/admin/agents/{env.id}",
            headers=_AUTH,
        )

        assert response.status_code == 204, response.text
        assert queue.get_nowait() == {
            "type": "runtime_manifest_changed",
            "environment_id": str(env.id),
        }
    finally:
        sync_events.unsubscribe(seed_user.id, queue)


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_cli_desired_state_authority(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-cli-metadata-{uuid4().hex[:8]}",
        machine_name="Runtime CLI metadata",
        agent_type="openclaw",
    )

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            "deployment_id": "dep-cli-metadata",
            "instance_id": "hri-cli-metadata",
            "generation": 1,
            "locale": TEST_LOCALE,
            "system": TEST_SYSTEM,
            "runtimes": _runtime_state(),
            "clawdi_cli": {"packageSpec": "clawdi@1.2.3-test"},
        },
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "locale",
    [
        None,
        {"language": "it", "timezone": "Europe/Rome"},
        {"language": "en", "timezone": "Mars/Olympus"},
        {"language": "en", "timezone": "UTC", "region": "global"},
        {"language": "en"},
    ],
)
async def test_admin_runtime_state_requires_strict_locale(
    admin_client,
    db_session,
    seed_user,
    locale,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-locale-{uuid4().hex[:8]}",
        machine_name="Runtime locale",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": "dep-locale",
        "instance_id": "hri-locale",
        "generation": 1,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
    }
    if locale is not None:
        body["locale"] = locale

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_personality_desired_state(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-personality-{uuid4().hex[:8]}",
        machine_name="Runtime personality",
        agent_type="openclaw",
    )

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            "deployment_id": "dep-personality",
            "instance_id": "hri-personality",
            "generation": 1,
            "cli_package_spec": TEST_CLI_PACKAGE_SPEC,
            "locale": TEST_LOCALE,
            "system": TEST_SYSTEM,
            "runtimes": _runtime_state(),
            "personality": "helpful",
        },
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtime_entry",
    [
        {**next(iter(_runtime_state().values())), "providerIds": ["clawdi-managed-v2"]},
        {**next(iter(_runtime_state().values())), "provider_id": "clawdi-managed-v2"},
        {**next(iter(_runtime_state().values())), "providerId": "clawdi-managed-v2"},
        {
            **next(iter(_runtime_state().values())),
            "primaryModel": {"provider_id": "clawdi-managed-v2", "model": "gpt-5.5"},
        },
        {**next(iter(_runtime_state().values())), "primary_model": "gpt-5.5"},
        {**next(iter(_runtime_state().values())), "model": "gpt-5.5"},
        {
            **next(iter(_runtime_state().values())),
            "primary_model": {"providerId": "clawdi-managed-v2", "model": "gpt-5.5"},
        },
        {
            key: value
            for key, value in next(iter(_runtime_state().values())).items()
            if key != "primary_model"
        },
        {
            **next(iter(_runtime_state().values())),
            "paths": {
                "home": "/home/clawdi",
                "workspace": "/home/clawdi",
            },
        },
        {
            **next(iter(_runtime_state().values())),
            "install": {"source": "official", "unknown": True},
        },
        {**next(iter(_runtime_state().values())), "run": {"args": ["gateway"], "x": 1}},
        {
            **next(iter(_runtime_state().values())),
            "services": {"dashboard": {"args": ["dashboard"], "x": 1}},
        },
        {**next(iter(_runtime_state().values())), "provider_ids": [""]},
        {
            **next(iter(_runtime_state().values())),
            "install": {"source": "official", "args": [""]},
        },
        {**next(iter(_runtime_state().values())), "run": {"args": [""]}},
        {**next(iter(_runtime_state().values())), "run": {"prependPath": [""]}},
    ],
)
async def test_admin_runtime_state_rejects_noncanonical_runtime_entries(
    admin_client,
    db_session,
    seed_user,
    runtime_entry,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-noncanonical-{uuid4().hex[:8]}",
        machine_name="Runtime noncanonical",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            "deployment_id": f"dep_{uuid4().hex}",
            "instance_id": f"hri_{uuid4().hex}",
            "generation": 7,
            "cli_package_spec": TEST_CLI_PACKAGE_SPEC,
            "locale": TEST_LOCALE,
            "system": TEST_SYSTEM,
            "runtimes": {"openclaw": runtime_entry},
        },
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "system",
    [
        None,
        {**TEST_SYSTEM, "user": "clawdi"},
        {**TEST_SYSTEM, "home": "/home/clawdi"},
        {**TEST_SYSTEM, "workspace": "/home/clawdi"},
        {**TEST_SYSTEM, "persistentPaths": ["/home/clawdi"]},
        {**TEST_SYSTEM, "openclawControlUiAllowedOrigins": ["ftp://cloud.test"]},
        {**TEST_SYSTEM, "openclawControlUiAllowedOrigins": ["https://cloud.test/path"]},
        {**TEST_SYSTEM, "openclawControlUiAllowedOrigins": ["https://cloud.test/"]},
        {**TEST_SYSTEM, "openclawGatewayTrustedProxies": ["10.173.0.0/20"]},
        {**TEST_SYSTEM, "openclawGatewayTrustedProxies": ["incusbr0"]},
        {
            **TEST_SYSTEM,
            "openclawGatewayTrustedProxies": ["10.173.0.1", "10.173.0.1"],
        },
    ],
)
async def test_admin_runtime_state_requires_canonical_system(
    admin_client,
    db_session,
    seed_user,
    system,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-system-{uuid4().hex[:8]}",
        machine_name="Runtime system",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "cli_package_spec": TEST_CLI_PACKAGE_SPEC,
        "locale": TEST_LOCALE,
        "runtimes": _runtime_state(),
    }
    if system is not None:
        body["system"] = system
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("missing_field", ["live_sync", "recovery"])
async def test_admin_runtime_state_requires_live_sync_and_recovery(
    admin_client,
    db_session,
    seed_user,
    missing_field,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-required-state-{uuid4().hex[:8]}",
        machine_name="Runtime required state",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
        "live_sync": _live_sync(str(env.id)),
        "recovery": {"cacheManifest": True, "allowOfflineBoot": True},
    }
    del body[missing_field]

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("live_sync", "recovery"),
    [
        ({"enabled": True, "agents": []}, {"cacheManifest": True, "allowOfflineBoot": True}),
        (_live_sync("env-placeholder"), {"cacheManifest": True}),
    ],
)
async def test_runtime_manifest_rejects_invalid_stored_live_sync_or_recovery(
    db_session,
    seed_user,
    live_sync,
    recovery,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-invalid-required-state-{uuid4().hex[:8]}",
        machine_name="Runtime invalid required state",
        agent_type="openclaw",
    )
    if live_sync.get("agents"):
        live_sync["agents"][0]["environmentId"] = str(env.id)
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale=TEST_LOCALE,
            system=TEST_SYSTEM,
            runtimes=_runtime_state(),
            live_sync=live_sync,
            recovery=recovery,
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_invalid_stored_locale(
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-invalid-locale-{uuid4().hex[:8]}",
        machine_name="Runtime invalid locale",
        agent_type="openclaw",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id="dep-invalid-locale",
            instance_id="hri-invalid-locale",
            generation=1,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale={
                "language": "en",
                "timezone": "UTC",
                "personality": "helpful",
            },
            system=TEST_SYSTEM,
            runtimes=_runtime_state(),
            live_sync=_live_sync(str(env.id)),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        canonical = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert canonical.status_code == 409, canonical.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("runtimes", "system"),
    [
        (
            {
                "openclaw": {
                    **next(iter(_runtime_state().values())),
                    "providerId": "clawdi-managed-v2",
                }
            },
            TEST_SYSTEM,
        ),
    ],
)
async def test_runtime_manifest_rejects_malformed_stored_contract(
    db_session,
    seed_user,
    runtimes,
    system,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-stored-invalid-{uuid4().hex[:8]}",
        machine_name="Runtime stored invalid",
        agent_type="openclaw",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale=TEST_LOCALE,
            system=system,
            runtimes=runtimes,
            live_sync=_live_sync(str(env.id)),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("egress_engine", {}),
        ("egress_engine", {**TEST_EGRESS_ENGINE_PIN, "sha256": "not-a-sha256"}),
        *[
            ("egress_engine", {**TEST_EGRESS_ENGINE_PIN, "url": url})
            for url in TEST_INVALID_EGRESS_ENGINE_URLS
        ],
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "unexpected": True,
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "priority": True,
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "priority": "100",
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "owner": None,
                    }
                ]
            },
        ),
    ],
)
async def test_runtime_manifest_rejects_invalid_stored_egress_state(
    db_session,
    seed_user,
    field,
    value,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-stored-egress-{uuid4().hex[:8]}",
        machine_name="Runtime stored egress invalid",
        agent_type="openclaw",
    )
    state_values = {
        "environment_id": env.id,
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "cli_package_spec": TEST_CLI_PACKAGE_SPEC,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
        "live_sync": _live_sync(str(env.id)),
        "recovery": {"cacheManifest": True, "allowOfflineBoot": True},
        field: value,
    }
    db_session.add(canonical_hosted_runtime_state(**state_values))
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": "Hosted runtime egress state is invalid"}


@pytest.mark.asyncio
async def test_runtime_manifest_includes_egress_engine_pin(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-egress-engine-{uuid4().hex[:8]}",
        machine_name="Runtime egress engine",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id), egress_engine=TEST_EGRESS_ENGINE_PIN)

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    assert response.json()["manifest"]["egressEngine"] == TEST_EGRESS_ENGINE_PIN


@pytest.mark.asyncio
async def test_runtime_state_projects_and_clears_filebrowser_companion(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-files-{uuid4().hex[:8]}",
        machine_name="Runtime Files companion",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id))
    companion = _filebrowser_companion(body["deployment_id"])
    body["companions"] = companion

    written = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert written.status_code == 200, written.text
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.companions == companion

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()
    assert response.status_code == 200, response.text
    assert response.json()["manifest"]["companions"] == companion

    update = {**body, "generation": body["generation"] + 1}
    update.pop("companions")
    cleared = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=update,
    )
    assert cleared.status_code == 200, cleared.text
    await db_session.refresh(state)
    assert state.companions is None

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()
    assert response.status_code == 200, response.text
    assert "companions" not in response.json()["manifest"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtime",
    ["openclaw", "hermes"],
)
async def test_admin_runtime_state_accepts_final_hosted_egress_contract(
    admin_client,
    db_session,
    seed_user,
    runtime,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-hosted-contract-{runtime}-{uuid4().hex[:8]}",
        machine_name=f"Runtime hosted contract {runtime}",
        agent_type=runtime,
    )
    body = _runtime_state_body(
        str(env.id),
        runtimes=_runtime_state(runtime),
        live_sync=_live_sync(str(env.id), runtime),
        egress_engine=TEST_EGRESS_ENGINE_PIN,
        egress_profiles=TEST_EGRESS_PROFILES,
    )

    written = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert written.status_code == 200, written.text
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.egress_engine == TEST_EGRESS_ENGINE_PIN
    assert state.egress_profiles == TEST_EGRESS_PROFILES

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    manifest = response.json()["manifest"]
    assert manifest["runtime"] == runtime
    assert manifest["egressEngine"] == TEST_EGRESS_ENGINE_PIN
    assert manifest["egressProfiles"] == TEST_EGRESS_PROFILES


@pytest.mark.asyncio
async def test_runtime_manifest_etag_ignores_heartbeat_liveness(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-heartbeat-{uuid4().hex[:8]}",
        machine_name="Runtime heartbeat",
        agent_type="openclaw",
    )
    expected = await _write_runtime_state(admin_client, str(env.id))
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    await db_session.refresh(state)
    desired_updated_at = state.updated_at

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
        assert response.status_code == 200, response.text
        etag = response.headers["etag"]
        bundle = response.json()
        issued_at = bundle["manifest"]["issuedAt"]
        assert issued_at == desired_updated_at.isoformat()

        heartbeat = await client.post(
            f"/v1/agents/{env.id}/sync-heartbeat",
            json={
                "last_revision_seen": 1,
                "queue_depth": 0,
                "runtime_observed": {
                    "schemaVersion": "clawdi.hostedRuntimeObserved.v2",
                    "reportedAt": "2026-06-11T00:00:00+00:00",
                    "runtimeMode": "hosted",
                    "status": "ok",
                    "activeCliVersion": "0.13.68",
                    "applied": {
                        "etag": etag,
                        "sourceRevision": bundle["sourceRevision"],
                        "generation": expected["generation"],
                        "instanceId": expected["instance_id"],
                        "appliedProviderIds": sorted(bundle["manifest"]["providers"]),
                    },
                    "boot": None,
                    "cli": None,
                    "providers": {
                        provider_id: {"status": "ok", "configured": True}
                        for provider_id in bundle["manifest"]["providers"]
                    },
                },
            },
        )
        assert heartbeat.status_code == 204, heartbeat.text

        not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": etag},
        )
    app.dependency_overrides.clear()

    assert not_modified.status_code == 304
    assert not_modified.headers["etag"] == etag
    assert not_modified.content == b""
    await db_session.refresh(state)
    assert state.updated_at == desired_updated_at
    observation = await db_session.get(HostedRuntimeConfigObservation, env.id)
    assert observation is not None
    assert observation.observed_config_generation == expected["generation"]
    assert observation.observed_manifest_etag == etag


@pytest.mark.asyncio
async def test_runtime_manifest_etag_hashes_issued_at_and_keeps_config_generation(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-issued-at-{uuid4().hex[:8]}",
        machine_name="Runtime issued at",
        agent_type="openclaw",
    )
    expected = await _write_runtime_state(admin_client, str(env.id), generation=7)
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest")
    assert initial.status_code == 200, initial.text
    initial_etag = initial.headers["etag"]
    initial_issued_at = initial.json()["manifest"]["issuedAt"]
    assert initial.json()["manifest"]["generation"] == expected["generation"]

    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    state.updated_at = state.updated_at + timedelta(seconds=1)
    await db_session.commit()

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        refreshed = await client.get("/v1/runtime/manifest")
        not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": initial_etag},
        )
    app.dependency_overrides.clear()

    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["manifest"]["issuedAt"] != initial_issued_at
    assert refreshed.json()["manifest"]["generation"] == expected["generation"]
    assert refreshed.headers["etag"] == expected_runtime_bundle_v2_etag(
        refreshed.json()["sourceRevision"]
    )
    assert refreshed.headers["etag"] != initial_etag
    assert not_modified.status_code == 200, not_modified.text
    assert not_modified.headers["etag"] == refreshed.headers["etag"]


@pytest.mark.asyncio
async def test_runtime_manifest_provider_label_is_not_projected_but_projected_fields_change_etag(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-provider-etag-{uuid4().hex[:8]}",
        machine_name="Runtime provider ETag",
        agent_type="openclaw",
    )
    provider = AiProvider(
        owner_user_id=seed_user.id,
        provider_id="custom-provider-etag",
        type="custom_openai_compatible",
        label="Original label",
        base_url="https://provider-a.test/v1",
        api_mode="openai_responses",
        auth_type="none",
        managed_by="user",
    )
    db_session.add(provider)
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=[provider.provider_id],
            primary_model={"provider_id": provider.provider_id, "model": "gpt-5.5"},
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest")
    assert initial.status_code == 200, initial.text
    initial_etag = initial.headers["etag"]
    initial_issued_at = initial.json()["manifest"]["issuedAt"]

    provider.label = "Renamed label"
    await db_session.commit()
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        label_only = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": initial_etag},
        )
    assert label_only.status_code == 304
    assert label_only.headers["etag"] == initial_etag

    provider.base_url = "https://provider-b.test/v1"
    await sync_events.queue_provider_runtime_manifest_changed(
        db_session,
        seed_user.id,
        provider.provider_id,
    )
    await db_session.commit()
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        projected_change = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": initial_etag},
        )
    app.dependency_overrides.clear()

    assert projected_change.status_code == 200, projected_change.text
    assert projected_change.headers["etag"] == expected_runtime_bundle_v2_etag(
        projected_change.json()["sourceRevision"]
    )
    assert projected_change.headers["etag"] != initial_etag
    assert projected_change.json()["manifest"]["issuedAt"] == initial_issued_at
    assert projected_change.json()["manifest"]["providers"][provider.provider_id]["baseUrl"] == (
        "https://provider-b.test/v1"
    )


@pytest.mark.asyncio
async def test_admin_runtime_state_upsert_writes_redacted_audit_event(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"audit-runtime-{uuid4().hex[:8]}",
        machine_name="Runtime Audit",
        agent_type="openclaw",
    )
    initial = await _write_runtime_state(admin_client, str(env.id))
    updated = {**initial, "generation": 8}
    await _write_runtime_state(admin_client, str(env.id), **updated)

    async with await _runtime_client(db_session, seed_user, None) as client:
        response = await client.get(
            "/v1/audit/events",
            params={
                "resource_type": "hosted_runtime_state",
                "environment_id": str(env.id),
            },
        )
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert len(payload["items"]) == 2
    latest = payload["items"][0]
    assert latest["action"] == "hosted_runtime_state.upsert"
    assert latest["resource_type"] == "hosted_runtime_state"
    assert latest["environment_id"] == str(env.id)
    assert latest["target_user_id"] == str(seed_user.id)
    assert latest["details"]["generation"] == 8
    assert latest["details"]["previous_generation"] == 7
    assert latest["details"]["cli_package_spec"] == TEST_CLI_PACKAGE_SPEC
    assert latest["details"]["enabled_runtimes"] == ["openclaw"]
    assert latest["details"]["changed_fields"] == ["generation"]
    assert latest["details"]["has_secret_values"] is False
    assert latest["details"]["secret_refs"] == "[REDACTED]"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cli_package_spec",
    [
        "clawdi@latest",
        "clawdi@beta",
        "clawdi@1.2.3+build.1",
    ],
)
async def test_runtime_manifest_rejects_non_exact_stored_cli_package_spec(
    db_session,
    seed_user,
    cli_package_spec,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-stored-cli-{uuid4().hex[:8]}",
        machine_name="Runtime stored CLI invalid",
        agent_type="openclaw",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=cli_package_spec,
            locale=TEST_LOCALE,
            system=TEST_SYSTEM,
            runtimes=_runtime_state(),
            live_sync=_live_sync(str(env.id)),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": "Hosted runtime CLI package spec is invalid"}


@pytest.mark.asyncio
async def test_admin_delete_runtime_state_clears_existing_state_and_writes_audit_event(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"delete-runtime-{uuid4().hex[:8]}",
        machine_name="Runtime Delete",
        agent_type="openclaw",
    )
    expected = await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    assert response.status_code == 200, response.text
    etag = response.headers["etag"]

    deleted = await admin_client.delete(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
    )

    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""
    assert await db_session.get(HostedRuntimeState, env.id) is None

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        missing = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": etag},
        )
        audit = await client.get(
            "/v1/audit/events",
            params={
                "resource_type": "hosted_runtime_state",
                "environment_id": str(env.id),
            },
        )
    app.dependency_overrides.clear()

    assert missing.status_code == 404, missing.text
    assert missing.json() == {"detail": "Hosted runtime state not found"}
    assert audit.status_code == 200, audit.text
    payload = audit.json()
    assert len(payload["items"]) == 2
    latest = payload["items"][0]
    assert latest["action"] == "hosted_runtime_state.delete"
    assert latest["resource_type"] == "hosted_runtime_state"
    assert latest["environment_id"] == str(env.id)
    assert latest["target_user_id"] == str(seed_user.id)
    assert latest["details"]["deployment_id"] == expected["deployment_id"]
    assert latest["details"]["generation"] == expected["generation"]
    assert latest["details"]["enabled_runtimes"] == ["openclaw"]
    upsert = payload["items"][1]
    assert upsert["details"]["has_secret_values"] is False
    assert upsert["details"]["secret_refs"] == "[REDACTED]"


@pytest.mark.asyncio
async def test_admin_delete_runtime_state_missing_row_is_idempotent(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"delete-missing-{uuid4().hex[:8]}",
        machine_name="Runtime Delete Missing",
        agent_type="openclaw",
    )

    deleted = await admin_client.delete(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
    )

    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""
    assert await db_session.get(HostedRuntimeState, env.id) is None

    async with await _runtime_client(db_session, seed_user, None) as client:
        audit = await client.get(
            "/v1/audit/events",
            params={
                "resource_type": "hosted_runtime_state",
                "environment_id": str(env.id),
            },
        )
    app.dependency_overrides.clear()

    assert audit.status_code == 200, audit.text
    payload = audit.json()
    assert len(payload["items"]) == 1
    latest = payload["items"][0]
    assert latest["action"] == "hosted_runtime_state.delete"
    assert latest["details"] == {"existed": False}


@pytest.mark.asyncio
async def test_admin_delete_runtime_state_requires_admin_key(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"delete-auth-{uuid4().hex[:8]}",
        machine_name="Runtime Delete Auth",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))

    rejected = await admin_client.delete(f"/v1/admin/environments/{env.id}/runtime-state")

    assert rejected.status_code == 401, rejected.text
    assert await db_session.get(HostedRuntimeState, env.id) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("resource_name", ["agents", "environments"])
async def test_admin_runtime_state_accepts_matching_optional_owner(
    admin_client,
    db_session,
    seed_user,
    resource_name,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-owner-match-{uuid4().hex[:8]}",
        machine_name="Runtime Owner Match",
        agent_type="openclaw",
    )
    body = _runtime_state_body(
        str(env.id),
        target_clerk_id=seed_user.clerk_id,
    )

    upserted = await admin_client.put(
        f"/v1/admin/{resource_name}/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert upserted.status_code == 200, upserted.text
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.deployment_id == body["deployment_id"]

    deleted = await admin_client.delete(
        f"/v1/admin/{resource_name}/{env.id}/runtime-state",
        headers=_AUTH,
        params={"target_clerk_id": seed_user.clerk_id},
    )
    assert deleted.status_code == 204, deleted.text
    assert await db_session.get(HostedRuntimeState, env.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("resource_name", ["agents", "environments"])
async def test_admin_runtime_state_rejects_mismatched_optional_owner_without_mutating(
    admin_client,
    db_session,
    seed_user,
    resource_name,
):
    other_user = User(
        clerk_id=f"runtime_owner_{uuid4().hex[:12]}",
        email=f"runtime-owner-{uuid4().hex[:8]}@clawdi.local",
        name="Runtime Owner",
    )
    db_session.add(other_user)
    await db_session.commit()
    await db_session.refresh(other_user)
    upsert_env = await create_env_with_project(
        db_session,
        user_id=other_user.id,
        machine_id=f"runtime-upsert-owner-{uuid4().hex[:8]}",
        machine_name="Runtime Upsert Owner",
        agent_type="openclaw",
    )
    delete_env = await create_env_with_project(
        db_session,
        user_id=other_user.id,
        machine_id=f"runtime-delete-owner-{uuid4().hex[:8]}",
        machine_name="Runtime Delete Owner",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(delete_env.id))

    upsert_response = await admin_client.put(
        f"/v1/admin/{resource_name}/{upsert_env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(
            str(upsert_env.id),
            target_clerk_id=seed_user.clerk_id,
        ),
    )
    assert upsert_response.status_code == 403, upsert_response.text
    assert await db_session.get(HostedRuntimeState, upsert_env.id) is None

    delete_response = await admin_client.delete(
        f"/v1/admin/{resource_name}/{delete_env.id}/runtime-state",
        headers=_AUTH,
        params={"target_clerk_id": seed_user.clerk_id},
    )
    assert delete_response.status_code == 403, delete_response.text
    assert await db_session.get(HostedRuntimeState, delete_env.id) is not None


@pytest.mark.asyncio
async def test_runtime_manifest_generation_advance_changes_etag_and_returns_generation(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"generation-advance-{uuid4().hex[:8]}",
        machine_name="Runtime generation advance",
        agent_type="openclaw",
    )
    initial = await _write_runtime_state(admin_client, str(env.id), generation=7)

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")

    assert response.status_code == 200, response.text
    etag = response.headers["etag"]
    assert response.json()["manifest"]["generation"] == 7

    await _write_runtime_state(admin_client, str(env.id), **{**initial, "generation": 8})

    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.generation == 8

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        advanced = await client.get("/v1/runtime/manifest")
        not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": etag},
        )
    app.dependency_overrides.clear()

    assert advanced.status_code == 200, advanced.text
    assert advanced.headers["etag"] != etag
    assert advanced.json()["manifest"]["generation"] == 8
    assert not_modified.status_code == 200, not_modified.text
    assert not_modified.headers["etag"] == advanced.headers["etag"]
    assert not_modified.json()["manifest"]["generation"] == 8


@pytest.mark.asyncio
async def test_skill_version_expand_rollout_preserves_generation_identity(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"skill-version-rollout-{uuid4().hex[:8]}",
        machine_name="Skill version rollout",
        agent_type="openclaw",
    )
    environment_id = env.id
    initial = await _write_runtime_state(
        admin_client,
        str(environment_id),
        generation=7,
        skills={"entries": {"clawdi": {"enabled": True, "version": 1}}},
    )
    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    state.skills = {"entries": {"clawdi": {"enabled": True}}}
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=environment_id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        legacy = await client.get("/v1/runtime/manifest")
    assert legacy.status_code == 200, legacy.text
    assert legacy.json()["manifest"]["generation"] == 7
    assert legacy.json()["manifest"]["skills"] == {"entries": {"clawdi": {"enabled": True}}}
    legacy_etag = legacy.headers["etag"]

    equal_generation = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json=initial,
    )
    assert equal_generation.status_code == 409, equal_generation.text
    assert equal_generation.json() == {
        "detail": {"code": "generation_conflict", "current_generation": 7}
    }

    await _write_runtime_state(
        admin_client,
        str(environment_id),
        **{**initial, "generation": 8},
    )
    await db_session.refresh(seed_user)
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        expanded = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert expanded.status_code == 200, expanded.text
    assert expanded.headers["etag"] != legacy_etag
    assert expanded.json()["manifest"]["generation"] == 8
    assert expanded.json()["manifest"]["skills"] == {
        "entries": {"clawdi": {"enabled": True, "version": 1}}
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [None, "latest", "1", True, 0, -1, 1.5])
async def test_runtime_state_writer_rejects_invalid_skill_versions(
    admin_client,
    db_session,
    seed_user,
    version,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"invalid-skill-version-{uuid4().hex[:8]}",
        machine_name="Invalid Skill version",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(
            str(env.id),
            skills={"entries": {"clawdi": {"enabled": True, "version": version}}},
        ),
    )

    assert response.status_code == 422, response.text
    assert await db_session.get(HostedRuntimeState, env.id) is None


@pytest.mark.asyncio
async def test_runtime_state_writer_requires_explicit_skill_version(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"missing-skill-version-{uuid4().hex[:8]}",
        machine_name="Missing Skill version",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(
            str(env.id),
            skills={"entries": {"clawdi": {"enabled": True}}},
        ),
    )

    assert response.status_code == 422, response.text
    assert await db_session.get(HostedRuntimeState, env.id) is None


def _clear_optional_runtime_state(body: dict, clear_mode: str) -> dict:
    cleared = dict(body)
    if clear_mode == "omitted":
        for field in OPTIONAL_RUNTIME_STATE_FIELDS:
            cleared.pop(field, None)
        return cleared
    for field in OPTIONAL_RUNTIME_STATE_FIELDS:
        cleared[field] = None
    return cleared


@pytest.mark.asyncio
@pytest.mark.parametrize("clear_mode", ["omitted", "null"])
async def test_admin_runtime_state_clears_optional_state(
    admin_client,
    db_session,
    seed_user,
    clear_mode,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"state-preserve-{uuid4().hex[:8]}",
        machine_name="Runtime state preserve",
        agent_type="openclaw",
    )
    initial = await _write_runtime_state(
        admin_client,
        str(env.id),
        cli_package_spec=TEST_HOSTED_INTEGRATIONS_CLI_PACKAGE_SPEC,
        egress_engine=TEST_EGRESS_ENGINE_PIN,
        egress_profiles=TEST_EGRESS_PROFILES,
        mcp={"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}},
        skills={"entries": {"clawdi": {"enabled": True, "version": 1}}},
        tools={**TEST_CODEX_TOOLS, "catalog": "clawdi-default"},
    )
    update = _clear_optional_runtime_state({**initial, "generation": 8}, clear_mode)
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=update,
    )

    assert response.status_code == 200, response.text
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    assert state.generation == 8
    assert state.egress_engine is None
    assert state.companions is None
    assert state.egress_profiles is None
    assert state.mcp is None
    assert state.skills is None
    assert state.tools == {**TEST_CODEX_TOOLS, "catalog": "clawdi-default"}


@pytest.mark.asyncio
@pytest.mark.parametrize("clear_mode", ["omitted", "null"])
async def test_equal_generation_optional_state_clear_is_material_conflict(
    admin_client,
    db_session,
    seed_user,
    clear_mode,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"state-clear-conflict-{clear_mode}-{uuid4().hex[:8]}",
        machine_name=f"Runtime state clear conflict {clear_mode}",
        agent_type="openclaw",
    )
    initial = await _write_runtime_state(
        admin_client,
        str(env.id),
        cli_package_spec=TEST_HOSTED_INTEGRATIONS_CLI_PACKAGE_SPEC,
        egress_engine=TEST_EGRESS_ENGINE_PIN,
        egress_profiles=TEST_EGRESS_PROFILES,
        mcp={"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}},
        skills={"entries": {"clawdi": {"enabled": True, "version": 1}}},
        tools={**TEST_CODEX_TOOLS, "catalog": "clawdi-default"},
    )
    environment_id = env.id
    candidate = _clear_optional_runtime_state(initial, clear_mode)

    response = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json=candidate,
    )

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": {"code": "generation_conflict", "current_generation": 7}}
    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    assert state.generation == 7
    assert state.egress_engine == TEST_EGRESS_ENGINE_PIN
    assert state.egress_profiles == TEST_EGRESS_PROFILES
    assert state.mcp == {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}}
    assert state.skills == {"entries": {"clawdi": {"enabled": True, "version": 1}}}
    assert state.tools == {**TEST_CODEX_TOOLS, "catalog": "clawdi-default"}


def test_control_plane_audit_sanitizes_auth_cookie_and_credential_keys():
    sanitized = _sanitize_audit_details(
        {
            "authorization": "Bearer secret",
            "cookie": "session=secret",
            "providerCredential": "secret",
            "has_provider_credential": True,
            "pin_code": 123456,
            "nested": {"bearer": "secret"},
        }
    )

    assert sanitized == {
        "authorization": "[REDACTED]",
        "cookie": "[REDACTED]",
        "providerCredential": "[REDACTED]",
        "has_provider_credential": True,
        "pin_code": "[REDACTED]",
        "nested": {"bearer": "[REDACTED]"},
    }


@pytest.mark.asyncio
async def test_runtime_manifest_projects_mcp_skills_and_tools_desired_state(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"mcp-{uuid4().hex[:8]}",
        machine_name="Runtime MCP",
        agent_type="openclaw",
    )
    await _write_runtime_state(
        admin_client,
        str(env.id),
        cli_package_spec=TEST_HOSTED_INTEGRATIONS_CLI_PACKAGE_SPEC,
        mcp={"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}},
        skills={"entries": {"clawdi": {"enabled": True, "version": 1}}},
        tools={
            **TEST_CODEX_TOOLS,
            "catalog": "clawdi-default",
            "enabled": ["memory", "connectors"],
        },
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    manifest = response.json()["manifest"]
    assert manifest["mcp"] == {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}}
    assert manifest["skills"] == {"entries": {"clawdi": {"enabled": True, "version": 1}}}
    assert manifest["tools"] == {
        "catalog": "clawdi-default",
        "enabled": ["memory", "connectors"],
    }
    assert manifest["terminalTooling"]["codex"]["provider_id"] == CLAWDI_MANAGED_PROVIDER_ID
    assert "channels" not in manifest


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_persisted_mcp_without_servers(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"opaque-mcp-{uuid4().hex[:8]}",
        machine_name="Opaque runtime MCP",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id), mcp={"servers": {}})

    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    state.mcp = {"future": True}
    await db_session.commit()
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "Hosted runtime MCP or skills state is invalid"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider",
    [
        {
            "provider_id": "anthropic-byok",
            "type": "anthropic",
            "base_url": "https://api.anthropic.com",
            "model": "claude-opus-4-6",
            "api_mode": "anthropic_messages",
            "runtime_env_name": "ANTHROPIC_API_KEY",
            "secret": "sk-anthropic-provider",
        },
        {
            "provider_id": "gemini-byok",
            "type": "gemini",
            "base_url": "https://generativelanguage.googleapis.com/v1beta",
            "model": "gemini-2.5-pro",
            "api_mode": "google_generate_content",
            "runtime_env_name": "GEMINI_API_KEY",
            "secret": "sk-gemini-provider",
        },
    ],
    ids=["anthropic", "gemini"],
)
async def test_runtime_manifest_preserves_non_openai_provider_protocols(
    admin_client,
    db_session,
    seed_user,
    provider,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-protocol-{uuid4().hex[:8]}",
        machine_name="Runtime provider protocol",
        agent_type="openclaw",
    )
    ciphertext, nonce = encrypt(provider["secret"])
    db_session.add_all(
        [
            AiProvider(
                owner_user_id=seed_user.id,
                provider_id=provider["provider_id"],
                type=provider["type"],
                base_url=provider["base_url"],
                models=[{"id": provider["model"]}],
                api_mode=provider["api_mode"],
                auth_type="api_key",
                auth_metadata={"source": "managed"},
                managed_by="user",
                runtime_env_name=provider["runtime_env_name"],
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=provider["provider_id"],
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
            ),
        ]
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=[provider["provider_id"]],
            primary_model={
                "provider_id": provider["provider_id"],
                "model": provider["model"],
            },
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["manifest"]["providers"] == {
        provider["provider_id"]: {
            "kind": "openai-compatible",
            "type": provider["type"],
            "baseUrl": provider["base_url"],
            "apiMode": provider["api_mode"],
            "models": [{"id": provider["model"]}],
            "runtimeEnvName": provider["runtime_env_name"],
            "apiKeySecretRef": f"secret://provider.{provider['provider_id']}.apiKey",
        }
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": provider["provider_id"],
        "model": provider["model"],
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["provider_ids"] == [provider["provider_id"]]
    assert payload["secretValues"] == {
        f"secret://provider.{provider['provider_id']}.apiKey": provider["secret"],
        "secret://tool.codex.apiKey": "sk-codex-tool",
    }


@pytest.mark.asyncio
async def test_runtime_manifest_marks_key_required_provider_unhealthy_without_secret(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-missing-key-{uuid4().hex[:8]}",
        machine_name="Runtime provider missing key",
        agent_type="openclaw",
    )
    db_session.add(
        AiProvider(
            owner_user_id=seed_user.id,
            provider_id="missing-key-provider",
            type="anthropic",
            base_url="https://api.anthropic.com",
            models=[{"id": "claude-opus-4-6"}],
            api_mode="anthropic_messages",
            auth_type="api_key",
            auth_metadata={"source": "managed"},
            managed_by="user",
            runtime_env_name="ANTHROPIC_API_KEY",
        )
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=["missing-key-provider"],
            primary_model={
                "provider_id": "missing-key-provider",
                "model": "claude-opus-4-6",
            },
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    body = response.json()
    provider = body["manifest"]["providers"]["missing-key-provider"]
    assert provider == {
        "kind": "openai-compatible",
        "type": "anthropic",
        "baseUrl": "https://api.anthropic.com",
        "apiMode": "anthropic_messages",
        "models": [{"id": "claude-opus-4-6"}],
        "runtimeEnvName": "ANTHROPIC_API_KEY",
        "apiKeyRequired": True,
        "status": "error",
        "error": {
            "code": "provider_secret_unavailable",
            "message": "provider requires an API key but no runtime secret value is available",
        },
    }
    assert "apiKeySecretRef" not in provider
    assert body["manifest"]["runtimes"]["openclaw"]["provider_ids"] == ["missing-key-provider"]
    assert body["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": "missing-key-provider",
        "model": "claude-opus-4-6",
    }
    assert body["secretValues"] == {"secret://tool.codex.apiKey": "sk-codex-tool"}


@pytest.mark.asyncio
async def test_runtime_manifest_does_not_select_secret_without_managed_source(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-missing-source-{uuid4().hex[:8]}",
        machine_name="Runtime provider missing source",
        agent_type="openclaw",
    )
    ciphertext, nonce = encrypt("sk-must-not-project")
    db_session.add_all(
        [
            AiProvider(
                owner_user_id=seed_user.id,
                provider_id="missing-source-provider",
                type="anthropic",
                base_url="https://api.anthropic.com",
                models=[{"id": "claude-opus-4-6"}],
                api_mode="anthropic_messages",
                auth_type="api_key",
                auth_metadata={},
                managed_by="user",
                runtime_env_name="ANTHROPIC_API_KEY",
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id="missing-source-provider",
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
            ),
        ]
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(provider_ids=["missing-source-provider"]),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    provider = response.json()["manifest"]["providers"]["missing-source-provider"]
    assert provider["status"] == "error"
    assert provider["error"]["code"] == "provider_secret_unavailable"
    assert response.json()["secretValues"] == {"secret://tool.codex.apiKey": "sk-codex-tool"}


@pytest.mark.asyncio
@pytest.mark.parametrize("foreign", [False, True], ids=["archived", "foreign-custom"])
async def test_runtime_manifest_rejects_unavailable_provider_credentials(
    admin_client,
    db_session,
    seed_user,
    foreign,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"archived-provider-{uuid4().hex[:8]}",
        machine_name="Runtime archived provider",
        agent_type="openclaw",
    )
    provider_owner = seed_user
    if foreign:
        provider_owner = User(clerk_id=f"foreign-{uuid4()}", name="Foreign provider owner")
        db_session.add(provider_owner)
        await db_session.flush()
    ciphertext, nonce = encrypt("sk-managed-provider")
    private_ciphertext, private_nonce = encrypt("private-custom-key")
    db_session.add_all(
        [
            AiProvider(
                owner_user_id=provider_owner.id,
                provider_id="deleted-custom-provider",
                configuration_mode="custom",
                type="custom_openai_compatible",
                base_url="https://deleted-provider.test/v1",
                models=[{"id": "deleted-model"}],
                api_mode="openai_responses",
                auth_type="api_key",
                auth_metadata={"source": "managed"},
                managed_by="user",
                runtime_env_name="DELETED_PROVIDER_API_KEY",
                archived_at=None if foreign else datetime.now(UTC),
            ),
            AiProviderAuthPayload(
                owner_user_id=provider_owner.id,
                provider_id="deleted-custom-provider",
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=private_ciphertext,
                nonce=private_nonce,
            ),
            AiProvider(
                owner_user_id=seed_user.id,
                provider_id=CANONICAL_CODEX_TOOL_PROVIDER_ID,
                type="custom_openai_compatible",
                base_url="https://managed-provider.test/v1",
                models=[{"id": "gpt-5.5"}],
                api_mode="openai_responses",
                auth_type="api_key",
                auth_metadata={"source": "managed"},
                managed_by="clawdi",
                runtime_env_name="CLAWDI_AI_API_KEY",
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=CANONICAL_CODEX_TOOL_PROVIDER_ID,
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
            ),
        ]
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(provider_ids=["deleted-custom-provider"]),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["manifest"]["providers"]["deleted-custom-provider"] == {
        "kind": "openai-compatible",
        "status": "error",
        "error": {
            "code": "provider_not_found",
            "message": "provider required by openclaw is missing or archived",
        },
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["provider_ids"] == [
        "deleted-custom-provider"
    ]
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": "deleted-custom-provider",
        "model": "gpt-5.5",
    }
    assert payload["secretValues"] == {"secret://tool.codex.apiKey": "sk-managed-provider"}


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_top_level_provider_binding(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"state-provider-{uuid4().hex[:8]}",
        machine_name="Runtime state provider",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "provider_id": "clawdi-managed-v2",
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
    }

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("app_id", "app-test"),
        ("channels", {}),
        ("providers", {}),
    ],
)
async def test_admin_runtime_state_rejects_legacy_top_level_fields(
    admin_client,
    db_session,
    seed_user,
    field,
    value,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"legacy-{uuid4().hex[:8]}",
        machine_name="Runtime legacy field",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id), **{field: value})

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("egress_engine", {**TEST_EGRESS_ENGINE_PIN, "sha256": "not-a-sha256"}),
        ("egress_engine", {**TEST_EGRESS_ENGINE_PIN, "unexpected": True}),
        *[
            ("egress_engine", {**TEST_EGRESS_ENGINE_PIN, "url": url})
            for url in TEST_INVALID_EGRESS_ENGINE_URLS
        ],
        ("egress_profiles", {**TEST_EGRESS_PROFILES, "unexpected": True}),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "rewrite": {"preservePath": True, "unexpected": True},
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "priority": True,
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "priority": "100",
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "enabled": "true",
                    }
                ]
            },
        ),
        (
            "egress_profiles",
            {
                "profiles": [
                    {
                        **TEST_EGRESS_PROFILES["profiles"][0],
                        "owner": None,
                    }
                ]
            },
        ),
    ],
)
async def test_admin_runtime_state_rejects_invalid_egress_contract(
    admin_client,
    db_session,
    seed_user,
    field,
    value,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"egress-invalid-{uuid4().hex[:8]}",
        machine_name="Runtime invalid egress",
        agent_type="openclaw",
    )

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=_runtime_state_body(str(env.id), **{field: value}),
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_removed_bridge_field(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"removed-runtime-field-{uuid4().hex[:8]}",
        machine_name="Removed runtime field",
        agent_type="openclaw",
    )
    body = _runtime_state_body(str(env.id))
    body["bridge"] = {}

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text
    assert await db_session.get(HostedRuntimeState, env.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("mcp", {"headers": {"authorization": "Bearer secret"}}),
        ("mcp", {"servers": {"future": True}}),
        (
            "mcp",
            {
                "servers": {
                    "remote": {
                        "url": "https://cloud-api.test/v1/mcp/remote",
                        "transport": "streamable-http",
                        "headers": {
                            "Authorization": "public-a",
                            "authorization": "public-b",
                        },
                    }
                }
            },
        ),
        ("mcp", {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"], "token": "secret"}}}),
        ("mcp", {"servers": {"bad name": {"command": "clawdi", "args": ["mcp"]}}}),
        (
            "mcp",
            {
                "servers": {
                    "remote": {
                        "url": "https://cloud-api.test/v1/mcp/remote",
                        "transport": "streamable-http",
                        "headers": {"Authorization": {"secretRef": "env://INVALID-NAME"}},
                    }
                }
            },
        ),
        (
            "skills",
            {"entries": {"clawdi": {"enabled": True, "version": 1, "token": "secret"}}},
        ),
        ("skills", {"entries": {"bad name": {"enabled": True, "version": 1}}}),
        ("tools", {"connectors": [{"apiKey": "secret"}]}),
    ],
)
async def test_admin_runtime_state_rejects_unknown_or_secret_bearing_integration_fields(
    admin_client,
    db_session,
    seed_user,
    field,
    value,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"mcp-secret-{uuid4().hex[:8]}",
        machine_name="Runtime MCP secret",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": _runtime_state(),
        field: value,
    }
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_nested_runtime_channels(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"nested-{uuid4().hex[:8]}",
        machine_name="Runtime nested legacy field",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": {
            **_runtime_state(),
            "channels": {},
        },
    }

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtimes",
    [
        {},
        {"openclaw": {"enabled": False}},
        {
            "openclaw": {"enabled": True},
            "hermes": {"enabled": False},
        },
        {
            "openclaw": {"enabled": True},
            "hermes": {"enabled": True},
        },
    ],
)
async def test_admin_runtime_state_requires_exactly_one_enabled_runtime(
    admin_client,
    db_session,
    seed_user,
    runtimes,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-selection-{uuid4().hex[:8]}",
        machine_name="Runtime selection invalid",
        agent_type="openclaw",
    )
    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json={
            "deployment_id": f"dep_{uuid4().hex}",
            "instance_id": f"hri_{uuid4().hex}",
            "generation": 7,
            "locale": TEST_LOCALE,
            "system": TEST_SYSTEM,
            "runtimes": runtimes,
        },
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_unknown_runtime_names(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"unknown-runtime-{uuid4().hex[:8]}",
        machine_name="Runtime unknown name",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": {
            **_runtime_state(),
            "claude_code": next(iter(_runtime_state().values())),
        },
    }

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text
    assert "unsupported runtime desired state" in response.text


@pytest.mark.asyncio
async def test_runtime_manifest_requires_exact_v2_media_type(admin_client, db_session, seed_user):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bundle")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        missing_accept = await client.get("/v1/runtime/manifest", headers={"Accept": "*/*"})
        bundle = await client.get("/v1/runtime/manifest")
        bundle_not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={
                "Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE,
                "If-None-Match": bundle.headers["etag"],
            },
        )
        unsupported = await client.get(
            "/v1/runtime/manifest",
            headers={"Accept": "application/vnd.clawdi.runtime-bundle.v3+json"},
        )
    app.dependency_overrides.clear()
    assert missing_accept.status_code == 406
    assert missing_accept.headers["cache-control"] == "no-store"
    assert missing_accept.headers["vary"] == "Accept, Origin"
    body = bundle.json()
    assert bundle.status_code == 200
    assert set(body) == {
        "schemaVersion",
        "sourceRevision",
        "manifest",
        "channelBindings",
        "secretValues",
    }
    assert body["schemaVersion"] == "clawdi.hosted-runtime.bundle.v2"
    assert set(body["channelBindings"][0]) == {
        "provider",
        "accountKey",
        "agentTokenSecretRef",
        "placeholderTokenSecretRef",
    }
    assert bundle.headers["content-type"] == RUNTIME_BUNDLE_V2_MEDIA_TYPE
    assert bundle.headers["cache-control"] == "no-store, no-transform"
    expected_vary = f"Accept, {RUNTIME_CAPABILITIES_HEADER}, Origin"
    assert bundle.headers["vary"] == expected_vary
    assert bundle.headers["etag"] == expected_runtime_bundle_v2_etag(body["sourceRevision"])
    assert bundle_not_modified.status_code == 304
    assert bundle_not_modified.headers["etag"] == bundle.headers["etag"]
    assert bundle_not_modified.headers["cache-control"] == "no-store, no-transform"
    assert bundle_not_modified.headers["vary"] == expected_vary
    assert unsupported.status_code == 406
    assert unsupported.headers["cache-control"] == "no-store"
    assert unsupported.headers["vary"] == "Accept, Origin"


@pytest.mark.asyncio
async def test_runtime_manifest_conditional_render_skips_secrets_and_bundle(
    admin_client,
    db_session,
    seed_user,
    monkeypatch: pytest.MonkeyPatch,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="conditional-render")
    render_calls: list[tuple[bool, str]] = []
    bundle_calls: list[str] = []
    original_render_source = runtime_routes.render_runtime_source
    original_render_bundle = runtime_routes.render_runtime_bundle

    def tracked_render_source(*args, **kwargs):
        source = original_render_source(*args, **kwargs)
        render_calls.append((kwargs["decrypt_secrets"], source.source_revision))
        return source

    def tracked_render_bundle(source):
        bundle_calls.append(source.source_revision)
        return original_render_bundle(source)

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest")
        assert initial.status_code == 200, initial.text
        monkeypatch.setattr(runtime_routes, "render_runtime_source", tracked_render_source)
        monkeypatch.setattr(runtime_routes, "render_runtime_bundle", tracked_render_bundle)

        source_selects = 0

        def count_source_selects(_connection, _cursor, statement, _params, _context, _many):
            nonlocal source_selects
            if statement.lstrip().upper().startswith("SELECT"):
                source_selects += 1

        event.listen(runtime_engine.sync_engine, "before_cursor_execute", count_source_selects)
        try:
            not_modified = await client.get(
                "/v1/runtime/manifest",
                headers={"If-None-Match": initial.headers["etag"]},
            )
        finally:
            event.remove(
                runtime_engine.sync_engine,
                "before_cursor_execute",
                count_source_selects,
            )
        assert not_modified.status_code == 304, not_modified.text
        assert source_selects == 1
        assert render_calls == []
        assert bundle_calls == []

        render_calls.clear()
        refreshed = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json() == initial.json()
    assert render_calls == [
        (False, initial.json()["sourceRevision"]),
        (True, initial.json()["sourceRevision"]),
    ]
    assert bundle_calls == [initial.json()["sourceRevision"]]


@pytest.mark.asyncio
async def test_runtime_state_write_persists_revision_before_next_manifest(
    admin_client,
    db_session,
    seed_user,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    environment_id = env.id
    capabilities = {
        RUNTIME_CAPABILITIES_HEADER: ", ".join(
            (
                RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
                RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
            )
        )
    }
    api_key = ApiKey(user_id=seed_user.id, environment_id=environment_id, label="revision-write")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest", headers=capabilities)
    app.dependency_overrides.clear()
    assert initial.status_code == 200, initial.text

    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    previous_revision = state.source_revision
    body = _runtime_state_body(
        str(environment_id),
        deployment_id=state.deployment_id,
        instance_id=state.instance_id,
        generation=state.generation + 1,
        runtimes=state.runtimes,
    )
    updated = await admin_client.put(
        f"/v1/admin/environments/{environment_id}/runtime-state",
        headers=_AUTH,
        json=body,
    )
    assert updated.status_code == 200, updated.text
    await db_session.refresh(state)
    assert state.source_revision is not None
    assert state.source_revision != previous_revision

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        delivered = await client.get(
            "/v1/runtime/manifest",
            headers={**capabilities, "If-None-Match": initial.headers["etag"]},
        )
    app.dependency_overrides.clear()
    assert delivered.status_code == 200, delivered.text
    assert delivered.json()["sourceRevision"] == state.source_revision


@pytest.mark.asyncio
async def test_source_refresh_warns_once_when_codex_tool_provider_is_archived(
    admin_client,
    db_session,
    seed_user,
    caplog: pytest.LogCaptureFixture,
):
    env, provider, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    environment_id = env.id
    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    assert state.source_revision is not None

    provider.archived_at = datetime.now(UTC)
    with caplog.at_level(logging.DEBUG, logger="app.services.runtime_source_revision"):
        for _ in range(2):
            revisions = await refresh_runtime_source_revisions(db_session, [environment_id])
            assert revisions == {environment_id: None}
            await db_session.commit()
            await db_session.refresh(state)
            assert state.source_revision is None

    message = (
        f"runtime source revision refresh failed environment_id={environment_id} "
        "reason=Hosted Codex tool provider is missing or archived"
    )
    assert [record.levelno for record in caplog.records if record.getMessage() == message] == [
        logging.WARNING,
        logging.DEBUG,
    ]


@pytest.mark.asyncio
async def test_concurrent_source_refresh_persists_complete_revision(
    admin_client,
    db_session,
    engine,
    seed_user,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    environment_id = env.id
    first = HostedRuntimeSecret(
        environment_id=environment_id,
        secret_ref="secret://runtime/concurrent-first",
        encrypted_value=b"first-v1",
        nonce=b"first-nonce",
    )
    second = HostedRuntimeSecret(
        environment_id=environment_id,
        secret_ref="secret://runtime/concurrent-second",
        encrypted_value=b"second-v1",
        nonce=b"second-nonce",
    )
    db_session.add_all([first, second])
    await db_session.flush()
    await refresh_runtime_source_revisions(db_session, [environment_id])
    await db_session.commit()

    sessionmaker = async_sessionmaker(engine, expire_on_commit=False)
    async with sessionmaker() as first_db, sessionmaker() as second_db:
        first_row = await first_db.get(HostedRuntimeSecret, first.id)
        second_row = await second_db.get(HostedRuntimeSecret, second.id)
        assert first_row is not None
        assert second_row is not None
        first_row.encrypted_value = b"first-v2"
        second_row.encrypted_value = b"second-v2"
        await first_db.flush()
        await first_db.execute(
            select(HostedRuntimeState.environment_id)
            .where(HostedRuntimeState.environment_id == environment_id)
            .with_for_update()
        )
        await second_db.flush()

        second_refresh = asyncio.create_task(
            refresh_runtime_source_revisions(second_db, [environment_id])
        )
        try:
            await asyncio.sleep(0.05)
            assert not second_refresh.done()
            await refresh_runtime_source_revisions(first_db, [environment_id])
            await first_db.commit()
            await second_refresh
            await second_db.commit()
        finally:
            if not second_refresh.done():
                second_refresh.cancel()
                await asyncio.gather(second_refresh, return_exceptions=True)

    async with sessionmaker() as verify_db:
        batch = await load_runtime_source_batch(
            verify_db,
            environment_ids=[environment_id],
            owner_user_id=seed_user.id,
        )
        rendered = render_runtime_source(
            batch,
            environment_id=environment_id,
            public_api_url=settings.public_api_url,
            vault_key_identity=vault_key_identity(settings.vault_encryption_key),
            decrypt_secrets=False,
        )
        state = await verify_db.get(HostedRuntimeState, environment_id)
        assert state is not None
        assert state.source_revision == rendered.source_revision


@pytest.mark.asyncio
async def test_runtime_manifest_repairs_stale_persisted_revision(
    admin_client,
    db_session,
    seed_user,
    caplog: pytest.LogCaptureFixture,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    environment_id = env.id
    state = await db_session.get(HostedRuntimeState, environment_id)
    assert state is not None
    state.source_revision = "f" * 64
    await db_session.commit()

    capabilities = {
        RUNTIME_CAPABILITIES_HEADER: ", ".join(
            (
                RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
                RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
            )
        )
    }
    caplog.set_level("WARNING", logger="app.services.runtime_source_revision")
    api_key = ApiKey(user_id=seed_user.id, environment_id=environment_id, label="revision-repair")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest", headers=capabilities)
    app.dependency_overrides.clear()
    assert response.status_code == 200, response.text

    db_session.expire_all()
    repaired = await db_session.get(HostedRuntimeState, environment_id)
    assert repaired is not None
    assert repaired.source_revision == response.json()["sourceRevision"]
    assert repaired.source_revision != "f" * 64
    assert "repaired stale runtime source revision" in caplog.text


@pytest.mark.asyncio
async def test_runtime_manifest_without_capability_header_serves_bootstrap_only_projection(
    admin_client,
    db_session,
    seed_user,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    ciphertext, nonce = encrypt("sk-identity-provider")
    provider = AiProvider(
        owner_user_id=seed_user.id,
        provider_id="identity-provider",
        configuration_mode="custom",
        type="custom_openai_compatible",
        base_url="https://identity-provider.test/v1",
        models=[{"id": "identity-model"}],
        api_mode="openai_responses",
        auth_type="api_key",
        auth_metadata={"source": "managed"},
        managed_by="user",
        runtime_env_name="IDENTITY_PROVIDER_API_KEY",
        identity_enabled=True,
    )
    db_session.add_all(
        [
            provider,
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=provider.provider_id,
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
            ),
        ]
    )
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    state.runtimes = _runtime_state(provider_ids=[provider.provider_id])
    state.apply_generation = 9
    await refresh_runtime_source_revisions(db_session, [env.id])
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="legacy-bootstrap")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        del client.headers[RUNTIME_CAPABILITIES_HEADER]
        legacy = await client.get("/v1/runtime/manifest")
        not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": legacy.headers["etag"]},
        )
        insufficient = await client.get(
            "/v1/runtime/manifest",
            headers={RUNTIME_CAPABILITIES_HEADER: ""},
        )
        capable = await client.get(
            "/v1/runtime/manifest",
            headers={
                RUNTIME_CAPABILITIES_HEADER: ", ".join(
                    (
                        "provider-identity-v1",
                        RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
                        RUNTIME_AGENT_PLUGIN_GITHUB_RELEASE_SOURCE_CAPABILITY,
                    )
                )
            },
        )
    app.dependency_overrides.clear()

    assert legacy.status_code == 200, legacy.text
    body = legacy.json()
    assert set(body) == {
        "schemaVersion",
        "sourceRevision",
        "applyGeneration",
        "manifest",
        "channelBindings",
        "secretValues",
    }
    assert body["schemaVersion"] == "clawdi.hosted-runtime.bundle.v2"
    assert body["applyGeneration"] == 9
    assert body["channelBindings"] == []
    assert body["secretValues"] == {}
    assert body["manifest"] == {
        "schemaVersion": "clawdi.hosted-runtime.manifest.v1",
        "environmentId": str(env.id),
        "clawdiCli": {
            "source": "npm:clawdi",
            "packageSpec": state.cli_package_spec,
            "registry": "https://registry.npmjs.org",
        },
    }
    assert legacy.headers["etag"] == f'"sha256:{body["sourceRevision"]}"'
    assert not_modified.status_code == 304
    assert not_modified.headers["etag"] == legacy.headers["etag"]
    assert insufficient.status_code == 409
    assert insufficient.json() == {"detail": "Provider identity requires an identity-capable CLI"}
    assert capable.status_code == 200, capable.text
    capable_body = capable.json()
    assert capable_body["manifest"]["providers"][provider.provider_id]["cloudIdentity"] == {
        "providerUuid": str(provider.id),
        "incarnationId": str(provider.incarnation_id),
    }
    assert capable_body["secretValues"]


@pytest.mark.asyncio
async def test_runtime_manifest_keeps_historical_reserved_plugin_inert(
    admin_client,
    db_session,
    seed_user,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    state.mcp = {
        "servers": {
            "clawdi": {"command": "clawdi", "args": ["mcp"]},
            "workspace-tools": {"command": "node", "args": ["workspace-tools.js"]},
        }
    }
    state.skills = {
        "entries": {
            "clawdi": {"enabled": True, "version": 1},
            "workspace-helper": {"enabled": True, "version": 1},
        }
    }
    installation_id = uuid4()
    catalog_revision = f"{uuid4().hex}{uuid4().hex[:8]}"
    db_session.add(
        PluginCatalogSnapshot(
            revision=catalog_revision,
            schema_version=2,
            entry_count=1,
            fetched_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    db_session.add(
        PluginCatalogEntry(
            snapshot_revision=catalog_revision,
            name="clawdi",
            version="1.0.0",
            agent_plugins_schema=("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"),
            source={
                "type": "github",
                "url": "https://github.com/Clawdi-AI/store",
                "path": "v2/plugins/clawdi",
                "commit": catalog_revision,
            },
            content_digest=(
                "sha256-tree-v1:6a9c13c187de7f8a2b9e59e3a9e1ef25b39e07ad6687f92d2d6dcaf2c12a27d3"
            ),
            public_metadata={},
            compatible_runtimes=["openclaw", "hermes"],
        )
    )
    await db_session.flush()
    db_session.add(
        AgentPluginInstallation(
            id=installation_id,
            environment_id=env.id,
            plugin_name="clawdi",
            catalog_revision=catalog_revision,
            version="1.0.0",
            agent_plugins_schema=("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"),
            source={
                "type": "github",
                "url": "https://github.com/Clawdi-AI/store",
                "path": "v2/plugins/clawdi",
                "commit": catalog_revision,
            },
            content_digest=(
                "sha256-tree-v1:6a9c13c187de7f8a2b9e59e3a9e1ef25b39e07ad6687f92d2d6dcaf2c12a27d3"
            ),
        )
    )
    await db_session.commit()
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bundle-capability")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        legacy_client = await client.get("/v1/runtime/manifest")
        capable_client = await client.get(
            "/v1/runtime/manifest",
            headers={RUNTIME_CAPABILITIES_HEADER: RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY},
        )
        capable_not_modified = await client.get(
            "/v1/runtime/manifest",
            headers={
                RUNTIME_CAPABILITIES_HEADER: RUNTIME_AGENT_PLUGINS_MANIFEST_CAPABILITY,
                "If-None-Match": legacy_client.headers["etag"],
            },
        )
    app.dependency_overrides.clear()

    assert legacy_client.status_code == 200, legacy_client.text
    assert capable_client.status_code == 200, capable_client.text
    for response in (legacy_client, capable_client):
        manifest = response.json()["manifest"]
        assert "agentPlugins" not in manifest
        assert "egressProfiles" not in manifest
        assert set(manifest["mcp"]["servers"]) == {
            "clawdi",
            "workspace-tools",
        }
        assert set(manifest["skills"]["entries"]) == {
            "clawdi",
            "workspace-helper",
        }
    assert legacy_client.headers["etag"] == capable_client.headers["etag"]
    assert legacy_client.json()["sourceRevision"] == capable_client.json()["sourceRevision"]
    assert capable_client.json()["manifest"]["clawdiCli"]["packageSpec"] == state.cli_package_spec
    assert capable_not_modified.status_code == 304
    assert capable_not_modified.headers["etag"] == capable_client.headers["etag"]
    assert capable_client.headers["vary"] == f"Accept, {RUNTIME_CAPABILITIES_HEADER}, Origin"


@pytest.mark.asyncio
async def test_runtime_bundle_emits_explicit_apply_generation_and_revalidates_apply_only_change(
    admin_client,
    db_session,
    seed_user,
):
    env, _, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    state.apply_generation = 1
    await db_session.commit()
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bundle-apply-generation")

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get("/v1/runtime/manifest")
        initial_body = initial.json()
        state.apply_generation = 3
        await sync_events.queue_runtime_manifest_changed(
            db_session,
            seed_user.id,
            env.id,
        )
        await db_session.commit()
        advanced = await client.get(
            "/v1/runtime/manifest",
            headers={"If-None-Match": initial.headers["etag"]},
        )
    app.dependency_overrides.clear()

    assert initial.status_code == 200, initial.text
    assert initial_body["applyGeneration"] == 1
    assert initial_body["manifest"]["generation"] == state.generation
    assert advanced.status_code == 200, advanced.text
    assert advanced.json()["applyGeneration"] == 3
    assert advanced.json()["manifest"]["generation"] == state.generation
    assert advanced.json()["sourceRevision"] != initial_body["sourceRevision"]
    assert advanced.headers["etag"] != initial.headers["etag"]


@pytest.mark.asyncio
async def test_archiving_linked_project_revalidates_manifest_without_project_skill(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"archive-project-runtime-{uuid4().hex[:8]}",
        machine_name="Archive Project runtime",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))
    project = Project(
        user_id=seed_user.id,
        name="Archived runtime Project",
        slug=f"archived-runtime-{uuid4().hex[:8]}",
        kind=PROJECT_KIND_WORKSPACE,
    )
    db_session.add(project)
    await db_session.flush()
    skill_key = "archive-project-skill"
    db_session.add_all(
        [
            Skill(
                user_id=seed_user.id,
                project_id=project.id,
                skill_key=skill_key,
                name=skill_key,
                description="Removed when its Project is archived",
                version=1,
                content_hash="a" * 64,
                authority=SKILL_AUTHORITY_CLOUD,
            ),
            AgentProjectBinding(
                agent_id=env.id,
                project_id=project.id,
                binding_type="context",
                priority=1,
                default_write_enabled=False,
                created_by_user_id=seed_user.id,
            ),
        ]
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, label="archive-project-runtime")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
        archived = await client.delete(f"/v1/projects/{project.id}")
        delivered = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
            headers={"If-None-Match": initial.headers["etag"]},
        )
    app.dependency_overrides.clear()

    assert initial.status_code == 200, initial.text
    assert skill_key in initial.json()["manifest"]["skills"]["entries"]
    assert archived.status_code == 200, archived.text
    assert delivered.status_code == 200, delivered.text
    assert delivered.headers["etag"] != initial.headers["etag"]
    assert "skills" not in delivered.json()["manifest"]


@pytest.mark.asyncio
async def test_owner_cleanup_revalidates_member_manifest_without_project_skill(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"owner-cleanup-runtime-{uuid4().hex[:8]}",
        machine_name="Owner cleanup runtime",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))
    now = datetime.now(UTC)
    nonce = uuid4().hex
    owner = User(
        clerk_id=f"runtime-deleted-owner-{nonce}",
        clerk_issuer="https://runtime-manifest.clerk.example.test",
        email=f"runtime-deleted-owner-{nonce}@test.dev",
        name="Runtime deleted owner",
    )
    db_session.add(owner)
    await db_session.flush()
    project = Project(
        user_id=owner.id,
        name="Deleted owner Project",
        slug=f"deleted-owner-runtime-{nonce[:8]}",
        kind=PROJECT_KIND_WORKSPACE,
    )
    db_session.add(project)
    await db_session.flush()
    skill_key = "deleted-owner-skill"
    lifecycle = PrincipalLifecycle(
        issuer=owner.clerk_issuer,
        subject=owner.clerk_id,
        user_id=owner.id,
        terminated_at=now,
        next_cleanup_attempt_at=now,
    )
    db_session.add_all(
        [
            lifecycle,
            ProjectMembership(
                project_id=project.id,
                member_user_id=seed_user.id,
                role="viewer",
                joined_via="invite",
                joined_at=now,
                resolved_owner_handle="runtime-deleted-owner",
            ),
            Skill(
                user_id=owner.id,
                project_id=project.id,
                skill_key=skill_key,
                name=skill_key,
                description="Removed when its owner is deleted",
                version=1,
                content_hash="b" * 64,
                authority=SKILL_AUTHORITY_CLOUD,
            ),
            AgentProjectBinding(
                agent_id=env.id,
                project_id=project.id,
                binding_type="context",
                priority=1,
                default_write_enabled=False,
                created_by_user_id=seed_user.id,
            ),
        ]
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, label="owner-cleanup-runtime")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
        await complete_principal_cleanup(db_session, lifecycle_id=lifecycle.id, now=now)
        await db_session.commit()
        delivered = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
            headers={"If-None-Match": initial.headers["etag"]},
        )
    app.dependency_overrides.clear()

    assert initial.status_code == 200, initial.text
    assert skill_key in initial.json()["manifest"]["skills"]["entries"]
    assert delivered.status_code == 200, delivered.text
    assert delivered.headers["etag"] != initial.headers["etag"]
    assert "skills" not in delivered.json()["manifest"]


@pytest.mark.asyncio
async def test_reactivating_agent_refreshes_changes_made_while_archived(
    admin_client,
    db_session,
    seed_user,
):
    env, provider, _, _, _ = await _create_bundle_runtime(admin_client, db_session, seed_user)
    api_key = ApiKey(user_id=seed_user.id, label="reactivation-runtime")

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
        await archive_agent_and_project(db_session, agent=env)
        await db_session.commit()
        provider.base_url = "https://reactivated-provider.test/v1"
        await sync_events.queue_provider_runtime_manifest_changed(
            db_session,
            seed_user.id,
            provider.provider_id,
        )
        await db_session.commit()
        await reactivate_agent_and_project(db_session, agent=env)
        await db_session.commit()
        delivered = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
            headers={"If-None-Match": initial.headers["etag"]},
        )
    app.dependency_overrides.clear()

    assert initial.status_code == 200, initial.text
    assert delivered.status_code == 200, delivered.text
    assert delivered.headers["etag"] != initial.headers["etag"]
    assert delivered.json()["manifest"]["providers"]["clawdi"]["baseUrl"] == (
        "https://reactivated-provider.test/v1"
    )


@pytest.mark.asyncio
async def test_runtime_bundle_revision_tracks_projected_and_secret_changes_only(
    admin_client, db_session, seed_user
):
    env, provider, payload, account, _ = await _create_bundle_runtime(
        admin_client, db_session, seed_user
    )
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bundle")
    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None

    async def fetch(client):
        response = await client.get(
            "/v1/runtime/manifest", headers={"Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE}
        )
        assert response.status_code == 200, response.text
        return response

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        initial = await fetch(client)
        provider.label = "Renamed provider"
        provider.capabilities = {"irrelevant": True}
        account.name = "Renamed channel"
        await db_session.commit()
        irrelevant = await fetch(client)
        state.mcp = {"servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}}
        state.skills = {"entries": {"clawdi": {"enabled": True, "version": 1}}}
        await db_session.commit()
        integrations_enabled = await fetch(client)
        provider.base_url = "https://rotated-provider.test/v1"
        await db_session.commit()
        projected = await fetch(client)
        payload.encrypted_payload, payload.nonce = encrypt("sk-rotated-bundle-provider")
        await db_session.commit()
        key_rotated = await fetch(client)
        second_account = ChannelAccount(
            user_id=seed_user.id,
            provider="discord",
            name="Bundle Discord",
            status="active",
            visibility="private",
            webhook_secret_hash="discord-hash",
        )
        db_session.add(second_account)
        await db_session.flush()
        token_ciphertext, token_nonce = encrypt("discord-agent-token")
        second_link = ChannelBotAgentLink(
            account_id=second_account.id,
            user_id=seed_user.id,
            agent_id=env.id,
            status="active",
            encrypted_agent_token=token_ciphertext,
            agent_token_nonce=token_nonce,
        )
        db_session.add(second_link)
        await db_session.commit()
        channel_added = await fetch(client)
        second_link.status = "archived"
        second_link.archived_at = datetime.now(UTC)
        await db_session.commit()
        channel_removed = await fetch(client)
    app.dependency_overrides.clear()

    def identity(response):
        return response.json()["sourceRevision"], response.headers["etag"]

    assert identity(irrelevant) == identity(initial)
    assert identity(integrations_enabled) != identity(irrelevant)
    assert integrations_enabled.json()["manifest"]["mcp"] == {
        "servers": {"clawdi": {"command": "clawdi", "args": ["mcp"]}}
    }
    assert integrations_enabled.json()["manifest"]["skills"] == {
        "entries": {"clawdi": {"enabled": True, "version": 1}}
    }
    assert identity(projected) != identity(integrations_enabled)
    assert identity(key_rotated) != identity(projected)
    assert identity(channel_added) != identity(key_rotated)
    assert identity(channel_removed) == identity(key_rotated)


@pytest.mark.asyncio
async def test_agent_link_lifecycle_advances_polled_source_but_chat_binding_does_not(
    admin_client,
    db_session,
    seed_user,
):
    env, _, _, account, link = await _create_bundle_runtime(
        admin_client,
        db_session,
        seed_user,
    )
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="link-reconcile")
    unrelated_environment_id = uuid4()
    target_queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=env.id,
    )
    unrelated_queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=unrelated_environment_id,
    )

    async def fetch(client: httpx.AsyncClient) -> httpx.Response:
        response = await client.get("/v1/runtime/manifest")
        assert response.status_code == 200, response.text
        return response

    try:
        async with await _runtime_client(db_session, seed_user, api_key) as runtime_client:
            initial = await fetch(runtime_client)

            binding = ChannelBinding(
                account_id=account.id,
                bot_agent_link_id=link.id,
                user_id=seed_user.id,
                external_chat_id="runtime-source-chat-a",
                external_chat_type="private",
                external_chat_name="Runtime source chat A",
                status=BINDING_STATUS_ACTIVE,
            )
            sibling_binding = ChannelBinding(
                account_id=account.id,
                bot_agent_link_id=link.id,
                user_id=seed_user.id,
                external_chat_id="runtime-source-chat-b",
                external_chat_type="private",
                external_chat_name="Runtime source chat B",
                status=BINDING_STATUS_ACTIVE,
            )
            db_session.add_all([binding, sibling_binding])
            await db_session.commit()
            paired = await fetch(runtime_client)
            assert target_queue.empty()

            unpaired = await runtime_client.delete(
                f"/v1/channels/{account.id}/bindings/{binding.id}"
            )
            assert unpaired.status_code == 200, unpaired.text
            assert unpaired.json()["unpaired"] is True
            binding_changed = await fetch(runtime_client)
            sibling_after_unpair = await db_session.get(ChannelBinding, sibling_binding.id)
            assert sibling_after_unpair is not None
            assert sibling_after_unpair.status == BINDING_STATUS_ACTIVE
            assert target_queue.empty()

            rotated = await runtime_client.post(
                f"/v1/channels/{account.id}/agent-links/{link.id}/token"
            )
            assert rotated.status_code == 200, rotated.text
            credential_changed = await fetch(runtime_client)
            assert target_queue.get_nowait() == {
                "type": "runtime_manifest_changed",
                "environment_id": str(env.id),
            }

            deleted = await runtime_client.delete(
                f"/v1/channels/{account.id}/agent-links/{link.id}"
            )
            assert deleted.status_code == 204, deleted.text
            link_removed = await fetch(runtime_client)
            assert target_queue.get_nowait() == {
                "type": "runtime_manifest_changed",
                "environment_id": str(env.id),
            }

            restored = await runtime_client.post(
                f"/v1/channels/{account.id}/agent-links",
                json={"agent_id": str(env.id)},
            )
            assert restored.status_code == 201, restored.text
            assert restored.json()["id"] != str(link.id)
            link_restored = await fetch(runtime_client)
            assert target_queue.get_nowait() == {
                "type": "runtime_manifest_changed",
                "environment_id": str(env.id),
            }

            ensured = await runtime_client.post(
                f"/v1/channels/{account.id}/agent-links",
                json={"agent_id": str(env.id)},
            )
            assert ensured.status_code == 201, ensured.text
            assert ensured.json()["id"] == restored.json()["id"]
            link_ensured = await fetch(runtime_client)
            assert target_queue.empty()
            assert unrelated_queue.empty()
    finally:
        app.dependency_overrides.clear()
        sync_events.unsubscribe(seed_user.id, target_queue)
        sync_events.unsubscribe(seed_user.id, unrelated_queue)

    def revision(response: httpx.Response) -> str:
        return response.json()["sourceRevision"]

    assert revision(paired) == revision(initial)
    assert revision(binding_changed) == revision(initial)
    assert revision(credential_changed) != revision(initial)
    assert revision(link_removed) != revision(credential_changed)
    assert link_removed.json()["channelBindings"] == []
    assert revision(link_restored) != revision(link_removed)
    assert revision(link_ensured) == revision(link_restored)
    assert len(link_restored.json()["channelBindings"]) == 1


@pytest.mark.asyncio
async def test_runtime_manifest_repairs_and_invalidates_an_existing_whatsapp_link(
    admin_client,
    db_session,
    seed_user,
    monkeypatch: pytest.MonkeyPatch,
):
    env, _, _, account, link = await _create_bundle_runtime(
        admin_client,
        db_session,
        seed_user,
    )
    account.provider = "whatsapp"
    account_lid = "900000000000001:1@lid"
    account.config = {
        "self_identity": {
            "id": "15551234567:1@s.whatsapp.net",
            "lid": account_lid,
        }
    }
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="whatsapp-repair")
    target_queue = sync_events.subscribe(
        seed_user.id,
        frozenset(),
        environment_id=env.id,
    )
    try:
        async with await _runtime_client(db_session, seed_user, api_key) as client:
            repaired = await client.get("/v1/runtime/manifest")
            assert repaired.status_code == 200, repaired.text
            binding = repaired.json()["channelBindings"][0]
            credential = await db_session.scalar(
                select(ChannelAgentCredential).where(
                    ChannelAgentCredential.bot_agent_link_id == link.id,
                    ChannelAgentCredential.revoked_at.is_(None),
                )
            )
            assert credential is not None
            auth_cert = await db_session.scalar(
                select(ChannelWhatsAppAuthCert).where(
                    ChannelWhatsAppAuthCert.account_id == account.id
                )
            )
            assert auth_cert is not None

            def decrypt_credential_only(ciphertext: bytes, nonce: bytes) -> str:
                if ciphertext in {
                    auth_cert.encrypted_root_private_key,
                    auth_cert.encrypted_intermediate_private_key,
                }:
                    raise AssertionError(
                        "runtime manifest must not decrypt WhatsApp auth-cert private keys"
                    )
                return decrypt(ciphertext, nonce)

            monkeypatch.setattr(
                "app.services.whatsapp_baileys.decrypt",
                decrypt_credential_only,
            )

            def load_credential_creds() -> dict:
                value = json.loads(
                    decrypt(credential.encrypted_credentials, credential.credential_nonce)
                )
                assert isinstance(value, dict)
                return value

            account_key = channel_runtime_account_key(account.id)
            capability_ref = (
                f"secret://channels/whatsapp/{account_key}/links/{link.id}/egress-capability"
            )
            assert binding == {
                "provider": "whatsapp",
                "accountId": str(account.id),
                "accountKey": account_key,
                "linkId": str(link.id),
                "agentTokenSecretRef": (
                    f"secret://channels/whatsapp/{account_key}/links/{link.id}/agent-token"
                ),
                "placeholderTokenSecretRef": capability_ref,
                "credential": {
                    "id": str(credential.id),
                    "credsSecretRef": (
                        f"secret://channels/whatsapp/{account_key}/credentials/"
                        f"{credential.id}/creds-json"
                    ),
                    "authCert": binding["credential"]["authCert"],
                },
            }
            assert repaired.json()["secretValues"][capability_ref] == (
                channel_runtime_placeholder_token("whatsapp", account_key, link_id=link.id)
            )

            legacy_creds = load_credential_creds()
            legacy_me = legacy_creds.get("me")
            assert isinstance(legacy_me, dict)
            legacy_me.pop("lid")
            credential.encrypted_credentials, credential.credential_nonce = encrypt(
                json.dumps(legacy_creds)
            )
            await db_session.commit()

            identity_repaired = await client.get("/v1/runtime/manifest")
            assert identity_repaired.status_code == 200, identity_repaired.text
            assert identity_repaired.json()["sourceRevision"] != repaired.json()["sourceRevision"]
            await db_session.refresh(credential)
            repaired_creds = load_credential_creds()
            repaired_me = repaired_creds.get("me")
            assert isinstance(repaired_me, dict)
            assert repaired_me["id"] == credential.synthetic_jid
            assert repaired_me["lid"] == account_lid
            healthy_material = (
                credential.encrypted_credentials,
                credential.credential_nonce,
                credential.updated_at,
            )

            async def reject_healthy_credential_ensure(*_args, **_kwargs):
                raise AssertionError("healthy WhatsApp credential must not enter repair")

            monkeypatch.setattr(
                "app.routes.runtime.ensure_runtime_whatsapp_credentials",
                reject_healthy_credential_ensure,
            )
            repeated = await client.get("/v1/runtime/manifest")
            assert repeated.status_code == 200, repeated.text
            assert repeated.json()["sourceRevision"] == identity_repaired.json()["sourceRevision"]
            await db_session.refresh(credential)
            assert (
                credential.encrypted_credentials,
                credential.credential_nonce,
                credential.updated_at,
            ) == healthy_material
            credential_count = await db_session.scalar(
                select(func.count())
                .select_from(ChannelAgentCredential)
                .where(
                    ChannelAgentCredential.bot_agent_link_id == link.id,
                    ChannelAgentCredential.revoked_at.is_(None),
                )
            )
            assert credential_count == 1

            rotated = await client.post(f"/v1/channels/{account.id}/agent-links/{link.id}/token")
            assert rotated.status_code == 200, rotated.text
            assert target_queue.get_nowait() == {
                "type": "runtime_manifest_changed",
                "environment_id": str(env.id),
            }
            token_rotated = await client.get("/v1/runtime/manifest")
            assert token_rotated.status_code == 200, token_rotated.text
            assert (
                token_rotated.json()["sourceRevision"] != identity_repaired.json()["sourceRevision"]
            )

            deleted = await client.delete(f"/v1/channels/{account.id}/agent-links/{link.id}")
            assert deleted.status_code == 204, deleted.text
            assert target_queue.get_nowait() == {
                "type": "runtime_manifest_changed",
                "environment_id": str(env.id),
            }
            removed = await client.get("/v1/runtime/manifest")
            assert removed.status_code == 200, removed.text
            assert removed.json()["channelBindings"] == []
    finally:
        app.dependency_overrides.clear()
        sync_events.unsubscribe(seed_user.id, target_queue)


@pytest.mark.asyncio
async def test_runtime_bundle_missing_token_fails_closed_and_query_count_is_constant(
    admin_client, db_session, seed_user
):
    env, _, _, _, link = await _create_bundle_runtime(admin_client, db_session, seed_user)
    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bundle")
    observed_engines = {db_session.bind.sync_engine, runtime_engine.sync_engine}
    select_count = 0

    def count_selects(_connection, _cursor, statement, _parameters, _context, _many):
        nonlocal select_count
        if statement.lstrip().upper().startswith("SELECT"):
            select_count += 1

    for observed_engine in observed_engines:
        event.listen(observed_engine, "before_cursor_execute", count_selects)
    try:
        async with await _runtime_client(db_session, seed_user, api_key) as client:
            select_count = 0
            healthy = await client.get(
                "/v1/runtime/manifest", headers={"Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE}
            )
            healthy_query_count = select_count
            link.encrypted_agent_token = None
            link.agent_token_nonce = None
            await db_session.commit()
            missing = await client.get(
                "/v1/runtime/manifest", headers={"Accept": RUNTIME_BUNDLE_V2_MEDIA_TYPE}
            )
            wrong_media_type = await client.get(
                "/v1/runtime/manifest", headers={"Accept": "application/json"}
            )
    finally:
        for observed_engine in observed_engines:
            event.remove(observed_engine, "before_cursor_execute", count_selects)
        app.dependency_overrides.clear()
    assert healthy.status_code == 200
    # One bounded Project Skill graph query joins all requested Agents; the
    # count remains constant as Agents and linked Projects grow.
    assert healthy_query_count == 6
    assert missing.status_code == 409
    assert missing.json() == {"detail": "Active runtime channel link has no token material"}
    assert wrong_media_type.status_code == 406


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtimes",
    [
        {},
        {
            **_runtime_state("openclaw"),
            **_runtime_state("hermes"),
        },
    ],
)
async def test_runtime_manifest_rejects_state_without_exactly_one_enabled_runtime(
    db_session,
    seed_user,
    runtimes,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"manifest-runtime-selection-{uuid4().hex[:8]}",
        machine_name="Manifest runtime selection invalid",
        agent_type="openclaw",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale=TEST_LOCALE,
            system=TEST_SYSTEM,
            runtimes=runtimes,
            live_sync=_live_sync(str(env.id)),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {
        "detail": "hosted runtime state must select exactly one enabled runtime"
    }


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_unknown_enabled_runtime_state(
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"manifest-unknown-runtime-{uuid4().hex[:8]}",
        machine_name="Manifest unknown runtime",
        agent_type="openclaw",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale=TEST_LOCALE,
            runtimes={
                "claude_code": next(iter(_runtime_state().values())),
            },
            system=TEST_SYSTEM,
            live_sync=_live_sync(str(env.id)),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
            egress_profiles=None,
            mcp=None,
            tools=TEST_CODEX_TOOLS,
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": "unsupported enabled runtime: claude_code"}


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_codex_selected_runtime_state(
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"manifest-codex-runtime-{uuid4().hex[:8]}",
        machine_name="Manifest codex runtime",
        agent_type="codex",
    )
    db_session.add(
        canonical_hosted_runtime_state(
            environment_id=env.id,
            deployment_id=f"dep_{uuid4().hex}",
            instance_id=f"hri_{uuid4().hex}",
            generation=7,
            cli_package_spec=TEST_CLI_PACKAGE_SPEC,
            locale=TEST_LOCALE,
            runtimes={"codex": next(iter(_runtime_state(provider_ids=["openai-codex"]).values()))},
            system=TEST_SYSTEM,
            live_sync=_live_sync(str(env.id), "codex"),
            recovery={"cacheManifest": True, "allowOfflineBoot": True},
        )
    )
    await db_session.commit()

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": "unsupported enabled runtime: codex"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "control_plane",
    [
        {"cloudApiUrl": "https://cloud-api.test"},
        {"manifestUrl": "https://cloud-api.test/v1/runtime/manifest"},
        {"apiUrl": "https://cloud-api.test"},
        {"unknown": "https://cloud-api.test"},
    ],
)
async def test_admin_runtime_state_rejects_hosted_control_plane_authority(
    admin_client,
    db_session,
    seed_user,
    control_plane,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"control-{uuid4().hex[:8]}",
        machine_name="Runtime control plane legacy field",
        agent_type="openclaw",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "control_plane": control_plane,
        "runtimes": _runtime_state(),
    }

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_runtime_manifest_requires_environment_bound_cli_key(db_session, seed_user):
    async with await _runtime_client(db_session, seed_user, None) as client:
        clerk_response = await client.get("/v1/runtime/manifest")
    assert clerk_response.status_code == 403


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_unbound_cli_key(db_session, seed_user):
    api_key = ApiKey(user_id=seed_user.id, label="unbound")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_unbound_scoped_key_even_with_environment_id(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-scoped-unbound-{uuid4().hex[:8]}",
        machine_name="Runtime Scoped Unbound",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, scopes=["runtime:read"], label="scoped-unbound")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
    app.dependency_overrides.clear()

    assert response.status_code == 403


@pytest.mark.asyncio
async def test_runtime_manifest_allows_environment_bound_scoped_key(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-scoped-bound-{uuid4().hex[:8]}",
        machine_name="Runtime Scoped Bound",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(
        user_id=seed_user.id,
        environment_id=env.id,
        scopes=["runtime:read"],
        label="scoped-bound",
    )
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text


@pytest.mark.asyncio
async def test_runtime_manifest_allows_unbound_cli_key_with_explicit_environment_id(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-unbound-{uuid4().hex[:8]}",
        machine_name="Runtime Unbound",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, label="unbound")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    assert response.json()["manifest"]["environmentId"] == str(env.id)


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_unbound_cli_key_for_other_user_environment(
    admin_client,
    db_session,
    seed_user,
):
    other_user = User(
        clerk_id=f"runtime_other_{uuid4().hex[:12]}",
        email=f"runtime-other-{uuid4().hex[:8]}@clawdi.local",
        name="Runtime Other User",
    )
    db_session.add(other_user)
    await db_session.flush()
    other_env = await create_env_with_project(
        db_session,
        user_id=other_user.id,
        machine_id=f"runtime-cross-user-{uuid4().hex[:8]}",
        machine_name="Runtime Cross User",
        agent_type="openclaw",
    )
    await _write_runtime_state(admin_client, str(other_env.id))

    api_key = ApiKey(user_id=seed_user.id, label="unbound")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(other_env.id)},
        )
    app.dependency_overrides.clear()

    assert response.status_code == 404, response.text
    assert response.json() == {"detail": "Agent environment not found"}


@pytest.mark.asyncio
async def test_runtime_manifest_rejects_bound_cli_key_environment_id_mismatch(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-bound-{uuid4().hex[:8]}",
        machine_name="Runtime Bound",
        agent_type="openclaw",
    )
    other_env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-other-{uuid4().hex[:8]}",
        machine_name="Runtime Other",
        agent_type="codex",
    )
    await _write_runtime_state(admin_client, str(env.id))
    await _write_runtime_state(admin_client, str(other_env.id))

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="bound")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(other_env.id)},
        )
    app.dependency_overrides.clear()

    assert response.status_code == 403


@pytest.mark.asyncio
async def test_runtime_manifest_projects_provider_secret_values_for_managed_account_key(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-{uuid4().hex[:8]}",
        machine_name="Runtime Provider",
        agent_type="openclaw",
    )
    ciphertext, nonce = encrypt("sk-test-provider")
    managed_models = [
        {
            "id": "gpt-5.5",
            "context_window": 272000,
            "max_tokens": 128000,
            "input_modalities": ["text", "image"],
            "supports_vision": True,
            "supports_tools": True,
            "supports_reasoning": True,
        }
    ]
    provider = AiProvider(
        owner_user_id=seed_user.id,
        provider_id=CANONICAL_CODEX_TOOL_PROVIDER_ID,
        type="custom_openai_compatible",
        base_url="https://sub2api.test/v1",
        models=managed_models,
        api_mode="openai_chat",
        auth_type="api_key",
        auth_metadata={"source": "managed"},
        managed_by="clawdi",
        runtime_env_name="CLAWDI_AI_API_KEY",
    )
    db_session.add(provider)
    db_session.add(
        AiProviderAuthPayload(
            owner_user_id=seed_user.id,
            provider_id=CANONICAL_CODEX_TOOL_PROVIDER_ID,
            auth_profile="default",
            kind="api_key",
            source="managed",
            encrypted_payload=ciphertext,
            nonce=nonce,
        )
    )
    await db_session.commit()
    await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, environment_id=None, managed=True, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
        )
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    issued_at = payload["manifest"]["issuedAt"]
    assert payload["manifest"]["providers"][CLAWDI_MANAGED_PROVIDER_ID] == {
        "kind": "openai-compatible",
        "type": "custom_openai_compatible",
        "baseUrl": "https://sub2api.test/v1",
        "apiMode": "openai_responses",
        "managed_by": "clawdi",
        "models": managed_models,
        "runtimeEnvName": "CLAWDI_AI_API_KEY",
        "apiKeySecretRef": "secret://tool.codex.apiKey",
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["provider_ids"] == [
        CLAWDI_MANAGED_PROVIDER_ID
    ]
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": CLAWDI_MANAGED_PROVIDER_ID,
        "model": "gpt-5.5",
    }
    assert payload["secretValues"] == {"secret://tool.codex.apiKey": "sk-test-provider"}
    etag = response.headers["etag"]

    provider.label = "Presentation-only label"
    await db_session.commit()

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        presentation_only = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
            headers={"If-None-Match": etag},
        )
    app.dependency_overrides.clear()

    assert presentation_only.status_code == 304, presentation_only.text
    assert presentation_only.headers["etag"] == etag

    ciphertext, nonce = encrypt("sk-rotated-provider")
    provider_payload = (
        await db_session.execute(
            AiProviderAuthPayload.__table__.select().where(
                AiProviderAuthPayload.owner_user_id == seed_user.id,
                AiProviderAuthPayload.provider_id == CANONICAL_CODEX_TOOL_PROVIDER_ID,
            )
        )
    ).first()
    assert provider_payload is not None
    await db_session.execute(
        AiProviderAuthPayload.__table__.update()
        .where(
            AiProviderAuthPayload.owner_user_id == seed_user.id,
            AiProviderAuthPayload.provider_id == CANONICAL_CODEX_TOOL_PROVIDER_ID,
        )
        .values(encrypted_payload=ciphertext, nonce=nonce)
    )
    await sync_events.queue_provider_runtime_manifest_changed(
        db_session,
        seed_user.id,
        CANONICAL_CODEX_TOOL_PROVIDER_ID,
    )
    await db_session.commit()

    async with await _runtime_client(db_session, seed_user, api_key) as client:
        rotated = await client.get(
            "/v1/runtime/manifest",
            params={"environment_id": str(env.id)},
            headers={"If-None-Match": etag},
        )
    app.dependency_overrides.clear()

    assert rotated.status_code == 200, rotated.text
    assert rotated.headers["etag"] != etag
    assert rotated.headers["etag"] == expected_runtime_bundle_v2_etag(
        rotated.json()["sourceRevision"]
    )
    assert rotated.json()["manifest"]["issuedAt"] == issued_at
    assert rotated.json()["secretValues"] == {"secret://tool.codex.apiKey": "sk-rotated-provider"}


@pytest.mark.asyncio
async def test_runtime_state_preserves_deployment_provider_and_resolves_its_catalog(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-alias-{uuid4().hex[:8]}",
        machine_name="Runtime managed provider alias",
        agent_type="openclaw",
    )
    internal_provider_id = "clawdi-v2-deployment-42"
    ciphertext, nonce = encrypt("sk-deployment-managed")
    models = [{"id": "gpt-5.5", "context_window": 272000}]
    db_session.add_all(
        [
            AiProvider(
                owner_user_id=seed_user.id,
                provider_id=internal_provider_id,
                type="custom_openai_compatible",
                base_url="https://sub2api.test/v1",
                models=models,
                api_mode="openai_chat",
                auth_type="api_key",
                auth_metadata={"source": "managed"},
                managed_by="clawdi",
                runtime_env_name="CLAWDI_AI_API_KEY",
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=internal_provider_id,
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=ciphertext,
                nonce=nonce,
            ),
        ]
    )
    await db_session.commit()
    internal_primary_model = {
        "provider_id": internal_provider_id,
        "model": "gpt-5.5",
    }
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=[internal_provider_id],
            primary_model=internal_primary_model,
        ),
        tools={
            "codex": {
                "enabled": True,
                "provider_id": internal_provider_id,
                "primary_model": internal_primary_model,
            }
        },
    )

    state = await db_session.get(HostedRuntimeState, env.id)
    assert state is not None
    agent_primary_model = {
        "provider_id": CLAWDI_MANAGED_PROVIDER_ID,
        "model": "gpt-5.5",
    }
    assert state.runtimes["openclaw"]["provider_ids"] == [internal_provider_id]
    assert state.runtimes["openclaw"]["primary_model"] == internal_primary_model
    assert state.tools["codex"]["provider_id"] == internal_provider_id
    assert state.tools["codex"]["primary_model"] == internal_primary_model

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    manifest = payload["manifest"]
    assert manifest["runtimes"]["openclaw"]["provider_ids"] == [CLAWDI_MANAGED_PROVIDER_ID]
    assert manifest["runtimes"]["openclaw"]["primary_model"] == agent_primary_model
    assert set(manifest["providers"]) == {CLAWDI_MANAGED_PROVIDER_ID}
    assert manifest["providers"][CLAWDI_MANAGED_PROVIDER_ID]["models"] == models
    assert manifest["terminalTooling"]["codex"]["provider_id"] == (CLAWDI_MANAGED_PROVIDER_ID)
    assert internal_provider_id not in json.dumps(manifest)
    assert payload["secretValues"] == {"secret://tool.codex.apiKey": "sk-deployment-managed"}


@pytest.mark.asyncio
@pytest.mark.parametrize("active_profile", ["default", "work_team"])
async def test_runtime_manifest_selects_managed_provider_secret_by_auth_profile(
    admin_client,
    db_session,
    seed_user,
    active_profile: str,
):
    provider_id = f"profile-{active_profile.replace('_', '-')}"
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-profile-{uuid4().hex[:8]}",
        machine_name="Runtime Provider Profile",
        agent_type="openclaw",
    )
    default_ciphertext, default_nonce = encrypt("sk-default-profile")
    work_ciphertext, work_nonce = encrypt("sk-work-profile")
    db_session.add_all(
        [
            AiProvider(
                owner_user_id=seed_user.id,
                provider_id=provider_id,
                type="custom_openai_compatible",
                base_url="https://profile-provider.test/v1",
                models=[{"id": "gpt-5.5"}],
                api_mode="openai_chat",
                auth_type="api_key",
                auth_metadata={"source": "managed", "profile": active_profile},
                managed_by="user",
                runtime_env_name="PROFILE_PROVIDER_API_KEY",
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=provider_id,
                auth_profile="default",
                kind="api_key",
                source="managed",
                encrypted_payload=default_ciphertext,
                nonce=default_nonce,
            ),
            AiProviderAuthPayload(
                owner_user_id=seed_user.id,
                provider_id=provider_id,
                auth_profile="work_team",
                kind="api_key",
                source="managed",
                encrypted_payload=work_ciphertext,
                nonce=work_nonce,
            ),
        ]
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(provider_ids=[provider_id]),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    expected_secret = "sk-default-profile" if active_profile == "default" else "sk-work-profile"
    assert response.json()["secretValues"] == {
        f"secret://provider.{provider_id}.apiKey": expected_secret,
        "secret://tool.codex.apiKey": "sk-codex-tool",
    }


@pytest.mark.asyncio
async def test_admin_managed_provider_models_project_exact_hosted_wire_contract(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-full-model-{uuid4().hex[:8]}",
        machine_name="Runtime Provider Full Model",
        agent_type="openclaw",
    )
    model = {
        "id": "gpt-5.5",
        "label": "GPT 5.5",
        "alias": "gpt-stable",
        "api_mode": "openai_responses",
        "input_modalities": ["text", "image", "video", "audio"],
        "supports_vision": True,
        "supports_tools": True,
        "supports_reasoning": False,
        "context_window": 272000,
        "max_tokens": 128000,
        "cost": {"input": 1, "output": 2, "cache_read": 0.1, "cache_write": 0.2},
        "capabilities": {
            "chat": True,
            "responses": True,
            "tools": True,
            "vision": True,
            "embeddings": False,
            "image_generation": False,
        },
    }
    upsert = await admin_client.put(
        f"/v1/admin/ai-providers/{CANONICAL_CODEX_TOOL_PROVIDER_ID}",
        headers=_AUTH,
        json={
            "owner": {"kind": "clerk", "ref": seed_user.clerk_id},
            "base_url": "https://sub2api.test/v1",
            "api_key": "sk-complete-provider",
            "models": [model],
        },
    )
    assert upsert.status_code == 200, upsert.text
    await _write_runtime_state(admin_client, str(env.id))

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    projected_model = response.json()["manifest"]["providers"][CLAWDI_MANAGED_PROVIDER_ID][
        "models"
    ][0]
    assert projected_model == model
    assert set(projected_model) == {
        "id",
        "label",
        "alias",
        "api_mode",
        "input_modalities",
        "supports_vision",
        "supports_tools",
        "supports_reasoning",
        "context_window",
        "max_tokens",
        "cost",
        "capabilities",
    }
    assert "models" not in response.json()["manifest"]["terminalTooling"]["codex"]["provider"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stored_models",
    [
        [
            {
                "id": "gpt-5.5",
                "context_window": 0,
                "capabilities": {"audio": True},
                "cost": {"input": 1, "output": 2, "currency": "USD"},
            }
        ],
        {},
    ],
    ids=["invalid-model-fields", "invalid-top-level-object"],
)
async def test_runtime_manifest_rejects_invalid_stored_provider_model_metadata(
    admin_client,
    db_session,
    seed_user,
    stored_models,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"provider-invalid-stored-model-{uuid4().hex[:8]}",
        machine_name="Runtime Provider Invalid Stored Model",
        agent_type="openclaw",
    )
    db_session.add(
        AiProvider(
            owner_user_id=seed_user.id,
            provider_id="invalid-runtime-provider",
            type="custom_openai_compatible",
            base_url="https://sub2api.test/v1",
            models=stored_models,
            api_mode="openai_chat",
            auth_type="none",
            managed_by="user",
            runtime_env_name="INVALID_RUNTIME_PROVIDER_API_KEY",
        )
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(provider_ids=["invalid-runtime-provider"]),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 409, response.text
    assert response.json() == {"detail": "Stored AI provider model metadata is invalid"}


@pytest.mark.asyncio
async def test_runtime_manifest_projects_legacy_managed_provider_as_responses(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"legacy-provider-{uuid4().hex[:8]}",
        machine_name="Runtime Legacy Provider",
        agent_type="openclaw",
    )
    ciphertext, nonce = encrypt("sk-test-legacy-provider")
    db_session.add(
        AiProvider(
            owner_user_id=seed_user.id,
            provider_id="clawdi-managed",
            type="custom_openai_compatible",
            base_url="https://sub2api.test/v1",
            models=[{"id": "openai-codex/gpt-5.5"}],
            api_mode="openai_responses",
            auth_type="api_key",
            auth_metadata={"source": "managed"},
            managed_by="clawdi",
            runtime_env_name="CLAWDI_AI_API_KEY",
        )
    )
    db_session.add(
        AiProviderAuthPayload(
            owner_user_id=seed_user.id,
            provider_id="clawdi-managed",
            auth_profile="default",
            kind="api_key",
            source="managed",
            encrypted_payload=ciphertext,
            nonce=nonce,
        )
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=["clawdi-managed"],
            primary_model={
                "provider_id": "clawdi-managed",
                "model": "openai-codex/gpt-5.5",
            },
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["manifest"]["providers"]["clawdi-managed"] == {
        "kind": "openai-compatible",
        "type": "custom_openai_compatible",
        "baseUrl": "https://sub2api.test/v1",
        "apiMode": "openai_responses",
        "managed_by": "clawdi",
        "models": [{"id": "openai-codex/gpt-5.5"}],
        "runtimeEnvName": "CLAWDI_AI_API_KEY",
        "apiKeySecretRef": "secret://provider.clawdi-managed.apiKey",
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": "clawdi-managed",
        "model": "openai-codex/gpt-5.5",
    }
    assert payload["secretValues"] == {
        "secret://provider.clawdi-managed.apiKey": "sk-test-legacy-provider",
        "secret://tool.codex.apiKey": "sk-codex-tool",
    }


@pytest.mark.asyncio
async def test_runtime_manifest_projects_primary_model_when_provider_models_is_null(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-model-{uuid4().hex[:8]}",
        machine_name="Runtime Model Provider",
        agent_type="openclaw",
    )
    ciphertext, nonce = encrypt("sk-user-provider")
    db_session.add(
        AiProvider(
            owner_user_id=seed_user.id,
            provider_id="custom-openai",
            type="custom_openai_compatible",
            base_url="https://provider.test/v1",
            api_mode="openai_responses",
            auth_type="api_key",
            auth_metadata={"source": "managed"},
            managed_by="user",
            models=None,
            runtime_env_name="CUSTOM_OPENAI_API_KEY",
        )
    )
    db_session.add(
        AiProviderAuthPayload(
            owner_user_id=seed_user.id,
            provider_id="custom-openai",
            auth_profile="default",
            kind="api_key",
            source="managed",
            encrypted_payload=ciphertext,
            nonce=nonce,
        )
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=["custom-openai"],
            primary_model={
                "provider_id": "custom-openai",
                "model": "gpt-5.5",
            },
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["manifest"]["providers"]["custom-openai"] == {
        "kind": "openai-compatible",
        "type": "custom_openai_compatible",
        "baseUrl": "https://provider.test/v1",
        "apiMode": "openai_responses",
        "models": [{"id": "gpt-5.5"}],
        "runtimeEnvName": "CUSTOM_OPENAI_API_KEY",
        "apiKeySecretRef": "secret://provider.custom-openai.apiKey",
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": "custom-openai",
        "model": "gpt-5.5",
    }


@pytest.mark.asyncio
async def test_runtime_manifest_projects_codex_agent_profile_auth(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"runtime-codex-oauth-{uuid4().hex[:8]}",
        machine_name="Runtime Codex OAuth Provider",
        agent_type="openclaw",
    )
    oauth_envelope = json.dumps(
        {
            "kind": "local_agent_profile",
            "tool": "codex",
            "profile": "default",
            "files": [
                {
                    "logicalName": "auth.json",
                    "relativePath": "auth.json",
                    "mode": "0600",
                    "content": json.dumps(
                        {
                            "auth_mode": "chatgpt",
                            "tokens": {
                                "access_token": "oauth-access",
                                "refresh_token": "oauth-refresh",
                            },
                        }
                    ),
                }
            ],
        }
    )
    ciphertext, nonce = encrypt(oauth_envelope)
    db_session.add(
        AiProvider(
            owner_user_id=seed_user.id,
            provider_id="openai-codex",
            type="openai",
            base_url="https://api.openai.com/v1",
            models=[{"id": "gpt-5.5"}],
            api_mode="openai_responses",
            auth_type="agent_profile",
            auth_metadata={"tool": "codex", "profile": "default"},
            managed_by="user",
            runtime_env_name=None,
        )
    )
    db_session.add(
        AiProviderAuthPayload(
            owner_user_id=seed_user.id,
            provider_id="openai-codex",
            auth_profile="default",
            kind="agent_profile",
            source="managed",
            encrypted_payload=ciphertext,
            nonce=nonce,
            credential_revision="oauth-revision-1",
            consumer_environment_id=env.id,
            consumer_runtime="openclaw",
        )
    )
    await db_session.commit()
    await _write_runtime_state(
        admin_client,
        str(env.id),
        runtimes=_runtime_state(
            provider_ids=["openai-codex"],
            primary_model={
                "provider_id": "openai-codex",
                "model": "gpt-5.5",
            },
        ),
    )

    api_key = ApiKey(user_id=seed_user.id, environment_id=env.id, label="hosted")
    async with await _runtime_client(db_session, seed_user, api_key) as client:
        response = await client.get("/v1/runtime/manifest")
    app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["manifest"]["providers"]["openai-codex"] == {
        "kind": "openai-compatible",
        "type": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "apiMode": "openai_responses",
        "models": [{"id": "gpt-5.5"}],
        "auth": {
            "type": "agent_profile",
            "tool": "codex",
            "profile": "default",
            "credentialSecretRef": "secret://provider.openai-codex.oauthProfile",
            "credentialRevision": "oauth-revision-1",
        },
    }
    assert payload["manifest"]["runtimes"]["openclaw"]["primary_model"] == {
        "provider_id": "openai-codex",
        "model": "gpt-5.5",
    }
    assert response.json()["secretValues"] == {
        "secret://provider.openai-codex.oauthProfile": oauth_envelope,
        "secret://tool.codex.apiKey": "sk-codex-tool",
    }


@pytest.mark.asyncio
async def test_admin_runtime_state_rejects_codex_hosted_runtime(
    admin_client,
    db_session,
    seed_user,
):
    env = await create_env_with_project(
        db_session,
        user_id=seed_user.id,
        machine_id=f"codex-hosted-{uuid4().hex[:8]}",
        machine_name="Codex hosted unsupported",
        agent_type="codex",
    )
    body = {
        "deployment_id": f"dep_{uuid4().hex}",
        "instance_id": f"hri_{uuid4().hex}",
        "generation": 7,
        "locale": TEST_LOCALE,
        "system": TEST_SYSTEM,
        "runtimes": {"codex": next(iter(_runtime_state(provider_ids=["clawdi-managed"]).values()))},
    }

    response = await admin_client.put(
        f"/v1/admin/environments/{env.id}/runtime-state",
        headers=_AUTH,
        json=body,
    )

    assert response.status_code == 422, response.text
    assert "unsupported runtime desired state" in response.text
