"""Player state endpoints — read player state from Redis."""

import asyncio
import io
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import uuid
from enum import Enum
from pathlib import Path
from typing import Optional
from urllib.parse import parse_qs, quote, urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect, Query, status
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import async_session_factory, get_db
from app.core.rate_limit import limiter
from app.core.redis import redis_client
from app.core.security import decode_access_token
from app.api.v1.deps import get_current_user, require_guild_access_by_discord_id
from app.schemas.player import PlayerStateResponse, normalize_bot_state
from app.websocket.manager import ws_manager
from app.models.user import User
from app.models.guild import ServerSettings
from app.services.user_service import UserService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/player", tags=["Player"])


# ── Typed request models ────────────────────────────────

class SearchRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=500)
    guild_id: str = Field(..., min_length=1, max_length=20)


class TrackData(BaseModel):
    """Validated track data from web panel — prevents untyped dict injection."""
    encoded: Optional[str] = None
    title: str = Field(..., min_length=1, max_length=500)
    author: str = Field(default="Unknown", max_length=500)
    url: Optional[str] = Field(default=None, max_length=2048)
    identifier: Optional[str] = Field(default=None, max_length=500)
    duration: int = Field(default=0, ge=0)
    artwork_url: Optional[str] = Field(default=None, max_length=2048)
    source: Optional[str] = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def require_resolvable_reference(self):
        # Encoded Lavalink payloads alone cannot be policy-checked against fresh
        # source metadata, so web playback must provide a resolvable reference.
        if not self.url and not self.identifier:
            raise ValueError("Track URL or identifier is required")
        return self


class PlayAction(str, Enum):
    play = "play"
    queue = "queue"


class LoopMode(str, Enum):
    off = "off"
    track = "track"
    queue = "queue"


class PlayRequest(BaseModel):
    guild_id: str = Field(..., min_length=1, max_length=20)
    track: Optional[TrackData] = None
    tracks: Optional[list[TrackData]] = Field(None, max_length=1000)
    action: PlayAction = PlayAction.play
    loop_mode: Optional[LoopMode] = None

    @model_validator(mode="after")
    def require_tracks(self):
        if self.track is None and not self.tracks:
            raise ValueError("A track or non-empty tracks list is required")
        if self.track is not None and self.tracks:
            raise ValueError("Provide either track or tracks, not both")
        return self


SIMPLE_WEB_COMMANDS = {
    "pause",
    "resume",
    "skip",
    "previous",
    "shuffle",
    "clear",
    "stop",
    "reload",
}


def _validated_web_command(payload: object) -> dict:
    """Allow only bounded player commands; destructive guild actions use REST."""
    if not isinstance(payload, dict):
        raise ValueError("Command must be an object")
    raw_request_id = payload.get("request_id")
    if not isinstance(raw_request_id, str):
        raise ValueError("Command request_id is required")
    try:
        request_id = str(uuid.UUID(raw_request_id))
    except (ValueError, AttributeError) as exc:
        raise ValueError("Command request_id must be a UUID") from exc

    def result(command: dict, *queue_id_fields: str) -> dict:
        for field in queue_id_fields:
            if field in payload:
                entry_id = payload[field]
                if not isinstance(entry_id, str) or not 1 <= len(entry_id) <= 128:
                    raise ValueError(f"Invalid {field}")
                command[field] = entry_id
        command["request_id"] = request_id
        return command

    action = payload.get("action")
    if action in SIMPLE_WEB_COMMANDS:
        return result({"action": action})
    if action == "volume":
        value = payload.get("value")
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 100:
            raise ValueError("Volume must be between 0 and 100")
        return result({"action": action, "value": float(value)})
    if action == "seek":
        value = payload.get("value")
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
            raise ValueError("Seek position must be non-negative")
        return result({"action": action, "value": int(value)})
    if action == "loop":
        value = payload.get("value")
        if value not in {"off", "track", "queue"}:
            raise ValueError("Invalid loop mode")
        return result({"action": action, "value": value})
    if action == "preload_mode":
        value = payload.get("value")
        if not isinstance(value, bool):
            raise ValueError("Preload mode must be a boolean")
        return result({"action": action, "value": value})
    if action in {"remove", "jump"}:
        index = payload.get("index")
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise ValueError("Queue index must be a non-negative integer")
        return result({"action": action, "index": index}, "queue_id")
    if action == "move":
        from_index = payload.get("from")
        to_index = payload.get("to")
        if any(
            isinstance(value, bool) or not isinstance(value, int) or value < 0
            for value in (from_index, to_index)
        ):
            raise ValueError("Queue indexes must be non-negative integers")
        return result({"action": action, "from": from_index, "to": to_index}, "queue_id", "target_queue_id")
    raise ValueError("Unsupported player command")


