"""Check which web app a verified Clerk session token was issued for.

Clerk copies the `Origin` header of the sign-in request into the `azp` claim and
omits it when that header is empty, as in native apps:
https://clerk.com/docs/guides/sessions/manual-jwt-verification

The check is in memory only and never raises. It rejects a token only when
`CLERK_AUTHORIZED_PARTY_MODE=enforce`.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping
from time import monotonic

from app.core.config import settings
from app.services.metrics import record_clerk_session_origin

logger = logging.getLogger(__name__)

_LOG_WINDOW_SECONDS = 300.0
_MAX_LOGGED_ORIGINS_PER_WINDOW = 20
_MAX_CLAIM_LENGTH = 512
_ORIGIN_RE = re.compile(
    r"([a-z][a-z0-9+.-]{0,31}://)(?:[^/?#@]*@)?"
    r"((?:[a-z0-9._-]{1,253}|\[[0-9a-f:.]{2,45}\])(?::[0-9]{1,5})?)(?:[/?#]|$)"
)


def _loggable_origin(authorized_party: object) -> str:
    """Return only scheme, host and port, or a fixed placeholder."""
    if not isinstance(authorized_party, str) or len(authorized_party) > _MAX_CLAIM_LENGTH:
        return "<invalid>"
    match = _ORIGIN_RE.match(authorized_party.lower())
    return f"{match[1]}{match[2]}" if match else "<invalid>"


class _UnknownOriginLog:
    """Log each unknown origin once per window, with a cap on distinct origins."""

    def __init__(self) -> None:
        self._window_started = 0.0
        self._logged: set[str] = set()

    def record(self, origin: str) -> None:
        now = monotonic()
        if now - self._window_started >= _LOG_WINDOW_SECONDS:
            self._window_started = now
            self._logged.clear()
        if origin in self._logged or len(self._logged) >= _MAX_LOGGED_ORIGINS_PER_WINDOW:
            return
        self._logged.add(origin)
        logger.warning(
            "Clerk session token has an unknown origin: origin=%s mode=%s",
            origin,
            settings.clerk_authorized_party_mode,
        )


_unknown_origin_log = _UnknownOriginLog()


def session_authorized_party_accepted(payload: Mapping[str, object]) -> bool:
    """Record the token's origin and say whether the current mode accepts it.

    Call this only for a session token whose signature is already verified.
    """
    authorized_party = payload.get("azp")
    if authorized_party is None or authorized_party == "":
        record_clerk_session_origin("missing")
        return True
    if (
        isinstance(authorized_party, str)
        and authorized_party in settings.session_authorized_parties
    ):
        record_clerk_session_origin("allowed")
        return True
    record_clerk_session_origin("unknown")
    _unknown_origin_log.record(_loggable_origin(authorized_party))
    return settings.clerk_authorized_party_mode != "enforce"
