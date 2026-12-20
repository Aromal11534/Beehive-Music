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


class PlaygroundNode(BaseModel):
    name: str
    label: str
    region: str
    country: str
    location: str
    data_center: str
    architecture: str
    connected: bool
    online: bool
    is_residential: bool = False
    score: float = 0.0
    cpu_percent: float = 0.0
    load_1m: float = 0.0
    ram_avail_mb: int = 0
    ram_total_mb: int = 0
    disk_avail_gb: float = 0.0
    active_players: int = 0
    max_players: int = 20
    rtt_ms: float | None = None
    delivery_ms: float | None = None
    frame_deficit_ratio: float = 0.0
    yt_blocked: bool = False
    uptime_s: int = 0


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
    assigned_node: str | None = None


class PlaygroundResponse(BaseModel):
    device: PlaygroundDevice
    nodes: list[PlaygroundNode] = []
    servers: list[PlaygroundServer]


@router.get("/playground", response_model=PlaygroundResponse)
async def get_playground_topology(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Return hub metadata, distributed audio node health, and streaming status for accessible servers."""
    guild_service = GuildService(db)
    accesses = await guild_service.get_user_guilds(current_user.id)

    discord_ids = [a.guild.discord_guild_id for a in accesses if a.guild]
    state_by_gid: dict[str, dict] = {}
    cluster_nodes: list[PlaygroundNode] = []
    assignments: dict[str, str] = {}

    try:
        raw_cluster = await redis_client.get("beehive:cluster:nodes")
        if raw_cluster:
            parsed_cluster = json.loads(raw_cluster)
            if isinstance(parsed_cluster, dict):
                raw_nodes = parsed_cluster.get("nodes") or []
                if isinstance(raw_nodes, list):
                    for item in raw_nodes:
                        if isinstance(item, dict) and item.get("name"):
                            cluster_nodes.append(PlaygroundNode(**item))
                raw_assignments = parsed_cluster.get("assignments") or {}
                if isinstance(raw_assignments, dict):
                    assignments = {str(k): str(v) for k, v in raw_assignments.items()}
    except Exception:
        pass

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
                assigned_node=assignments.get(gid),
            )
        )

    device = PlaygroundDevice(
        name=os.getenv("HOST_NAME", "Beehive Hub"),
        architecture=platform.machine() or "unknown",
        location=os.getenv("HOST_LOCATION", "Sydney, Australia"),
        data_center=os.getenv("HOST_DATA_CENTER", "OVH Dedicated"),
        country=os.getenv("HOST_COUNTRY", "Australia"),
        active_streams=active_streams,
        total_servers=len(servers),
    )
    return PlaygroundResponse(device=device, nodes=cluster_nodes, servers=servers)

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
