"""Discord REST proxy paths, asserted on the URL the locked httpx puts on the wire."""

from __future__ import annotations

from collections.abc import AsyncIterator
from urllib.parse import quote
from uuid import UUID

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException

from app.models.channel import ChannelAccount
from app.routes.channel_routers import shared
from app.services import channels
from app.services.discord_rate_limiter import discord_rate_limiter
from tests.channel_helpers import (
    DISCORD_TEST_APPLICATION_ID,
    _create_paired_discord_channel,
    _record_discord_interaction,
)
from tests.test_channels_delivery import (
    _verified_discord_guild_membership as _verified_discord_guild_membership,
)

pytestmark = pytest.mark.committed_db

CHANNEL = "111111111111111111"
GUILD = "222222222222222222"
MESSAGE = "333333333333333333"
USER = "444444444444444444"
INTERACTION = "555555555555555555"
TOKEN = "aW50ZXJhY3Rpb24:token_-1"
APP = DISCORD_TEST_APPLICATION_ID
REACTIONS = f"channels/{CHANNEL}/messages/{MESSAGE}/reactions"
PREFIXES = ("/v1/channels/discord/v10", "/v1/channels/discord/api/v10")


@pytest_asyncio.fixture
async def wire(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[list[httpx.Request]]:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200,
            json={"id": "ok"},
            headers={
                "x-ratelimit-limit": "5",
                "x-ratelimit-remaining": "4",
                "x-ratelimit-reset-after": "60",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as provider_client:
        monkeypatch.setattr(channels, "_channel_provider_http_client", provider_client)
        discord_rate_limiter.reset()
        yield requests
        discord_rate_limiter.reset()


@pytest_asyncio.fixture
async def paired(client: httpx.AsyncClient, channel_agent) -> dict[str, str]:
    """Request before ``wire``: pairing uses the suite's own provider stubs."""
    created = await _create_paired_discord_channel(
        client, name="discord-proxy-paths", channel_id=CHANNEL, guild_id=GUILD
    )
    recorded = await _record_discord_interaction(
        client,
        created=created,
        interaction_id=INTERACTION,
        token=TOKEN,
        application_id=APP,
        channel_id=CHANNEL,
        guild_id=GUILD,
    )
    assert recorded.status_code == 202, recorded.text
    return created


# (method, path as the client library sends it, path expected at Discord)
VALID_REQUESTS = [
    ("GET", f"channels/{CHANNEL}", None),
    ("GET", f"channels/{CHANNEL}/messages?limit=50&before={MESSAGE}", None),
    ("POST", f"channels/{CHANNEL}/messages", None),
    ("PATCH", f"channels/{CHANNEL}/messages/{MESSAGE}", None),
    ("DELETE", f"channels/{CHANNEL}/messages/{MESSAGE}", None),
    ("POST", f"channels/{CHANNEL}/typing", None),
    ("PUT", f"channels/{CHANNEL}/pins/{MESSAGE}", None),
    ("POST", f"channels/{CHANNEL}/threads", None),
    ("POST", f"channels/{CHANNEL}/messages/{MESSAGE}/threads", None),
    ("PUT", f"channels/{CHANNEL}/thread-members/@me", None),
    ("GET", f"guilds/{GUILD}?with_counts=true", None),
    ("GET", f"guilds/{GUILD}/threads/active", None),
    ("GET", f"guilds/{GUILD}/members/search?query=a%26b&limit=5", None),
    ("PUT", f"guilds/{GUILD}/members/{USER}/roles/{MESSAGE}", None),
    # Unicode emoji, with and without a variation selector or joiner.
    ("PUT", f"{REACTIONS}/%F0%9F%91%80/@me", None),
    ("PUT", f"{REACTIONS}/%E2%9D%A4%EF%B8%8F/@me", None),
    ("PUT", f"{REACTIONS}/%F0%9F%91%A8%E2%80%8D%F0%9F%92%BB/@me", None),
    # Custom emoji: OpenClaw and discord.py escape the colon.
    ("PUT", f"{REACTIONS}/party:{USER}/@me", None),
    ("PUT", f"{REACTIONS}/party%3A{USER}/@me", f"{REACTIONS}/party:{USER}/@me"),
    ("DELETE", f"{REACTIONS}/a%3Aparty%3A{USER}/{USER}", f"{REACTIONS}/a:party:{USER}/{USER}"),
    # Keycap emoji: discord.py escapes ``*``; discord-api-types escapes the rest twice.
    ("PUT", f"{REACTIONS}/%23%EF%B8%8F%E2%83%A3/@me", None),
    ("GET", f"{REACTIONS}/%23%E2%83%A3?limit=100", None),
    ("PUT", f"{REACTIONS}/*%EF%B8%8F%E2%83%A3/@me", None),
    ("PUT", f"{REACTIONS}/%2A%EF%B8%8F%E2%83%A3/@me", f"{REACTIONS}/*%EF%B8%8F%E2%83%A3/@me"),
    (
        "PUT",
        f"{REACTIONS}/*%25EF%25B8%258F%25E2%2583%25A3/@me",
        f"{REACTIONS}/*%EF%B8%8F%E2%83%A3/@me",
    ),
    ("POST", f"interactions/{INTERACTION}/{TOKEN}/callback", None),
    ("POST", f"interactions/{INTERACTION}/{TOKEN}/callback?with_response=true", None),
    ("POST", f"webhooks/{APP}/{TOKEN}?wait=true&thread_id={CHANNEL}", None),
    (
        "POST",
        f"webhooks/{APP}/{quote(TOKEN, safe='')}?wait=true",
        f"webhooks/{APP}/{TOKEN}?wait=true",
    ),
    ("GET", f"webhooks/{APP}/{TOKEN}/messages/@original", None),
    (
        "PATCH",
        f"webhooks/{APP}/{TOKEN}/messages/%40original",
        f"webhooks/{APP}/{TOKEN}/messages/@original",
    ),
    ("DELETE", f"webhooks/{APP}/{TOKEN}/messages/{MESSAGE}", None),
    # Tolerated spellings are sent in canonical form.
    ("GET", f"/channels/{CHANNEL}//messages/", f"channels/{CHANNEL}/messages"),
    # Escaped delimiters stay inside their segment.
    ("GET", f"channels/{CHANNEL}/messages%3Flimit=1", None),
    ("GET", f"channels/{CHANNEL}/messages/50%25", None),
]


@pytest.mark.asyncio
async def test_valid_client_paths_reach_discord_unchanged(
    client: httpx.AsyncClient, paired: dict[str, str], wire: list[httpx.Request]
) -> None:
    headers = {"Authorization": f"Bot {paired['agent_token']}"}
    for prefix in PREFIXES:
        for method, path, expected in VALID_REQUESTS:
            wire.clear()
            discord_rate_limiter.reset()
            response = await client.request(
                method,
                f"{prefix}/{path}",
                headers=headers,
                json=None if method in {"GET", "DELETE"} else {"content": "x"},
            )
            assert response.status_code == 200, (method, path, response.text)
            assert [(r.method, str(r.url)) for r in wire] == [
                (method, f"https://discord.com/api/v10/{expected or path}")
            ]


REJECTED_PATHS = [
    path.replace("..", dots)
    for dots in ("%2e%2e", "%2E.", "%2e", "%252e%252e", "%25252e%25252e")
    for path in (
        "../users/@me",
        f"channels/../{USER}",
        f"channels/{CHANNEL}/../{USER}/messages",
        f"channels/{CHANNEL}/messages/..",
        f"channels/{CHANNEL}%2F..%2F{USER}/messages",
        f"channels/{CHANNEL}%252F..%252F{USER}/messages",
        f"channels/{CHANNEL}%5C..%5C{USER}/messages",
        f"channels/{CHANNEL}/messages/{MESSAGE}/reactions/../@me",
        f"guilds/{GUILD}/../{USER}/channels",
        f"interactions/{INTERACTION}/{TOKEN}/callback/../../x",
        f"webhooks/{APP}/{TOKEN}/../../../users/@me",
        f"webhooks/{APP}/{TOKEN}/messages/..",
    )
] + [
    f"channels/{CHANNEL}/messages%5Cx",
    f"channels/{CHANNEL}/messages%255Cx",
    f"channels/{CHANNEL}/messages%252Fx",
    f"channels/{CHANNEL}/messages%00",
]


@pytest.mark.asyncio
async def test_ambiguous_paths_are_rejected_before_authentication(
    client: httpx.AsyncClient, wire: list[httpx.Request]
) -> None:
    for prefix in PREFIXES:
        for path in REJECTED_PATHS:
            response = await client.get(f"{prefix}/{path}")
            assert response.status_code == 403, path
            assert response.json() == {"code": 50001, "message": "Missing Access"}
    assert wire == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        f"channels/{CHANNEL}/../{USER}",
        f"channels/{CHANNEL}/./messages",
        "../users/@me",
        f"channels/{CHANNEL}/..",
        f"channels/{CHANNEL}\\..\\{USER}",
    ],
)
async def test_provider_boundary_rejects_raw_dot_segments(
    path: str, wire: list[httpx.Request]
) -> None:
    # HTTP clients collapse raw dot segments themselves, so exercise the shared boundary.
    with pytest.raises(HTTPException) as caught:
        await shared.request_discord_provider(account=ChannelAccount(), method="GET", path=path)
    assert caught.value.status_code == 403
    assert wire == []


