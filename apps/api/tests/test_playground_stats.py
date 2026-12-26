"""Unit tests for the /api/v1/stats/playground and override endpoints."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import stats as stats_endpoints
from app.models.guild import DiscordGuild, UserGuildAccess
from app.models.user import User


def _fake_request(country: str | None = "IN"):
    headers = {"cf-ipcountry": country} if country else {}
    return SimpleNamespace(headers=headers)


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
                            "cpu_percent": 15.0,
                            "ram_avail_mb": 20000,
                            "ram_total_mb": 31877,
                            "disk_avail_gb": 300.0,
                            "active_players": 1,
                            "max_players": 40,
                        },
                        {
                            "name": "in-oci",
                            "label": "Mumbai (Oracle Cloud)",
                            "region": "in",
                            "country": "IN",
                            "location": "Mumbai, India",
                            "data_center": "OCI ap-mumbai-1",
                            "architecture": "aarch64",
                            "connected": True,
                            "online": True,
                            "score": 70.0,
                            "cpu_percent": 25.0,
                            "ram_avail_mb": 8000,
                            "ram_total_mb": 11927,
                            "disk_avail_gb": 150.0,
                            "active_players": 12,
                            "max_players": 15,
                        },
                    ],
                    "assignments": {"1001": "au-ovh"},
                })
            ),
            "mget": AsyncMock(
                side_effect=[
                    [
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
                    ],
                    [None, "in-oci"],
                ]
            ),
            "ttl": AsyncMock(return_value=18000),
        },
    )()
    monkeypatch.setattr(stats_endpoints, "redis_client", fake_redis)

    resp = await stats_endpoints.get_playground_topology(
        request=_fake_request("IN"),
        current_user=user,
        db=object(),
    )

    assert resp.viewer_country == "IN"
    assert resp.viewer_region == "in"
    assert resp.device.total_servers == 2
    assert resp.device.active_streams == 1
    assert len(resp.nodes) == 2
    au_node = next(n for n in resp.nodes if n.name == "au-ovh")
    in_node = next(n for n in resp.nodes if n.name == "in-oci")
    assert in_node.client_rtt_ms == 30.0
    assert in_node.client_rtt_estimated is True
    assert in_node.override_allowed is False
    assert in_node.override_cap == 12
    assert "override cap" in (in_node.override_block_reason or "").lower()
    assert au_node.client_rtt_ms == 177.0
    assert au_node.override_allowed is True
    assert au_node.override_cap == 32

    assert [s.discord_guild_id for s in resp.servers] == ["1001", "2002"]
    assert resp.servers[0].is_streaming is True
    assert resp.servers[0].assigned_node == "au-ovh"
    assert resp.servers[0].recommended_node == "in-oci"
    assert resp.servers[1].is_streaming is False
    assert resp.servers[1].is_paused is True
    assert resp.servers[1].override_node == "in-oci"
    assert resp.servers[1].override_fallback_active is True
    assert resp.servers[1].override_ttl_s == 18000


@pytest.mark.asyncio
async def test_override_rejects_overloaded_node_and_respects_cooldown_and_reset(monkeypatch):
    user = User(id=7, username="listener", display_name="Listener", password_hash="x", is_admin=False)
    monkeypatch.setattr(stats_endpoints, "require_guild_access_by_discord_id", AsyncMock(return_value=object()))

    store = {
        "beehive:cluster:nodes": json.dumps({
            "nodes": [
                {
                    "name": "in-oci",
                    "connected": True,
                    "yt_blocked": False,
                    "cpu_percent": 82.0,
                    "ram_avail_mb": 4000,
                    "ram_total_mb": 11927,
                    "disk_avail_gb": 100.0,
                    "frame_deficit_ratio": 0.0,
                    "active_players": 1,
                    "max_players": 15,
                },
                {
                    "name": "au-ovh",
                    "connected": True,
                    "yt_blocked": False,
                    "cpu_percent": 10.0,
                    "ram_avail_mb": 20000,
                    "ram_total_mb": 31877,
                    "disk_avail_gb": 300.0,
                    "frame_deficit_ratio": 0.0,
                    "active_players": 0,
                    "max_players": 40,
                },
            ],
            "assignments": {},
        })
    }
    fake_redis = type(
        "FakeRedis",
        (),
        {
            "get": AsyncMock(side_effect=lambda k: store.get(k)),
            "set": AsyncMock(side_effect=lambda k, v, ex=None: store.__setitem__(k, v)),
            "delete": AsyncMock(side_effect=lambda k: store.pop(k, None)),
            "ttl": AsyncMock(side_effect=lambda k: 20 if k in store else -2),
        },
    )()
    monkeypatch.setattr(stats_endpoints, "redis_client", fake_redis)

    # High CPU blocked by guardrails
    with pytest.raises(HTTPException) as exc_info:
        await stats_endpoints.set_playground_node_override(
            stats_endpoints.NodeOverrideRequest(guild_id="1001", node_name="in-oci"),
            current_user=user,
            db=object(),
        )
    assert exc_info.value.status_code == 409

    # Healthy node succeeds and sets cooldown
    ok = await stats_endpoints.set_playground_node_override(
        stats_endpoints.NodeOverrideRequest(guild_id="1001", node_name="au-ovh"),
        current_user=user,
        db=object(),
    )
    assert ok.override_node == "au-ovh"
    assert store["beehive:guild:1001:node_override"] == "au-ovh"

    # Immediate re-pin rejected by 30s cooldown
    with pytest.raises(HTTPException) as exc_cd:
        await stats_endpoints.set_playground_node_override(
            stats_endpoints.NodeOverrideRequest(guild_id="1001", node_name="au-ovh"),
            current_user=user,
            db=object(),
        )
    assert exc_cd.value.status_code == 429

    # Resetting to Auto is always allowed immediately
    cleared = await stats_endpoints.set_playground_node_override(
        stats_endpoints.NodeOverrideRequest(guild_id="1001", node_name=None),
        current_user=user,
        db=object(),
    )
    assert cleared.override_node is None
    assert "beehive:guild:1001:node_override" not in store
