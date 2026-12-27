"""Purging the data retained for terminated principals, against real PostgreSQL."""

from __future__ import annotations

import asyncio
import io
import json
import logging
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import pytest_asyncio
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import HTTPException
from httpx import ASGITransport
from pydantic import SecretStr
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import settings
from app.core.database import get_control_session, get_session
from app.main import app
from app.models.ai_provider import AiProvider, AiProviderAuthPayload, AiProviderOAuthRevokeTombstone
from app.models.api_key import ApiKey
from app.models.audit import ControlPlaneAuditEvent
from app.models.base import Base
from app.models.channel import (
    ChannelAccount,
    ChannelAttachmentUpload,
    ChannelDelivery,
    ChannelMessage,
)
from app.models.memory import Memory
from app.models.principal_lifecycle import (
    ClerkPrincipalAuthority,
    ClerkPrincipalSuspension,
    ClerkWebhookEventReceipt,
    PrincipalLifecycle,
    PrincipalPurgeFile,
)
from app.models.project import PROJECT_KIND_PERSONAL, PROJECT_KIND_WORKSPACE, Project
from app.models.project_share_link import ProjectShareLink
from app.models.runtime_observation import V2RuntimeEnvironmentFence
from app.models.session import (
    Session,
    SessionEventChunk,
    SessionEventGeneration,
    SessionMessageSearch,
)
from app.models.session_share import SessionShare
from app.models.skill import Skill
from app.models.user import User, UserSetting
from app.models.vault import Vault, VaultCredentialProfile, VaultItem, VaultProjectAttachment
from app.services import principal_purge, principal_purge_worker
from app.services.file_store import LocalFileStore
from app.services.managed_ai_provider import (
    MANAGED_AI_PROVIDER_PROVENANCE_CAPABILITY,
    V2_DEPLOYMENT_MANAGED_AI_PROVIDER_PREFIX,
)
from app.services.principal_lifecycle import PRINCIPAL_DATA_RETENTION, complete_principal_cleanup
from app.services.principal_purge_worker import PrincipalPurgeWorker
from app.services.user_provisioning import lazy_create_user_with_personal_project
from scripts import report_principal_purge as report_script
from scripts.report_principal_purge import report
from scripts.schedule_principal_purge import schedule
from tests.conftest import create_env_with_project, create_test_hosted_runtime_state
from tests.migration_harness import load_migration
from tests.test_clerk_webhook import _payload, _signed_headers

_ISSUER = "https://principal-purge.clerk.example.test"
_SIGNING_SECRET = "whsec_dGVzdF9jbGVya19zaWduaW5nX3NlY3JldA=="
_ADMIN_KEY = "principal-purge-admin-test"
# Older than any other lifecycle, so a claim always picks this test's row first.
_LONG_AGO = datetime(2001, 1, 1, tzinfo=UTC)

# Tables a purge must leave alone, and why.
KEPT_TABLES = {
    "ai_provider_oauth_revoke_tombstones": "pending remote revokes; finished rows expire",
    "alembic_version": "schema",
    "app_settings": "global",
    "clerk_principal_authorities": "keeps the identity closed",
    "clerk_principal_suspensions": "keeps the identity closed",
    "clerk_webhook_event_receipts": "webhook replay evidence",
    "control_plane_audit_events": "audit history; user references become NULL",
    "platform_workload_assertion_replays": "not account data",
    "platform_workload_clients": "not account data",
    "platform_workload_signing_keys": "not account data",
    "plugin_catalog_entries": "global",
    "plugin_catalog_snapshots": "global",
    "plugin_catalog_sync_state": "global",
    "principal_lifecycles": "keeps the identity closed",
    "principal_purge_files": "objects still to delete",
    "session_snapshot_gc_candidates": "object keys drained by the snapshot sweep",
    "shared_rate_limit_buckets": "hashed and expiring",
    "v2_runtime_environment_fences": "permanent non-reuse fence, protected by a trigger",
    "v2_runtime_observation_consumer_cursors": "permanent replay evidence, protected by a trigger",
    "v2_runtime_observation_heads": "permanent replay evidence, protected by a trigger",
    "v2_runtime_observation_inbox": "permanent replay evidence, protected by a trigger",
}


@pytest.fixture(autouse=True)
def _purge_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "clerk_jwt_issuer", _ISSUER)
    monkeypatch.setattr(settings, "clerk_webhook_signing_secret", SecretStr(_SIGNING_SECRET))
    monkeypatch.setattr(settings, "admin_api_key", _ADMIN_KEY)
    monkeypatch.setattr(settings, "platform_legacy_admin_auth_enabled", True)


@pytest_asyncio.fixture
async def sessions(engine) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    """Independent worker sessions whose commits stay inside one rolled-back transaction."""
    async with engine.connect() as connection:
        transaction = await connection.begin()
        try:
            yield async_sessionmaker(
                bind=connection,
                expire_on_commit=False,
                join_transaction_mode="create_savepoint",
            )
        finally:
            await transaction.rollback()


@pytest_asyncio.fixture
async def http(sessions) -> AsyncIterator[httpx.AsyncClient]:
    async def _session() -> AsyncIterator[AsyncSession]:
        async with sessions() as db:
            yield db

    app.dependency_overrides[get_session] = _session
    app.dependency_overrides[get_control_session] = _session
    async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


@pytest.fixture
def store(tmp_path) -> LocalFileStore:
    return LocalFileStore(str(tmp_path))


@dataclass
class Account:
    user_id: uuid.UUID
    subject: str
    email: str
    environment_id: uuid.UUID
    deployment_id: str
    workspace_id: uuid.UUID
    files: dict[str, str]
    lifecycle_id: uuid.UUID | None = None


