"""System stats endpoint."""

import json
import os
import platform
from fastapi import APIRouter, Depends
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel

from app.core.database import get_db
from app.core.redis import redis_client
from app.api.v1.deps import get_admin_user, get_current_user
from app.models.user import User
from app.services.guild_service import GuildService

router = APIRouter(prefix="/stats", tags=["Stats"])


class StatsResponse(BaseModel):
    total_users: int
    active_players: int


class PlaygroundDevice(BaseModel):
    name: str
    architecture: str
    location: str
    data_center: str
    country: str
    active_streams: int
    total_servers: int


class PlaygroundServer(BaseModel):
    guild_id: int
    discord_guild_id: str
    name: str
    icon_url: str | None = None
    role: str
    is_streaming: bool
    is_paused: bool
    current_track_title: str | None = None
    current_track_author: str | None = None
    queue_length: int


class PlaygroundResponse(BaseModel):
    device: PlaygroundDevice
    servers: list[PlaygroundServer]


@router.get("/playground", response_model=PlaygroundResponse)
async def get_playground_topology(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Return host node metadata and streaming status for the current user's accessible servers."""
    guild_service = GuildService(db)
    accesses = await guild_service.get_user_guilds(current_user.id)

    discord_ids = [a.guild.discord_guild_id for a in accesses if a.guild]
    state_by_gid: dict[str, dict] = {}
    if discord_ids:
        try:
            raw_states = await redis_client.mget([f"player_state:{gid}" for gid in discord_ids])
            for gid, raw in zip(discord_ids, raw_states):
                if not raw:
                    continue
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        state_by_gid[gid] = parsed
                except json.JSONDecodeError:
                    continue
        except Exception:
            pass

    servers: list[PlaygroundServer] = []
    active_streams = 0
    for access in accesses:
        if not access.guild:
            continue
        gid = access.guild.discord_guild_id
        st = state_by_gid.get(gid) or {}
        is_playing = bool(st.get("isPlaying"))
        is_paused = bool(st.get("isPaused"))
        is_streaming = is_playing and not is_paused
        if is_streaming:
            active_streams += 1
        current_track = st.get("currentTrack") if isinstance(st.get("currentTrack"), dict) else None
        queue = st.get("queue") if isinstance(st.get("queue"), list) else []

        servers.append(
            PlaygroundServer(
                guild_id=access.guild_id,
                discord_guild_id=gid,
                name=access.guild.name or f"Server {gid}",
                icon_url=access.guild.icon_url,
                role=access.role,
                is_streaming=is_streaming,
                is_paused=is_paused and bool(current_track),
                current_track_title=(current_track.get("title") or current_track.get("track_title")) if current_track else None,
                current_track_author=(current_track.get("author") or current_track.get("track_author")) if current_track else None,
                queue_length=len(queue),
            )
        )

    device = PlaygroundDevice(
        name="Beehive Host",
        architecture=platform.machine() or "unknown",
        location=os.getenv("HOST_LOCATION", "South Asia (India)"),
        data_center=os.getenv("HOST_DATA_CENTER", "HomeLab"),
        country=os.getenv("HOST_COUNTRY", "India"),
        active_streams=active_streams,
        total_servers=len(servers),
    )
    return PlaygroundResponse(device=device, servers=servers)

@router.get("", response_model=StatsResponse)
async def get_stats(
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Get overall system statistics (admin only)."""
    # Get total users
    result = await db.execute(select(func.count(User.id)))
    total_users = result.scalar() or 0

    # Get active players from Redis without blocking KEYS
    active_players = 0
    keys = [key async for key in redis_client.scan_iter(match="player_state:*")]
    if keys:
        states_raw = await redis_client.mget(keys)
        for state_raw in states_raw:
            if state_raw:
                try:
                    state = json.loads(state_raw)
                    if state.get("isPlaying") and not state.get("isPaused"):
                        active_players += 1
                except json.JSONDecodeError:
                    pass
                
    return StatsResponse(total_users=total_users, active_players=active_players)
