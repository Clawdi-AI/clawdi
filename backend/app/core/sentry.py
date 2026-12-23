"""Sentry initialization — strictly opt-in.

If ``SENTRY_DSN`` is unset, this is a no-op: nothing imports Sentry, nothing
runs. That keeps the minimum-viable self-hosted deployment free of
telemetry dependencies.

When the DSN *is* set, we install the FastAPI + Starlette integrations and
scrub a conservative set of sensitive keys before events are sent.
"""

from __future__ import annotations

import logging
import re
from typing import TYPE_CHECKING, TypeGuard, cast

import httpx
from starlette.exceptions import HTTPException

from app.core.config import settings

if TYPE_CHECKING:
    from sentry_sdk.types import Breadcrumb, Event, Hint, SpanJSON

logger = logging.getLogger(__name__)

_SENSITIVE_KEYS = {
    "authorization",
    "cookie",
    "set_cookie",
    "x_api_key",
    "x_clawdi_token",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "session_token",
    "password",
    "secret",
    "api_key",
    "apikey",
    "private_key",
    "encryption_key",
    "vault_encryption_key",
}
_SENSITIVE_SUFFIXES = ("_token", "_secret", "_password", "_api_key", "_key")
_TELEGRAM_BOT_PATH_RE = re.compile(r"/(?P<prefix>file/)?bot\d+:[A-Za-z0-9_-]+/")


def init_sentry() -> None:
    if not settings.sentry_dsn:
        return

    try:
        import sentry_sdk
        from sentry_sdk.integrations.fastapi import FastApiIntegration
        from sentry_sdk.integrations.logging import LoggingIntegration
        from sentry_sdk.integrations.starlette import StarletteIntegration
    except ImportError:
        logger.warning("SENTRY_DSN is set but sentry-sdk is not installed — skipping init.")
        return

    sentry_sdk.init(
        dsn=settings.sentry_dsn,
        environment=settings.sentry_environment or settings.environment,
        release=settings.sentry_release or None,
        traces_sample_rate=settings.sentry_traces_sample_rate,
        data_collection={
            "user_info": False,
            "http_bodies": [],
            "stack_frame_variables": False,
            "graphql": {"document": False, "variables": False},
            "gen_ai": {"inputs": False, "outputs": False},
            "mcp": {"inputs": False, "outputs": False},
            "database_query_data": False,
            "queues": False,
            "http_headers": {
                "request": {
                    "mode": "denylist",
                    "terms": ["forwarded", "-ip", "remote-", "via", "-user"],
                },
            },
            "cookies": {"mode": "off"},
            "url_query_params": {"mode": "off"},
        },
        integrations=[
            FastApiIntegration(),
            StarletteIntegration(),
            LoggingIntegration(
                breadcrumb_level=logging.INFO, level=None, event_level=logging.ERROR
            ),
        ],
        before_send=_before_send,
        before_breadcrumb=_before_breadcrumb,
        before_send_span=_before_send_span,
    )


def _redact_telegram_bot_path(value: str) -> str:
    return _TELEGRAM_BOT_PATH_RE.sub(
        lambda match: f"/{match.group('prefix') or ''}bot[redacted]/",
        value,
    )


def _before_breadcrumb(breadcrumb: Breadcrumb, hint: Hint) -> Breadcrumb:
    data = breadcrumb.get("data")
    if data is not None:
        data = cast(dict[str, object], data)
        for key in ("url", "url.full"):
            value = data.get(key)
            if isinstance(value, str):
                data[key] = _redact_telegram_bot_path(value)
    message = breadcrumb.get("message")
    if isinstance(message, str):
        breadcrumb["message"] = _redact_telegram_bot_path(message)
    return breadcrumb


def _before_send_span(span: SpanJSON, hint: Hint) -> SpanJSON:
    span["name"] = _redact_telegram_bot_path(span["name"])
    if "attributes" in span:
        attributes = span["attributes"]
        for key in ("url.full", "url.path"):
            url = attributes.get(key)
            if isinstance(url, str):
                attributes[key] = _redact_telegram_bot_path(url)
    return span


def _before_send(event: Event, hint: Hint) -> Event | None:
    """Drop expected provider outages, then redact anything that looks like a credential.

    A log call groups its events into one issue, whatever the message says, by
    passing ``extra={"sentry_fingerprint": [...]}``.
    """
    if _is_provider_transport_failure(hint):
        return None
    fingerprint = getattr(hint.get("log_record"), "sentry_fingerprint", None)
    if isinstance(fingerprint, list):
        event["fingerprint"] = [str(part) for part in fingerprint]
    _scrub(event)
    return event


def _is_provider_transport_failure(hint: Hint) -> bool:
    # Routes answer an unreachable provider with a deliberate 502 chained from
    # the transport error; request logs still record it, but it is not an
    # application fault. Provider rejections and invalid responses carry no
    # transport cause and are still reported.
    exc_info = hint.get("exc_info")
    exc = exc_info[1] if exc_info else None
    return (
        isinstance(exc, HTTPException)
        and exc.status_code == 502
        and isinstance(exc.__cause__, httpx.TransportError)
    )


def _scrub(obj: object) -> object:
    if isinstance(obj, str):
        return _redact_telegram_bot_path(obj)
    if _is_object_dict(obj):
        for key, value in list(obj.items()):
            if _is_sensitive_key(key):
                obj[key] = "[redacted]"
            else:
                obj[key] = _scrub(value)
    elif _is_object_list(obj):
        for index, item in enumerate(obj):
            obj[index] = _scrub(item)
    return obj


def _is_object_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def _is_object_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def _is_sensitive_key(key: object) -> bool:
    if not isinstance(key, str):
        return False
    # Header names use dashes (X-Admin-Key); match them like snake_case keys.
    lowered = key.lower().replace("-", "_")
    if lowered in _SENSITIVE_KEYS:
        return True
    return any(lowered.endswith(suffix) for suffix in _SENSITIVE_SUFFIXES)
