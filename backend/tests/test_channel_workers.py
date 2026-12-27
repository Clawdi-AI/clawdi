from __future__ import annotations

import asyncio
import gzip
import json
import os
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace
from unittest.mock import AsyncMock, create_autospec
from uuid import UUID, uuid4

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.core.config import settings
from app.models.channel import (
    CHANNEL_PROVIDER_WHATSAPP,
    CHANNEL_STATUS_ACTIVE,
    CHANNEL_VISIBILITY_PUBLIC,
    ChannelAccount,
)
from app.routes.channel_routers.whatsapp import _wait_whatsapp_websocket_inbox
from app.services.ai_provider_oauth_revoke_worker import AiProviderOAuthRevokeWorker
from app.services.channel_delivery_worker import ChannelDeliveryWorker
from app.services.channel_message_retention_worker import ChannelMessageRetentionWorker
from app.services.channel_wakeups import (
    CHANNEL_DELIVERIES_ENQUEUED,
    ChannelInboxPage,
    ChannelWakeup,
    wait_for_channel_inbound_messages,
)
from app.services.channel_webhook_delivery_worker import ChannelWebhookDeliveryWorker
from app.services.channels import ChannelRetentionBatch
from app.services.control_plane_audit_retention_worker import ControlPlaneAuditRetentionWorker
from app.services.discord_command_reconciliation_worker import (
    DiscordCommandReconciliationWorker,
)
from app.services.discord_gateway_worker import DiscordGatewayWorker
from app.services.principal_lifecycle_cleanup_worker import PrincipalLifecycleCleanupWorker
from app.services.principal_purge_worker import PrincipalPurgeWorker
from app.services.runtime_observation_retention_worker import RuntimeObservationRetentionWorker
from app.services.session_event_retention_worker import SessionEventRetentionWorker
from app.services.session_snapshot_retention_worker import SessionSnapshotRetentionWorker
from app.services.whatsapp_native_transport import _ACCEPTED_BAILEYS_RELEASES
from app.services.whatsapp_sidecar_registry import ConfiguredWhatsAppSidecarRegistry
from app.workers.channels import (
    ChannelWorkerHealth,
    _handle_health_request,
    build_channel_workers,
    run_channel_workers,
)

pytestmark = pytest.mark.committed_db


def test_channel_worker_stack_runs_revoke_delivery_webhook_gateway_and_retention_workers():
    workers = build_channel_workers()

    assert tuple(type(worker) for worker in workers) == (
        AiProviderOAuthRevokeWorker,
        ChannelDeliveryWorker,
        ChannelWebhookDeliveryWorker,
        DiscordCommandReconciliationWorker,
        DiscordGatewayWorker,
        PrincipalLifecycleCleanupWorker,
        PrincipalPurgeWorker,
        ChannelMessageRetentionWorker,
        RuntimeObservationRetentionWorker,
        SessionEventRetentionWorker,
        SessionSnapshotRetentionWorker,
        ControlPlaneAuditRetentionWorker,
    )


@pytest.mark.asyncio
async def test_channel_worker_process_owns_singleton_services(monkeypatch):
    import app.workers.channels as channel_workers

    calls: list[str] = []
    health = ChannelWorkerHealth()

    class Worker:
        async def run_forever(self, _stop):
            calls.append("worker")

    class Sidecars:
        enabled = True

        def __init__(self, *_args, **_kwargs):
            pass

        async def start(self):
            calls.append("sidecars-start")

        async def reconcile_custom_ownership(self):
            calls.append("custom-reconcile")

        async def reconcile_managed_ownership(self):
            calls.append("managed-reconcile")

        async def stop(self):
            calls.append("sidecars-stop")

    class CatalogWorker:
        def __init__(self, *_args, **_kwargs):
            pass

        async def run_forever(self, _stop):
            calls.append("catalog")

    async def start_listener():
        calls.append("start-listener")

    async def stop_listener():
        calls.append("stop-listener")

    async def run_ownership(_stop, _registry):
        calls.append("ownership")

    monkeypatch.setattr(channel_workers, "start_postgres_listener", start_listener)
    monkeypatch.setattr(channel_workers, "stop_postgres_listener", stop_listener)
    monkeypatch.setattr(channel_workers, "build_channel_workers", lambda: (Worker(),))
    monkeypatch.setattr(channel_workers, "ConfiguredWhatsAppSidecarRegistry", Sidecars)
    monkeypatch.setattr(channel_workers, "PluginCatalogSyncWorker", CatalogWorker)
    monkeypatch.setattr(channel_workers, "_run_whatsapp_ownership", run_ownership)
    monkeypatch.setattr(settings, "plugin_catalog_sync_enabled", True)

    await run_channel_workers(asyncio.Event(), health)

    assert calls[:4] == [
        "start-listener",
        "sidecars-start",
        "custom-reconcile",
        "managed-reconcile",
    ]
    assert set(calls[4:7]) == {"worker", "catalog", "ownership"}
    assert calls[-2:] == ["sidecars-stop", "stop-listener"]
    assert health.ready is True


