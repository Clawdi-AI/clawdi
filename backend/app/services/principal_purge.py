"""Delete the data retained for a terminated principal.

``complete_principal_cleanup`` revokes access and schedules this purge. Rows are
deleted in bounded transactions, and each transaction records the object keys of
the rows it removes, so a crash can neither orphan objects nor lose the list.
Objects are deleted last, and only when no surviving row still references them.
"""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import (
    Column,
    ColumnElement,
    CompoundSelect,
    ForeignKey,
    Select,
    String,
    Table,
    Uuid,
    and_,
    cast,
    delete,
    func,
    literal,
    or_,
    select,
    tuple_,
    union,
)
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    agent_plugin,
    agent_project_binding,
    ai_provider,
    api_key,
    audit,
    channel,
    distributed_state,
    hosted_runtime,
    memory,
    platform_idempotency,
    project_invitation,
    project_membership,
    project_share_link,
    session,
    session_share,
    share_redeem_attempt,
    skill,
    vault,
)
from app.models.base import Base
from app.models.principal_lifecycle import (
    ClerkPrincipalAuthority,
    ClerkPrincipalSuspension,
    PrincipalLifecycle,
    PrincipalPurgeFile,
)
from app.models.user import PRINCIPAL_KIND_CLERK, User
from app.services.principal_lifecycle import lock_clerk_principal, lock_user_authority

# Ownership is read from table metadata, which holds only imported models.
_MAPPED_MODELS = (
    agent_plugin,
    agent_project_binding,
    ai_provider,
    api_key,
    audit,
    channel,
    distributed_state,
    hosted_runtime,
    memory,
    platform_idempotency,
    project_invitation,
    project_membership,
    project_share_link,
    session,
    session_share,
    share_redeem_attempt,
    skill,
    vault,
)

PRINCIPAL_PURGE_CLAIM_LEASE = timedelta(minutes=10)
PRINCIPAL_PURGE_BACKOFF_BASE = timedelta(minutes=1)
PRINCIPAL_PURGE_BACKOFF_CAP = timedelta(hours=6)

# Every table with rows owned by one account, and the column naming that account.
OWNER_COLUMNS: dict[str, str] = {
    "agent_environments": "user_id",
    "ai_provider_auth_payloads": "owner_user_id",
    "ai_provider_oauth_attempts": "owner_user_id",
    "ai_providers": "owner_user_id",
    "api_keys": "user_id",
    "channel_accounts": "user_id",
    "channel_agent_credentials": "user_id",
    "channel_agent_references": "user_id",
    "channel_attachment_uploads": "user_id",
    "channel_binding_aliases": "user_id",
    "channel_bindings": "user_id",
    "channel_bot_agent_links": "user_id",
    "channel_debug_events": "user_id",
    "channel_deliveries": "user_id",
    "channel_messages": "user_id",
    "channel_pair_codes": "user_id",
    "channel_scheduled_messages": "user_id",
    "channel_secrets": "user_id",
    "channel_whatsapp_auth_certs": "user_id",
    "channel_whatsapp_onboarding_sessions": "user_id",
    "memories": "user_id",
    "platform_mutation_idempotency": "owner_user_id",
    "projects": "user_id",
    "session_message_search": "user_id",
    "session_sync_suppressions": "user_id",
    "sessions": "user_id",
    "skills": "user_id",
    "sync_subscription_leases": "user_id",
    "user_settings": "user_id",
    "vault_credential_profiles": "user_id",
    "vaults": "user_id",
}
# Tables without an account column belong to the owner of this parent row.
OWNER_PARENTS: dict[str, str] = {
    "agent_plugin_installations": "environment_id",
    "agent_profiles": "environment_id",
    "agent_project_bindings": "agent_id",
    "agent_skill_references": "agent_id",
    "channel_account_runtime_markers": "account_id",
    "hosted_runtime_config_observations": "environment_id",
    "hosted_runtime_secrets": "environment_id",
    "hosted_runtime_states": "environment_id",
    "project_share_links": "project_id",
    "session_event_append_receipts": "session_id",
    "session_event_chunks": "session_id",
    "session_event_generations": "session_id",
    "session_shares": "session_id",
    "share_redeem_attempts": "link_id",
    "vault_items": "vault_id",
    "vault_project_attachments": "vault_id",
    "vault_project_slug_aliases": "vault_id",
    "vault_secret_requests": "vault_id",
}
# Relations between two accounts. Cleanup already removes every one that touches
# the terminated principal, so a late one is not another user's retained data.
ACCESS_RELATIONS: frozenset[str] = frozenset({"project_invitations", "project_memberships"})

