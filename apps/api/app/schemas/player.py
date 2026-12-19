"""Player state and queue schemas for realtime data."""

import uuid

from pydantic import BaseModel, Field


class QueueTrackResponse(BaseModel):
    position: int = 0
    queue_id: str | None = None
    track_title: str = ""
    track_author: str | None = None
    track_url: str = ""
    track_identifier: str | None = None
    source: str | None = None
    duration_ms: int | None = None
    artwork_url: str | None = None
    requested_by: str | None = None


class PlayerStateResponse(BaseModel):
    guild_id: str
    is_playing: bool = False
    is_paused: bool = False
    is_buffering: bool = False
    buffer_progress: int = 0
    preload_mode: bool = True
    current_track: QueueTrackResponse | None = None
    position_ms: int = 0
    volume: int = 80
    loop_mode: str = "off"
    queue: list[QueueTrackResponse] = []
    queue_length: int = 0


def normalize_bot_state(raw: dict) -> dict:
    """Convert bot's camelCase state to API snake_case format."""

    def normalize_track(t: dict, idx: int = 0) -> dict:
        return {
            "position": t.get("position", idx),
            "queue_id": t.get("queueId", t.get("queue_id")),
            "track_title": t.get("title", t.get("track_title", "")),
            "track_author": t.get("author", t.get("track_author")),
            "track_url": t.get("url", t.get("track_url", "")),
            "track_identifier": t.get("identifier", t.get("track_identifier")),
            "source": t.get("source"),
            "duration_ms": t.get("duration", t.get("duration_ms")),
            "artwork_url": t.get("artworkUrl", t.get("artwork_url")),
            "requested_by": t.get("requestedBy", t.get("requested_by")),
        }

    current = raw.get("currentTrack") or raw.get("current_track")
    queue_raw = raw.get("queue", [])

    return {
        "guild_id": raw.get("guildId", raw.get("guild_id", "")),
        "is_playing": raw.get("isPlaying", raw.get("is_playing", False)),
        "is_paused": raw.get("isPaused", raw.get("is_paused", False)),
        "is_buffering": bool(raw.get("isBuffering", raw.get("is_buffering", False))),
        "buffer_progress": max(0, min(100, int(raw.get("bufferProgress", raw.get("buffer_progress", 0)) or 0))),
        "preload_mode": bool(raw.get("preloadMode", raw.get("preload_mode", True))),
        "current_track": normalize_track(current) if current else None,
        "position_ms": raw.get("positionMs", raw.get("position_ms", 0)),
        "volume": raw.get("volume", 80),
        "loop_mode": raw.get("loopMode", raw.get("loop_mode", "off")),
        "queue": [normalize_track(t, i) for i, t in enumerate(queue_raw)],
        "queue_length": len(queue_raw),
    }


def normalize_bot_message(raw: object) -> dict:
    """Validate command acknowledgements and normalize only player-state messages."""
    if not isinstance(raw, dict):
        raise ValueError("Bot message must be an object")
    if raw.get("type") != "command_result":
        return normalize_bot_state(raw)

    request_id = raw.get("request_id")
    if not isinstance(request_id, str):
        raise ValueError("Command result request_id is required")
    try:
        request_id = str(uuid.UUID(request_id))
    except ValueError as exc:
        raise ValueError("Command result request_id must be a UUID") from exc
    if not isinstance(raw.get("ok"), bool):
        raise ValueError("Command result ok must be a boolean")

    result = {
        "type": "command_result",
        "request_id": request_id,
        "ok": raw["ok"],
    }
    error = raw.get("error")
    if isinstance(error, str) and error:
        result["error"] = error[:500]
    return result
