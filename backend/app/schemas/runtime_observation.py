from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StrictInt,
    field_validator,
    model_validator,
)

from app.schemas.platform import PlatformOwner
from app.schemas.runtime_observed import (
    HostedRuntimeObservedAppliedV2,
    HostedRuntimeObservedBootV1,
    HostedRuntimeObservedCliV1,
    HostedRuntimeObservedProviderPayload,
    HostedRuntimeObservedSupervisorV1,
    HostedRuntimeObservedSystemdV1,
    RuntimeObservedStatus,
)

RUNTIME_OBSERVATION_WRITE_SCOPE = "runtime-observations:write"
RuntimeObservationIngestOutcome = Literal[
    "accepted_head_created",
    "accepted_head_advanced",
    "accepted_non_advance_sequence",
    "accepted_non_advance_captured_at",
    "duplicate_replay",
]


class RuntimeObservationRequestModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class HostedRuntimeObservedComponentV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    component: Literal["files", "hermes-ui", "openclaw-ui"]
    status: Literal["ok", "unknown"]
    config_revision: str = Field(alias="configRevision", pattern=r"^[0-9a-f]{64}$")
    access_revision: str = Field(alias="accessRevision", pattern=r"^[0-9a-f]{64}$")
    invocation_id: str = Field(alias="invocationId", pattern=r"^[0-9a-f]{32}$")


class HostedRuntimeObservedComponentsV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedComponentV1] = Field(max_length=3)

    @model_validator(mode="after")
    def validate_unique_components(self) -> HostedRuntimeObservedComponentsV1:
        names = [entry.component for entry in self.entries]
        if len(set(names)) != len(names):
            raise ValueError("component proofs must have unique names")
        return self


AgentPluginObservedStatus = Literal["installed", "failed", "unknown"]
AgentPluginObservationErrorCode = Literal[
    "reconcile_failed",
    "receipt_missing",
    "receipt_unreadable",
    "receipt_mismatch",
]


class HostedRuntimeObservedAgentPluginV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    installation_id: str = Field(alias="installationId", min_length=1, max_length=200)
    name: str = Field(
        min_length=1,
        max_length=64,
        pattern=r"^[a-z0-9][a-z0-9.-]{0,63}$",
    )
    version: str = Field(
        min_length=1,
        max_length=256,
        pattern=(
            r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
            r"(?:-(?:0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
            r"(?:\.(?:0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?"
            r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
        ),
    )
    content_digest: str = Field(
        alias="contentDigest",
        pattern=r"^sha256-tree-v1:[0-9a-f]{64}$",
    )
    source_revision: str = Field(alias="sourceRevision", pattern=r"^[0-9a-f]{64}$")
    generation: int = Field(ge=1, le=9_007_199_254_740_991)
    status: AgentPluginObservedStatus
    error_code: AgentPluginObservationErrorCode | None = Field(
        alias="errorCode",
        default=None,
    )

    @field_validator("installation_id")
    @classmethod
    def validate_installation_id(cls, value: str) -> str:
        try:
            parsed = UUID(value)
        except ValueError as exc:
            raise ValueError("installationId must be a canonical UUID") from exc
        if str(parsed) != value:
            raise ValueError("installationId must be a canonical UUID")
        return value

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if "--" in value or ".." in value or value[-1] in {".", "-"}:
            raise ValueError("name must be a canonical Agent Plugin name")
        return value

    @model_validator(mode="after")
    def validate_status_error(self) -> HostedRuntimeObservedAgentPluginV1:
        if self.status == "installed" and self.error_code is not None:
            raise ValueError("installed Agent Plugin observation cannot include errorCode")
        if self.status == "failed" and self.error_code != "reconcile_failed":
            raise ValueError("failed Agent Plugin observation requires reconcile_failed")
        if self.status == "unknown" and self.error_code not in {
            "receipt_missing",
            "receipt_unreadable",
            "receipt_mismatch",
        }:
            raise ValueError("unknown Agent Plugin observation requires a receipt error code")
        return self