@pytest.mark.asyncio
async def test_channel_delivery_worker_wakes_on_enqueue_signal(monkeypatch):
    wakeup = ChannelWakeup()
    stop = asyncio.Event()
    idle = asyncio.Event()
    awakened = asyncio.Event()
    calls = 0
    worker = ChannelDeliveryWorker(None, poll_interval_seconds=60, wakeup=wakeup)

    async def fake_run_once():
        nonlocal calls
        calls += 1
        if calls == 1:
            idle.set()
            return None
        awakened.set()
        stop.set()
        return None

    monkeypatch.setattr(worker, "run_once", fake_run_once)
    task = asyncio.create_task(worker.run_forever(stop))
    await idle.wait()

    wakeup.signal(CHANNEL_DELIVERIES_ENQUEUED)

    await asyncio.wait_for(awakened.wait(), timeout=1)
    await asyncio.wait_for(task, timeout=1)
    assert calls == 2


def test_channel_wakeup_routes_signal_by_account():
    wakeup = ChannelWakeup()
    account_a = wakeup.subscribe("account-a")
    account_b = wakeup.subscribe("account-b")

    wakeup.signal("account-a")

    assert account_a.is_set()
    assert not account_b.is_set()


@pytest.mark.asyncio
async def test_channel_inbound_wait_falls_back_when_notification_is_lost():
    calls = 0

    async def fetch():
        nonlocal calls
        calls += 1
        return ChannelInboxPage([] if calls == 1 else ["message"])

    messages = await wait_for_channel_inbound_messages(
        fetch,
        account_id="account-a",
        timeout_seconds=1,
        fallback_poll_seconds=0.001,
        wakeup=ChannelWakeup(),
    )

    assert messages == ["message"]
    assert calls == 2


@pytest.mark.asyncio
async def test_channel_delivery_worker_polls_when_listener_is_disabled(monkeypatch):
    stop = asyncio.Event()
    calls = 0
    worker = ChannelDeliveryWorker(None, poll_interval_seconds=0, wakeup=ChannelWakeup())

    async def fake_run_once():
        nonlocal calls
        calls += 1
        if calls == 2:
            stop.set()
        return None

    monkeypatch.setattr(worker, "run_once", fake_run_once)

    await asyncio.wait_for(worker.run_forever(stop), timeout=1)
    assert calls == 2


@pytest.mark.asyncio
async def test_whatsapp_websocket_inbox_wakes_on_inbound_signal(monkeypatch):
    import app.routes.channel_routers.whatsapp as whatsapp_routes

    wakeup = ChannelWakeup()
    first_query_complete = asyncio.Event()
    query_count = 0
    message = SimpleNamespace(
        inbox_sequence=1,
        external_chat_id="15551110000@s.whatsapp.net",
        payload={},
        provider_message_id="message-1",
        text="hello",
    )

    class Result:
        def __init__(self, values):
            self._values = values

        def scalars(self):
            return self

        def all(self):
            return self._values

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, traceback):
            return False

        async def execute(self, _statement):
            nonlocal query_count
            query_count += 1
            if query_count == 1:
                first_query_complete.set()
                return Result([])
            return Result([message])

    monkeypatch.setattr(whatsapp_routes, "async_session_factory", Session)
    monkeypatch.setattr(whatsapp_routes, "channel_inbound_messages_enqueued", wakeup)
    monkeypatch.setattr(settings, "channel_long_poll_max_seconds", 60)
    monkeypatch.setattr(settings, "channel_long_poll_interval_seconds", 60)
    waiting = asyncio.create_task(
        _wait_whatsapp_websocket_inbox(
            account_id=UUID("00000000-0000-4000-8000-000000000906"),
            bot_agent_link_id=UUID("00000000-0000-4000-8000-000000000907"),
            after_sequence=0,
            limit=100,
        )
    )
    await first_query_complete.wait()

    wakeup.signal("00000000-0000-4000-8000-000000000906")

    events = await asyncio.wait_for(waiting, timeout=1)
    assert [event.provider_message_id for event in events] == ["message-1"]
    assert query_count == 2


