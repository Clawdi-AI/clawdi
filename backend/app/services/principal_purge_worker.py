from __future__ import annotations

import asyncio
import logging
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.services.file_store import FileStore, get_file_store
from app.services.principal_purge import (
    PURGE_BATCHES,
    ClaimedPrincipalPurge,
    PrincipalPurgeBlockedError,
    PrincipalPurgeClaimLostError,
    begin_principal_purge,
    claim_principal_purge,
    complete_principal_purge,
    delete_purged_account,
    forget_purge_files,
    next_purge_files,
    purge_table_batch,
    release_principal_purge,
)

log = logging.getLogger(__name__)

_FILE_BATCH_SIZE = 50
_MAX_CONSECUTIVE_FILE_FAILURES = 3


class PrincipalPurgeFileError(RuntimeError):
    """Some objects could not be deleted; their keys stay recorded for retry."""


class _Stopping(Exception):
    pass


def _is_plain_key(key: str) -> bool:
    # A path store would resolve dot segments to an object the reference check
    # never compared.
    return all(segment not in {"", ".", ".."} for segment in key.split("/"))


class PrincipalPurgeWorker:
    """Delete retained data of terminated principals once their purge is due.

    Every step commits separately and can be repeated, so a crash resumes from
    durable state after the claim lease expires. Logs carry only the lifecycle
    id, counts, and error types.
    """

    def __init__(
        self,
        sessionmaker: async_sessionmaker[AsyncSession],
        *,
        file_store: FileStore | None = None,
        poll_interval_seconds: float = 60.0,
    ) -> None:
        self._sessionmaker = sessionmaker
        self._file_store = file_store or get_file_store()
        self._poll_interval_seconds = poll_interval_seconds

    async def run_once(self, stop: asyncio.Event | None = None) -> UUID | None:
        async with self._sessionmaker() as db:
            claim = await claim_principal_purge(db)
            await db.commit()
        if claim is None:
            return None

        failed = False
        try:
            await self._purge(claim, stop or asyncio.Event())
            return claim.lifecycle_id
        except asyncio.CancelledError:
            raise
        except _Stopping:
            pass
        except PrincipalPurgeClaimLostError:
            log.info("principal purge claim changed lifecycle_id=%s", claim.lifecycle_id)
            return claim.lifecycle_id
        except PrincipalPurgeBlockedError as exc:
            # Raised only with fixed text and table names.
            failed = True
            log.error("principal purge blocked lifecycle_id=%s reason=%s", claim.lifecycle_id, exc)
        except Exception as exc:  # noqa: BLE001 - every failed purge stays durable retry work.
            failed = True
            log.error(
                "principal purge failed lifecycle_id=%s error=%s",
                claim.lifecycle_id,
                type(exc).__name__,
            )
        async with self._sessionmaker() as db:
            await release_principal_purge(db, claim, failed=failed)
            await db.commit()
        return claim.lifecycle_id

    async def _purge(self, claim: ClaimedPrincipalPurge, stop: asyncio.Event) -> None:
        async with self._sessionmaker() as db:
            state = await begin_principal_purge(db, claim)
            await db.commit()
        rows_deleted = 0
        if state.user_id is not None:
            rows_deleted = await self._delete_rows(claim, stop)
        files_deleted, files_kept = await self._delete_files(claim, stop)
        async with self._sessionmaker() as db:
            await complete_principal_purge(db, claim)
            await db.commit()
        log.info(
            "principal purge completed lifecycle_id=%s rows=%d files_deleted=%d files_kept=%d",
            claim.lifecycle_id,
            rows_deleted,
            files_deleted,
            files_kept,
        )

    async def _delete_rows(self, claim: ClaimedPrincipalPurge, stop: asyncio.Event) -> int:
        deleted = 0
        while True:
            for name, limit in PURGE_BATCHES:
                while True:
                    if stop.is_set():
                        raise _Stopping
                    async with self._sessionmaker() as db:
                        count = await purge_table_batch(db, claim, name=name, limit=limit)
                        await db.commit()
                    deleted += count
                    if count < limit:
                        break
            async with self._sessionmaker() as db:
                account_deleted = await delete_purged_account(db, claim)
                await db.commit()
            if account_deleted:
                return deleted

    async def _delete_files(
        self, claim: ClaimedPrincipalPurge, stop: asyncio.Event
    ) -> tuple[int, int]:
        deleted = kept = failures = consecutive_failures = 0
        after = ""
        while consecutive_failures < _MAX_CONSECUTIVE_FILE_FAILURES:
            if stop.is_set():
                raise _Stopping
            async with self._sessionmaker() as db:
                batch = await next_purge_files(db, claim, after=after, limit=_FILE_BATCH_SIZE)
                await db.commit()
            if not batch.keys:
                break
            after = batch.keys[-1]
            finished = list(batch.referenced)
            for key in batch.keys:
                if key in batch.referenced:
                    continue
                try:
                    if not _is_plain_key(key):
                        raise ValueError("object key is not canonical")
                    await self._file_store.delete(key)
                except Exception:  # noqa: BLE001 - the key stays recorded for retry.
                    failures += 1
                    consecutive_failures += 1
                    if consecutive_failures == _MAX_CONSECUTIVE_FILE_FAILURES:
                        break
                    continue
                consecutive_failures = 0
                finished.append(key)
            if finished:
                async with self._sessionmaker() as db:
                    await forget_purge_files(db, claim, keys=finished)
                    await db.commit()
            kept += len(batch.referenced)
            deleted += len(finished) - len(batch.referenced)
        if failures:
            raise PrincipalPurgeFileError(f"{failures} objects could not be deleted")
        return deleted, kept

    async def run_forever(self, stop: asyncio.Event | None = None) -> None:
        stop_event = stop or asyncio.Event()
        while not stop_event.is_set():
            try:
                lifecycle_id = await self.run_once(stop_event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - one row cannot stop later purges.
                log.error("principal purge worker iteration failed error=%s", type(exc).__name__)
                lifecycle_id = None
            if lifecycle_id is None:
                try:
                    await asyncio.wait_for(stop_event.wait(), timeout=self._poll_interval_seconds)
                except TimeoutError:
                    pass


__all__ = ["PrincipalPurgeFileError", "PrincipalPurgeWorker"]
