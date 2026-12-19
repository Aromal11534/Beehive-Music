from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.api.v1.endpoints import player
from app.websocket.manager import ConnectionManager


@pytest.mark.parametrize("command", [
    {"action": "move", "from": 1, "to": 0, "queue_id": "a", "target_queue_id": "b"},
    {"action": "remove", "index": 1, "queue_id": "a"},
    {"action": "jump", "index": 0, "queue_id": "b"},
])
def test_queue_command_preserves_item_ids(command):
    payload = {**command, "request_id": str(uuid4())}
    assert player._validated_web_command(payload) == payload
    with pytest.raises(ValueError, match="Invalid queue_id"):
        player._validated_web_command({**payload, "queue_id": ""})


@pytest.mark.asyncio
async def test_broadcast_survives_listener_disconnect_during_send():
    manager = ConnectionManager()
    leaving, remaining = AsyncMock(), AsyncMock()
    await manager.connect(leaving, "guild")
    await manager.connect(remaining, "guild")

    async def leave_during_send(_message):
        manager.disconnect(leaving, "guild")

    leaving.send_text.side_effect = leave_during_send
    await manager.broadcast_to_guild("guild", {"volume": 50})

    remaining.send_text.assert_awaited_once()
    assert manager.active_connections["guild"] == {remaining}


@pytest.mark.asyncio
async def test_initial_state_failure_removes_registered_socket(monkeypatch):
    manager = ConnectionManager()
    monkeypatch.setattr(player, "ws_manager", manager)
    monkeypatch.setattr(player, "_authenticate_ws", AsyncMock(return_value=object()))
    monkeypatch.setattr(player.redis_client, "get", AsyncMock(side_effect=ConnectionError))

    with pytest.raises(ConnectionError):
        await player.player_websocket(AsyncMock(), "guild", "token")

    assert not manager.active_connections


def test_normalize_bot_state_forwards_and_clamps_buffering_fields():
    from app.schemas.player import normalize_bot_state

    normalized = normalize_bot_state({
        "guildId": "123",
        "isPlaying": False,
        "isPaused": False,
        "isBuffering": True,
        "bufferProgress": 140,
        "currentTrack": {"title": "Song", "url": "https://example.com"},
        "queue": [],
    })
    assert normalized["is_buffering"] is True
    assert normalized["buffer_progress"] == 100

    clamped_low = normalize_bot_state({
        "guildId": "123",
        "isBuffering": False,
        "bufferProgress": -5,
        "queue": [],
    })
    assert clamped_low["is_buffering"] is False
    assert clamped_low["buffer_progress"] == 0
    assert clamped_low["preload_mode"] is True

    instant = normalize_bot_state({
        "guildId": "123",
        "preloadMode": False,
        "queue": [],
    })
    assert instant["preload_mode"] is False

    cmd = player._validated_web_command({"action": "preload_mode", "value": False, "request_id": str(uuid4())})
    assert cmd["action"] == "preload_mode"
    assert cmd["value"] is False
    with pytest.raises(ValueError, match="Preload mode must be a boolean"):
        player._validated_web_command({"action": "preload_mode", "value": "yes", "request_id": str(uuid4())})