class HostedRuntimeObservedAgentPluginsV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    installations: list[HostedRuntimeObservedAgentPluginV1] = Field(max_length=128)

    @field_validator("installations")
    @classmethod
    def validate_installations(
        cls,
        value: list[HostedRuntimeObservedAgentPluginV1],
    ) -> list[HostedRuntimeObservedAgentPluginV1]:
        names = [installation.name for installation in value]
        installation_ids = [installation.installation_id for installation in value]
        if len(names) != len(set(names)) or len(installation_ids) != len(set(installation_ids)):
            raise ValueError("Agent Plugin observations must have unique identities")
        if names != sorted(names, key=lambda name: name.encode("utf-8")):
            raise ValueError("Agent Plugin observations must be sorted by name")
        return value

    def validate_applied_identity(self, applied: HostedRuntimeObservedAppliedV2) -> None:
        for installation in self.installations:
            if installation.status == "failed":
                # Resource projection failures can still commit the manifest's
                # apply identity, so only failures from an older generation are stale.
                if installation.generation < applied.generation:
                    raise ValueError("failed Agent Plugin observation is stale")
                continue
            if (
                installation.generation != applied.generation
                or installation.source_revision != applied.source_revision
            ):
                raise ValueError("Agent Plugin observation must match applied identity")


SkillObservationErrorCode = Literal[
    "reconcile_failed",
    "guard_blocked",
    "guard_confirmation_required",
    "evidence_missing",
    "evidence_mismatch",
]


class HostedRuntimeObservedSkillV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    skill_key: str = Field(
        alias="skillKey", min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9._-]{0,63}$"
    )
    runtime: Literal["hermes", "openclaw"]
    source_identity: str = Field(alias="sourceIdentity", pattern=r"^[0-9a-f]{64}$")
    digest: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    source_revision: str = Field(alias="sourceRevision", pattern=r"^[0-9a-f]{64}$")
    generation: int = Field(ge=1, le=9_007_199_254_740_991)
    desired_state: Literal["present", "absent"] = Field(alias="desiredState")
    status: Literal["installed", "removed", "failed", "unknown"]
    error_code: SkillObservationErrorCode | None = Field(alias="errorCode", default=None)

    @model_validator(mode="after")
    def validate_status(self) -> HostedRuntimeObservedSkillV1:
        if self.status in {"installed", "removed"} and self.error_code is not None:
            raise ValueError("successful Skill observation cannot include errorCode")
        if self.status == "installed" and (self.desired_state != "present" or self.digest is None):
            raise ValueError("installed Skill observation requires present intent and digest")
        if self.status == "removed" and self.desired_state != "absent":
            raise ValueError("removed Skill observation requires absent intent")
        if self.status == "failed" and self.error_code not in {
            "reconcile_failed",
            "guard_blocked",
            "guard_confirmation_required",
        }:
            raise ValueError("failed Skill observation requires a reconciliation or guard error")
        if self.status == "unknown" and self.error_code not in {
            "evidence_missing",
            "evidence_mismatch",
        }:
            raise ValueError("unknown Skill observation requires an evidence error")
        return self


class HostedRuntimeObservedSkillsV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedSkillV1] = Field(max_length=2048)
    truncated: bool = False

    @field_validator("entries")
    @classmethod
    def validate_entries(
        cls, entries: list[HostedRuntimeObservedSkillV1]
    ) -> list[HostedRuntimeObservedSkillV1]:
        keys = [(item.runtime, item.skill_key) for item in entries]
        if keys != sorted(set(keys)):
            raise ValueError("Skill observations must be unique and sorted by runtime and skillKey")
        return entries

    def validate_applied_identity(self, applied: HostedRuntimeObservedAppliedV2) -> None:
        if any(
            item.generation != applied.generation or item.source_revision != applied.source_revision
            for item in self.entries
        ):
            raise ValueError("Skill observations must match the full applied identity")


# native_credential_rejected: the bound key was applied, but the provider rejected it.
RuntimeProviderConflictCode = Literal[
    "native_provider_exists", "native_credential_pool_conflict", "native_credential_rejected"
]


