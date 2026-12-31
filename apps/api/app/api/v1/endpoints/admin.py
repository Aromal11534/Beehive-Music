"""Admin management & live infrastructure overview endpoints."""

import hashlib
import hmac
import json
import time
from datetime import datetime, timezone
from typing import Any, Dict

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.deps import get_admin_user
from app.api.v1.endpoints.stats import _evaluate_override_guardrails
from app.core.config import get_settings
from app.core.database import get_db
from app.core.redis import redis_client
from app.models.audit import AuditLog
from app.models.favorite import Favorite
from app.models.guild import DiscordGuild
from app.models.history import PlayHistory
from app.models.playlist import Playlist, PlaylistTrack
from app.models.user import User, UserSession

router = APIRouter(prefix="/admin", tags=["admin"])


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


@router.get("/overview")
async def get_admin_overview(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> Dict[str, Any]:
    """Return users summary, active player sessions, active web sessions, and live infrastructure health/load."""
    now = datetime.now(timezone.utc)
    now_ts = int(time.time())

    # ── Core service health ─────────────────────────────
    db_ok = False
    try:
        await db.execute(text("SELECT 1"))
        db_ok = True
    except Exception:
        pass

    redis_ok = False
    try:
        await redis_client.ping()
        redis_ok = True
    except Exception:
        pass

    # ── Database counts ─────────────────────────────────
    total_users = (await db.execute(select(func.count(User.id)))).scalar() or 0
    active_users = (
        await db.execute(select(func.count(User.id)).where(User.is_active.is_(True)))
    ).scalar() or 0
    total_guilds = (await db.execute(select(func.count(DiscordGuild.id)))).scalar() or 0

    guilds_result = await db.execute(select(DiscordGuild))
    guilds_by_did = {g.discord_guild_id: g for g in guilds_result.scalars().all()}

    # ── Active website user sessions ────────────────────
    active_session_count = (
        await db.execute(
            select(func.count(UserSession.id)).where(
                UserSession.revoked_at.is_(None),
                UserSession.expires_at > now,
            )
        )
    ).scalar() or 0

    sessions_rows = await db.execute(
        select(UserSession, User)
        .join(User, UserSession.user_id == User.id)
        .where(
            UserSession.revoked_at.is_(None),
            UserSession.expires_at > now,
        )
        .order_by(UserSession.created_at.desc())
        .limit(100)
    )
    web_sessions = []
    for session_row, user_row in sessions_rows.all():
        web_sessions.append({
            "id": session_row.id,
            "user_id": user_row.id,
            "username": user_row.username,
            "display_name": user_row.display_name,
            "is_admin": bool(user_row.is_admin),
            "avatar_path": user_row.avatar_path,
            "ip_address": session_row.ip_address,
            "user_agent": session_row.user_agent,
            "created_at": session_row.created_at.isoformat() if session_row.created_at else None,
            "expires_at": session_row.expires_at.isoformat() if session_row.expires_at else None,
        })

    # ── Cluster nodes & telemetry from Redis ────────────
    raw_nodes: list[dict[str, Any]] = []
    assignments: dict[str, str] = {}
    cluster_updated_at: int | None = None
    bot_online = False

    if redis_ok:
        try:
            raw_cluster = await redis_client.get("beehive:cluster:nodes")
            if raw_cluster:
                parsed = json.loads(raw_cluster)
                if isinstance(parsed, dict):
                    ts = parsed.get("updated_at")
                    if isinstance(ts, (int, float)):
                        cluster_updated_at = int(ts)
                        bot_online = (now_ts - cluster_updated_at) <= 45
                    else:
                        bot_online = True
                    nodes_data = parsed.get("nodes") or []
                    if isinstance(nodes_data, list):
                        raw_nodes = [n for n in nodes_data if isinstance(n, dict) and n.get("name")]
                    assign_data = parsed.get("assignments") or {}
                    if isinstance(assign_data, dict):
                        assignments = {str(k): str(v) for k, v in assign_data.items()}
        except Exception:
            pass

    # ── Active player sessions from Redis ───────────────
    player_sessions: list[dict[str, Any]] = []
    streaming_players = 0
    if redis_ok:
        try:
            keys = [k async for k in redis_client.scan_iter(match="player_state:*")]
            if keys:
                raw_states = await redis_client.mget(keys)
                for key, raw_state in zip(keys, raw_states):
                    if not raw_state:
                        continue
                    try:
                        st = json.loads(raw_state)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(st, dict):
                        continue
                    guild_did = str(st.get("guildId") or key.split("player_state:", 1)[-1])
                    current_track = st.get("currentTrack") if isinstance(st.get("currentTrack"), dict) else None
                    is_playing = bool(st.get("isPlaying"))
                    is_paused = bool(st.get("isPaused"))
                    queue = st.get("queue") if isinstance(st.get("queue"), list) else []

                    if not current_track and not is_playing and len(queue) == 0:
                        continue

                    status_label = "playing" if (is_playing and not is_paused) else ("paused" if current_track else "idle")
                    if status_label == "playing":
                        streaming_players += 1

                    guild_row = guilds_by_did.get(guild_did)
                    active_node = st.get("activeNode") if isinstance(st.get("activeNode"), dict) else {}
                    node_name = active_node.get("name") or assignments.get(guild_did)

                    player_sessions.append({
                        "guild_id": guild_did,
                        "guild_name": guild_row.name if guild_row and guild_row.name else f"Server {guild_did}",
                        "icon_url": guild_row.icon_url if guild_row else None,
                        "status": status_label,
                        "track_title": (current_track.get("title") or current_track.get("track_title")) if current_track else None,
                        "track_author": (current_track.get("author") or current_track.get("track_author")) if current_track else None,
                        "track_url": (current_track.get("url") or current_track.get("track_url")) if current_track else None,
                        "artwork_url": (current_track.get("artworkUrl") or current_track.get("artwork_url")) if current_track else None,
                        "position_ms": _safe_int(st.get("positionMs")),
                        "duration_ms": _safe_int(current_track.get("duration") if current_track else 0),
                        "queue_length": len(queue),
                        "volume": _safe_int(st.get("volume"), 100),
                        "loop_mode": str(st.get("loopMode") or "off"),
                        "node_name": node_name,
                        "node_location": active_node.get("location"),
                        "node_dc": active_node.get("dataCenter"),
                        "requested_by": current_track.get("requestedBy") if current_track else None,
                        "requested_by_id": current_track.get("requestedById") if current_track else None,
                    })
        except Exception:
            pass

    player_sessions.sort(key=lambda p: (0 if p["status"] == "playing" else (1 if p["status"] == "paused" else 2), p["guild_name"].lower()))

    # Group active guilds by node name for the infrastructure load view
    guilds_by_node: dict[str, list[dict[str, str]]] = {}
    for ps in player_sessions:
        nname = ps.get("node_name")
        if nname:
            guilds_by_node.setdefault(str(nname), []).append({
                "guild_id": ps["guild_id"],
                "name": ps["guild_name"],
                "status": ps["status"],
            })

    # ── Enrich nodes with load & health status ──────────
    nodes_out: list[dict[str, Any]] = []
    nodes_online = 0
    yt_limited_nodes = 0
    for item in raw_nodes:
        name = str(item["name"])
        connected = bool(item.get("connected"))
        yt_blocked = bool(item.get("yt_blocked"))
        if connected:
            nodes_online += 1
        if yt_blocked:
            yt_limited_nodes += 1

        ram_total = _safe_int(item.get("ram_total_mb"))
        ram_avail = _safe_int(item.get("ram_avail_mb"))
        ram_used_mb = max(0, ram_total - ram_avail) if ram_total > 0 else 0
        ram_used_pct = round((ram_used_mb / ram_total) * 100.0, 1) if ram_total > 0 else 0.0
        cpu_pct = round(_safe_float(item.get("cpu_percent")), 1)
        frame_deficit = _safe_float(item.get("frame_deficit_ratio"))
        disk_avail = round(_safe_float(item.get("disk_avail_gb")), 1)

        allowed, block_reason, cap = _evaluate_override_guardrails(item)
        if not connected:
            health_status = "offline"
        elif yt_blocked or cpu_pct >= 75 or (ram_total > 0 and ram_avail < 1024) or (0 < disk_avail < 2.0) or frame_deficit > 0.05:
            health_status = "warning"
        else:
            health_status = "healthy"

        nodes_out.append({
            "name": name,
            "label": str(item.get("label") or name),
            "region": str(item.get("region") or "local"),
            "country": str(item.get("country") or "XX"),
            "location": str(item.get("location") or name),
            "data_center": str(item.get("data_center") or name),
            "architecture": str(item.get("architecture") or "unknown"),
            "connected": connected,
            "online": bool(item.get("online", connected)),
            "is_residential": bool(item.get("is_residential")),
            "score": round(_safe_float(item.get("score")), 1),
            "cpu_percent": cpu_pct,
            "load_1m": round(_safe_float(item.get("load_1m")), 2),
            "ram_avail_mb": ram_avail,
            "ram_total_mb": ram_total,
            "ram_used_mb": ram_used_mb,
            "ram_used_pct": ram_used_pct,
            "disk_avail_gb": disk_avail,
            "active_players": _safe_int(item.get("active_players")),
            "max_players": _safe_int(item.get("max_players"), 20),
            "rtt_ms": item.get("rtt_ms"),
            "delivery_ms": item.get("delivery_ms"),
            "frame_deficit_ratio": round(frame_deficit, 4),
            "yt_blocked": yt_blocked,
            "uptime_s": _safe_int(item.get("uptime_s")),
            "override_allowed": allowed,
            "override_block_reason": block_reason,
            "override_cap": cap,
            "health_status": health_status,
            "assigned_guilds": guilds_by_node.get(name, []),
        })

    if not db_ok or not redis_ok:
        overall_health = "critical"
    elif not bot_online or (nodes_out and nodes_online == 0):
        overall_health = "critical"
    elif any(n["health_status"] != "healthy" for n in nodes_out):
        overall_health = "degraded"
    else:
        overall_health = "healthy"

    return {
        "generated_at": now.isoformat(),
        "health": {
            "overall": overall_health,
            "api": "healthy",
            "database": "connected" if db_ok else "disconnected",
            "redis": "connected" if redis_ok else "disconnected",
            "bot": "online" if bot_online else "offline",
            "cluster_updated_at": cluster_updated_at,
            "nodes_online": nodes_online,
            "nodes_total": len(nodes_out),
            "yt_limited_nodes": yt_limited_nodes,
        },
        "summary": {
            "total_users": total_users,
            "active_users": active_users,
            "active_player_sessions": len(player_sessions),
            "streaming_players": streaming_players,
            "active_web_sessions": active_session_count,
            "total_guilds": total_guilds,
        },
        "player_sessions": player_sessions,
        "web_sessions": web_sessions,
        "nodes": nodes_out,
    }


@router.delete("/player-sessions/{guild_id}")
async def disconnect_player_session(
    guild_id: str,
    current_user: User = Depends(get_admin_user),
) -> Dict[str, Any]:
    """Stop playback, clear the queue, and disconnect the bot from a guild's voice channel (admin only)."""
    clean_guild_id = guild_id.strip()
    if not clean_guild_id.isdigit() or not (10 <= len(clean_guild_id) <= 25):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid Discord server ID.")

    internal_token = get_settings().internal_api_token
    if not internal_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Internal service authentication is not configured.",
        )

    issued_at = int(time.time())
    requester_id = current_user.discord_id or str(current_user.id)
    signature_payload = f"{clean_guild_id}:admin_disconnect:{requester_id}:{issued_at}"
    signature = hmac.new(
        internal_token.encode("utf-8"),
        signature_payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

    subscribers = await redis_client.publish(
        f"web_command:{clean_guild_id}",
        json.dumps({
            "action": "admin_disconnect",
            "user_id": requester_id,
            "issued_at": issued_at,
            "signature": signature,
        }),
    )
    if subscribers < 1:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Music bot is unavailable.",
        )

    return {"message": "Player session disconnected.", "guild_id": clean_guild_id}


@router.delete("/sessions/{session_id}")
async def revoke_any_web_session(
    session_id: int,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> Dict[str, Any]:
    """Revoke any active website user session (admin only)."""
    result = await db.execute(select(UserSession).where(UserSession.id == session_id))
    session_row = result.scalar_one_or_none()
    if not session_row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found.")
    if session_row.revoked_at is None:
        session_row.revoked_at = datetime.now(timezone.utc)
        await db.commit()
    return {"message": "Session revoked.", "session_id": session_id}


@router.post("/wipe-data")
async def wipe_system_data(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> Dict[str, Any]:
    """Wipe non-critical system data like logs, history, playlists, and favorites."""
    counts = {}

    result = await db.execute(delete(AuditLog))
    counts["audit_logs"] = result.rowcount

    result = await db.execute(delete(PlayHistory))
    counts["play_history"] = result.rowcount

    result = await db.execute(delete(Favorite))
    counts["favorites"] = result.rowcount

    result = await db.execute(delete(PlaylistTrack))
    counts["playlist_tracks"] = result.rowcount

    result = await db.execute(delete(Playlist))
    counts["playlists"] = result.rowcount

    await db.commit()

    return {
        "message": "System data successfully wiped.",
        "deleted_counts": counts,
    }