# Every column that stores an object key. A key is deletable only when none of
# these still holds it, whichever account owns the row.
FILE_KEY_COLUMNS: dict[str, str] = {
    "agent_environments": "avatar_asset_key",
    "channel_attachment_uploads": "file_key",
    "session_event_chunks": "file_key",
    "session_shares": "snapshot_file_key",
    "sessions": "file_key",
    "skills": "file_key",
}

# Deleted in this order before the users row: tables without a foreign key to
# users, a RESTRICT child, and tables too large for one cascading statement.
PURGE_BATCHES: tuple[tuple[str, int], ...] = (
    ("channel_deliveries", 1000),
    ("channel_agent_references", 1000),
    ("channel_scheduled_messages", 1000),
    ("channel_debug_events", 1000),
    ("channel_messages", 1000),
    ("channel_attachment_uploads", 500),
    ("session_message_search", 1000),
    ("session_event_chunks", 500),
    ("session_event_append_receipts", 1000),
    ("session_shares", 500),
    ("session_event_generations", 100),
    ("sessions", 100),
    ("skills", 100),
    ("memories", 500),
    ("vaults", 100),
    ("vault_credential_profiles", 500),
    ("user_settings", 100),
    ("ai_provider_auth_payloads", 100),
)


class PrincipalPurgeClaimLostError(RuntimeError):
    """The lifecycle is no longer claimed by this run or no longer purgeable."""


class PrincipalPurgeBlockedError(RuntimeError):
    """Continuing would delete data that is not provably this principal's."""


@dataclass(frozen=True, slots=True)
class ClaimedPrincipalPurge:
    lifecycle_id: UUID
    claim_id: str


@dataclass(frozen=True, slots=True)
class PrincipalPurgeState:
    user_id: UUID | None
    data_deleted: bool


@dataclass(frozen=True, slots=True)
class PurgeFileBatch:
    keys: tuple[str, ...]
    referenced: frozenset[str]


@dataclass(frozen=True, slots=True)
class PrincipalPurgeReport:
    rows: dict[str, int]
    conflicts: dict[str, int]
    files: dict[str, int]
    files_total: int
    files_still_referenced: int


def _table(name: str) -> Table:
    return Base.metadata.tables[name]


def owned_tables() -> list[str]:
    return sorted({*OWNER_COLUMNS, *OWNER_PARENTS, *ACCESS_RELATIONS, "users"})


def _foreign_key(column: Column[object]) -> ForeignKey:
    (foreign_key,) = column.foreign_keys
    return foreign_key


def _parent_owned(foreign_key: ForeignKey, user_id: UUID) -> ColumnElement[bool]:
    parent = foreign_key.column
    return foreign_key.parent.in_(select(parent).where(owned_by(parent.table.name, user_id)))


def _deleting_foreign_keys(table: Table) -> list[ForeignKey]:
    """Return foreign keys through which deleting an owned parent reaches a row."""

    return [
        foreign_key
        for foreign_key in sorted(table.foreign_keys, key=lambda item: item.parent.name)
        if foreign_key.ondelete != "SET NULL" and foreign_key.column.table.name in owned_tables()
    ]


def owned_by(name: str, user_id: UUID) -> ColumnElement[bool]:
    table = _table(name)
    if name == "users":
        return table.c.id == user_id
    if name in ACCESS_RELATIONS:
        return or_(*(_parent_owned(item, user_id) for item in _deleting_foreign_keys(table)))
    if name in OWNER_COLUMNS:
        return table.c[OWNER_COLUMNS[name]] == user_id
    return _parent_owned(_foreign_key(table.c[OWNER_PARENTS[name]]), user_id)


def _not_owned_by(name: str, user_id: UUID) -> ColumnElement[bool]:
    table = _table(name)
    if name in OWNER_COLUMNS:
        return table.c[OWNER_COLUMNS[name]].is_distinct_from(user_id)
    foreign_key = _foreign_key(table.c[OWNER_PARENTS[name]])
    parent = foreign_key.column
    # NOT EXISTS, unlike NOT IN, stays an anti-join for an account of any size.
    return ~(
        select(literal(1))
        .where(parent == foreign_key.parent, owned_by(parent.table.name, user_id))
        .correlate(table)
        .exists()
    )