@pytest.mark.asyncio
async def test_channel_message_retention_worker_runs_immediately(monkeypatch):
    worker = ChannelMessageRetentionWorker(None, poll_interval_seconds=0.2)
    calls: list[str] = []

    async def fake_run_once(_stop) -> int:
        calls.append("run_once")
        return 0

    monkeypatch.setattr(worker, "run_once", fake_run_once)
    stop = asyncio.Event()
    task = asyncio.create_task(worker.run_forever(stop))
    await asyncio.sleep(0.01)
    stop.set()
    await asyncio.wait_for(task, timeout=1)

    assert calls == ["run_once"]


@pytest.mark.asyncio
async def test_runtime_observation_retention_worker_runs_immediately(monkeypatch):
    worker = RuntimeObservationRetentionWorker(None, poll_interval_seconds=60)
    stop = asyncio.Event()
    calls = 0

    async def fake_run_once() -> int:
        nonlocal calls
        calls += 1
        stop.set()
        return 0

    monkeypatch.setattr(worker, "run_once", fake_run_once)

    await asyncio.wait_for(worker.run_forever(stop), timeout=1)

    assert calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True], ids=["idle", "error"])
async def test_runtime_observation_retention_worker_drains_then_waits(monkeypatch, caplog, fail):
    worker = RuntimeObservationRetentionWorker(
        None, poll_interval_seconds=60, drain_pause_seconds=0.001
    )
    stop = asyncio.Event()
    drained = asyncio.Event()
    retried = asyncio.Event()
    calls = 0

    async def fake_run_once() -> int:
        nonlocal calls
        calls += 1
        if calls == 1:
            return 500
        if calls == 2:
            return 1
        if calls == 3:
            drained.set()
            if fail:
                raise RuntimeError("injected compaction failure")
        else:
            retried.set()
        return 0

    monkeypatch.setattr(worker, "run_once", fake_run_once)
    task = asyncio.create_task(worker.run_forever(stop))
    try:
        await asyncio.wait_for(drained.wait(), timeout=1)
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(retried.wait(), timeout=0.02)
        assert calls == 3
        assert not task.done()
        if fail:
            assert "runtime observation retention worker failed" in caplog.text
    finally:
        stop.set()
        await asyncio.wait_for(task, timeout=1)


@pytest.mark.asyncio
async def test_runtime_observation_retention_worker_stops_during_drain_pause(monkeypatch):
    worker = RuntimeObservationRetentionWorker(
        None, poll_interval_seconds=60, drain_pause_seconds=60
    )
    stop = asyncio.Event()
    compacted = asyncio.Event()
    calls = 0

    async def fake_run_once() -> int:
        nonlocal calls
        calls += 1
        compacted.set()
        return 1

    monkeypatch.setattr(worker, "run_once", fake_run_once)
    task = asyncio.create_task(worker.run_forever(stop))
    try:
        await asyncio.wait_for(compacted.wait(), timeout=1)
    finally:
        stop.set()
        await asyncio.wait_for(task, timeout=1)

    assert calls == 1


@pytest.mark.asyncio
async def test_runtime_observation_retention_worker_propagates_cancellation(monkeypatch):
    worker = RuntimeObservationRetentionWorker(None, poll_interval_seconds=60)

    async def fake_run_once() -> int:
        raise asyncio.CancelledError

    monkeypatch.setattr(worker, "run_once", fake_run_once)

    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(worker.run_forever(), timeout=1)


class _FakeRetentionSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return False

    async def commit(self) -> None:
        return None


