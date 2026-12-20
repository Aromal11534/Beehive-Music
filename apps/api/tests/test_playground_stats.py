"""Unit tests for the /api/v1/stats/playground endpoint."""

import json
from unittest.mock import AsyncMock

import pytest

from app.api.v1.endpoints import stats as stats_endpoints
from app.models.guild import DiscordGuild, UserGuildAccess
from app.models.user import User


@pytest.mark.asyncio
async def test_playground_returns_only_accessible_servers_and_streaming_flags(monkeypatch):
    user = User(id=7, username="listener", display_name="Listener", password_hash="x", is_admin=False)
    accesses = [
        UserGuildAccess(
            id=1,
            user_id=7,
            guild_id=10,
            role="dj",
            guild=DiscordGuild(id=10, discord_guild_id="1001", name="Alpha"),
        ),
        UserGuildAccess(
            id=2,
            user_id=7,
            guild_id=20,
            role="viewer",
            guild=DiscordGuild(id=20, discord_guild_id="2002", name="Beta"),
        ),
    ]

    monkeypatch.setattr(
        stats_endpoints,
        "GuildService",
        lambda _db: type("Stub", (), {"get_user_guilds": AsyncMock(return_value=accesses)})(),
    )
    fake_redis = type(
        "FakeRedis",
        (),
        {
            "get": AsyncMock(
                return_value=json.dumps({
                    "nodes": [
                        {
                            "name": "au-ovh",
                            "label": "Sydney (OVH)",
                            "region": "au",
                            "country": "AU",
                            "location": "Sydney, Australia",
                            "data_center": "OVH AU",
                            "architecture": "x86_64",
                            "connected": True,
                            "online": True,
                            "score": 92.4,
                            "active_players": 1,
                            "max_players": 40,
                        }
                    ],
                    "assignments": {"1001": "au-ovh"},
                })
            ),
            "mget": AsyncMock(
                return_value=[
                    json.dumps({
                        "isPlaying": True,
                        "isPaused": False,
                        "currentTrack": {"title": "Song A", "author": "Artist A"},
                        "queue": [{}, {}],
                    }),
                    json.dumps({
                        "isPlaying": False,
                        "isPaused": True,
                        "currentTrack": {"title": "Song B"},
                        "queue": [],
                    }),
                ]
            ),
        },
    )()
    monkeypatch.setattr(stats_endpoints, "redis_client", fake_redis)

    resp = await stats_endpoints.get_playground_topology(current_user=user, db=object())

    assert resp.device.total_servers == 2
    assert resp.device.active_streams == 1
    assert resp.device.architecture
    assert resp.device.location
    assert resp.device.data_center
    assert resp.device.country
    assert len(resp.nodes) == 1
    assert resp.nodes[0].name == "au-ovh"
    assert [s.discord_guild_id for s in resp.servers] == ["1001", "2002"]
    assert resp.servers[0].is_streaming is True
    assert resp.servers[0].assigned_node == "au-ovh"
    assert resp.servers[0].current_track_title == "Song A"
    assert resp.servers[0].queue_length == 2
    assert resp.servers[1].is_streaming is False
    assert resp.servers[1].is_paused is True
    fake_redis.mget.assert_awaited_once_with(["player_state:1001", "player_state:2002"])
