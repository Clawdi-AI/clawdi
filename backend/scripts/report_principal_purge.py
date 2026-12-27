"""Report what purging deleted accounts would remove. Never deletes anything.

Counts rows per table and stored objects for terminated accounts whose access
cleanup has completed. This includes lifecycles without a purge due time, which
the worker never purges. Each account is read in its own read-only transaction
and printed as one JSON line; output holds lifecycle ids and counts only. An
account whose counts exceed the statement timeout is printed as ``timed_out``
and the report moves on to the next one.

Usage:
    python -m scripts.report_principal_purge --lifecycle-id <uuid> [--lifecycle-id <uuid>]
    python -m scripts.report_principal_purge --all
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any, TextIO
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.database import async_session_factory, engine, runtime_snapshot_session
from app.models.principal_lifecycle import PrincipalLifecycle
from app.services.principal_purge import is_purge_held, report_principal_purge

# PostgreSQL may not notice a killed client until its query ends, so this also
# bounds how long an abandoned query can run.
STATEMENT_TIMEOUT = "30s"
_QUERY_CANCELED = "57014"


@asynccontextmanager
async def _snapshot(
    session_factory: async_sessionmaker[AsyncSession], statement_timeout: str
) -> AsyncGenerator[AsyncSession]:
    async with runtime_snapshot_session(session_factory=session_factory) as db:
        await db.execute(select(func.set_config("statement_timeout", statement_timeout, True)))
        yield db


async def _describe(db: AsyncSession, lifecycle: PrincipalLifecycle) -> dict[str, Any]:
    result: dict[str, Any] = {
        "lifecycle_id": str(lifecycle.id),
        "purge_due_at": lifecycle.purge_due_at.isoformat() if lifecycle.purge_due_at else None,
    }
    if lifecycle.cleanup_completed_at is None:
        return result | {"status": "cleanup_pending"}
    if lifecycle.purge_completed_at is not None:
        return result | {"status": "purged"}
    if lifecycle.user_id is None:
        return result | {"status": "no_account_rows"}
    report = await report_principal_purge(db, user_id=lifecycle.user_id)
    conflicts = {name: count for name, count in report.conflicts.items() if count}
    if conflicts:
        status = "blocked"
    elif await is_purge_held(db, lifecycle.id):
        status = "held"
    elif lifecycle.purge_due_at is None:
        status = "not_scheduled"
    elif lifecycle.purge_due_at > datetime.now(UTC):
        status = "scheduled"
    else:
        status = "due"
    return result | {
        "status": status,
        "rows": {name: count for name, count in report.rows.items() if count},
        "rows_of_other_accounts": conflicts,
        "files": {name: count for name, count in report.files.items() if count},
        "files_total": report.files_total,
        "files_still_referenced": report.files_still_referenced,
    }


async def report(
    session_factory: async_sessionmaker[AsyncSession],
    lifecycle_ids: Sequence[UUID] | None,
    *,
    output: TextIO,
    statement_timeout: str = STATEMENT_TIMEOUT,
) -> bool:
    """Print one line per lifecycle. Return False if any is unknown or timed out."""

    if lifecycle_ids is None:
        async with _snapshot(session_factory, statement_timeout) as db:
            lifecycle_ids = list(
                await db.scalars(
                    select(PrincipalLifecycle.id)
                    .where(
                        PrincipalLifecycle.cleanup_completed_at.is_not(None),
                        PrincipalLifecycle.purge_completed_at.is_(None),
                    )
                    .order_by(PrincipalLifecycle.terminated_at, PrincipalLifecycle.id)
                )
            )
    complete = True
    for lifecycle_id in lifecycle_ids:
        line: dict[str, Any] = {"lifecycle_id": str(lifecycle_id)}
        try:
            async with _snapshot(session_factory, statement_timeout) as db:
                lifecycle = await db.get(PrincipalLifecycle, lifecycle_id)
                if lifecycle is None:
                    complete = False
                    line["status"] = "not_found"
                else:
                    line = await _describe(db, lifecycle)
        except DBAPIError as exc:
            if getattr(exc.orig, "sqlstate", None) != _QUERY_CANCELED:
                raise
            complete = False
            line["status"] = "timed_out"
        print(json.dumps(line, sort_keys=True), file=output, flush=True)
    return complete


async def _main(lifecycle_ids: list[UUID] | None) -> int:
    try:
        return 0 if await report(async_session_factory, lifecycle_ids, output=sys.stdout) else 1
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0] if __doc__ else None)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--lifecycle-id", type=UUID, action="append", dest="lifecycle_ids")
    group.add_argument("--all", action="store_true", help="every cleaned-up, unpurged lifecycle")
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_main(args.lifecycle_ids)))


if __name__ == "__main__":
    main()