@pytest.mark.asyncio
async def test_message_reference_channel_must_be_one_segment(
    client: httpx.AsyncClient, paired: dict[str, str], wire: list[httpx.Request]
) -> None:
    for channel_id in (f"{CHANNEL}/../{USER}", f"{USER}/messages", f"{USER}?x=1/", ".."):
        response = await client.post(
            f"{PREFIXES[0]}/channels/{CHANNEL}/messages",
            headers={"Authorization": f"Bot {paired['agent_token']}"},
            json={
                "content": "x",
                "message_reference": {"channel_id": channel_id, "message_id": MESSAGE},
            },
        )
        assert response.status_code == 404, response.text
        assert response.json() == {"code": 10008, "message": "Unknown Message"}
    assert wire == []


@pytest.mark.asyncio
async def test_rate_limit_bucket_keeps_the_decoded_route_key(
    client: httpx.AsyncClient, paired: dict[str, str], wire: list[httpx.Request]
) -> None:
    response = await client.put(
        f"{PREFIXES[0]}/{REACTIONS}/%F0%9F%91%80/@me",
        headers={"Authorization": f"Bot {paired['agent_token']}"},
    )
    assert response.status_code == 200
    account_scope = str(UUID(paired["id"]))
    bucket = discord_rate_limiter.inspect(account_scope, "PUT", f"/{REACTIONS}/👀/@me")
    assert bucket is not None
    assert bucket.remaining == 4