class HostedRuntimeObservedProviderConflictV1(RuntimeObservationRequestModel):
    """A Cloud provider the runtime skipped or could not authenticate."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    runtime: Literal["hermes", "openclaw"]
    provider_id: str = Field(
        alias="providerId", min_length=1, max_length=120, pattern=r"^[a-z][a-z0-9._-]{0,119}$"
    )
    code: RuntimeProviderConflictCode


class HostedRuntimeObservedProviderConflictsV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedProviderConflictV1] = Field(min_length=1, max_length=64)

    @field_validator("entries")
    @classmethod
    def validate_entries(
        cls, entries: list[HostedRuntimeObservedProviderConflictV1]
    ) -> list[HostedRuntimeObservedProviderConflictV1]:
        keys = [(item.runtime, item.provider_id) for item in entries]
        if keys != sorted(set(keys)):
            raise ValueError(
                "Provider conflicts must be unique and sorted by runtime and providerId"
            )
        return entries


class HostedRuntimeObservedServiceWithdrawalV1(RuntimeObservationRequestModel):
    """An optional runtime service the committed generation withdrew because it cannot run."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    runtime: Literal["hermes", "openclaw"]
    service: Literal["dashboard"]


class HostedRuntimeObservedServiceWithdrawalsV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedServiceWithdrawalV1] = Field(min_length=1, max_length=8)

    @field_validator("entries")
    @classmethod
    def validate_entries(
        cls, entries: list[HostedRuntimeObservedServiceWithdrawalV1]
    ) -> list[HostedRuntimeObservedServiceWithdrawalV1]:
        keys = [(item.runtime, item.service) for item in entries]
        if keys != sorted(set(keys)):
            raise ValueError("Service withdrawals must be unique and sorted by runtime and service")
        return entries


class HostedRuntimeObservedIntegrationV1(RuntimeObservationRequestModel):
    """Native channel state, independent of core runtime serving readiness."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    kind: Literal["channel"]
    runtime: Literal["hermes"]
    integration: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9._-]{0,63}$")
    state: Literal[
        "connected", "connecting", "retrying", "disconnected", "fatal", "paused", "unknown"
    ]


class HostedRuntimeObservedIntegrationsV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedIntegrationV1] = Field(min_length=1, max_length=16)

    @field_validator("entries")
    @classmethod
    def validate_entries(
        cls, entries: list[HostedRuntimeObservedIntegrationV1]
    ) -> list[HostedRuntimeObservedIntegrationV1]:
        keys = [(item.kind, item.runtime, item.integration) for item in entries]
        if keys != sorted(set(keys)):
            raise ValueError(
                "Integrations must be unique and sorted by kind, runtime and integration"
            )
        return entries


class HostedRuntimeObservedRuntimeRestartEntryV1(RuntimeObservationRequestModel):
    """A bounded, upstream-requested runtime restart drain."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    runtime: Literal["hermes"]
    reason: Literal["upstream_restart_drain"]
    active_work: StrictInt = Field(alias="activeWork", ge=0)
    budget_seconds: StrictInt = Field(alias="budgetSeconds", ge=1, le=2400)


class HostedRuntimeObservedRuntimeRestartV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    entries: list[HostedRuntimeObservedRuntimeRestartEntryV1] = Field(min_length=1, max_length=8)

    @field_validator("schema_version", mode="before")
    @classmethod
    def validate_schema_version(cls, value: object) -> int:
        if type(value) is not int or value != 1:
            raise ValueError("Runtime restart schemaVersion must be integer 1")
        return value

    @field_validator("entries")
    @classmethod
    def validate_entries(
        cls, entries: list[HostedRuntimeObservedRuntimeRestartEntryV1]
    ) -> list[HostedRuntimeObservedRuntimeRestartEntryV1]:
        if len({entry.runtime for entry in entries}) != len(entries):
            raise ValueError("Runtime restart entries must be unique by runtime")
        return entries