def _conflicts(name: str, user_id: UUID) -> ColumnElement[bool] | None:
    """Match rows of another account that deleting this account would remove."""

    if name == "users" or name in ACCESS_RELATIONS:
        return None
    table = _table(name)
    reached = [
        _parent_owned(foreign_key, user_id)
        for foreign_key in _deleting_foreign_keys(table)
        if foreign_key.parent.name not in {OWNER_COLUMNS.get(name), OWNER_PARENTS.get(name)}
    ]
    if not reached:
        return None
    if name in OWNER_COLUMNS:
        # A NULL owner names no other account; the row belongs to its parent.
        other = table.c[OWNER_COLUMNS[name]] != user_id
    else:
        other = ~owned_by(name, user_id)
    return and_(or_(*reached), other)


def _legacy_session_key(user_id: UUID) -> ColumnElement[str]:
    # Mirrors the overwrite key used before immutable snapshots. It may still
    # exist although Session.file_key has moved on.
    sessions = _table("sessions")
    return (
        literal(f"sessions/{user_id}/", String)
        + func.coalesce(cast(sessions.c.origin_environment_id, String) + "/", "")
        + sessions.c.local_session_id
        + ".json"
    )


def _key_selects(
    name: str, user_id: UUID, condition: ColumnElement[bool]
) -> list[Select[tuple[str]]]:
    table = _table(name)
    column = table.c[FILE_KEY_COLUMNS[name]]
    selects = [select(column).where(condition, column.is_not(None))]
    if name == "sessions":
        selects.append(
            select(_legacy_session_key(user_id)).where(
                condition, func.strpos(table.c.local_session_id, "/") == 0
            )
        )
    return selects


async def _record_file_keys(
    db: AsyncSession, *, lifecycle_id: UUID, statements: Sequence[Select[tuple[str]]]
) -> None:
    for statement in statements:
        keys = statement.subquery()
        await db.execute(
            insert(PrincipalPurgeFile)
            .from_select(
                ["lifecycle_id", "file_key"],
                select(literal(lifecycle_id, Uuid(as_uuid=True)), list(keys.c)[0]).distinct(),
            )
            .on_conflict_do_nothing()
        )


def _purge_held() -> ColumnElement[bool]:
    """Match lifecycles whose account is also suspended or banned."""

    suspended = (
        select(ClerkPrincipalSuspension.subject)
        .where(
            or_(
                ClerkPrincipalSuspension.user_id == PrincipalLifecycle.user_id,
                and_(
                    ClerkPrincipalSuspension.issuer == PrincipalLifecycle.issuer,
                    ClerkPrincipalSuspension.subject == PrincipalLifecycle.subject,
                ),
            )
        )
        .exists()
    )
    banned = (
        select(ClerkPrincipalAuthority.id)
        .where(
            ClerkPrincipalAuthority.issuer == PrincipalLifecycle.issuer,
            ClerkPrincipalAuthority.subject == PrincipalLifecycle.subject,
            ClerkPrincipalAuthority.banned.is_(True),
        )
        .exists()
    )
    return or_(suspended, banned)


def _purgeable(now: datetime) -> list[ColumnElement[bool]]:
    """Durable conditions re-checked in every transaction of a purge.

    The lifecycle row existing is itself the terminated state.
    """

    return [
        PrincipalLifecycle.purge_due_at.is_not(None),
        PrincipalLifecycle.purge_due_at <= now,
        PrincipalLifecycle.cleanup_completed_at.is_not(None),
        PrincipalLifecycle.purge_completed_at.is_(None),
        ~_purge_held(),
    ]


