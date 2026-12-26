"""System stats & Playground topology/override endpoints."""

import json
import math
import os
import platform
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel, Field

from app.core.database import get_db
from app.core.redis import redis_client
from app.api.v1.deps import get_admin_user, get_current_user, require_guild_access_by_discord_id
from app.models.user import User
from app.services.guild_service import GuildService

router = APIRouter(prefix="/stats", tags=["Stats"])

# Guardrails mirrored from apps/bot/src/music/NodeRouter.ts so manual overrides
# can never push extra load onto a warm, degraded, or near-full audio node.
OVERRIDE_MAX_CPU_PCT = 75.0
OVERRIDE_MIN_RAM_AVAIL_MB = 1024
OVERRIDE_MIN_DISK_AVAIL_GB = 2.0
OVERRIDE_MAX_FRAME_DEFICIT = 0.05
OVERRIDE_MAX_CAPACITY_RATIO = 0.8
OVERRIDE_TTL_SECONDS = 21600  # 6 hours
OVERRIDE_COOLDOWN_SECONDS = 30

# Estimated client-to-node RTTs (ms) anchored to measured direct inter-DC ICMP RTTs:
# in-oci <-> au-ovh: 147ms | in-oci <-> na-ovh: 248ms | au-ovh <-> na-ovh: 212ms
_VIEWER_REGION_NODE_RTT_MS: dict[str, dict[str, int]] = {
    "in": {"in-oci": 30, "in-home": 45, "au-ovh": 177, "na-ovh": 278},
    "au": {"au-ovh": 20, "in-oci": 167, "in-home": 200, "na-ovh": 232},
    "na": {"na-ovh": 35, "au-ovh": 247, "in-oci": 283, "in-home": 310},
    "eu": {"na-ovh": 110, "in-oci": 155, "in-home": 180, "au-ovh": 280},
}

_COUNTRY_TO_REGION: dict[str, str] = {
    "IN": "in", "LK": "in", "BD": "in", "PK": "in", "NP": "in",
    "SG": "in", "MY": "in", "TH": "in", "ID": "in", "VN": "in", "AE": "in",
    "AU": "au", "NZ": "au",
    "US": "na", "CA": "na", "MX": "na", "BR": "na",
    "GB": "eu", "DE": "eu", "FR": "eu", "NL": "eu", "ES": "eu",
    "IT": "eu", "SE": "eu", "NO": "eu", "FI": "eu", "PL": "eu",
}


def _country_to_region(country: str | None) -> str | None:
    if not country:
        return None
    return _COUNTRY_TO_REGION.get(country.strip().upper())


def _estimate_client_rtt_ms(
    node_name: str,
    node_region: str,
    viewer_region: str | None,
    hub_rtt_ms: float | None,
) -> tuple[float | None, bool]:
    if viewer_region and viewer_region in _VIEWER_REGION_NODE_RTT_MS:
        table = _VIEWER_REGION_NODE_RTT_MS[viewer_region]
        if node_name in table:
            return float(table[node_name]), True
        if node_region == viewer_region:
            return 35.0, True
        return 185.0, True
    if hub_rtt_ms is not None:
        return float(round(hub_rtt_ms)), False
    return None, False


def _override_cap(max_players: int) -> int:
    return max(1, math.floor(max_players * OVERRIDE_MAX_CAPACITY_RATIO))


