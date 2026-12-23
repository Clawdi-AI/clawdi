from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

from app.models.channel import (
    CHANNEL_PROVIDER_WHATSAPP,
    CHANNEL_STATUS_ACTIVE,
    CHANNEL_VISIBILITY_PUBLIC,
    WHATSAPP_ONBOARDING_OWNERSHIP_CUSTOM,
    WHATSAPP_ONBOARDING_OWNERSHIP_PLATFORM,
    WHATSAPP_ONBOARDING_STATE_GENERATING,
    ChannelAccount,
    ChannelWhatsAppOnboardingSession,
)
from app.services.channels import archive_channel_account
from app.services.whatsapp_device_onboarding import (
    require_whatsapp_logout_for_archive,
    stop_whatsapp_pairing,
)
from app.services.whatsapp_managed_onboarding import (
    cancel_platform_whatsapp_pairing,
    expire_stale_platform_whatsapp_pairing_sessions,
    get_platform_whatsapp_pairing,
    start_platform_whatsapp_pairing,
)
from app.services.whatsapp_native_transport import (
    WhatsAppSidecarCapabilities,
    WhatsAppSidecarHealth,
    WhatsAppSidecarPairingStatus,
    WhatsAppSidecarProtocolError,
    WhatsAppSidecarUnavailableError,
)
from app.services.whatsapp_sidecar_registry import ConfiguredWhatsAppSidecarRegistry


class FakeManagedSidecar:
    def __init__(self) -> None:
        self.connected = False
        self.registered = False
        self.cancel_calls = 0
        self.logout_calls = 0
        self.stopped = False
        self.cancel_fails = False
        self.qr_starting = False
        self.last_disconnect_reason: str | None = None

    async def refresh_health(self) -> bool:
        return self.connected

    async def aclose(self) -> None:
        return None

    async def capabilities(self) -> WhatsAppSidecarCapabilities:
        return WhatsAppSidecarCapabilities(
            pairing=frozenset({"qr", "code", "cancel", "logout", "retry", "recover"})
        )

    async def health(self) -> WhatsAppSidecarHealth:
        status = (
            "connected" if self.connected else ("disconnected" if self.registered else "pairing_qr")
        )
        return WhatsAppSidecarHealth(
            status=status,
            connected=self.connected,
            registered=self.registered,
            account_jid="15551234567:1@s.whatsapp.net" if self.registered else None,
            account_lid="900000000000001:1@lid" if self.registered else None,
            last_disconnect_reason=self.last_disconnect_reason,
        )

    async def pairing_qr(self) -> WhatsAppSidecarPairingStatus:
        self.stopped = False
        if self.qr_starting:
            self.qr_starting = False
            return WhatsAppSidecarPairingStatus(status="starting", registered=False)
        return await self.pairing_status()

    async def pairing_status(self) -> WhatsAppSidecarPairingStatus:
        if self.stopped:
            return WhatsAppSidecarPairingStatus(status="stopped", registered=False)
        if self.registered:
            return WhatsAppSidecarPairingStatus(
                status="connected" if self.connected else "disconnected", registered=True
            )
        return WhatsAppSidecarPairingStatus(
            status="pairing_qr",
            registered=False,
            qr="ephemeral-qr",
            qr_expires_at=datetime.now(UTC) + timedelta(seconds=30),
        )

    async def pairing_cancel(self) -> WhatsAppSidecarPairingStatus:
        self.cancel_calls += 1
        if self.registered:
            raise AssertionError("registered auth must be logged out")
        if self.cancel_fails:
            raise WhatsAppSidecarUnavailableError("injected cancel failure")
        self.stopped = True
        return WhatsAppSidecarPairingStatus(status="stopped", registered=False)

    async def pairing_retry(self) -> WhatsAppSidecarPairingStatus:
        self.connected = True
        return await self.pairing_status()

    async def pairing_recover(self) -> WhatsAppSidecarPairingStatus:
        if self.last_disconnect_reason != "remote_logged_out" or not self.registered:
            raise WhatsAppSidecarProtocolError("recovery not required")
        self.registered = False
        self.connected = False
        self.stopped = True
        self.last_disconnect_reason = None
        return WhatsAppSidecarPairingStatus(status="stopped", registered=False)

    async def pairing_logout(self) -> WhatsAppSidecarPairingStatus:
        self.logout_calls += 1
        self.connected = False
        self.registered = False
        self.stopped = True
        return WhatsAppSidecarPairingStatus(status="stopped", registered=False)

    async def provider_events(self, *, limit: int = 100, wait_ms: int = 0):
        return []

    async def acknowledge_provider_events(self, *, through_sequence: int) -> None:
        return None

    async def relay_message(self, request):
        return request.message_id

    async def send_node(self, node) -> None:
        return None

    async def query(self, node, timeout_ms):
        return None