def _valid_request_id(payload: object) -> str | None:
    """Return a canonical request ID when an invalid command can be acknowledged."""
    if not isinstance(payload, dict) or not isinstance(payload.get("request_id"), str):
        return None
    try:
        return str(uuid.UUID(payload["request_id"]))
    except (ValueError, AttributeError):
        return None


async def _record_region_hint(request: Request, guild_id: str) -> None:
    country = (request.headers.get("cf-ipcountry") or "").strip().upper()
    if len(country) == 2 and country.isalpha() and country not in {"XX", "T1"}:
        try:
            await redis_client.set(f"beehive:guild:{guild_id}:region_hint", country, ex=86400)
        except Exception:
            pass


# ── Endpoints ────────────────────────────────────────────

@router.get("/{guild_id}", response_model=PlayerStateResponse)
async def get_player_state(
    guild_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Get the current player state for a guild from Redis."""
    await require_guild_access_by_discord_id(guild_id, current_user, db)
    state_raw = await redis_client.get(f"player_state:{guild_id}")
    if state_raw:
        raw = json.loads(state_raw)
        normalized = normalize_bot_state(raw)
        return PlayerStateResponse(**normalized)
    return PlayerStateResponse(guild_id=guild_id)


@router.post("/search")
@limiter.limit("30/minute")
async def search_tracks(
    request: Request,
    data: SearchRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Search for tracks via the bot's Lavalink connection."""
    await require_guild_access_by_discord_id(data.guild_id, current_user, db)
    await _record_region_hint(request, data.guild_id)
    request_id = str(uuid.uuid4())
    result_key = f"search_result:{request_id}"

    # Publish search request for the bot
    subscribers = await redis_client.publish("bot_search:request", json.dumps({
        "request_id": request_id,
        "query": data.query,
        "guild_id": data.guild_id,
    }))
    if subscribers < 1:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Music bot is unavailable.",
        )

    # Use BLPOP on a list key for efficient waiting instead of polling with sleep.
    # The bot writes results to a Redis key; we poll with a single BLPOP that
    # blocks server-side while Lavalink tries bounded local/fallback nodes,
    # avoiding repeated client/API polling round-trips.
    result = await redis_client.blpop(f"search_ready:{request_id}", timeout=40)
    if result:
        search_data = await redis_client.get(result_key)
        if search_data:
            await redis_client.delete(result_key)
            return json.loads(search_data)

    # Fallback: check if result was written without the signal (backward compat)
    fallback = await redis_client.get(result_key)
    if fallback:
        await redis_client.delete(result_key)
        return json.loads(fallback)

    logger.warning("Search timed out for query=%s request_id=%s", data.query, request_id)
    return {"tracks": []}