async def claim_principal_purge(
    db: AsyncSession, *, now: datetime | None = None
) -> ClaimedPrincipalPurge | None:
    """Claim one due purge without blocking another worker's row."""

    claimed_at = now or datetime.now(UTC)
    lifecycle = await db.scalar(
        select(PrincipalLifecycle)
        .where(
            *_purgeable(claimed_at),
            or_(
                and_(
                    PrincipalLifecycle.purge_claim_id.is_(None),
                    or_(
                        PrincipalLifecycle.next_purge_attempt_at.is_(None),
                        PrincipalLifecycle.next_purge_attempt_at <= claimed_at,
                    ),
                ),
                PrincipalLifecycle.purge_claimed_at <= claimed_at - PRINCIPAL_PURGE_CLAIM_LEASE,
            ),
        )
        .order_by(
            func.coalesce(
                PrincipalLifecycle.next_purge_attempt_at, PrincipalLifecycle.purge_due_at
            ),
            PrincipalLifecycle.id,
        )
        .limit(1)
        .with_for_update(skip_locked=True)
    )
    if lifecycle is None:
        return None
    claim_id = secrets.token_hex(16)
    lifecycle.purge_claim_id = claim_id
    lifecycle.purge_claimed_at = claimed_at
    lifecycle.purge_attempts += 1
    await db.flush()
    return ClaimedPrincipalPurge(lifecycle.id, claim_id)