def _evaluate_override_guardrails(
    node: dict,
    *,
    already_on_node: bool = False,
) -> tuple[bool, str | None, int]:
    max_players = int(node.get("max_players") or 20)
    cap = _override_cap(max_players)
    if not node.get("connected"):
        return False, "Offline", cap
    if node.get("yt_blocked"):
        return False, "YouTube limit active", cap
    cpu_pct = float(node.get("cpu_percent") or 0.0)
    if cpu_pct >= OVERRIDE_MAX_CPU_PCT:
        return False, f"CPU too high ({round(cpu_pct)}% >= {int(OVERRIDE_MAX_CPU_PCT)}%)", cap
    ram_total = int(node.get("ram_total_mb") or 0)
    ram_avail = int(node.get("ram_avail_mb") or 0)
    if ram_total > 0 and ram_avail < OVERRIDE_MIN_RAM_AVAIL_MB:
        return False, f"Low RAM ({ram_avail} MB free)", cap
    disk_avail = node.get("disk_avail_gb")
    if disk_avail is not None and float(disk_avail) > 0 and float(disk_avail) < OVERRIDE_MIN_DISK_AVAIL_GB:
        return False, f"Low disk ({float(disk_avail):.1f} GB free)", cap
    frame_deficit = float(node.get("frame_deficit_ratio") or 0.0)
    if frame_deficit > OVERRIDE_MAX_FRAME_DEFICIT:
        return False, f"Audio frames degraded ({round(frame_deficit * 100)}%)", cap
    active_players = int(node.get("active_players") or 0)
    effective_players = max(0, active_players - (1 if already_on_node else 0))
    if effective_players >= cap:
        return False, f"At override cap ({cap}/{max_players})", cap
    return True, None, cap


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
    client_rtt_ms: float | None = None
    client_rtt_estimated: bool = False
    delivery_ms: float | None = None
    frame_deficit_ratio: float = 0.0
    yt_blocked: bool = False
    uptime_s: int = 0
    override_allowed: bool = True
    override_block_reason: str | None = None
    override_cap: int = 16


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
    recommended_node: str | None = None
    override_node: str | None = None
    override_ttl_s: int | None = None
    override_fallback_active: bool = False


class PlaygroundResponse(BaseModel):
    device: PlaygroundDevice
    nodes: list[PlaygroundNode] = []
    servers: list[PlaygroundServer]
    viewer_country: str | None = None
    viewer_region: str | None = None


class NodeOverrideRequest(BaseModel):
    guild_id: str = Field(..., min_length=1, max_length=32)
    node_name: str | None = Field(default=None, max_length=64)


class NodeOverrideResponse(BaseModel):
    guild_id: str
    override_node: str | None = None
    override_ttl_s: int | None = None
    message: str


@router.get("/ping")
async def ping_stats(response: Response):
    """Lightweight unauthenticated RTT probe for the Playground UI."""
    response.headers["Cache-Control"] = "no-store"
    return {"ok": True}


def _pick_recommended_node(nodes: list[PlaygroundNode], viewer_region: str | None) -> str | None:
    connected = [n for n in nodes if n.connected and not n.yt_blocked]
    if not connected:
        return None
    if viewer_region:
        regional = [n for n in connected if n.region == viewer_region]
        if regional:
            regional.sort(key=lambda n: (n.is_residential, -n.score))
            return regional[0].name
    connected.sort(key=lambda n: -n.score)
    return connected[0].name