@router.post("/play")
@limiter.limit("30/minute")
async def play_track(
    request: Request,
    data: PlayRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Send a play/queue request to the bot via Redis."""
    guild = await require_guild_access_by_discord_id(data.guild_id, current_user, db)
    await _record_region_hint(request, data.guild_id)
    if not current_user.discord_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A Discord account is required for playback.",
        )

    requested_tracks = [data.track] if data.track else list(data.tracks or [])
    settings_result = await db.execute(
        select(ServerSettings).where(ServerSettings.guild_id == guild.id)
    )
    server_settings = settings_result.scalar_one_or_none()
    max_queue_size = server_settings.max_queue_size if server_settings else None
    max_song_duration_ms = (
        server_settings.max_song_duration * 1000
        if server_settings and server_settings.max_song_duration
        else None
    )
    # The bot enforces max_queue_size against the live queue when it executes the request.
    if max_song_duration_ms and any(track.duration > max_song_duration_ms for track in requested_tracks):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="One or more tracks exceed this server's duration limit.",
        )

    request_id = str(uuid.uuid4())
    result_key = f"play_result:{request_id}"
    ready_key = f"play_ready:{request_id}"
    subscribers = await redis_client.publish("web_play:request", json.dumps({
        "request_id": request_id,
        "guild_id": data.guild_id,
        "track": data.track.model_dump() if data.track else None,
        "tracks": [t.model_dump() for t in data.tracks] if data.tracks else None,
        "action": data.action.value,
        "loop_mode": data.loop_mode.value if data.loop_mode else None,
        "user_discord_id": current_user.discord_id,
        "is_admin": bool(current_user.is_admin),
        "max_queue_size": max_queue_size,
        "max_song_duration_ms": max_song_duration_ms,
    }))
    if subscribers < 1:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Music bot is unavailable.",
        )

    ready = await redis_client.blpop(ready_key, timeout=60)
    result_raw = await redis_client.get(result_key) if ready else None
    await redis_client.delete(result_key, ready_key)
    if not result_raw:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Music bot did not acknowledge the playback request.",
        )
    try:
        result = json.loads(result_raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Music bot returned an invalid acknowledgement.",
        ) from exc
    if not result.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=result.get("error") or "Playback request was rejected.",
        )
    return {"status": "ok", "action": data.action.value, "request_id": request_id}


_YT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}
_AUDIO_EXT_CONTENT_TYPE = {
    "webm": "audio/webm",
    "m4a": "audio/mp4",
    "opus": "audio/opus",
    "ogg": "audio/ogg",
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
}


def _extract_youtube_video_id(track: dict) -> str | None:
    identifier = str(track.get("identifier") or track.get("track_identifier") or "").strip()
    url = str(track.get("url") or track.get("track_url") or "").strip()
    source = str(track.get("source") or "").strip().lower()

    if identifier and _YT_ID_RE.match(identifier) and "spotify" not in url.lower():
        if source in {"", "youtube", "youtube_music"} or "youtu" in url.lower():
            return identifier

    if not url:
        return None
    try:
        parsed = urlparse(url)
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    if host not in _YOUTUBE_HOSTS:
        return None
    if host == "youtu.be":
        candidate = parsed.path.lstrip("/").split("/")[0].strip()
        return candidate if _YT_ID_RE.match(candidate) else None
    v_values = parse_qs(parsed.query).get("v")
    if v_values and _YT_ID_RE.match(v_values[0].strip()):
        return v_values[0].strip()
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) >= 2 and parts[0] in {"shorts", "embed", "live"} and _YT_ID_RE.match(parts[1]):
        return parts[1]
    return None


def _get_relay_config() -> tuple[str | None, str]:
    token = (os.getenv("NODE_AGENT_TOKEN") or "").strip()
    raw_nodes = os.getenv("LAVALINK_NODES_JSON") or "[]"
    try:
        nodes = json.loads(raw_nodes)
    except json.JSONDecodeError:
        return None, token
    if not isinstance(nodes, list):
        return None, token
    for node in nodes:
        if isinstance(node, dict) and node.get("isResidential") and node.get("agentUrl"):
            base = str(node["agentUrl"]).rstrip("/")
            if base.endswith("/metrics"):
                base = base[: -len("/metrics")]
            return base.rstrip("/"), token
    return None, token


def _clean_artist_name(author: str) -> str:
    cleaned = (author or "").strip()
    cleaned = re.sub(r"\s*-\s*Topic\s*$", "", cleaned, flags=re.IGNORECASE).strip()
    return cleaned


def _sanitize_download_basename(title: str, author: str) -> str:
    clean_title = re.sub(r'[\x00-\x1f\x7f<>:"/\\|?*]+', " ", title or "audio").strip()
    clean_author = re.sub(r'[\x00-\x1f\x7f<>:"/\\|?*]+', " ", _clean_artist_name(author)).strip()
    if clean_author and clean_author.lower() not in {"unknown", "unknown artist"} and clean_author.lower() not in clean_title.lower():
        combined = f"{clean_author} - {clean_title}"
    else:
        combined = clean_title
    combined = re.sub(r"\s+", " ", combined).strip(" .")
    return (combined[:120].strip(" .")) or "beehive-track"


def _build_square_cover_jpeg(raw_bytes: bytes) -> bytes | None:
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgb = img.convert("RGB")
            w, h = rgb.size
            if w <= 0 or h <= 0:
                return None
            # Center-crop 16:9 YouTube thumbnails into a clean square album cover.
            side = min(w, h)
            left = (w - side) // 2
            top = (h - side) // 2
            cropped = rgb.crop((left, top, left + side, top + side))
            if side > 600:
                cropped = cropped.resize((600, 600), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            cropped.save(out, format="JPEG", quality=92, optimize=True)
            return out.getvalue()
    except Exception:
        return None


async def _fetch_track_cover_jpeg(client: httpx.AsyncClient, video_id: str, artwork_url: str | None) -> bytes | None:
    candidates: list[str] = [
        f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/sddefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
    ]
    if artwork_url and artwork_url.startswith(("http://", "https://")) and artwork_url not in candidates:
        candidates.append(artwork_url)

    for img_url in candidates:
        try:
            resp = await client.get(img_url, timeout=httpx.Timeout(connect=3.0, read=6.0, write=3.0, pool=3.0))
            if resp.status_code != 200 or not resp.content:
                continue
            content_type = (resp.headers.get("Content-Type") or "").lower()
            if "image" not in content_type and not img_url.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
                continue
            # YouTube returns a tiny 120x90 placeholder for missing maxresdefault.
            if img_url.endswith("maxresdefault.jpg") and len(resp.content) < 5000:
                continue
            squared = await asyncio.to_thread(_build_square_cover_jpeg, resp.content)
            if squared:
                return squared
        except Exception:
            continue
    return None


def _mux_mp3_with_tags(
    input_path: Path,
    output_path: Path,
    title: str,
    artist: str,
    cover_path: Path | None,
) -> bool:
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        "-i", str(input_path),
    ]
    if cover_path is not None and cover_path.is_file():
        cmd.extend([
            "-i", str(cover_path),
            "-map", "0:a:0",
            "-map", "1:v:0",
            "-c:v", "copy",
            "-disposition:v", "attached_pic",
            "-metadata:s:v", "title=Album cover",
            "-metadata:s:v", "comment=Cover (front)",
        ])
    else:
        cmd.extend(["-map", "0:a:0"])

    cmd.extend([
        "-c:a", "libmp3lame",
        "-b:a", "320k",
        "-id3v2_version", "3",
        "-write_id3v2", "1",
        "-metadata", f"title={title}",
    ])
    if artist:
        cmd.extend(["-metadata", f"artist={artist}"])
    cmd.append(str(output_path))

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    return proc.returncode == 0 and output_path.is_file() and output_path.stat().st_size > 0


def _ascii_filename_fallback(name: str, ext: str) -> str:
    ascii_only = name.encode("ascii", "ignore").decode("ascii")
    ascii_only = re.sub(r'[^A-Za-z0-9 ._()-]+', "", ascii_only).strip(" .")
    return f"{ascii_only or 'beehive-track'}.{ext}"


@router.get("/{guild_id}/download")
@limiter.limit("6/minute")
async def download_current_track(
    request: Request,
    guild_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Stream the currently playing track in full original audio quality to the browser."""
    await require_guild_access_by_discord_id(guild_id, current_user, db)
    state_raw = await redis_client.get(f"player_state:{guild_id}")
    if not state_raw:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No track is currently playing in this server.",
        )

    try:
        normalized = normalize_bot_state(json.loads(state_raw))
    except (ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Invalid player state.",
        ) from exc

    track = normalized.get("current_track")
    if not isinstance(track, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No track is currently playing in this server.",
        )

    video_id = _extract_youtube_video_id(track)
    if not video_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current track does not have a downloadable YouTube audio source.",
        )

    relay_base, agent_token = _get_relay_config()
    if not relay_base or not agent_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Audio download relay is not configured.",
        )

    timeout = httpx.Timeout(connect=5.0, read=65.0, write=10.0, pool=5.0)
    client = httpx.AsyncClient(timeout=timeout)
    try:
        req = client.build_request(
            "POST",
            f"{relay_base}/fetch",
            params={"id": video_id},
            headers={"X-Node-Token": agent_token},
        )
        upstream = await client.send(req, stream=True)
    except httpx.TimeoutException as exc:
        await client.aclose()
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Audio download relay timed out.",
        ) from exc
    except httpx.RequestError as exc:
        await client.aclose()
        logger.warning("Download relay unreachable video_id=%s error=%s", video_id, type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Audio download relay is currently offline.",
        ) from exc

    if upstream.status_code != 200:
        err_code = upstream.status_code
        await upstream.aread()
        await upstream.aclose()
        await client.aclose()
        if err_code == 503:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Audio download relay is busy. Please try again in a few seconds.",
            )
        if err_code == 504:
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail="Timed out fetching full-quality audio.",
            )
        if err_code == 413:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Audio file is too large to download.",
            )
        logger.warning("Download relay failed status=%s video_id=%s", err_code, video_id)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Failed to fetch full-quality audio for this track.",
        )

    ext = (upstream.headers.get("X-Audio-Ext") or "webm").strip().lower()
    if ext not in _AUDIO_EXT_CONTENT_TYPE:
        ext = "webm"

    raw_title = str(track.get("title") or track.get("track_title") or "beehive-track").strip()
    raw_author = str(track.get("author") or track.get("track_author") or "").strip()
    clean_artist = _clean_artist_name(raw_author)
    if clean_artist.lower() in {"unknown", "unknown artist"}:
        clean_artist = ""
    artwork_url = str(track.get("artwork_url") or track.get("artworkUrl") or "").strip() or None
    base_name = _sanitize_download_basename(raw_title, raw_author)

    has_ffmpeg = shutil.which("ffmpeg") is not None
    if has_ffmpeg:
        tmp_dir = Path(tempfile.mkdtemp(prefix="beehive-dl-"))
        input_path = tmp_dir / f"source.{ext}"
        output_path = tmp_dir / "tagged.mp3"
        cover_path = tmp_dir / "cover.jpg"
        try:
            cover_task = asyncio.create_task(_fetch_track_cover_jpeg(client, video_id, artwork_url))
            with open(input_path, "wb") as fh:
                async for chunk in upstream.aiter_bytes(65536):
                    fh.write(chunk)
            await upstream.aclose()

            cover_bytes = await cover_task
            await client.aclose()

            cover_arg: Path | None = None
            if cover_bytes:
                cover_path.write_bytes(cover_bytes)
                cover_arg = cover_path

            ok = await asyncio.to_thread(
                _mux_mp3_with_tags,
                input_path,
                output_path,
                raw_title,
                clean_artist,
                cover_arg,
            )
            if ok:
                mp3_size = output_path.stat().st_size
                ascii_name = _ascii_filename_fallback(base_name, "mp3")
                utf8_name = quote(f"{base_name}.mp3", safe="")
                headers = {
                    "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}",
                    "Content-Length": str(mp3_size),
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "X-Audio-Ext": "mp3",
                    "Access-Control-Expose-Headers": "Content-Disposition, X-Audio-Ext",
                }

                async def mp3_stream():
                    try:
                        with open(output_path, "rb") as fh:
                            while True:
                                chunk = fh.read(65536)
                                if not chunk:
                                    break
                                yield chunk
                    finally:
                        shutil.rmtree(tmp_dir, ignore_errors=True)

                return StreamingResponse(mp3_stream(), media_type="audio/mpeg", headers=headers)

            # Fallback to raw downloaded file if ffmpeg fails
            logger.warning("ffmpeg tagging failed for video_id=%s; serving raw %s", video_id, ext)
            raw_size = input_path.stat().st_size
            ascii_name = _ascii_filename_fallback(base_name, ext)
            utf8_name = quote(f"{base_name}.{ext}", safe="")
            headers = {
                "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}",
                "Content-Length": str(raw_size),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Audio-Ext": ext,
                "Access-Control-Expose-Headers": "Content-Disposition, X-Audio-Ext",
            }

            async def raw_file_stream():
                try:
                    with open(input_path, "rb") as fh:
                        while True:
                            chunk = fh.read(65536)
                            if not chunk:
                                break
                            yield chunk
                finally:
                    shutil.rmtree(tmp_dir, ignore_errors=True)

            return StreamingResponse(raw_file_stream(), media_type=_AUDIO_EXT_CONTENT_TYPE[ext], headers=headers)
        except Exception as exc:
            await upstream.aclose()
            await client.aclose()
            shutil.rmtree(tmp_dir, ignore_errors=True)
            logger.warning("Download preparation failed video_id=%s error=%s", video_id, type(exc).__name__)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Failed to prepare audio download.",
            ) from exc

    # Fallback when ffmpeg is unavailable
    content_type = _AUDIO_EXT_CONTENT_TYPE[ext]
    content_length = upstream.headers.get("Content-Length")
    ascii_name = _ascii_filename_fallback(base_name, ext)
    utf8_name = quote(f"{base_name}.{ext}", safe="")

    headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Audio-Ext": ext,
        "Access-Control-Expose-Headers": "Content-Disposition, X-Audio-Ext",
    }
    if content_length and content_length.isdigit():
        headers["Content-Length"] = content_length

    async def body_stream():
        try:
            async for chunk in upstream.aiter_bytes(65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(body_stream(), media_type=content_type, headers=headers)


# ── WebSocket (with JWT auth) ────────────────────────────

async def _authenticate_ws(token: str | None, guild_id: str) -> User | None:
    """Verify JWT token for WebSocket connections."""
    if not token:
        return None
    try:
        payload = decode_access_token(token)
        user_id = payload.get("sub")
        if not user_id:
            return None

        async with async_session_factory() as db:
            user = await UserService(db).get_user(int(user_id))
            if not user.is_active or not user.discord_id:
                return None
            await require_guild_access_by_discord_id(guild_id, user, db)
        return user
    except Exception:
        return None


@router.websocket("/ws/{guild_id}")
async def player_websocket(
    websocket: WebSocket,
    guild_id: str,
    token: str | None = Query(default=None),
):
    """WebSocket endpoint for realtime player state updates.

    Requires JWT auth via query param: /player/ws/{guild_id}?token=<jwt>
    """
    origin = websocket.headers.get("origin")
    if isinstance(origin, str) and origin:
        allowed_origins = set(get_settings().cors_origins_list)
        if allowed_origins and origin not in allowed_origins:
            await websocket.close(code=4403, reason="Forbidden origin")
            return

    # Authenticate before accepting the connection
    user = await _authenticate_ws(token, guild_id)
    if not user:
        await websocket.close(code=4401, reason="Unauthorized")
        return

    await ws_manager.connect(websocket, guild_id)
    
    try:
        state_raw = await redis_client.get(f"player_state:{guild_id}")
        if state_raw:
            try:
                normalized = normalize_bot_state(json.loads(state_raw))
                await websocket.send_text(json.dumps(normalized))
            except (ValueError, TypeError, AttributeError):
                logger.warning("Invalid cached player state for guild %s", guild_id)

        while True:
            raw_data = await websocket.receive_text()
            payload: object | None = None
            try:
                payload = json.loads(raw_data)
                command = _validated_web_command(payload)
                command["user_id"] = user.discord_id
                logger.info("Publishing web command action=%s guild=%s", command["action"], guild_id)
                subscribers = await redis_client.publish(
                    f"web_command:{guild_id}",
                    json.dumps(command),
                )
                if subscribers < 1:
                    logger.warning("Player command dropped because bot is unavailable guild=%s", guild_id)
                    await redis_client.publish(
                        f"player:{guild_id}",
                        json.dumps({
                            "type": "command_result",
                            "request_id": command["request_id"],
                            "ok": False,
                            "error": "Music bot is unavailable.",
                        }),
                    )
            except (json.JSONDecodeError, ValueError) as exc:
                logger.warning("Rejected invalid player command guild=%s: %s", guild_id, exc)
                request_id = _valid_request_id(payload)
                if request_id:
                    await websocket.send_text(json.dumps({
                        "type": "command_result",
                        "request_id": request_id,
                        "ok": False,
                        "error": str(exc),
                    }))
            except Exception as exc:
                logger.error("Error publishing player command guild=%s: %s", guild_id, exc)
                request_id = _valid_request_id(payload)
                if request_id:
                    await websocket.send_text(json.dumps({
                        "type": "command_result",
                        "request_id": request_id,
                        "ok": False,
                        "error": "Could not send the player command.",
                    }))
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect(websocket, guild_id)
