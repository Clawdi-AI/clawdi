"""Schedule the data purge of explicitly listed deleted accounts.

Sets the due time that completing cleanup sets today, for lifecycles that
completed it before that time was recorded. Deletes nothing itself: the purge
worker does, with all its own checks, once the time has passed. It has usually
passed already, so the worker may start as soon as this commits.

Either every listed lifecycle can be purged or nothing is written. Each one is
printed as a JSON line. Without ``--execute`` nothing is written.

Usage:
    python -m scripts.schedule_principal_purge --lifecycle-id <uuid> [--lifecycle-id <uuid>]
    python -m scripts.schedule_principal_purge --lifecycle-id <uuid> --execute
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections.abc import Sequence
from datetime import datetime
from typing import TextIO
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.database import async_session_factory, engine
from app.models.principal_lifecycle import PrincipalLifecycle
from app.models.user import User
from app.services.principal_lifecycle import PRINCIPAL_DATA_RETENTION
from app.services.principal_purge import is_lifecycle_account, is_purge_held

_ELIGIBLE = "eligible"
_UNCHANGED = frozenset({"already_scheduled", "purged"})


async def _status(db: AsyncSession, lifecycle: PrincipalLifecycle | None) -> str:
    if lifecycle is None:
        return "not_found"
    if lifecycle.purge_completed_at is not None:
        return "purged"
    if lifecycle.purge_due_at is not None:
        return "already_scheduled"
    if lifecycle.cleanup_completed_at is None:
        return "cleanup_pending"
    if lifecycle.user_id is None:
        return "no_account_rows"
    if not is_lifecycle_account(await db.get(User, lifecycle.user_id), lifecycle):
        return "identity_mismatch"
    if await is_purge_held(db, lifecycle.id):
        return "held"
    return _ELIGIBLE


async def schedule(
    session_factory: async_sessionmaker[AsyncSession],
    lifecycle_ids: Sequence[UUID],
    *,
    execute: bool,
    output: TextIO,
) -> bool:
    """Print one line per lifecycle. Return False if any of them blocks the list."""

    lines: list[tuple[UUID, str, datetime | None]] = []
    async with session_factory() as db:
        # Only lifecycle rows are locked, and no principal or user authority lock
        # is requested after them, so the principal, lifecycle, user order holds.
        lifecycles = {
            lifecycle.id: lifecycle
            for lifecycle in await db.scalars(
                select(PrincipalLifecycle)
                .where(PrincipalLifecycle.id.in_(lifecycle_ids))
                .order_by(PrincipalLifecycle.id)
                .with_for_update()
            )
        }
        statuses = {
            lifecycle_id: await _status(db, lifecycles.get(lifecycle_id))
            for lifecycle_id in lifecycle_ids
        }
        accepted = all(status == _ELIGIBLE or status in _UNCHANGED for status in statuses.values())
        for lifecycle_id, status in statuses.items():
            lifecycle = lifecycles.get(lifecycle_id)
            due_at = lifecycle.purge_due_at if lifecycle else None
            if lifecycle is not None and status == _ELIGIBLE:
                due_at = lifecycle.terminated_at + PRINCIPAL_DATA_RETENTION
                if execute and accepted:
                    lifecycle.purge_due_at = due_at
                    status = "scheduled"
            lines.append((lifecycle_id, status, due_at))
        if execute and accepted:
            await db.commit()
    for lifecycle_id, status, due_at in lines:
        line = {
            "lifecycle_id": str(lifecycle_id),
            "purge_due_at": due_at.isoformat() if due_at else None,
            "status": status,
        }
        print(json.dumps(line, sort_keys=True), file=output, flush=True)
    return accepted


async def _main(lifecycle_ids: list[UUID], *, execute: bool) -> int:
    try:
        accepted = await schedule(
            async_session_factory, lifecycle_ids, execute=execute, output=sys.stdout
        )
        return 0 if accepted else 1
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__.splitlines()[0] if __doc__ else None,
        allow_abbrev=False,  # an abbreviation must not stand in for --execute
    )
    parser.add_argument(
        "--lifecycle-id", type=UUID, action="append", dest="lifecycle_ids", required=True
    )
    parser.add_argument("--execute", action="store_true", help="write; the default is a dry run")
    args = parser.parse_args()
    raise SystemExit(asyncio.run(_main(args.lifecycle_ids, execute=args.execute)))


if __name__ == "__main__":
    main()