@pytest.mark.asyncio
async def test_channel_message_retention_worker_stops_between_batches(monkeypatch):
    stop = asyncio.Event()
    calls: list[int] = []

    async def fake_prune(_db, *, now, limit):
        del now
        calls.append(limit)
        stop.set()
        return ChannelRetentionBatch(messages=limit)

    monkeypatch.setattr(
        "app.services.channel_message_retention_worker.prune_channel_retention_batch",
        fake_prune,
    )
    for platform_prune in (
        "prune_platform_workload_assertion_replays",
        "prune_platform_mutation_idempotency",
    ):
        monkeypatch.setattr(
            f"app.services.channel_message_retention_worker.{platform_prune}",
            AsyncMock(return_value=0),
        )
    worker = ChannelMessageRetentionWorker(
        lambda: _FakeRetentionSession(),
        batch_size=3,
        max_batches=10,
        stuck_pending_hours=24,
    )

    deleted = await worker.run_once(stop)

    assert deleted == 3
    assert calls == [3]


@pytest.mark.parametrize(
    ("field", "kwargs"),
    [
        ("batch_size", {"batch_size": 0}),
        ("max_batches", {"max_batches": 0}),
        ("stuck_pending_hours", {"stuck_pending_hours": 0}),
    ],
)
def test_channel_message_retention_worker_rejects_non_positive_bounds(field, kwargs):
    with pytest.raises(ValueError, match=field):
        ChannelMessageRetentionWorker(None, **kwargs)


async def _read_health_response(port: int, path: str = "/health") -> str:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".encode("ascii"))
    await writer.drain()
    response = await reader.read()
    writer.close()
    await writer.wait_closed()
    return response.decode("utf-8")


@pytest.mark.asyncio
async def test_channel_worker_health_endpoint_reports_readiness():
    health = ChannelWorkerHealth()
    server = await asyncio.start_server(
        lambda reader, writer: _handle_health_request(reader, writer, health),
        "127.0.0.1",
        0,
    )
    assert server.sockets
    port = server.sockets[0].getsockname()[1]

    async with server:
        starting = await _read_health_response(port)
        health.ready = True
        ready = await _read_health_response(port)
        health.stopping = True
        stopping = await _read_health_response(port)

    assert "503 Service Unavailable" in starting
    assert '"status":"starting"' in starting
    assert "200 OK" in ready
    assert '"status":"ok"' in ready
    assert "503 Service Unavailable" in stopping
    assert '"status":"stopping"' in stopping


@pytest.mark.asyncio
async def test_channel_worker_exports_process_local_metrics_without_changing_health():
    health = ChannelWorkerHealth(ready=True)
    server = await asyncio.start_server(
        lambda reader, writer: _handle_health_request(reader, writer, health),
        "127.0.0.1",
        0,
    )
    assert server.sockets
    port = server.sockets[0].getsockname()[1]

    async with server:
        metrics = await _read_health_response(port, "/metrics")
        health_response = await _read_health_response(port)

    assert "200 OK" in metrics
    assert "msg_router_channel_queue_pending" in metrics
    assert "200 OK" in health_response
    assert '"status":"ok"' in health_response


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_phase", ["replay", "idempotency", "channel", None])
async def test_channel_retention_phases_fail_independently_and_drain(monkeypatch, failed_phase):
    import app.services.channel_message_retention_worker as retention

    replay = AsyncMock(side_effect=[2, 1])
    idempotency = AsyncMock(side_effect=[2, 1])
    channel = AsyncMock(
        side_effect=[ChannelRetentionBatch(messages=2), ChannelRetentionBatch(messages=1)]
    )
    phases = {"replay": replay, "idempotency": idempotency, "channel": channel}
    if failed_phase is not None:
        phases[failed_phase].side_effect = RuntimeError("prune unavailable")
    monkeypatch.setattr(retention, "prune_platform_workload_assertion_replays", replay)
    monkeypatch.setattr(retention, "prune_platform_mutation_idempotency", idempotency)
    monkeypatch.setattr(retention, "prune_channel_retention_batch", channel)
    worker = ChannelMessageRetentionWorker(
        create_autospec(async_sessionmaker, instance=True, return_value=_FakeRetentionSession()),
        batch_size=2,
        max_batches=3,
    )
    observe = AsyncMock()
    monkeypatch.setattr(worker, "_observe_queues", observe)

    assert await worker.run_once() == (9 if failed_phase is None else 6)
    for phase, prune in phases.items():
        assert prune.await_count == (1 if phase == failed_phase else 2)
    observe.assert_awaited_once()