async def _seed_account(sessions, store: LocalFileStore, label: str) -> Account:
    """Create an account with rows in every kind of table a purge handles."""
    now = datetime.now(UTC)
    subject = f"user_{label}_{uuid.uuid4().hex}"
    email = f"{label}-{uuid.uuid4().hex}@example.test"
    async with sessions() as db:
        user = User(clerk_id=subject, clerk_issuer=_ISSUER, email=email, name=label)
        db.add(user)
        await db.flush()
        workspace = Project(user_id=user.id, name="Work", slug="work", kind=PROJECT_KIND_WORKSPACE)
        db.add_all(
            [
                workspace,
                Project(
                    user_id=user.id, name="Personal", slug="personal", kind=PROJECT_KIND_PERSONAL
                ),
            ]
        )
        await db.commit()
        env = await create_env_with_project(
            db,
            user_id=user.id,
            machine_id=uuid.uuid4().hex,
            machine_name=label,
            agent_type="openclaw",
        )
        state = await create_test_hosted_runtime_state(db, env, runtime_name="openclaw")
        files = {
            "avatar": f"agent-avatars/{uuid.uuid4().hex}.png",
            "skill": f"skills/{user.id}/{workspace.id}/notes/{'a' * 64}.tar.gz",
            "snapshot": f"session-snapshots/v1/{user.id}/{uuid.uuid4()}/{'b' * 64}.json",
            "legacy": f"sessions/{user.id}/{env.id}/snapshot-session.json",
            "chunk": f"session-events/v1/{user.id}/{uuid.uuid4()}/chunk.ndjson",
            "share": f"session-share-sources/{user.id}/{uuid.uuid4()}/{'c' * 64}.json",
            "attachment": f"channel-attachments/{user.id}/{uuid.uuid4()}",
        }
        env.avatar_asset_key = files["avatar"]
        snapshot = Session(
            user_id=user.id,
            environment_id=env.id,
            origin_environment_id=env.id,
            local_session_id="snapshot-session",
            started_at=now,
            file_key=files["snapshot"],
        )
        events = Session(
            user_id=user.id,
            environment_id=env.id,
            origin_environment_id=env.id,
            local_session_id="events-session",
            started_at=now,
            content_protocol="events-v1",
        )
        vault = Vault(user_id=user.id, slug="keys", name="Keys")
        provider = AiProvider(
            owner_user_id=user.id,
            provider_id="openai",
            type="openai",
            base_url="https://api.example.test/v1",
            auth_type="api_key",
        )
        account = ChannelAccount(
            user_id=user.id,
            provider="telegram",
            name="bot",
            webhook_secret_hash=uuid.uuid4().hex * 2,
        )
        db.add_all([snapshot, events, vault, provider, account])
        await db.flush()
        generation = SessionEventGeneration(
            id=uuid.uuid4(),
            session_id=events.id,
            append_id=uuid.uuid4(),
            status="committed",
            base_revision=0,
            base_count=0,
            base_head_hash="0" * 64,
            final_count=1,
            final_head_hash="1" * 64,
        )
        message = ChannelMessage(
            account_id=account.id, user_id=user.id, direction="inbound", external_chat_id="1"
        )
        db.add_all([generation, message])
        await db.flush()
        db.add_all(
            [
                SessionEventChunk(
                    session_id=events.id,
                    generation_id=generation.id,
                    start_seq=0,
                    end_seq=0,
                    event_count=1,
                    base_head_hash="0" * 64,
                    result_head_hash="1" * 64,
                    content_hash="2" * 64,
                    file_key=files["chunk"],
                ),
                SessionMessageSearch(
                    user_id=user.id,
                    session_id=snapshot.id,
                    content_revision="snapshot",
                    position=0,
                    role="user",
                    content="hello",
                ),
                SessionShare(
                    session_id=snapshot.id,
                    created_by=user.id,
                    scope="session",
                    end_position=0,
                    source_protocol="snapshot-v1",
                    source_revision="r1",
                    snapshot_file_key=files["share"],
                    public_metadata={},
                ),
                Skill(
                    user_id=user.id,
                    project_id=workspace.id,
                    skill_key="notes",
                    name="Notes",
                    content_hash="a" * 64,
                    file_key=files["skill"],
                    file_count=1,
                ),
                Memory(user_id=user.id, content="likes tea", source_environment_id=env.id),
                VaultItem(vault_id=vault.id, item_name="TOKEN", encrypted_value=b"x", nonce=b"y"),
                VaultProjectAttachment(vault_id=vault.id, project_id=workspace.id),
                VaultCredentialProfile(
                    user_id=user.id,
                    project_id=workspace.id,
                    tool="gh",
                    encrypted_payload=b"x",
                    nonce=b"y",
                ),
                UserSetting(user_id=user.id, settings={"memory_provider": "builtin"}),
                # Archived with a consumer: a RESTRICT key that cleanup does not clear.
                AiProviderAuthPayload(
                    owner_user_id=user.id,
                    provider_id="openai",
                    kind="api_key",
                    source="user",
                    encrypted_payload=b"x",
                    nonce=b"y",
                    consumer_environment_id=env.id,
                    consumer_runtime="openclaw",
                    archived_at=now,
                ),
                AiProviderOAuthRevokeTombstone(
                    owner_user_id=user.id,
                    provider_id="openai",
                    oauth_provider="codex",
                    token_type="refresh_token",
                    token_sha256="d" * 64,
                    encrypted_token=b"x",
                    token_nonce=b"y",
                    next_attempt_at=now + timedelta(days=30),
                ),
                ApiKey(
                    user_id=user.id,
                    key_hash=uuid.uuid4().hex * 2,
                    key_prefix="clawdi_x",
                    label="cli",
                    environment_id=env.id,
                ),
                ChannelDelivery(
                    account_id=account.id,
                    message_id=message.id,
                    user_id=user.id,
                    next_attempt_at=now,
                ),
                ChannelAttachmentUpload(
                    account_id=account.id,
                    user_id=user.id,
                    upload_path=uuid.uuid4().hex,
                    file_key=files["attachment"],
                    size_bytes=1,
                    expires_at=now,
                ),
                ProjectShareLink(
                    project_id=workspace.id,
                    token_hash=uuid.uuid4().hex * 2,
                    token_prefix="abcd",
                    created_by=user.id,
                    resolved_owner_handle=label,
                ),
                ControlPlaneAuditEvent(
                    actor_type="user",
                    actor_user_id=user.id,
                    target_user_id=user.id,
                    source="test",
                    action="test.seed",
                    resource_type="user",
                    resource_id=str(user.id),
                    environment_id=env.id,
                    details={},
                ),
            ]
        )
        await db.commit()
        result = Account(user.id, subject, email, env.id, state.deployment_id, workspace.id, files)
    for key in result.files.values():
        await store.put(key, b"data")
    return result


