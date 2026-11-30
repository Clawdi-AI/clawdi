import os
import subprocess
import sys
from pathlib import Path

import httpx
from sentry_sdk.types import Event, Hint, SpanJSON
from starlette.exceptions import HTTPException

from app.core.sentry import (
    _before_breadcrumb,
    _before_send,
    _before_send_span,
    _redact_telegram_bot_path,
)


def test_scrub_event_redacts_nested_credentials_without_changing_shape() -> None:
    payload: dict[object, object] = {
        "authorization": "exact-secret",
        "service_api_key": "suffix-secret",
        "headers": {
            "X-Admin-Key": "admin-secret",
            "Set-Cookie": "session",
            "X-Request-Id": "visible",
        },
        "items": [
            {"CLIENT_SECRET": "case-insensitive-secret", "label": "visible"},
            {7: {"access_token": "nested-secret", "display_name": "visible"}},
        ],
        "public_key_id": "visible",
    }
    event: Event = {"extra": {"payload": payload}}
    hint: Hint = {}

    result = _before_send(event, hint)

    assert result is event
    assert payload == {
        "authorization": "[redacted]",
        "service_api_key": "[redacted]",
        "headers": {
            "X-Admin-Key": "[redacted]",
            "Set-Cookie": "[redacted]",
            "X-Request-Id": "visible",
        },
        "items": [
            {"CLIENT_SECRET": "[redacted]", "label": "visible"},
            {7: {"access_token": "[redacted]", "display_name": "visible"}},
        ],
        "public_key_id": "visible",
    }


def _raised_hint(exc: HTTPException, cause: BaseException | None) -> Hint:
    try:
        raise exc from cause
    except HTTPException as raised:
        return {"exc_info": (type(raised), raised, raised.__traceback__)}


def test_before_send_drops_only_provider_transport_failures() -> None:
    unreachable = _raised_hint(
        HTTPException(502, "telegram api unreachable"), httpx.ConnectError("refused")
    )
    rejected = _raised_hint(HTTPException(502, "telegram bot token was rejected"), None)
    internal = _raised_hint(HTTPException(500, "failed"), httpx.ConnectError("refused"))

    assert _before_send({}, unreachable) is None
    assert _before_send({}, rejected) == {}
    assert _before_send({}, internal) == {}


def test_sentry_redacts_telegram_bot_tokens_in_error_events() -> None:
    event: Event = {
        "level": "error",
        "logentry": {
            "message": "Failed POST /bot123456:fixture/sendMessage with status %s",
            "formatted": "Failed POST /bot123456:fixture/sendMessage with status 500",
            "params": [500, "https://api.telegram.org/bot123456:fixture/sendMessage"],
        },
        "exception": {
            "values": [
                {
                    "type": "RuntimeError",
                    "value": "Failed to download /file/bot123456:fixture/photos/file.jpg",
                }
            ]
        },
    }

    assert _before_send(event, {}) is event
    assert event["logentry"] == {
        "message": "Failed POST /bot[redacted]/sendMessage with status %s",
        "formatted": "Failed POST /bot[redacted]/sendMessage with status 500",
        "params": [500, "https://api.telegram.org/bot[redacted]/sendMessage"],
    }
    assert event["exception"] == {
        "values": [
            {
                "type": "RuntimeError",
                "value": "Failed to download /file/bot[redacted]/photos/file.jpg",
            }
        ]
    }


def test_sentry_redacts_telegram_bot_tokens_in_httpx_breadcrumbs_and_spans() -> None:
    breadcrumb = {
        "message": "GET https://api.telegram.org/bot123456:secret/getMe",
        "data": {
            "url": "https://api.telegram.org/file/bot123456:secret/photos/file.jpg",
            "other": "visible",
        },
    }
    span: SpanJSON = {
        "trace_id": "0" * 32,
        "span_id": "0" * 16,
        "name": "GET https://api.telegram.org/bot123456:secret/sendMessage",
        "status": "ok",
        "is_segment": True,
        "start_timestamp": 1.0,
        "attributes": {
            "url.full": "https://api.telegram.org/file/bot123456:secret/document/file.pdf",
            "url.path": "/file/bot123456:secret/document/file.pdf",
            "sentry.op": "http.client",
        },
    }

    assert _before_breadcrumb(breadcrumb, {}) == {
        "message": "GET https://api.telegram.org/bot[redacted]/getMe",
        "data": {
            "url": "https://api.telegram.org/file/bot[redacted]/photos/file.jpg",
            "other": "visible",
        },
    }
    assert _before_send_span(span, {}) is span
    assert span["name"] == "GET https://api.telegram.org/bot[redacted]/sendMessage"
    assert span["attributes"] == {
        "url.full": "https://api.telegram.org/file/bot[redacted]/document/file.pdf",
        "url.path": "/file/bot[redacted]/document/file.pdf",
        "sentry.op": "http.client",
    }
    assert _redact_telegram_bot_path("https://example.test/bots/not-a-token/path") == (
        "https://example.test/bots/not-a-token/path"
    )


def test_disabled_sentry_does_not_import_sdk() -> None:
    completed = subprocess.run(
        [
            sys.executable,
            "-X",
            "importtime",
            "-c",
            "from app.core.sentry import init_sentry; init_sentry()",
        ],
        check=False,
        capture_output=True,
        cwd=Path(__file__).resolve().parents[1],
        env=os.environ | {"SENTRY_DSN": ""},
        text=True,
        timeout=30,
    )

    assert completed.returncode == 0, completed.stderr
    assert "sentry_sdk" not in completed.stderr