RuntimeUserActivityClassification = Literal[
    "known_last_user_input",
    "known_no_user_input",
    "unknown",
]


class HostedRuntimeObservedUserActivityV1(RuntimeObservationRequestModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal[1] = Field(alias="schemaVersion")
    classifier_version: Literal[1, 2] = Field(alias="classifierVersion")
    classification: RuntimeUserActivityClassification
    last_user_input_at: datetime | None = Field(alias="lastUserInputAt")
    recent_user_input_count: StrictInt | None = Field(
        default=None, alias="recentUserInputCount", ge=0, exclude_if=lambda count: count is None
    )
    observed_at: datetime = Field(alias="observedAt")
    complete_at: datetime | None = Field(alias="completeAt")
    enabled_runtimes: list[Literal["hermes", "openclaw"]] = Field(
        alias="enabledRuntimes",
        min_length=1,
        max_length=2,
    )
    error: str | None = Field(default=None, min_length=1, max_length=200)

    @field_validator("last_user_input_at", "observed_at", "complete_at", mode="before")
    @classmethod
    def validate_activity_timestamp(cls, value: object) -> datetime | None:
        if value is None:
            return None
        if isinstance(value, datetime):
            parsed = value
        elif isinstance(value, str):
            try:
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            except ValueError as exc:
                raise ValueError("runtime activity timestamps must be ISO 8601") from exc
        else:
            raise ValueError("runtime activity timestamps must be ISO 8601 strings")
        if parsed.tzinfo is None:
            raise ValueError("runtime activity timestamps must include a timezone")
        return parsed.astimezone(UTC)

    @model_validator(mode="after")
    def validate_activity_state(self) -> HostedRuntimeObservedUserActivityV1:
        if self.classifier_version == 1 and self.recent_user_input_count is not None:
            raise ValueError("recentUserInputCount requires classifierVersion 2")
        if len(self.enabled_runtimes) != len(set(self.enabled_runtimes)):
            raise ValueError("enabledRuntimes must be unique")
        if self.enabled_runtimes != sorted(self.enabled_runtimes):
            raise ValueError("enabledRuntimes must be sorted")
        if self.classification == "known_last_user_input" and self.last_user_input_at is None:
            raise ValueError("known activity requires lastUserInputAt")
        if self.classification == "known_no_user_input" and self.last_user_input_at is not None:
            raise ValueError("known empty activity cannot include lastUserInputAt")
        if self.classification != "unknown" and self.complete_at is None:
            raise ValueError("known activity requires completeAt")
        if self.classification == "unknown" and self.error is None:
            raise ValueError("unknown activity requires error")
        if self.classification != "unknown" and self.error is not None:
            raise ValueError("known activity cannot include error")
        if self.complete_at is not None and self.complete_at > self.observed_at:
            raise ValueError("completeAt cannot be later than observedAt")
        if self.last_user_input_at is not None and self.last_user_input_at > self.observed_at:
            raise ValueError("lastUserInputAt cannot be later than observedAt")
        return self


class RuntimeObservationEventV2(RuntimeObservationRequestModel):
    """Strict v2 companion event; deliberately separate from the frozen v1 wire model."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    schema_version: Literal["clawdi.hostedRuntimeObserved.v2"] = Field(alias="schemaVersion")
    reported_at: datetime = Field(alias="reportedAt")
    runtime_mode: Literal["hosted"] = Field(alias="runtimeMode")
    status: RuntimeObservedStatus
    active_cli_version: str | None = Field(
        alias="activeCliVersion",
        min_length=1,
        max_length=200,
    )
    applied: HostedRuntimeObservedAppliedV2
    boot: HostedRuntimeObservedBootV1 | None
    cli: HostedRuntimeObservedCliV1 | None
    components: HostedRuntimeObservedComponentsV1 | None = None
    systemd: HostedRuntimeObservedSystemdV1 | None = None
    supervisor: HostedRuntimeObservedSupervisorV1 | None = None
    providers: dict[str, HostedRuntimeObservedProviderPayload] | None = None
    agent_plugins: HostedRuntimeObservedAgentPluginsV1 | None = Field(
        alias="agentPlugins",
        default=None,
    )
    skills: HostedRuntimeObservedSkillsV1 | None = None
    user_activity: HostedRuntimeObservedUserActivityV1 | None = Field(
        alias="userActivity",
        default=None,
    )
    provider_conflicts: HostedRuntimeObservedProviderConflictsV1 | None = Field(
        alias="providerConflicts",
        default=None,
    )
    service_withdrawals: HostedRuntimeObservedServiceWithdrawalsV1 | None = Field(
        alias="serviceWithdrawals",
        default=None,
    )
    integrations: HostedRuntimeObservedIntegrationsV1 | None = None
    runtime_restart: HostedRuntimeObservedRuntimeRestartV1 | None = Field(
        alias="runtimeRestart", default=None
    )
    error: str | None = Field(default=None, max_length=4000)
    converge_error: str | None = Field(alias="convergeError", default=None, max_length=4000)
    truncated: bool | None = None
    generation: int | None = Field(default=None, ge=1, le=9_007_199_254_740_991)
    manifest_etag: str | None = Field(
        alias="manifestETag",
        default=None,
        min_length=1,
        max_length=128,
    )
    apply_receipt_id: str = Field(alias="applyReceiptId", min_length=16, max_length=128)
    boot_nonce: str = Field(alias="bootNonce", min_length=16, max_length=128)
    boot_session_id: str = Field(alias="bootSessionId", min_length=1, max_length=128)
    successor_boot_session_id: str | None = Field(
        alias="successorBootSessionId",
        default=None,
        min_length=1,
        max_length=128,
    )
    predecessor_boot_session_id: str | None = Field(
        alias="predecessorBootSessionId",
        default=None,
        min_length=1,
        max_length=128,
    )
    sequence: int = Field(ge=1, le=9_007_199_254_740_991)
    event_id: str = Field(alias="eventId", min_length=1, max_length=128)
    captured_at: datetime = Field(alias="capturedAt")

    @model_validator(mode="after")
    def validate_component_health(self) -> RuntimeObservationEventV2:
        if (
            self.components
            and self.status == "ok"
            and any(entry.status != "ok" for entry in self.components.entries)
        ):
            raise ValueError("unready components cannot certify aggregate health")
        return self

    @field_validator("reported_at", "captured_at", mode="before")
    @classmethod
    def validate_timestamp(cls, value: object) -> datetime:
        if isinstance(value, datetime):
            parsed = value
        elif isinstance(value, str):
            try:
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            except ValueError as exc:
                raise ValueError("runtime observation timestamps must be ISO 8601") from exc
        else:
            raise ValueError("runtime observation timestamps must be ISO 8601 strings")
        if parsed.tzinfo is None:
            raise ValueError("runtime observation timestamps must include a timezone")
        return parsed.astimezone(UTC)

    @model_validator(mode="after")
    def validate_companion_identity(self) -> RuntimeObservationEventV2:
        if self.applied.generation < 1:
            raise ValueError("runtime observation generation must be at least 1")
        if (self.generation is None) != (self.manifest_etag is None):
            raise ValueError("generation and manifestETag must be present together")
        if self.generation is not None and self.generation != self.applied.generation:
            raise ValueError("generation must match applied.generation")
        if self.reported_at != self.captured_at:
            raise ValueError("reportedAt must equal capturedAt")
        if self.predecessor_boot_session_id == self.boot_session_id:
            raise ValueError("predecessorBootSessionId must differ from bootSessionId")
        if self.successor_boot_session_id == self.boot_session_id:
            raise ValueError("successorBootSessionId must differ from bootSessionId")
        if (
            self.systemd is not None
            and self.systemd.unit_count > len(self.systemd.units)
            and self.truncated is not True
        ):
            raise ValueError("truncated must be true when systemd units are omitted")
        if self.skills is not None:
            self.skills.validate_applied_identity(self.applied)
        if self.agent_plugins is not None:
            self.agent_plugins.validate_applied_identity(self.applied)
        return self


class RuntimeDeploymentKeyCreate(RuntimeObservationRequestModel):
    owner: PlatformOwner
    label: str = Field(min_length=1, max_length=200)
    environment_id: UUID = Field(alias="environmentId")
    deployment_id: str = Field(alias="deploymentId", min_length=1, max_length=200)


class RuntimeEnvironmentRetireRequest(RuntimeObservationRequestModel):
    expected_deployment_binding: str = Field(
        alias="expectedDeploymentBinding",
        min_length=1,
        max_length=200,
    )
    retirement_id: str = Field(alias="retirementId", min_length=1, max_length=200)


class RuntimeStateCleanupRequest(RuntimeObservationRequestModel):
    environment_reference: UUID = Field(alias="environmentReference")
    expected_deployment_binding: str = Field(
        alias="expectedDeploymentBinding",
        min_length=1,
        max_length=200,
    )
    retirement_id: str = Field(alias="retirementId", min_length=1, max_length=200)
    cleanup_id: str = Field(alias="cleanupId", min_length=1, max_length=200)


class RuntimeObservationConsumerRequest(RuntimeObservationRequestModel):
    pass


class RuntimeObservationConsumerAckRequest(RuntimeObservationConsumerRequest):
    cursor: str = Field(min_length=1, max_length=2000)


class RuntimeApplyIdentityRequest(RuntimeObservationRequestModel):
    generation: int = Field(ge=1)
    manifest_etag: str = Field(alias="manifestETag", min_length=1, max_length=1024)
    apply_receipt_id: str = Field(alias="applyReceiptId", min_length=16, max_length=128)
    boot_nonce: str = Field(alias="bootNonce", min_length=16, max_length=128)


class RuntimeObservationReadRequest(RuntimeObservationRequestModel):
    expected_apply_identity: RuntimeApplyIdentityRequest = Field(alias="expectedApplyIdentity")
    after_cursor: str = Field(alias="afterCursor", min_length=1, max_length=2000)
    limit: int = Field(default=100, ge=1, le=500)


class RuntimeObservationIngestResponse(RuntimeObservationRequestModel):
    event_id: str = Field(alias="eventId")
    stream_position: int = Field(alias="streamPosition")
    outcome: RuntimeObservationIngestOutcome


class RuntimeObservationResponseModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class RuntimeObservationApplyIdentityResponse(RuntimeObservationResponseModel):
    generation: int
    manifest_etag: str = Field(alias="manifestETag")
    apply_receipt_id: str = Field(alias="applyReceiptId")
    boot_nonce: str = Field(alias="bootNonce")


class RuntimeObservationIdentityResponse(RuntimeObservationApplyIdentityResponse):
    """Guest-reported identity authenticated by a per-deployment credential.

    This is the protocol's readiness authority, not attestation-bound instance
    identity.
    """

    boot_session_id: str = Field(alias="bootSessionId")


class RuntimeObservationEvidenceReference(RuntimeObservationResponseModel):
    event_id: str = Field(alias="eventId")
    cursor: str


class RuntimeObservationEventResponse(RuntimeObservationResponseModel):
    runtime_identity: RuntimeObservationIdentityResponse = Field(alias="runtimeIdentity")
    sequence: int
    captured_at: datetime = Field(alias="capturedAt")
    received_at: datetime = Field(alias="receivedAt")
    freshness_deadline: datetime = Field(alias="freshnessDeadline")
    evidence_reference: RuntimeObservationEvidenceReference = Field(alias="evidenceReference")
    payload_hash: str = Field(alias="payloadHash")
    health: Literal["ok", "error", "unknown"]
    diagnostics: JsonValue


class RuntimeObservationHeadResponse(RuntimeObservationResponseModel):
    runtime_identity: RuntimeObservationIdentityResponse = Field(alias="runtimeIdentity")
    sequence: int
    captured_at: datetime | None = Field(alias="capturedAt")
    freshness_deadline: datetime | None = Field(alias="freshnessDeadline")
    evidence_reference: RuntimeObservationEvidenceReference = Field(alias="evidenceReference")
    payload_hash: str = Field(alias="payloadHash")
    health: Literal["ok", "error", "unknown"] | None
    state: Literal["active", "retired"]


class RuntimeObservationReadResponse(RuntimeObservationResponseModel):
    environment_id: str = Field(alias="environmentId")
    deployment_id: str = Field(alias="deploymentId")
    consumer_id: str = Field(alias="consumerId")
    expected_apply_identity: RuntimeObservationApplyIdentityResponse = Field(
        alias="expectedApplyIdentity"
    )
    heads: list[RuntimeObservationHeadResponse]
    events: list[RuntimeObservationEventResponse]
    stream_high_water_cursor: str = Field(alias="streamHighWaterCursor")
    next_cursor: str = Field(alias="nextCursor")
    has_more: bool = Field(alias="hasMore")


class RuntimeDriftBindingRequest(RuntimeObservationRequestModel):
    environment_id: UUID = Field(alias="environmentId")
    deployment_id: str = Field(alias="deploymentId", min_length=1, max_length=200)
    expected_apply_identity: RuntimeApplyIdentityRequest | None = Field(
        default=None, alias="expectedApplyIdentity"
    )


class RuntimeDriftSummaryReadRequest(RuntimeObservationRequestModel):
    bindings: list[RuntimeDriftBindingRequest] = Field(min_length=1, max_length=100)

    @field_validator("bindings")
    @classmethod
    def validate_unique_bindings(
        cls, bindings: list[RuntimeDriftBindingRequest]
    ) -> list[RuntimeDriftBindingRequest]:
        if len({binding.environment_id for binding in bindings}) != len(bindings):
            raise ValueError("environmentId must be unique within the batch")
        if len({binding.deployment_id for binding in bindings}) != len(bindings):
            raise ValueError("deploymentId must be unique within the batch")
        return bindings


class RuntimeDriftSourceAuthority(RuntimeObservationResponseModel):
    status: Literal["present", "missing", "unavailable"]
    instance_id: str | None = Field(alias="instanceId", min_length=1, max_length=200)
    source_revision: str | None = Field(alias="sourceRevision", pattern=r"^[0-9a-f]{64}$")
    etag: str | None = Field(min_length=1, max_length=1024)

    @model_validator(mode="after")
    def validate_authority_status(self) -> RuntimeDriftSourceAuthority:
        if self.status == "present":
            if self.instance_id is None or self.source_revision is None or self.etag is None:
                raise ValueError("present authority requires instanceId, sourceRevision and etag")
        elif self.source_revision is not None or self.etag is not None:
            raise ValueError("non-present authority cannot include sourceRevision or etag")
        if self.status == "missing" and self.instance_id is not None:
            raise ValueError("missing authority cannot include instanceId")
        return self


class RuntimeDriftObservationDiagnostics(RuntimeObservationResponseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)

    active_cli_version: str | None = Field(alias="activeCliVersion", min_length=1, max_length=200)
    applied: HostedRuntimeObservedAppliedV2 | None
    components: HostedRuntimeObservedComponentsV1 | None = None
    truncated: bool | None = None
    skills: HostedRuntimeObservedSkillsV1 | None = None
    agent_plugins: HostedRuntimeObservedAgentPluginsV1 | None = Field(alias="agentPlugins")
    user_activity: HostedRuntimeObservedUserActivityV1 | None = Field(alias="userActivity")
    error: str | None = Field(default=None, max_length=4000)
    converge_error: str | None = Field(alias="convergeError", default=None, max_length=4000)
    provider_conflicts: HostedRuntimeObservedProviderConflictsV1 | None = Field(
        alias="providerConflicts", default=None
    )
    service_withdrawals: HostedRuntimeObservedServiceWithdrawalsV1 | None = Field(
        alias="serviceWithdrawals", default=None
    )
    integrations: HostedRuntimeObservedIntegrationsV1 | None = None
    runtime_restart: HostedRuntimeObservedRuntimeRestartV1 | None = Field(
        alias="runtimeRestart", default=None
    )

    @model_validator(mode="after")
    def validate_plugin_identity(self) -> RuntimeDriftObservationDiagnostics:
        if self.skills is not None:
            if self.applied is None:
                raise ValueError("Skill diagnostics require applied identity")
            self.skills.validate_applied_identity(self.applied)
        if self.agent_plugins is not None:
            if self.applied is None:
                raise ValueError("Agent Plugin diagnostics require applied identity")
            self.agent_plugins.validate_applied_identity(self.applied)
        return self


class RuntimeDriftObservationHead(RuntimeObservationResponseModel):
    runtime_identity: RuntimeObservationIdentityResponse = Field(alias="runtimeIdentity")
    captured_at: datetime = Field(alias="capturedAt")
    freshness_deadline: datetime = Field(alias="freshnessDeadline")
    health: RuntimeObservedStatus
    diagnostics: RuntimeDriftObservationDiagnostics


class RuntimeDriftObservationSummary(RuntimeObservationResponseModel):
    status: Literal["missing", "fresh", "expired", "ambiguous", "unavailable"]
    head: RuntimeDriftObservationHead | None


class RuntimeDriftSummary(RuntimeObservationResponseModel):
    environment_id: UUID = Field(alias="environmentId")
    deployment_id: str = Field(alias="deploymentId")
    binding: Literal["active", "retired", "missing", "binding_mismatch"]
    source_authority: RuntimeDriftSourceAuthority = Field(alias="sourceAuthority")
    observation: RuntimeDriftObservationSummary


class RuntimeDriftSummaryReadResponse(RuntimeObservationResponseModel):
    observed_at: datetime = Field(alias="observedAt")
    items: list[RuntimeDriftSummary] = Field(min_length=1, max_length=100)


class RuntimeObservationConsumerResponse(RuntimeObservationResponseModel):
    environment_id: str = Field(alias="environmentId")
    deployment_id: str = Field(alias="deploymentId")
    consumer_id: str = Field(alias="consumerId")
    cursor: str
    acknowledged_at: datetime | None = Field(default=None, alias="acknowledgedAt")


class RuntimeObservationResetBoundary(RuntimeObservationResponseModel):
    cursor: str
    barrier_at: datetime = Field(alias="barrierAt")


class RuntimeObservationConsumerResetResponse(RuntimeObservationConsumerResponse):
    reset_boundary: RuntimeObservationResetBoundary = Field(alias="resetBoundary")
    session_high_water_marks: dict[str, int] = Field(alias="sessionHighWaterMarks")


class RuntimeEnvironmentRetirementReceipt(RuntimeObservationResponseModel):
    environment_reference: str = Field(alias="environmentReference")
    expected_deployment_binding: str = Field(alias="expectedDeploymentBinding")
    retirement_id: str = Field(alias="retirementId")
    retired_at: datetime = Field(alias="retiredAt")
    final_cursor: str = Field(alias="finalCursor")
    final_session_high_water_marks: list[RuntimeSessionHighWaterMark] = Field(
        alias="finalSessionHighWaterMarks"
    )


class RuntimeStateCleanupReceipt(RuntimeObservationResponseModel):
    schema_version: Literal["clawdi.runtimeStateCleanupReceipt.v1"] = Field(alias="schemaVersion")
    environment_reference: UUID = Field(alias="environmentReference")
    expected_deployment_binding: str = Field(alias="expectedDeploymentBinding")
    retirement_id: str = Field(alias="retirementId")
    cleanup_id: str = Field(alias="cleanupId")
    runtime_state_status: Literal["absent"] = Field(alias="runtimeStateStatus")
    cleaned_at: datetime = Field(alias="cleanedAt")


class RuntimeSessionHighWaterMark(RuntimeObservationResponseModel):
    boot_session_id: str = Field(alias="bootSessionId")
    sequence: int


RuntimeObservationProblemDetail = dict[str, Any]