async def _lock_claimed(
    db: AsyncSession, claim: ClaimedPrincipalPurge, now: datetime | None
) -> PrincipalLifecycle:
    """Re-prove the claim and purge conditions, then renew the lease.

    Lock order matches cleanup: principal, lifecycle row, then user authority.
    """

    current_time = now or datetime.now(UTC)
    identity = (
        await db.execute(
            select(PrincipalLifecycle.issuer, PrincipalLifecycle.subject).where(
                PrincipalLifecycle.id == claim.lifecycle_id
            )
        )
    ).one_or_none()
    if identity is None:
        raise PrincipalPurgeClaimLostError("principal lifecycle no longer exists")
    await lock_clerk_principal(db, issuer=identity.issuer, subject=identity.subject)
    lifecycle = await db.scalar(
        select(PrincipalLifecycle)
        .where(
            PrincipalLifecycle.id == claim.lifecycle_id,
            PrincipalLifecycle.purge_claim_id == claim.claim_id,
            *_purgeable(current_time),
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if lifecycle is None:
        raise PrincipalPurgeClaimLostError("principal purge claim changed")
    if lifecycle.user_id is not None:
        await lock_user_authority(db, lifecycle.user_id)
    lifecycle.purge_claimed_at = current_time
    await db.flush()
    return lifecycle


def is_lifecycle_account(user: User | None, lifecycle: PrincipalLifecycle) -> bool:
    return (
        user is not None
        and user.principal_kind == PRINCIPAL_KIND_CLERK
        and user.clerk_id == lifecycle.subject
        and user.clerk_issuer == lifecycle.issuer
    )


async def _assert_account_purgeable(db: AsyncSession, lifecycle: PrincipalLifecycle) -> UUID:
    """Lock the account and refuse any identity or ownership doubt."""

    user = await db.scalar(
        select(User)
        .where(User.id == lifecycle.user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if user is None or not is_lifecycle_account(user, lifecycle):
        raise PrincipalPurgeBlockedError("account identity does not match its lifecycle")
    for name in owned_tables():
        condition = _conflicts(name, user.id)
        if condition is not None and await db.scalar(
            select(select(literal(1)).select_from(_table(name)).where(condition).exists())
        ):
            raise PrincipalPurgeBlockedError(f"{name} holds rows of another account")
    return user.id


async def begin_principal_purge(
    db: AsyncSession, claim: ClaimedPrincipalPurge, *, now: datetime | None = None
) -> PrincipalPurgeState:
    lifecycle = await _lock_claimed(db, claim, now)
    if lifecycle.user_id is not None:
        await _assert_account_purgeable(db, lifecycle)
    return PrincipalPurgeState(
        user_id=lifecycle.user_id, data_deleted=lifecycle.purge_data_deleted_at is not None
    )


async def purge_table_batch(
    db: AsyncSession,
    claim: ClaimedPrincipalPurge,
    *,
    name: str,
    limit: int,
    now: datetime | None = None,
) -> int:
    """Delete one batch of owned rows and record their object keys atomically."""

    lifecycle = await _lock_claimed(db, claim, now)
    if lifecycle.user_id is None:
        return 0
    table = _table(name)
    primary_key = list(table.primary_key.columns)
    rows = (
        await db.execute(
            select(*primary_key)
            .where(owned_by(name, lifecycle.user_id))
            .limit(limit)
            .with_for_update(of=table)
        )
    ).all()
    if not rows:
        return 0
    batch = tuple_(*primary_key).in_([tuple(row) for row in rows])
    statements: list[Select[tuple[str]]] = []
    if name in FILE_KEY_COLUMNS:
        statements += _key_selects(name, lifecycle.user_id, batch)
    if name in {"sessions", "session_event_generations"}:
        # Children were drained first. The parent locks above stop new ones, so
        # the cascade below cannot remove a key that was not recorded.
        for child_name in ("session_event_chunks", "session_shares"):
            child = _table(child_name)
            statements += [
                statement
                for foreign_key in child.foreign_keys
                if foreign_key.column.table is table
                for statement in _key_selects(
                    child_name,
                    lifecycle.user_id,
                    foreign_key.parent.in_([row[0] for row in rows]),
                )
            ]
    await _record_file_keys(db, lifecycle_id=lifecycle.id, statements=statements)
    await db.execute(delete(table).where(batch))
    return len(rows)


async def delete_purged_account(
    db: AsyncSession, claim: ClaimedPrincipalPurge, *, now: datetime | None = None
) -> bool:
    """Delete the users row last. Return False if batched rows remain."""

    lifecycle = await _lock_claimed(db, claim, now)
    if lifecycle.user_id is None:
        return True
    user_id = await _assert_account_purgeable(db, lifecycle)
    for name, _limit in PURGE_BATCHES:
        if await db.scalar(
            select(
                select(literal(1)).select_from(_table(name)).where(owned_by(name, user_id)).exists()
            )
        ):
            return False
    await _record_file_keys(
        db,
        lifecycle_id=lifecycle.id,
        statements=_key_selects(
            "agent_environments", user_id, owned_by("agent_environments", user_id)
        ),
    )
    lifecycle.purge_data_deleted_at = now or datetime.now(UTC)
    await db.flush()
    await db.execute(delete(User).where(User.id == user_id))
    return True


async def _referenced_keys(db: AsyncSession, keys: Sequence[str]) -> frozenset[str]:
    referenced: set[str] = set()
    for name, column_name in FILE_KEY_COLUMNS.items():
        column: Column[str] = _table(name).c[column_name]
        referenced.update(await db.scalars(select(column).where(column.in_(keys)).distinct()))
    return frozenset(referenced)


async def next_purge_files(
    db: AsyncSession,
    claim: ClaimedPrincipalPurge,
    *,
    after: str,
    limit: int,
    now: datetime | None = None,
) -> PurgeFileBatch:
    """Load recorded keys and find those a surviving row still references."""

    lifecycle = await _lock_claimed(db, claim, now)
    if lifecycle.user_id is not None:
        raise PrincipalPurgeBlockedError("account rows must be deleted before objects")
    keys = tuple(
        await db.scalars(
            select(PrincipalPurgeFile.file_key)
            .where(
                PrincipalPurgeFile.lifecycle_id == lifecycle.id,
                PrincipalPurgeFile.file_key > after,
            )
            .order_by(PrincipalPurgeFile.file_key)
            .limit(limit)
        )
    )
    return PurgeFileBatch(keys, await _referenced_keys(db, keys) if keys else frozenset())


async def forget_purge_files(
    db: AsyncSession,
    claim: ClaimedPrincipalPurge,
    *,
    keys: Sequence[str],
    now: datetime | None = None,
) -> None:
    lifecycle = await _lock_claimed(db, claim, now)
    await db.execute(
        delete(PrincipalPurgeFile).where(
            PrincipalPurgeFile.lifecycle_id == lifecycle.id,
            PrincipalPurgeFile.file_key.in_(keys),
        )
    )


async def complete_principal_purge(
    db: AsyncSession, claim: ClaimedPrincipalPurge, *, now: datetime | None = None
) -> None:
    lifecycle = await _lock_claimed(db, claim, now)
    if lifecycle.user_id is not None or await db.scalar(
        select(
            select(PrincipalPurgeFile.file_key)
            .where(PrincipalPurgeFile.lifecycle_id == lifecycle.id)
            .exists()
        )
    ):
        raise PrincipalPurgeBlockedError("principal purge still has work")
    lifecycle.purge_completed_at = now or datetime.now(UTC)
    lifecycle.next_purge_attempt_at = None
    lifecycle.purge_claim_id = None
    lifecycle.purge_claimed_at = None
    await db.flush()


async def release_principal_purge(
    db: AsyncSession,
    claim: ClaimedPrincipalPurge,
    *,
    failed: bool,
    now: datetime | None = None,
) -> bool:
    """Give up the claim: retry immediately after a stop, with backoff after a failure."""

    lifecycle = await db.scalar(
        select(PrincipalLifecycle)
        .where(
            PrincipalLifecycle.id == claim.lifecycle_id,
            PrincipalLifecycle.purge_claim_id == claim.claim_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if lifecycle is None:
        return False
    delay = timedelta()
    if failed:
        delay = min(
            PRINCIPAL_PURGE_BACKOFF_BASE * 2 ** min(lifecycle.purge_attempts - 1, 10),
            PRINCIPAL_PURGE_BACKOFF_CAP,
        )
    lifecycle.next_purge_attempt_at = (now or datetime.now(UTC)) + delay
    lifecycle.purge_claim_id = None
    lifecycle.purge_claimed_at = None
    await db.flush()
    return True


def _owned_file_keys(user_id: UUID) -> CompoundSelect[tuple[str]]:
    return union(
        *(
            statement
            for name in FILE_KEY_COLUMNS
            for statement in _key_selects(name, user_id, owned_by(name, user_id))
        )
    )


async def is_purge_held(db: AsyncSession, lifecycle_id: UUID) -> bool:
    return (
        await db.scalar(
            select(PrincipalLifecycle.id).where(
                PrincipalLifecycle.id == lifecycle_id, _purge_held()
            )
        )
        is not None
    )


async def report_principal_purge(db: AsyncSession, *, user_id: UUID) -> PrincipalPurgeReport:
    """Count what purging one account would delete. Never writes."""

    rows: dict[str, int] = {}
    conflicts: dict[str, int] = {}
    for name in owned_tables():
        table = _table(name)
        count = func.count().select()
        rows[name] = (await db.scalar(count.select_from(table).where(owned_by(name, user_id)))) or 0
        condition = _conflicts(name, user_id)
        if condition is not None:
            conflicts[name] = (await db.scalar(count.select_from(table).where(condition))) or 0
    files: dict[str, int] = {}
    for name in FILE_KEY_COLUMNS:
        keys = union(*_key_selects(name, user_id, owned_by(name, user_id))).subquery()
        files[name] = (await db.scalar(select(func.count()).select_from(keys))) or 0
    owned = _owned_file_keys(user_id).cte("owned_file_keys")
    owned_key = list(owned.c)[0]
    # One join per table. Testing each key against every table in one OR would
    # scan the tables again for each key once they outgrow a hashed subplan.
    referenced = union(
        *(
            select(owned_key)
            .join(_table(name), _table(name).c[column_name] == owned_key)
            .where(_not_owned_by(name, user_id))
            for name, column_name in FILE_KEY_COLUMNS.items()
        )
    ).subquery()
    total = (await db.scalar(select(func.count()).select_from(owned))) or 0
    kept = (await db.scalar(select(func.count()).select_from(referenced))) or 0
    return PrincipalPurgeReport(
        rows=rows,
        conflicts=conflicts,
        files=files,
        files_total=total,
        files_still_referenced=kept,
    )


__all__ = [
    "ACCESS_RELATIONS",
    "FILE_KEY_COLUMNS",
    "OWNER_COLUMNS",
    "OWNER_PARENTS",
    "PRINCIPAL_PURGE_BACKOFF_CAP",
    "PRINCIPAL_PURGE_CLAIM_LEASE",
    "PURGE_BATCHES",
    "ClaimedPrincipalPurge",
    "PrincipalPurgeBlockedError",
    "PrincipalPurgeClaimLostError",
    "PrincipalPurgeReport",
    "PrincipalPurgeState",
    "PurgeFileBatch",
    "begin_principal_purge",
    "claim_principal_purge",
    "complete_principal_purge",
    "delete_purged_account",
    "forget_purge_files",
    "is_lifecycle_account",
    "is_purge_held",
    "next_purge_files",
    "owned_by",
    "owned_tables",
    "purge_table_batch",
    "release_principal_purge",
    "report_principal_purge",
]