@router.get("/playground", response_model=PlaygroundResponse)
async def get_playground_topology(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Return hub metadata, distributed audio node health, and streaming status for accessible servers."""
    viewer_country = (request.headers.get("cf-ipcountry") or "").strip().upper() or None
    if viewer_country in {"XX", "T1"}:
        viewer_country = None
    viewer_region = _country_to_region(viewer_country)

    guild_service = GuildService(db)
    accesses = await guild_service.get_user_guilds(current_user.id)

    discord_ids = [a.guild.discord_guild_id for a in accesses if a.guild]
    state_by_gid: dict[str, dict] = {}
    override_by_gid: dict[str, str] = {}
    override_ttl_by_gid: dict[str, int] = {}
    cluster_nodes: list[PlaygroundNode] = []
    nodes_by_name: dict[str, dict] = {}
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
                            allowed, block_reason, cap = _evaluate_override_guardrails(item)
                            client_rtt, is_est = _estimate_client_rtt_ms(
                                str(item["name"]),
                                str(item.get("region") or ""),
                                viewer_region,
                                item.get("rtt_ms"),
                            )
                            enriched = {
                                **item,
                                "client_rtt_ms": client_rtt,
                                "client_rtt_estimated": is_est,
                                "override_allowed": allowed,
                                "override_block_reason": block_reason,
                                "override_cap": cap,
                            }
                            nodes_by_name[str(item["name"])] = enriched
                            cluster_nodes.append(PlaygroundNode(**enriched))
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

        try:
            raw_overrides = await redis_client.mget([f"beehive:guild:{gid}:node_override" for gid in discord_ids])
            for gid, raw in zip(discord_ids, raw_overrides):
                if isinstance(raw, str) and raw.strip():
                    override_by_gid[gid] = raw.strip()
                    try:
                        ttl = await redis_client.ttl(f"beehive:guild:{gid}:node_override")
                        if isinstance(ttl, int) and ttl > 0:
                            override_ttl_by_gid[gid] = ttl
                    except Exception:
                        pass
        except Exception:
            pass

    recommended_node = _pick_recommended_node(cluster_nodes, viewer_region)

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

        assigned = assignments.get(gid)
        override_node = override_by_gid.get(gid)
        fallback_active = False
        if override_node:
            raw_target = nodes_by_name.get(override_node)
            if not raw_target:
                fallback_active = True
            else:
                ok, _reason, _cap = _evaluate_override_guardrails(
                    raw_target,
                    already_on_node=(assigned == override_node and is_streaming),
                )
                if not ok:
                    fallback_active = True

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
                assigned_node=assigned,
                recommended_node=recommended_node,
                override_node=override_node,
                override_ttl_s=override_ttl_by_gid.get(gid),
                override_fallback_active=fallback_active,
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
    return PlaygroundResponse(
        device=device,
        nodes=cluster_nodes,
        servers=servers,
        viewer_country=viewer_country,
        viewer_region=viewer_region,
    )


@router.put("/playground/override", response_model=NodeOverrideResponse)
async def set_playground_node_override(
    payload: NodeOverrideRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Pin or reset a guild's preferred audio node with strict load guardrails."""
    await require_guild_access_by_discord_id(payload.guild_id, current_user, db)

    override_key = f"beehive:guild:{payload.guild_id}:node_override"
    cooldown_key = f"beehive:guild:{payload.guild_id}:node_override_cooldown"
    requested = (payload.node_name or "").strip()

    # Resetting to automatic routing is always allowed immediately.
    if not requested or requested.lower() == "auto":
        await redis_client.delete(override_key)
        return NodeOverrideResponse(
            guild_id=payload.guild_id,
            override_node=None,
            override_ttl_s=None,
            message="Routing reset to Auto (dynamic balancing).",
        )

    cooldown_ttl = await redis_client.ttl(cooldown_key)
    if isinstance(cooldown_ttl, int) and cooldown_ttl > 0:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Please wait {cooldown_ttl}s before changing nodes again.",
        )

    raw_cluster = await redis_client.get("beehive:cluster:nodes")
    if not raw_cluster:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Cluster telemetry is temporarily unavailable.",
        )
    parsed_cluster = json.loads(raw_cluster)
    nodes = parsed_cluster.get("nodes") or []
    assignments = parsed_cluster.get("assignments") or {}
    target = next((n for n in nodes if isinstance(n, dict) and n.get("name") == requested), None)
    if not target:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown audio node '{requested}'.",
        )

    already_on_node = assignments.get(payload.guild_id) == requested
    allowed, reason, _cap = _evaluate_override_guardrails(target, already_on_node=already_on_node)
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Override blocked by guardrails: {reason}. Keeping automatic routing.",
        )

    await redis_client.set(override_key, requested, ex=OVERRIDE_TTL_SECONDS)
    await redis_client.set(cooldown_key, "1", ex=OVERRIDE_COOLDOWN_SECONDS)
    return NodeOverrideResponse(
        guild_id=payload.guild_id,
        override_node=requested,
        override_ttl_s=OVERRIDE_TTL_SECONDS,
        message=f"Pinned to {requested} for 6h (applies on next track; auto-falls back if load rises).",
    )


@router.get("", response_model=StatsResponse)
async def get_stats(
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Get overall system statistics (admin only)."""
    result = await db.execute(select(func.count(User.id)))
    total_users = result.scalar() or 0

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
