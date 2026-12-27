"""Report what purging deleted accounts would remove. Never deletes anything.

Counts rows per table and stored objects for terminated accounts whose access
cleanup has completed. This includes lifecycles without a purge due time, which
the worker never purges. Each account is read in its own read-only transaction
and printed as one JSON line; output holds lifecycle ids and counts only.

Usage:
    python -m scripts.report_principal_purge --lifecycle-id <uuid> [--lifecycle-id <uuid>]
    python -m scripts.report_principal_purge --all
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, TextIO
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.database import async_session_factory, engine, runtime_snapshot_session
from app.models.principal_lifecycle import PrincipalLifecycle
from app.services.principal_purge import is_purge_held, report_principal_purge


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
) -> bool:
    """Print one line per lifecycle. Return False if a requested id is unknown."""

    if lifecycle_ids is None:
        async with session_factory() as db:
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
    found = True
    for lifecycle_id in lifecycle_ids:
        async with runtime_snapshot_session(session_factory=session_factory) as db:
            lifecycle = await db.get(PrincipalLifecycle, lifecycle_id)
            if lifecycle is None:
                found = False
                line: dict[str, Any] = {"lifecycle_id": str(lifecycle_id), "status": "not_found"}
            else:
                line = await _describe(db, lifecycle)
        print(json.dumps(line, sort_keys=True), file=output, flush=True)
    return found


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
