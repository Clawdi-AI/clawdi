"""Session token origin (`azp`) checks in report and enforce mode."""

from __future__ import annotations

import logging
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthPrincipal, get_auth, optional_web_auth
from app.core.config import Settings, settings
from app.services import clerk_authorized_party
from app.services.clerk_authorized_party import session_authorized_party_accepted
from app.services.metrics import registry

_ISSUER = "https://clerk.example.test"
_DASHBOARD = "https://cloud.example.test"
_APEX = "https://example.test"
_UNKNOWN = "https://other.example.test"


@pytest.fixture(autouse=True)
def origin_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "clerk_authorized_parties", [_DASHBOARD, _APEX])
    monkeypatch.setattr(settings, "clerk_authorized_party_mode", "report")
    monkeypatch.setattr(
        clerk_authorized_party,
        "_unknown_origin_log",
        clerk_authorized_party._UnknownOriginLog(),
    )


@pytest.fixture
def signing_key(monkeypatch: pytest.MonkeyPatch) -> rsa.RSAPrivateKey:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_pem = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    monkeypatch.setattr(settings, "clerk_pem_public_key", public_pem.decode())
    monkeypatch.setattr(settings, "clerk_jwt_issuer", _ISSUER)
    monkeypatch.setattr(settings, "clerk_jwt_audience", "")
    monkeypatch.setattr(settings, "dev_auth_bypass", False)
    return key


def _credentials(key: rsa.RSAPrivateKey, claims: dict[str, object]) -> HTTPAuthorizationCredentials:
    token = jwt.encode(
        {"sub": f"user_origin_{uuid.uuid4().hex}", "iss": _ISSUER, **claims},
        key,
        algorithm="RS256",
    )
    return HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)


def _count(outcome: str) -> float:
    return (
        registry.get_sample_value(
            "clawdi_backend_clerk_session_origin_checks_total", {"outcome": outcome}
        )
        or 0
    )


@pytest.mark.parametrize("mode", ["report", "enforce"])
@pytest.mark.parametrize(
    ("claims", "outcome"),
    [
        ({"azp": _DASHBOARD}, "allowed"),
        ({"azp": _APEX}, "allowed"),
        ({}, "missing"),
        ({"azp": ""}, "missing"),
        ({"azp": None}, "missing"),
        ({"azp": _UNKNOWN}, "unknown"),
    ],
)
async def test_session_sign_in_by_origin_and_mode(
    db_session: AsyncSession,
    signing_key: rsa.RSAPrivateKey,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    claims: dict[str, object],
    outcome: str,
) -> None:
    monkeypatch.setattr(settings, "clerk_authorized_party_mode", mode)
    before = _count(outcome)
    credentials = _credentials(signing_key, claims)

    if mode == "enforce" and outcome == "unknown":
        with pytest.raises(HTTPException) as exc_info:
            await get_auth(credentials, db_session)
        assert exc_info.value.status_code == 401
        assert exc_info.value.detail == "Invalid credentials"
        assert await optional_web_auth(credentials, db_session) is None
        assert _count(outcome) == before + 2
        return

    auth = await get_auth(credentials, db_session)
    assert auth.principal == AuthPrincipal.WEB_SESSION
    assert _count(outcome) == before + 1


async def test_token_with_a_bad_signature_is_not_counted(
    db_session: AsyncSession, signing_key: rsa.RSAPrivateKey
) -> None:
    before = _count("unknown")
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    with pytest.raises(HTTPException):
        await get_auth(_credentials(other_key, {"azp": _UNKNOWN}), db_session)

    assert _count("unknown") == before


@pytest.mark.parametrize(
    ("authorized_party", "logged"),
    [
        (7, "<invalid>"),
        ([_DASHBOARD], "<invalid>"),
        ({"origin": _DASHBOARD}, "<invalid>"),
        ("null", "<invalid>"),
        ("https://[::1", "<invalid>"),
        ("https://" + "a" * 5000, "<invalid>"),
        ("https://host.test\nforged line", "<invalid>"),
        (f"{_DASHBOARD}.other.test", f"{_DASHBOARD}.other.test"),
        (f"{_DASHBOARD}:8443", f"{_DASHBOARD}:8443"),
        ("https://person@mail.test:pw@host.test/path?token=secret", "<invalid>"),
        ("https://person:pw@host.test/path?token=secret", "https://host.test"),
        ("http://[::1]:3000", "http://[::1]:3000"),
        ("chrome-extension://abcdef", "chrome-extension://abcdef"),
    ],
)
def test_unexpected_values_are_accepted_in_report_mode_and_logged_safely(
    caplog: pytest.LogCaptureFixture, authorized_party: object, logged: str
) -> None:
    with caplog.at_level(logging.WARNING, logger=clerk_authorized_party.__name__):
        assert session_authorized_party_accepted({"sub": "user_private", "azp": authorized_party})

    assert [record.getMessage() for record in caplog.records] == [
        f"Clerk session token has an unknown origin: origin={logged} mode=report"
    ]


def test_unknown_origin_log_is_rate_limited(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    now = 1000.0
    monkeypatch.setattr(clerk_authorized_party, "monotonic", lambda: now)

    with caplog.at_level(logging.WARNING, logger=clerk_authorized_party.__name__):
        for index in range(100):
            session_authorized_party_accepted({"azp": _UNKNOWN})
            session_authorized_party_accepted({"azp": f"https://{index}.test"})
        assert len(caplog.records) == 20

        now += 300
        session_authorized_party_accepted({"azp": _UNKNOWN})
        assert len(caplog.records) == 21


def test_origin_settings() -> None:
    assert Settings(_env_file=None).clerk_authorized_party_mode == "report"
    assert Settings(
        _env_file=None, clerk_authorized_parties=[], web_origin="https://Dash.example.test/"
    ).session_authorized_parties == ["https://dash.example.test"]
    assert Settings(
        _env_file=None, clerk_authorized_parties=["https://Dash.example.test:443/"]
    ).session_authorized_parties == ["https://dash.example.test"]
    for invalid in ("", "https://dash.example.test/path", "dash.example.test"):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, clerk_authorized_parties=[invalid])