async def _terminate(sessions, account: Account, *, terminated_at: datetime = _LONG_AGO) -> None:
    async with sessions() as db:
        lifecycle = PrincipalLifecycle(
            issuer=_ISSUER,
            subject=account.subject,
            user_id=account.user_id,
            terminated_at=terminated_at,
            next_cleanup_attempt_at=terminated_at,
        )
        db.add(lifecycle)
        await db.flush()
        await complete_principal_cleanup(db, lifecycle_id=lifecycle.id)
        await db.commit()
        account.lifecycle_id = lifecycle.id


async def _lifecycle(sessions, account: Account) -> PrincipalLifecycle:
    async with sessions() as db:
        lifecycle = await db.get(PrincipalLifecycle, account.lifecycle_id)
        assert lifecycle is not None
        return lifecycle


async def _owned_counts(sessions, account: Account) -> dict[str, int]:
    async with sessions() as db:
        result = await principal_purge.report_principal_purge(db, user_id=account.user_id)
    return {name: count for name, count in result.rows.items() if count}


async def _stored(store: LocalFileStore, account: Account) -> set[str]:
    return {name for name, key in account.files.items() if await store.exists(key)}


async def _assert_purged(sessions, store: LocalFileStore, account: Account) -> None:
    lifecycle = await _lifecycle(sessions, account)
    assert lifecycle.purge_completed_at is not None
    assert lifecycle.purge_data_deleted_at is not None
    assert lifecycle.user_id is None and lifecycle.purge_claim_id is None
    async with sessions() as db:
        assert await db.get(User, account.user_id) is None
        for table, column in principal_purge.OWNER_COLUMNS.items():
            owned = Base.metadata.tables[table]
            count = await db.scalar(
                sa.select(sa.func.count())
                .select_from(owned)
                .where(owned.c[column] == account.user_id)
            )
            assert count == 0, table
        assert not await db.scalar(
            sa.select(sa.func.count())
            .select_from(PrincipalPurgeFile)
            .where(PrincipalPurgeFile.lifecycle_id == account.lifecycle_id)
        )
    assert await _stored(store, account) == set()