@pytest.mark.asyncio
async def test_platform_retention_prunes_stop_at_batch_budget(monkeypatch):
    import app.services.channel_message_retention_worker as retention

    replay = AsyncMock(return_value=2)
    idempotency = AsyncMock(return_value=2)
    monkeypatch.setattr(retention, "prune_platform_workload_assertion_replays", replay)
    monkeypatch.setattr(retention, "prune_platform_mutation_idempotency", idempotency)
    monkeypatch.setattr(
        retention, "prune_channel_retention_batch", AsyncMock(return_value=ChannelRetentionBatch())
    )
    worker = ChannelMessageRetentionWorker(
        create_autospec(async_sessionmaker, instance=True, return_value=_FakeRetentionSession()),
        batch_size=2,
        max_batches=3,
    )
    monkeypatch.setattr(worker, "_observe_queues", AsyncMock())

    assert await worker.run_once() == 12
    assert replay.await_count == idempotency.await_count == 3


@contextmanager
def _quarantined_sidecar_and_sentry(account_id: UUID) -> Iterator[tuple[str, list[bytes]]]:
    """Serve a sidecar restored from quarantine and collect Sentry envelopes."""
    envelopes: list[bytes] = []
    state = {"status": "disconnected", "registered": True}

    class Handler(BaseHTTPRequestHandler):
        def _reply(self, status: int, payload: object) -> None:
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == f"/v1/sessions/{account_id}/health":
                self._reply(
                    200,
                    state
                    | {
                        "connected": False,
                        "sessionId": str(account_id),
                        "advertisedRelease": _ACCEPTED_BAILEYS_RELEASES[0],
                        "user": {
                            "id": "15551234567:17@s.whatsapp.net",
                            "lid": "900000000000001:17@lid",
                        },
                        "lastDisconnectReason": "remote_logged_out",
                    },
                )
            elif self.path == f"/v1/sessions/{account_id}/pairing/status":
                self._reply(200, state)
            else:
                self._reply(404, {})

        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.endswith("/envelope/"):
                if self.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                envelopes.append(body)
            self._reply(200, {})

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"127.0.0.1:{server.server_port}", envelopes
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.asyncio
async def test_worker_process_reports_a_quarantined_shared_whatsapp_bot_to_sentry(
    db_session,
) -> None:
    account_id = uuid4()
    with _quarantined_sidecar_and_sentry(account_id) as (address, envelopes):
        sidecar_url = f"http://{address}"
        revision = ConfiguredWhatsAppSidecarRegistry(
            "sidecar-secret", base_url=sidecar_url
        ).managed_account_revision(account_id)
        account = ChannelAccount(
            id=account_id,
            user_id=None,
            provider=CHANNEL_PROVIDER_WHATSAPP,
            name="Shared",
            status=CHANNEL_STATUS_ACTIVE,
            visibility=CHANNEL_VISIBILITY_PUBLIC,
            webhook_secret_hash="0" * 64,
            config={"connection_mode": "baileys_managed", "sidecar_config_revision": revision},
        )
        db_session.add(account)
        await db_session.commit()
        worker = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "app.workers.channels",
            cwd=Path(__file__).resolve().parents[1],
            env=os.environ
            | {
                "SENTRY_DSN": f"http://public@{address}/1",
                "CHANNEL_WHATSAPP_BAILEYS_SIDECAR_TOKEN": "sidecar-secret",
                "CHANNEL_WHATSAPP_BAILEYS_SIDECAR_URL": sidecar_url,
                "PLUGIN_CATALOG_SYNC_ENABLED": "false",
            },
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(45):
                while not envelopes and worker.returncode is None:
                    await asyncio.sleep(0.05)
        finally:
            if worker.returncode is None:
                worker.kill()
            await worker.wait()
            await db_session.delete(account)
            await db_session.commit()

    alerts = [
        event
        for event in (json.loads(envelope.splitlines()[2]) for envelope in envelopes)
        if event.get("fingerprint") == ["whatsapp-managed-outage", str(account_id)]
    ]
    assert len(alerts) == 1
    assert alerts[0]["level"] == "error"
    assert "remote_logged_out" in json.dumps(alerts[0]["logentry"])
    assert b"sidecar-secret" not in b"".join(envelopes)