def _registry(account_id: UUID, fake: FakeManagedSidecar) -> ConfiguredWhatsAppSidecarRegistry:
    return ConfiguredWhatsAppSidecarRegistry(
        "fake",
        base_url="http://127.0.0.1:43193",
        client_factory=lambda _config: fake,
    )


async def _start(db_session, registry, account_id, *, request_id=None, name="Shared"):
    return await start_platform_whatsapp_pairing(
        db_session,
        account_id=account_id,
        request_id=request_id or uuid4(),
        name=name,
        registry=registry,
    )


@pytest.mark.asyncio
async def test_async_qr_generation_remains_pollable(db_session) -> None:
    account_id = uuid4()
    fake = FakeManagedSidecar()
    fake.qr_starting = True
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        assert started.state == WHATSAPP_ONBOARDING_STATE_GENERATING
        assert started.qr is None

        ready = await get_platform_whatsapp_pairing(
            db_session, session_id=started.id, registry=registry
        )
        assert ready.state == "ready"
        assert ready.qr == "ephemeral-qr"
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_multiple_shared_accounts_use_distinct_sessions_on_one_service(
    db_session,
) -> None:
    first_id = uuid4()
    second_id = uuid4()
    clients: dict[UUID, FakeManagedSidecar] = {}

    def factory(config):
        if config.account_id is None:
            raise AssertionError("managed onboarding requires a provider session id")
        client = FakeManagedSidecar()
        clients[config.account_id] = client
        return client

    registry = ConfiguredWhatsAppSidecarRegistry(
        "fake",
        base_url="http://127.0.0.1:43193",
        client_factory=factory,
    )
    await registry.start()
    try:
        first = await _start(db_session, registry, first_id, name="Shared Alpha")
        second = await _start(db_session, registry, second_id, name="Shared Beta")
        assert set(clients) == {first_id, second_id}
        assert clients[first_id] is not clients[second_id]
        first_session = await db_session.get(ChannelWhatsAppOnboardingSession, first.id)
        assert first_session.ownership_kind == WHATSAPP_ONBOARDING_OWNERSHIP_PLATFORM
        assert first_session.user_id is None

        clients[first_id].connected = clients[first_id].registered = True
        clients[second_id].connected = clients[second_id].registered = True
        await get_platform_whatsapp_pairing(
            db_session,
            session_id=first.id,
            registry=registry,
        )
        await get_platform_whatsapp_pairing(
            db_session,
            session_id=second.id,
            registry=registry,
        )
        await registry.reconcile_managed_ownership(db_session)

        assert registry.managed_is_bound(first_id)
        assert registry.managed_is_bound(second_id)
        first_account = await db_session.get(ChannelAccount, first_id)
        second_account = await db_session.get(ChannelAccount, second_id)
        assert first_account is not None and first_account.user_id is None
        assert second_account is not None and second_account.user_id is None
        assert first_account.config["phone_number"] == "15551234567"
        assert first_account.config["self_identity"] == {
            "id": "15551234567:1@s.whatsapp.net",
            "lid": "900000000000001:1@lid",
        }
        assert second_account.config["phone_number"] == "15551234567"
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_existing_shared_account_reauth_preserves_inventory_and_history(
    db_session,
) -> None:
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    revision = registry.managed_account_revision(account_id)
    account = ChannelAccount(
        id=account_id,
        user_id=None,
        provider=CHANNEL_PROVIDER_WHATSAPP,
        name="Shared",
        status=CHANNEL_STATUS_ACTIVE,
        visibility=CHANNEL_VISIBILITY_PUBLIC,
        webhook_secret_hash="0" * 64,
        config={
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": revision,
        },
    )
    previous = ChannelWhatsAppOnboardingSession(
        ownership_kind=WHATSAPP_ONBOARDING_OWNERSHIP_PLATFORM,
        sidecar_account_id=account_id,
        sidecar_config_revision=revision,
        channel_account_id=account_id,
        user_id=None,
        request_id=uuid4(),
        name="Shared",
        state="connected",
        method="qr",
        started_at=datetime.now(UTC) - timedelta(hours=1),
        expires_at=datetime.now(UTC) - timedelta(minutes=55),
        completed_at=datetime.now(UTC) - timedelta(minutes=59),
    )
    db_session.add_all((account, previous))
    await db_session.commit()
    await registry.start()
    try:
        fake.connected = fake.registered = True
        with pytest.raises(HTTPException) as exc_info:
            await _start(db_session, registry, account_id, name="Shared")
        assert exc_info.value.status_code == 409
        assert "already authenticated" in exc_info.value.detail

        fake.connected = fake.registered = False
        started = await _start(db_session, registry, account_id, name="Shared")
        assert started.state == "ready"
        assert started.channel_account_id == account_id
        assert started.id != previous.id

        fake.connected = fake.registered = True
        connected = await get_platform_whatsapp_pairing(
            db_session, session_id=started.id, registry=registry
        )
        assert connected.state == "connected"
        assert await db_session.get(ChannelAccount, account_id) is account
        await registry.reconcile_managed_ownership(db_session)
        assert registry.managed_is_bound(account_id)
        await db_session.refresh(account)
        assert account.config["phone_number"] == "15551234567"
        assert account.config["self_identity"] == {
            "id": "15551234567:1@s.whatsapp.net",
            "lid": "900000000000001:1@lid",
        }

        await db_session.refresh(previous)
        assert previous.state == "connected"
        assert previous.channel_account_id == account_id
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_explicit_reauth_recovers_retained_remote_logout(db_session) -> None:
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    revision = registry.managed_account_revision(account_id)
    account = ChannelAccount(
        id=account_id,
        user_id=None,
        provider=CHANNEL_PROVIDER_WHATSAPP,
        name="Shared",
        status=CHANNEL_STATUS_ACTIVE,
        visibility=CHANNEL_VISIBILITY_PUBLIC,
        webhook_secret_hash="0" * 64,
        config={
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": revision,
            "phone_number": "15551234567",
        },
    )
    db_session.add(account)
    await db_session.commit()
    await registry.start()
    try:
        fake.registered = True
        fake.last_disconnect_reason = "remote_logged_out"

        started = await _start(db_session, registry, account_id, name="Shared")

        assert started.state == "ready"
        assert fake.registered is False
        assert fake.last_disconnect_reason is None
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_bind_failure_does_not_rollback_durable_promotion(db_session, monkeypatch):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        fake.connected = fake.registered = True

        async def fail_bind(*_args, **_kwargs):
            raise WhatsAppSidecarProtocolError("injected bind failure")

        monkeypatch.setattr(registry, "bind_managed_account", fail_bind)
        connected = await get_platform_whatsapp_pairing(
            db_session, session_id=started.id, registry=registry
        )
        await registry.reconcile_managed_ownership(db_session)

        assert connected.state == "connected"
        assert await db_session.get(ChannelAccount, account_id) is not None
        session = await db_session.get(ChannelWhatsAppOnboardingSession, started.id)
        assert session is not None
        assert session.state == "connected"
        assert session.channel_account_id == account_id
        assert not registry.managed_is_bound(account_id)
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_registered_disconnected_cancel_recovers_with_logout(db_session):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        fake.registered = True
        canceled = await cancel_platform_whatsapp_pairing(
            db_session, session_id=started.id, registry=registry
        )
        assert canceled.state == "canceled"
        assert fake.logout_calls == 1
        assert fake.cancel_calls == 0
        assert await db_session.get(ChannelAccount, account_id) is None
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_cancel_failure_retains_ownership_until_confirmed_retry(db_session):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        fake.cancel_fails = True
        with pytest.raises(HTTPException) as exc_info:
            await cancel_platform_whatsapp_pairing(
                db_session, session_id=started.id, registry=registry
            )
        assert exc_info.value.status_code == 503
        session = await db_session.get(ChannelWhatsAppOnboardingSession, started.id)
        assert session.state == "error"

        fake.cancel_fails = False
        canceled = await cancel_platform_whatsapp_pairing(
            db_session, session_id=started.id, registry=registry
        )
        assert canceled.state == "canceled"
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_expired_platform_reservation_confirms_stop(db_session):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        session = await db_session.get(ChannelWhatsAppOnboardingSession, started.id)
        session.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        await db_session.commit()
        assert (
            await expire_stale_platform_whatsapp_pairing_sessions(db_session, registry=registry)
            == 1
        )
        await db_session.refresh(session)
        assert session.state == "expired"
        assert fake.cancel_calls == 1
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_expired_reservation_promotes_connected_registered_sidecar(db_session):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        session = await db_session.get(ChannelWhatsAppOnboardingSession, started.id)
        session.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        await db_session.commit()
        fake.connected = fake.registered = True

        assert (
            await expire_stale_platform_whatsapp_pairing_sessions(db_session, registry=registry)
            == 0
        )
        account = await db_session.get(ChannelAccount, account_id)
        assert account is not None
        await db_session.refresh(session)
        assert session.state == "connected"
        assert fake.logout_calls == 0
        assert fake.cancel_calls == 0
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_logout_then_archive_rollback_is_idempotent_on_retry(db_session):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        started = await _start(db_session, registry, account_id)
        fake.connected = fake.registered = True
        await get_platform_whatsapp_pairing(db_session, session_id=started.id, registry=registry)
        account = await db_session.get(ChannelAccount, account_id)
        await require_whatsapp_logout_for_archive(db_session, account=account, registry=registry)
        assert fake.logout_calls == 1
        await archive_channel_account(db_session, account=account)
        await db_session.rollback()

        account = await db_session.get(ChannelAccount, account_id)
        assert account.archived_at is None
        await require_whatsapp_logout_for_archive(db_session, account=account, registry=registry)
        assert fake.logout_calls == 1
        assert fake.cancel_calls == 0
        await archive_channel_account(db_session, account=account)
        await db_session.commit()
        assert account.archived_at is not None
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_custom_and_platform_request_ids_are_isolated_and_duplicate_name_is_controlled(
    db_session, seed_user
):
    account_id = uuid4()
    request_id = uuid4()
    now = datetime.now(UTC)
    db_session.add(
        ChannelWhatsAppOnboardingSession(
            ownership_kind=WHATSAPP_ONBOARDING_OWNERSHIP_CUSTOM,
            sidecar_account_id=uuid4(),
            sidecar_config_revision="custom-revision",
            user_id=seed_user.id,
            request_id=request_id,
            name="Custom",
            state=WHATSAPP_ONBOARDING_STATE_GENERATING,
            method="qr",
            started_at=now,
            expires_at=now + timedelta(minutes=5),
        )
    )
    await db_session.commit()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    await registry.start()
    try:
        existing = ChannelAccount(
            user_id=None,
            provider=CHANNEL_PROVIDER_WHATSAPP,
            name="Existing",
            status=CHANNEL_STATUS_ACTIVE,
            visibility=CHANNEL_VISIBILITY_PUBLIC,
            webhook_secret_hash="0" * 64,
            config={},
        )
        db_session.add(existing)
        await db_session.commit()
        with pytest.raises(HTTPException) as start_conflict:
            await _start(
                db_session,
                registry,
                account_id,
                request_id=uuid4(),
                name="Existing",
            )
        assert start_conflict.value.status_code == 409
        started = await _start(
            db_session,
            registry,
            account_id,
            request_id=request_id,
            name="Duplicate",
        )
        db_session.add(
            ChannelAccount(
                user_id=None,
                provider=CHANNEL_PROVIDER_WHATSAPP,
                name="Duplicate",
                status=CHANNEL_STATUS_ACTIVE,
                visibility=CHANNEL_VISIBILITY_PUBLIC,
                webhook_secret_hash="0" * 64,
                config={},
            )
        )
        await db_session.commit()
        fake.connected = fake.registered = True
        with pytest.raises(HTTPException) as exc_info:
            await get_platform_whatsapp_pairing(
                db_session, session_id=started.id, registry=registry
            )
        assert exc_info.value.status_code == 409
        assert await db_session.get(ChannelAccount, account_id) is None
        session = await db_session.get(ChannelWhatsAppOnboardingSession, started.id)
        assert session.state == "error"
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_restart_reconciliation_fails_closed_on_revision_and_physical_drift(
    db_session,
):
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    revision = registry.managed_account_revision(account_id)
    account = ChannelAccount(
        id=account_id,
        user_id=None,
        provider=CHANNEL_PROVIDER_WHATSAPP,
        name="Shared",
        status=CHANNEL_STATUS_ACTIVE,
        visibility=CHANNEL_VISIBILITY_PUBLIC,
        webhook_secret_hash="0" * 64,
        config={
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": "drifted",
        },
    )
    db_session.add(account)
    await db_session.commit()
    await registry.start()
    try:
        fake.connected = fake.registered = True
        await registry.reconcile_managed_ownership(db_session)
        assert not registry.managed_is_bound(account_id)

        account.config = {
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": revision,
        }
        await db_session.commit()
        fake.connected = False
        await registry.reconcile_managed_ownership(db_session)
        assert not registry.managed_is_bound(account_id)

        fake.connected = True
        await registry.reconcile_managed_ownership(db_session)
        assert registry.managed_is_bound(account_id)

        fake.connected = fake.registered = False
        await registry.reconcile_managed_ownership(db_session)
        assert not registry.managed_is_bound(account_id)

        fake.connected = fake.registered = True
        await registry.reconcile_managed_ownership(db_session)
        assert registry.managed_is_bound(account_id)
        account.config = {
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": "drifted-again",
        }
        await db_session.commit()
        await registry.reconcile_managed_ownership(db_session)
        assert not registry.managed_is_bound(account_id)
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_managed_attach_failure_alerts_on_transition_and_interval(
    db_session, caplog, monkeypatch
) -> None:
    now = 1_000.0
    monkeypatch.setattr(
        "app.services.whatsapp_sidecar_registry.time", SimpleNamespace(monotonic=lambda: now)
    )
    account_id = uuid4()
    fake = FakeManagedSidecar()
    registry = _registry(account_id, fake)
    revision = registry.managed_account_revision(account_id)
    db_session.add(
        ChannelAccount(
            id=account_id,
            user_id=None,
            provider=CHANNEL_PROVIDER_WHATSAPP,
            name="Shared",
            status=CHANNEL_STATUS_ACTIVE,
            visibility=CHANNEL_VISIBILITY_PUBLIC,
            webhook_secret_hash="0" * 64,
            config={},
        )
    )
    await db_session.commit()
    await registry.start()
    try:
        await registry.reconcile_managed_ownership(db_session)
        await registry.reconcile_managed_ownership(db_session)
        invalid = [
            record
            for record in caplog.records
            if record.message.endswith("invalid_physical_identity")
        ]
        assert len(invalid) == 1

        account = await db_session.get(ChannelAccount, account_id)
        assert account is not None
        account.config = {
            "connection_mode": "baileys_managed",
            "sidecar_config_revision": revision,
        }
        await db_session.commit()
        await registry.reconcile_managed_ownership(db_session)
        await registry.reconcile_managed_ownership(db_session)
        failures = [
            record
            for record in caplog.records
            if record.message.endswith("physical_auth_unavailable")
        ]
        assert len(failures) == 1

        def logout_alerts() -> int:
            return sum(
                record.levelname == "ERROR" and record.message.endswith("remote_logged_out")
                for record in caplog.records
            )

        # A provider logout keeps the saved identity registered.
        fake.registered = True
        fake.last_disconnect_reason = "remote_logged_out"
        await registry.reconcile_managed_ownership(db_session)
        now += 6 * 60 * 60 - 1
        await registry.reconcile_managed_ownership(db_session)
        assert logout_alerts() == 1
        now += 1
        await registry.reconcile_managed_ownership(db_session)
        await registry.reconcile_managed_ownership(db_session)
        assert logout_alerts() == 2

        fake.connected = True
        fake.last_disconnect_reason = None
        await registry.reconcile_managed_ownership(db_session)
        now += 24 * 60 * 60
        await registry.reconcile_managed_ownership(db_session)
        recoveries = [
            record for record in caplog.records if record.message.endswith("attachment recovered")
        ]
        assert len(recoveries) == 1
        assert logout_alerts() == 2
    finally:
        await registry.stop()


@pytest.mark.asyncio
async def test_registered_logout_unavailable_retries_with_backoff(monkeypatch):
    fake = FakeManagedSidecar()
    fake.connected = fake.registered = True
    failures = 3
    sleeps: list[float] = []
    original_logout = fake.pairing_logout

    async def flaky_logout():
        nonlocal failures
        if failures:
            failures -= 1
            raise WhatsAppSidecarUnavailableError("injected transient failure")
        return await original_logout()

    async def record_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(fake, "pairing_logout", flaky_logout)
    monkeypatch.setattr("app.services.whatsapp_device_onboarding.asyncio.sleep", record_sleep)
    result = await stop_whatsapp_pairing(fake)
    assert result.status == "stopped"
    assert sleeps == [0.25, 0.25, 0.25]