async def test_ownership_map_matches_the_migrated_schema(engine) -> None:
    """A new table, foreign key, or object key column must be classified here."""
    async with engine.connect() as connection:
        tables = set(
            await connection.scalars(
                sa.text("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
            )
        )
        foreign_keys = (
            await connection.execute(
                sa.text(
                    "SELECT con.conrelid::regclass::text AS child, "
                    "con.confrelid::regclass::text AS parent, con.confdeltype::text AS action, "
                    "string_agg(att.attname, ',' ORDER BY att.attname) AS columns "
                    "FROM pg_constraint con JOIN pg_attribute att "
                    "ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey) "
                    "WHERE con.contype = 'f' GROUP BY con.oid"
                )
            )
        ).all()
        file_columns = {
            (row.table_name, row.column_name)
            for row in await connection.execute(
                sa.text(
                    "SELECT table_name, column_name FROM information_schema.columns "
                    "WHERE table_schema = 'public' "
                    "AND column_name ~ '(^|_)(file|asset|object|blob|storage)_key$'"
                )
            )
        }
    owned = set(principal_purge.owned_tables())
    assert not owned & set(KEPT_TABLES)
    assert owned | set(KEPT_TABLES) == tables

    def cascade_from(roots: set[str]) -> set[str]:
        reached = set(roots)
        while True:
            found = {fk.child for fk in foreign_keys if fk.action == "c" and fk.parent in reached}
            if found <= reached:
                return reached
            reached |= found

    # Nothing kept is lost to a cascade, and nothing owned is left behind.
    assert cascade_from({"users"}) <= owned
    assert cascade_from({"users", *(name for name, _ in principal_purge.PURGE_BATCHES)}) == owned

    actions = {"c": "CASCADE", "n": "SET NULL", "r": "RESTRICT"}
    declared = {
        (table, ",".join(sorted(constraint.column_keys)), constraint.ondelete)
        for table in owned
        for constraint in Base.metadata.tables[table].foreign_key_constraints
    }
    assert declared == {
        (fk.child, fk.columns, actions[fk.action]) for fk in foreign_keys if fk.child in owned
    }
    assert file_columns == {
        *principal_purge.FILE_KEY_COLUMNS.items(),
        ("principal_purge_files", "file_key"),
        ("session_snapshot_gc_candidates", "file_key"),
    }


async def test_purge_deletes_one_account_and_keeps_everything_else(sessions, store, caplog) -> None:
    gone = await _seed_account(sessions, store, "gone")
    other = await _seed_account(sessions, store, "other")
    async with sessions() as db:
        # The other account's skill row points at the deleted account's object.
        copied = Skill(
            user_id=other.user_id,
            project_id=other.workspace_id,
            skill_key="copied",
            name="Copied",
            content_hash="a" * 64,
            file_key=gone.files["skill"],
            file_count=1,
        )
        db.add(copied)
        await db.commit()
    before = await _owned_counts(sessions, other)
    await _terminate(sessions, gone)
    lifecycle = await _lifecycle(sessions, gone)
    assert lifecycle.purge_due_at == lifecycle.terminated_at + PRINCIPAL_DATA_RETENTION

    caplog.set_level(logging.INFO)
    assert await PrincipalPurgeWorker(sessions, file_store=store).run_once() == gone.lifecycle_id

    # The shared object survives because the other row still needs it.
    assert await _stored(store, gone) == {"skill"}
    await store.delete(gone.files.pop("skill"))
    await _assert_purged(sessions, store, gone)
    assert await _owned_counts(sessions, other) == before
    assert await _stored(store, other) == set(other.files)
    async with sessions() as db:
        assert (await db.get(Skill, copied.id)) is not None
        fence = await db.get(V2RuntimeEnvironmentFence, gone.environment_id)
        assert fence is not None and fence.state == "retired" and fence.owner_id == gone.user_id
        tombstone = await db.scalar(
            sa.select(AiProviderOAuthRevokeTombstone).where(
                AiProviderOAuthRevokeTombstone.owner_user_id == gone.user_id
            )
        )
        assert tombstone is not None and tombstone.status == "pending"
        audit = await db.scalar(
            sa.select(ControlPlaneAuditEvent).where(
                ControlPlaneAuditEvent.resource_id == str(gone.user_id)
            )
        )
        assert audit is not None
        assert audit.actor_user_id is None and audit.target_user_id is None
    purge_logs = [r.getMessage() for r in caplog.records if "principal purge" in r.getMessage()]
    assert purge_logs and str(gone.lifecycle_id) in purge_logs[0]
    for secret in (gone.email, gone.subject, str(gone.user_id)):
        assert secret not in "\n".join(purge_logs)
    # Finished work is not claimed again.
    async with sessions() as db:
        assert (await db.get(PrincipalLifecycle, gone.lifecycle_id)).purge_attempts == 1
    await PrincipalPurgeWorker(sessions, file_store=store).run_once()
    assert (await _lifecycle(sessions, gone)).purge_attempts == 1


class _Crash(BaseException):
    """Stands in for the process dying: nothing may catch it or clean up."""


async def _expire_claim(sessions, account: Account) -> None:
    async with sessions() as db:
        await db.execute(
            sa.update(PrincipalLifecycle)
            .where(PrincipalLifecycle.id == account.lifecycle_id)
            .values(purge_claimed_at=_LONG_AGO)
        )
        await db.commit()


async def _assert_no_lost_files(sessions, store, account: Account) -> None:
    """Every object still stored is referenced by a row or recorded for deletion."""
    async with sessions() as db:
        known = set(
            await db.scalars(
                sa.select(PrincipalPurgeFile.file_key).where(
                    PrincipalPurgeFile.lifecycle_id == account.lifecycle_id
                )
            )
        ) | set(await db.scalars(principal_purge._owned_file_keys(account.user_id)))
    for key in account.files.values():
        assert not await store.exists(key) or key in known, key


async def test_crash_at_every_step_resumes_without_losing_files(
    sessions, store, monkeypatch
) -> None:
    calls = 0
    crash_at = 0

    def instrument(function):
        async def wrapper(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == crash_at:
                raise _Crash
            result = await function(*args, **kwargs)
            calls += 1
            if calls == crash_at:
                # The step ran, but its transaction never committed.
                raise _Crash
            return result

        return wrapper

    for name in (
        "claim_principal_purge",
        "begin_principal_purge",
        "purge_table_batch",
        "delete_purged_account",
        "next_purge_files",
        "forget_purge_files",
        "complete_principal_purge",
    ):
        monkeypatch.setattr(
            principal_purge_worker, name, instrument(getattr(principal_purge_worker, name))
        )
    monkeypatch.setattr(store, "delete", instrument(store.delete))

    crashes = 0
    while True:
        account = await _seed_account(sessions, store, "crash")
        await _terminate(sessions, account)
        calls, crash_at = 0, crashes + 1
        worker = PrincipalPurgeWorker(sessions, file_store=store)
        try:
            await worker.run_once()
        except _Crash:
            crashes += 1
        else:
            break
        await _assert_no_lost_files(sessions, store, account)
        crash_at = 0
        if (await _lifecycle(sessions, account)).purge_claim_id:
            await _expire_claim(sessions, account)
        assert await worker.run_once() == account.lifecycle_id
        await _assert_purged(sessions, store, account)
    await _assert_purged(sessions, store, account)
    # Two injection points for each table batch alone; guards against a no-op loop.
    assert crashes > 2 * len(principal_purge.PURGE_BATCHES)


async def test_existing_rows_without_a_due_time_are_never_purged(sessions, store) -> None:
    account = await _seed_account(sessions, store, "existing")
    await _terminate(sessions, account)
    async with sessions() as db:
        # The state of every lifecycle that finished cleanup before this shipped.
        await db.execute(
            sa.update(PrincipalLifecycle)
            .where(PrincipalLifecycle.id == account.lifecycle_id)
            .values(purge_due_at=None)
        )
        await db.commit()
    before = await _owned_counts(sessions, account)
    async with sessions() as db:
        far_future = datetime(2199, 1, 1, tzinfo=UTC)
        claim = await principal_purge.claim_principal_purge(db, now=far_future)
        assert claim is None or claim.lifecycle_id != account.lifecycle_id
        await db.rollback()
        with pytest.raises(principal_purge.PrincipalPurgeClaimLostError):
            await principal_purge.begin_principal_purge(
                db, principal_purge.ClaimedPrincipalPurge(account.lifecycle_id, "x")
            )
        await db.rollback()
        # Replaying cleanup, as a webhook retry does, must not schedule it either.
        await complete_principal_cleanup(db, lifecycle_id=account.lifecycle_id)
        await db.commit()
    assert (await _lifecycle(sessions, account)).purge_due_at is None
    assert await _owned_counts(sessions, account) == before
    assert await _stored(store, account) == set(account.files)


async def _unscheduled(sessions, store: LocalFileStore, label: str) -> Account:
    account = await _seed_account(sessions, store, label)
    await _terminate(sessions, account)
    await _update_lifecycle(sessions, account, purge_due_at=None)
    return account


async def _update_lifecycle(sessions, account: Account, **values: object) -> None:
    async with sessions() as db:
        await db.execute(
            sa.update(PrincipalLifecycle)
            .where(PrincipalLifecycle.id == account.lifecycle_id)
            .values(**values)
        )
        await db.commit()


async def _schedule(
    sessions, *lifecycle_ids: uuid.UUID | None, execute: bool
) -> tuple[bool, list[tuple[str, str | None]]]:
    output = io.StringIO()
    accepted = await schedule(sessions, lifecycle_ids, execute=execute, output=output)
    lines = [json.loads(line) for line in output.getvalue().splitlines()]
    assert [line["lifecycle_id"] for line in lines] == [str(item) for item in lifecycle_ids]
    assert all(line.keys() == {"lifecycle_id", "status", "purge_due_at"} for line in lines)
    return accepted, [(line["status"], line["purge_due_at"]) for line in lines]


async def test_only_listed_lifecycles_are_scheduled_and_then_purged(sessions, store) -> None:
    listed = await _unscheduled(sessions, store, "listed")
    unlisted = await _unscheduled(sessions, store, "unlisted")
    due_at = _LONG_AGO + PRINCIPAL_DATA_RETENTION

    assert await _schedule(sessions, listed.lifecycle_id, execute=False) == (
        True,
        [("eligible", due_at.isoformat())],
    )
    assert (await _lifecycle(sessions, listed)).purge_due_at is None

    assert await _schedule(sessions, listed.lifecycle_id, execute=True) == (
        True,
        [("scheduled", due_at.isoformat())],
    )
    scheduled = await _lifecycle(sessions, listed)
    assert scheduled.purge_due_at == due_at
    assert (await _lifecycle(sessions, unlisted)).purge_due_at is None

    assert await _schedule(sessions, listed.lifecycle_id, execute=True) == (
        True,
        [("already_scheduled", due_at.isoformat())],
    )
    assert (await _lifecycle(sessions, listed)).updated_at == scheduled.updated_at

    before = await _owned_counts(sessions, unlisted)
    worker = PrincipalPurgeWorker(sessions, file_store=store)
    assert await worker.run_once() == listed.lifecycle_id
    await worker.run_once()
    await _assert_purged(sessions, store, listed)
    assert await _owned_counts(sessions, unlisted) == before
    assert await _stored(store, unlisted) == set(unlisted.files)
    assert await _schedule(sessions, listed.lifecycle_id, execute=True) == (
        True,
        [("purged", due_at.isoformat())],
    )


@pytest.mark.parametrize(
    "reason",
    ["not_found", "cleanup_pending", "held", "identity_mismatch", "no_account_rows"],
)
async def test_one_unpurgeable_lifecycle_blocks_the_whole_list(sessions, store, reason) -> None:
    good = await _unscheduled(sessions, store, "good")
    bad = await _unscheduled(sessions, store, "bad")
    if reason == "not_found":
        bad.lifecycle_id = uuid.uuid4()
    elif reason == "cleanup_pending":
        await _update_lifecycle(
            sessions, bad, cleanup_completed_at=None, next_cleanup_attempt_at=_LONG_AGO
        )
    elif reason == "no_account_rows":
        await _update_lifecycle(sessions, bad, user_id=None)
    else:
        async with sessions() as db:
            if reason == "held":
                db.add(
                    ClerkPrincipalSuspension(
                        issuer=_ISSUER,
                        subject=bad.subject,
                        user_id=bad.user_id,
                        suspended_at=_LONG_AGO,
                        reason="review",
                    )
                )
            else:
                await db.execute(
                    sa.update(User)
                    .where(User.id == bad.user_id)
                    .values(clerk_id=f"user_new_{uuid.uuid4().hex}")
                )
            await db.commit()

    due_at = (_LONG_AGO + PRINCIPAL_DATA_RETENTION).isoformat()
    assert await _schedule(sessions, good.lifecycle_id, bad.lifecycle_id, execute=True) == (
        False,
        [("eligible", due_at), (reason, None)],
    )
    assert (await _lifecycle(sessions, good)).purge_due_at is None
    if reason != "not_found":
        assert (await _lifecycle(sessions, bad)).purge_due_at is None


async def test_purge_waits_for_its_due_time(sessions, store) -> None:
    account = await _seed_account(sessions, store, "waiting")
    terminated_at = datetime.now(UTC) - PRINCIPAL_DATA_RETENTION + timedelta(hours=1)
    await _terminate(sessions, account, terminated_at=terminated_at)
    await PrincipalPurgeWorker(sessions, file_store=store).run_once()
    assert (await _lifecycle(sessions, account)).purge_attempts == 0
    assert await _stored(store, account) == set(account.files)


@pytest.mark.parametrize("hold", ["suspended", "banned"])
async def test_suspended_and_banned_users_are_not_purged(sessions, store, hold) -> None:
    active = await _seed_account(sessions, store, "active")
    account = await _seed_account(sessions, store, hold)
    await _terminate(sessions, account)
    async with sessions() as db:
        # Both a merely held user and one that was also deleted while held.
        for subject, user_id in (
            (active.subject, active.user_id),
            (account.subject, account.user_id),
        ):
            if hold == "suspended":
                db.add(
                    ClerkPrincipalSuspension(
                        issuer=_ISSUER,
                        subject=subject,
                        user_id=user_id,
                        suspended_at=_LONG_AGO,
                        reason="review",
                    )
                )
            else:
                db.add(
                    ClerkPrincipalAuthority(
                        issuer=_ISSUER,
                        subject=subject,
                        banned=True,
                        authority_updated_at=_LONG_AGO,
                        message_id="msg-ban",
                        payload_sha256="a" * 64,
                    )
                )
        await db.commit()
    worker = PrincipalPurgeWorker(sessions, file_store=store)
    await worker.run_once()
    assert (await _lifecycle(sessions, account)).purge_attempts == 0
    for untouched in (active, account):
        assert await _stored(store, untouched) == set(untouched.files)

    async with sessions() as db:
        await db.execute(sa.delete(ClerkPrincipalSuspension))
        await db.execute(sa.update(ClerkPrincipalAuthority).values(banned=False))
        await db.commit()
    assert await worker.run_once() == account.lifecycle_id
    await _assert_purged(sessions, store, account)
    assert await _stored(store, active) == set(active.files)


@pytest.mark.parametrize("conflict", ["skill", "vault_attachment"])
async def test_rows_of_another_account_in_an_owned_project_block_the_purge(
    sessions, store, conflict, caplog
) -> None:
    account = await _seed_account(sessions, store, "owner")
    other = await _seed_account(sessions, store, "guest")
    async with sessions() as db:
        if conflict == "skill":
            db.add(
                Skill(
                    user_id=other.user_id,
                    project_id=account.workspace_id,
                    skill_key="guest",
                    name="Guest",
                    content_hash="e" * 64,
                )
            )
        else:
            vault_id = await db.scalar(sa.select(Vault.id).where(Vault.user_id == other.user_id))
            db.add(VaultProjectAttachment(vault_id=vault_id, project_id=account.workspace_id))
        await db.commit()
    await _terminate(sessions, account)
    before = await _owned_counts(sessions, account), await _owned_counts(sessions, other)

    assert await PrincipalPurgeWorker(sessions, file_store=store).run_once() == account.lifecycle_id

    assert (
        await _owned_counts(sessions, account),
        await _owned_counts(sessions, other),
    ) == before
    assert await _stored(store, account) == set(account.files)
    lifecycle = await _lifecycle(sessions, account)
    assert lifecycle.purge_claim_id is None
    assert lifecycle.next_purge_attempt_at > datetime.now(UTC)
    assert "holds rows of another account" in caplog.text


async def test_account_rebound_to_a_new_identity_is_not_purged(sessions, store) -> None:
    account = await _seed_account(sessions, store, "rebound")
    await _terminate(sessions, account)
    async with sessions() as db:
        await db.execute(
            sa.update(User)
            .where(User.id == account.user_id)
            .values(clerk_id=f"user_new_{uuid.uuid4().hex}")
        )
        await db.commit()
    before = await _owned_counts(sessions, account)
    await PrincipalPurgeWorker(sessions, file_store=store).run_once()
    assert await _owned_counts(sessions, account) == before
    assert await _stored(store, account) == set(account.files)


async def test_object_store_failure_keeps_keys_and_retries_with_backoff(
    sessions, store, monkeypatch
) -> None:
    account = await _seed_account(sessions, store, "storage")
    await _terminate(sessions, account)
    delete = store.delete
    broken = account.files["chunk"]

    async def flaky(key: str) -> None:
        if key == broken:
            raise RuntimeError("unavailable")
        await delete(key)

    monkeypatch.setattr(store, "delete", flaky)
    worker = PrincipalPurgeWorker(sessions, file_store=store)
    await worker.run_once()
    # One bad object does not hold back the others, and its key is not lost.
    assert await _stored(store, account) == {"chunk"}
    lifecycle = await _lifecycle(sessions, account)
    assert lifecycle.purge_data_deleted_at is not None and lifecycle.purge_completed_at is None
    assert lifecycle.next_purge_attempt_at > datetime.now(UTC)
    async with sessions() as db:
        assert list(
            await db.scalars(
                sa.select(PrincipalPurgeFile.file_key).where(
                    PrincipalPurgeFile.lifecycle_id == account.lifecycle_id
                )
            )
        ) == [broken]
        await db.execute(
            sa.update(PrincipalLifecycle)
            .where(PrincipalLifecycle.id == account.lifecycle_id)
            .values(next_purge_attempt_at=_LONG_AGO)
        )
        await db.commit()
    monkeypatch.setattr(store, "delete", delete)
    assert await worker.run_once() == account.lifecycle_id
    await _assert_purged(sessions, store, account)


async def test_shutdown_releases_the_claim_for_immediate_resume(sessions, store) -> None:
    account = await _seed_account(sessions, store, "stop")
    await _terminate(sessions, account)
    worker = PrincipalPurgeWorker(sessions, file_store=store)
    stop = asyncio.Event()
    stop.set()
    assert await worker.run_once(stop) == account.lifecycle_id
    assert (await _lifecycle(sessions, account)).purge_claim_id is None
    assert await _stored(store, account) == set(account.files)
    assert await worker.run_once() == account.lifecycle_id
    await _assert_purged(sessions, store, account)


async def test_webhook_replays_and_returning_user_after_purge(sessions, store, http) -> None:
    account = await _seed_account(sessions, store, "returning")

    async def deliver(message_id: str, payload: bytes) -> None:
        response = await http.post(
            "/v1/webhooks/clerk",
            content=payload,
            headers=_signed_headers(payload, message_id=message_id),
        )
        assert response.status_code == 200, response.text

    message_id = f"msg_{uuid.uuid4().hex}"
    deleted = _payload(account.subject, timestamp_ms=int(_LONG_AGO.timestamp() * 1000))
    await deliver(message_id, deleted)
    async with sessions() as db:
        account.lifecycle_id = await db.scalar(
            sa.select(PrincipalLifecycle.id).where(PrincipalLifecycle.subject == account.subject)
        )
    assert (await _lifecycle(sessions, account)).purge_due_at == (
        _LONG_AGO + PRINCIPAL_DATA_RETENTION
    )
    await PrincipalPurgeWorker(sessions, file_store=store).run_once()
    await _assert_purged(sessions, store, account)
    purged = await _lifecycle(sessions, account)

    await deliver(message_id, deleted)
    await deliver(f"msg_{uuid.uuid4().hex}", deleted)
    await deliver(f"msg_{uuid.uuid4().hex}", _payload(account.subject, event_type="user.updated"))
    after = await _lifecycle(sessions, account)
    assert after.purge_completed_at == purged.purge_completed_at
    async with sessions() as db:
        assert (
            await db.scalar(
                sa.select(sa.func.count())
                .select_from(ClerkWebhookEventReceipt)
                .where(ClerkWebhookEventReceipt.lifecycle_id == account.lifecycle_id)
            )
            == 2
        )
        # The old identity stays closed.
        with pytest.raises(HTTPException) as closed:
            await lazy_create_user_with_personal_project(
                db, clerk_id=account.subject, email=account.email, name=None, race_loser_status=500
            )
        assert closed.value.status_code == 403
        await db.rollback()
        # The same email under a new identity is a fresh account.
        fresh = await lazy_create_user_with_personal_project(
            db,
            clerk_id=f"user_{uuid.uuid4().hex}",
            clerk_issuer=_ISSUER,
            email=account.email,
            name=None,
            race_loser_status=500,
        )
        await db.commit()
        assert fresh.id != account.user_id
    await PrincipalPurgeWorker(sessions, file_store=store).run_once()
    async with sessions() as db:
        assert await db.get(User, fresh.id) is not None
        assert await db.scalar(sa.select(Project.id).where(Project.user_id == fresh.id))


async def test_hosted_cleanup_calls_after_purge(sessions, store, http) -> None:
    account = await _seed_account(sessions, store, "hosted")
    other = await _seed_account(sessions, store, "neighbour")
    auth = {"X-Admin-Key": _ADMIN_KEY}
    owner = {"kind": "clerk", "ref": account.subject}
    provider_id = f"{V2_DEPLOYMENT_MANAGED_AI_PROVIDER_PREFIX}71"
    marker = "b" * 64
    created = await http.put(
        f"/v1/admin/ai-providers/{provider_id}",
        headers=auth,
        json={
            "owner": owner,
            "base_url": "https://ai-gateway.example.test/v1",
            "api_key": "sk-purge-test",
            "capabilities": {MANAGED_AI_PROVIDER_PROVENANCE_CAPABILITY: marker},
        },
    )
    assert created.status_code == 200, created.text

    async def cleanup_provider(provider_uuid: str) -> httpx.Response:
        return await http.post(
            f"/v1/admin/ai-providers/{provider_id}/cleanup",
            headers=auth,
            json={
                "owner": owner,
                "expected_provider_uuid": provider_uuid,
                "provisioning_discovery_key": marker,
            },
        )

    async def retire(key: str) -> httpx.Response:
        return await http.post(
            f"/v2/runtime/environments/{account.environment_id}/retire",
            headers=auth | {"Idempotency-Key": key},
            json={
                "expectedDeploymentBinding": account.deployment_id,
                "retirementId": "hosted-retirement",
            },
        )

    await _terminate(sessions, account)
    provider_before = await cleanup_provider(created.json()["id"])
    retire_before = await retire("retire-1")
    assert provider_before.status_code == retire_before.status_code == 200, retire_before.text

    assert await PrincipalPurgeWorker(sessions, file_store=store).run_once() == account.lifecycle_id
    await _assert_purged(sessions, store, account)

    provider_after = await cleanup_provider(created.json()["id"])
    assert provider_after.status_code == 200, provider_after.text
    changed = {"archived_at"}
    assert {k: v for k, v in provider_after.json().items() if k not in changed} == {
        k: v for k, v in provider_before.json().items() if k not in changed
    }
    async with sessions() as db:
        foreign_provider = await db.scalar(
            sa.select(AiProvider.id).where(AiProvider.owner_user_id == other.user_id)
        )
    assert (await cleanup_provider(str(foreign_provider))).status_code == 409

    for key in ("retire-1", "retire-2", "retire-2"):
        replay = await retire(key)
        assert replay.status_code == 200, replay.text
        assert replay.json() == retire_before.json()
    for method, path in (
        ("DELETE", f"/v1/admin/agents/{account.environment_id}"),
        ("DELETE", f"/v1/admin/agents/{account.environment_id}/runtime-state"),
    ):
        assert (await http.request(method, path, headers=auth)).status_code == 404
    mutation = await http.request(
        "DELETE",
        f"/v1/platform/agents/{account.environment_id}",
        headers=auth | {"Idempotency-Key": "delete-1"},
        json={"owner": owner},
    )
    assert mutation.status_code == 403, mutation.text


@pytest.mark.committed_db
async def test_dry_run_reports_unscheduled_accounts_without_deleting(engine) -> None:
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    subject = f"user_report_{uuid.uuid4().hex}"
    async with sessions() as db:
        user = User(clerk_id=subject, clerk_issuer=_ISSUER)
        other = User(clerk_id=f"{subject}_other", clerk_issuer=_ISSUER)
        db.add_all([user, other])
        await db.flush()
        projects = [
            Project(user_id=owner.id, name="Work", slug="work", kind=PROJECT_KIND_WORKSPACE)
            for owner in (user, other)
        ]
        db.add_all(projects)
        await db.flush()
        shared_key = f"skills/{user.id}/shared.tar.gz"
        for owner, project, key in (
            (user, projects[0], shared_key),
            (user, projects[0], f"skills/{user.id}/own.tar.gz"),
            (other, projects[1], shared_key),
        ):
            db.add(
                Skill(
                    user_id=owner.id,
                    project_id=project.id,
                    skill_key=uuid.uuid4().hex,
                    name="s",
                    content_hash="a" * 64,
                    file_key=key,
                )
            )
        lifecycle = PrincipalLifecycle(
            issuer=_ISSUER,
            subject=subject,
            user_id=user.id,
            terminated_at=_LONG_AGO,
            cleanup_completed_at=_LONG_AGO,
        )
        started_at = datetime.now(UTC)
        own_session, other_session = (
            Session(user_id=owner.id, local_session_id="s", started_at=started_at)
            for owner in (user, other)
        )
        db.add_all([lifecycle, own_session, other_session])
        await db.flush()
        shared_source = f"session-share-sources/{user.id}/shared.json"
        own_source = f"session-share-sources/{user.id}/own.json"
        # Two rows of the account itself holding one key are not a reference.
        for session, creator, key in (
            (own_session, user, shared_source),
            (own_session, user, own_source),
            (own_session, user, own_source),
            (other_session, other, shared_source),
        ):
            db.add(
                SessionShare(
                    session_id=session.id,
                    created_by=creator.id,
                    scope="session",
                    end_position=0,
                    source_protocol="snapshot-v1",
                    source_revision="r1",
                    snapshot_file_key=key,
                    public_metadata={},
                )
            )
        await db.commit()
    try:
        for lifecycle_ids in ([lifecycle.id], None):
            output = io.StringIO()
            assert await report(sessions, lifecycle_ids, output=output)
            lines = map(json.loads, output.getvalue().splitlines())
            line = next(row for row in lines if row["lifecycle_id"] == str(lifecycle.id))
            assert line["status"] == "not_scheduled" and line["purge_due_at"] is None
            assert line["rows"] == {
                "projects": 1,
                "session_shares": 3,
                "sessions": 1,
                "skills": 2,
                "users": 1,
            }
            assert line["rows_of_other_accounts"] == {}
            # Two skills, two share sources, and the session's legacy key.
            assert (line["files_total"], line["files_still_referenced"]) == (5, 2)
            assert subject not in output.getvalue() and str(user.id) not in output.getvalue()
        output = io.StringIO()
        assert not await report(sessions, [uuid.uuid4()], output=output)
        async with sessions() as db:
            unchanged = await db.get(PrincipalLifecycle, lifecycle.id)
            assert unchanged.user_id == user.id and unchanged.purge_attempts == 0
            assert (
                await db.scalar(
                    sa.select(sa.func.count())
                    .select_from(Skill)
                    .where(Skill.user_id.in_([user.id, other.id]))
                )
                == 3
            )
    finally:
        async with sessions() as db:
            await db.execute(sa.delete(Skill).where(Skill.user_id.in_([user.id, other.id])))
            await db.execute(sa.delete(Session).where(Session.user_id.in_([user.id, other.id])))
            await db.execute(sa.delete(User).where(User.id.in_([user.id, other.id])))
            await db.execute(
                sa.delete(PrincipalLifecycle).where(PrincipalLifecycle.id == lifecycle.id)
            )
            await db.commit()


@pytest.mark.committed_db
async def test_dry_run_continues_after_an_account_times_out(engine, monkeypatch) -> None:
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    slow, fast = (User(clerk_id=f"user_{uuid.uuid4().hex}", clerk_issuer=_ISSUER) for _ in "ab")
    async with sessions() as db:
        db.add_all([slow, fast])
        await db.flush()
        lifecycles = [
            PrincipalLifecycle(
                issuer=_ISSUER,
                subject=user.clerk_id,
                user_id=user.id,
                terminated_at=_LONG_AGO,
                cleanup_completed_at=_LONG_AGO,
            )
            for user in (slow, fast)
        ]
        db.add_all(lifecycles)
        await db.commit()
        ids = [lifecycle.id for lifecycle in lifecycles]

    async def count(db: AsyncSession, *, user_id: uuid.UUID):
        if user_id == slow.id:
            await db.execute(sa.text("SELECT pg_sleep(60)"))
        return await principal_purge.report_principal_purge(db, user_id=user_id)

    monkeypatch.setattr(report_script, "report_principal_purge", count)
    try:
        output = io.StringIO()
        assert not await report(sessions, ids, output=output, statement_timeout="2s")
        timed_out, reported = map(json.loads, output.getvalue().splitlines())
        assert timed_out == {"lifecycle_id": str(ids[0]), "status": "timed_out"}
        assert reported["lifecycle_id"] == str(ids[1])
        assert reported["status"] == "not_scheduled" and reported["rows"] == {"users": 1}
    finally:
        async with sessions() as db:
            await db.execute(sa.delete(User).where(User.id.in_([slow.id, fast.id])))
            await db.execute(sa.delete(PrincipalLifecycle).where(PrincipalLifecycle.id.in_(ids)))
            await db.commit()


@pytest.mark.committed_db
async def test_workers_do_not_share_a_claim(engine) -> None:
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    lifecycle = PrincipalLifecycle(
        issuer=_ISSUER,
        subject=f"user_claim_{uuid.uuid4().hex}",
        terminated_at=_LONG_AGO,
        cleanup_completed_at=_LONG_AGO,
        purge_due_at=_LONG_AGO,
    )
    async with sessions() as db:
        db.add(lifecycle)
        await db.commit()
    try:
        async with sessions() as first, sessions() as second:
            claim = await principal_purge.claim_principal_purge(first)
            assert claim is not None and claim.lifecycle_id == lifecycle.id
            while_locked = await principal_purge.claim_principal_purge(second)
            assert while_locked is None or while_locked.lifecycle_id != lifecycle.id
            await second.rollback()
            await first.commit()

            later = datetime.now(UTC) + principal_purge.PRINCIPAL_PURGE_CLAIM_LEASE
            takeover = await principal_purge.claim_principal_purge(second, now=later)
            assert takeover is not None and takeover.lifecycle_id == lifecycle.id
            await second.commit()
            with pytest.raises(principal_purge.PrincipalPurgeClaimLostError):
                await principal_purge.begin_principal_purge(first, claim)
            await first.rollback()
            assert not await principal_purge.release_principal_purge(first, claim, failed=True)
    finally:
        async with sessions() as db:
            await db.execute(
                sa.delete(PrincipalLifecycle).where(PrincipalLifecycle.id == lifecycle.id)
            )
            await db.commit()


async def test_migration_keeps_existing_rows_unscheduled_and_pending_files(engine) -> None:
    migration = load_migration("a3d7e1f5b9c2_principal_data_purge.py", "principal_purge_migration")
    schema = f"principal_purge_{uuid.uuid4().hex}"
    lifecycle_id = uuid.uuid4()

    def run(connection):
        original_op = migration.op
        connection.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        connection.execute(sa.text(f'SET LOCAL search_path TO "{schema}"'))
        try:
            connection.execute(
                sa.text(
                    "CREATE TABLE principal_lifecycles "
                    "(id uuid PRIMARY KEY, cleanup_completed_at timestamptz)"
                )
            )
            insert = sa.text("INSERT INTO principal_lifecycles VALUES (:id, now())")
            connection.execute(insert, {"id": lifecycle_id})
            migration.op = Operations(MigrationContext.configure(connection))
            migration.upgrade()
            # An older process keeps inserting without the new columns.
            connection.execute(
                sa.text(
                    "INSERT INTO principal_lifecycles (id, cleanup_completed_at) "
                    "VALUES (:id, now())"
                ),
                {"id": uuid.uuid4()},
            )
            rows = connection.execute(
                sa.text("SELECT purge_due_at, purge_attempts FROM principal_lifecycles")
            ).all()
            assert rows == [(None, 0), (None, 0)]
            connection.execute(
                sa.text("INSERT INTO principal_purge_files VALUES (:id, 'pending')"),
                {"id": lifecycle_id},
            )
            with pytest.raises(RuntimeError, match="must finish"):
                migration.downgrade()
            connection.execute(sa.text("DELETE FROM principal_purge_files"))
            migration.downgrade()
            columns = {
                column["name"]
                for column in sa.inspect(connection).get_columns("principal_lifecycles")
            }
            assert columns == {"id", "cleanup_completed_at"}
        finally:
            migration.op = original_op
            connection.execute(sa.text("SET LOCAL search_path TO public"))
            connection.execute(sa.text(f'DROP SCHEMA "{schema}" CASCADE'))

    async with engine.begin() as connection:
        await connection.run_sync(run)
