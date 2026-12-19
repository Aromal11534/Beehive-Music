"""Guild management and server settings endpoints."""

import hashlib
import hmac
import json
import logging
import time
import uuid

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel

from app.core.database import get_db
from app.core.config import get_settings as get_app_settings
from app.core.exceptions import AuthenticationError
from app.core.redis import redis_client
from app.api.v1.deps import (
    get_current_user,
    get_admin_user,
    require_guild_access_by_id,
)
from app.schemas.guild import (
    GuildCreate, GuildUpdate, GuildResponse, GuildAccessCreate, GuildAccessResponse,
    ServerSettingsUpdate, ServerSettingsResponse, GuildStatsResponse, ActiveGuildResponse,
)

logger = logging.getLogger(__name__)
from app.schemas.playlist import PlaylistResponse
from app.schemas.common import MessageResponse
from app.services.guild_service import GuildService
from app.models.user import User

router = APIRouter(prefix="/guilds", tags=["Guilds"])


class GuildSyncItem(BaseModel):
    discord_guild_id: str
    name: str | None = None
    icon_url: str | None = None


class GuildSyncRequest(BaseModel):
    guilds: list[GuildSyncItem]


@router.post("/sync")
async def sync_guilds(
    data: GuildSyncRequest,
    authorization: str = Header(None),
    db: AsyncSession = Depends(get_db),
):
    """Internal endpoint for bot to sync guilds on startup."""
    settings = get_app_settings()
    internal_token = settings.internal_api_token
    if not internal_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Internal service authentication is not configured",
        )
    expected_token = f"Bearer {internal_token}"
    if not authorization or not hmac.compare_digest(authorization, expected_token):
        raise AuthenticationError("Invalid internal token")

    service = GuildService(db)
    synced = await service.sync_guilds([g.model_dump() for g in data.guilds])
    return {"synced": len(synced), "guilds": [g.discord_guild_id for g in synced]}


@router.get("", response_model=list[GuildResponse])
async def list_guilds(
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """List all registered guilds (admin only)."""
    service = GuildService(db)
    return await service.list_guilds()


@router.post("", response_model=GuildResponse, status_code=201)
async def create_guild(
    data: GuildCreate,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Register a Discord guild (admin only)."""
    service = GuildService(db)
    return await service.create_guild(data.discord_guild_id, data.name, data.icon_url)


@router.get("/my", response_model=list[GuildAccessResponse])
async def my_guilds(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """List guilds the current user has access to."""
    service = GuildService(db)
    return await service.get_user_guilds(current_user.id)


@router.get("/active", response_model=ActiveGuildResponse)
async def get_active_guild(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Return the Discord guild where the user (or bot) is currently connected/active."""
    service = GuildService(db)
    accesses = await service.get_user_guilds(current_user.id)
    allowed_ids = [a.guild.discord_guild_id for a in accesses if a.guild]
    if not allowed_ids:
        return ActiveGuildResponse()

    request_id = str(uuid.uuid4())
    result_key = f"bot_voice_result:{request_id}"
    ready_key = f"bot_voice_ready:{request_id}"
    try:
        subscribers = await redis_client.publish(
            "bot_voice:request",
            json.dumps({
                "request_id": request_id,
                "discord_user_id": current_user.discord_id,
                "allowed_guild_ids": allowed_ids,
            }),
        )
        if subscribers >= 1:
            await redis_client.blpop(ready_key, timeout=2)
            raw_result = await redis_client.get(result_key)
            await redis_client.delete(result_key, ready_key)
            if raw_result:
                parsed = json.loads(raw_result)
                matched = parsed.get("discord_guild_id")
                if isinstance(matched, str) and matched in allowed_ids:
                    reason = parsed.get("reason")
                    return ActiveGuildResponse(
                        discord_guild_id=matched,
                        source=reason if isinstance(reason, str) else "bot",
                    )
    except Exception as exc:
        logger.warning("Failed live voice guild lookup via bot: %s", exc)

    # Fallback when bot RPC is unavailable: check active Redis player state across allowed guilds.
    try:
        state_keys = [f"player_state:{gid}" for gid in allowed_ids]
        raw_states = await redis_client.mget(state_keys)
        paused_or_track_match: str | None = None
        for gid, raw_state in zip(allowed_ids, raw_states):
            if not raw_state:
                continue
            state = json.loads(raw_state)
            if state.get("isPlaying"):
                return ActiveGuildResponse(discord_guild_id=gid, source="player_state")
            if paused_or_track_match is None and state.get("currentTrack"):
                paused_or_track_match = gid
        if paused_or_track_match:
            return ActiveGuildResponse(discord_guild_id=paused_or_track_match, source="player_state")
    except Exception as exc:
        logger.warning("Failed Redis fallback active guild lookup: %s", exc)

    return ActiveGuildResponse()


@router.get("/{guild_id}", response_model=GuildResponse)
async def get_guild(
    guild_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Get guild details."""
    return await require_guild_access_by_id(guild_id, current_user, db)


@router.patch("/{guild_id}", response_model=GuildResponse)
async def update_guild(
    guild_id: int,
    data: GuildUpdate,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Update guild info (admin only)."""
    service = GuildService(db)
    return await service.update_guild(guild_id, data.name, data.icon_url)


@router.delete("/{guild_id}", response_model=MessageResponse)
async def delete_guild(
    guild_id: int,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Delete a guild (admin only)."""
    service = GuildService(db)
    await service.delete_guild(guild_id)
    return {"message": "Guild deleted"}


@router.post("/{guild_id}/leave", response_model=MessageResponse)
async def leave_guild(
    guild_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Tell the bot to leave a server and delete its data (Server admin or global admin)."""
    service = GuildService(db)
    guild = await require_guild_access_by_id(
        guild_id,
        current_user,
        db,
        allowed_roles={"admin"},
    )
    
    # Publish to Redis so the bot actually leaves the Discord server
    import json
    from app.core.redis import redis_client
    internal_token = get_app_settings().internal_api_token
    if not internal_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Internal service authentication is not configured",
        )
    issued_at = int(time.time())
    requester_id = current_user.discord_id or str(current_user.id)
    signature_payload = f"{guild.discord_guild_id}:leave:{requester_id}:{issued_at}"
    signature = hmac.new(
        internal_token.encode("utf-8"),
        signature_payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    subscribers = await redis_client.publish(
        f"web_command:{guild.discord_guild_id}",
        json.dumps(
            {
                "action": "leave",
                "user_id": requester_id,
                "issued_at": issued_at,
                "signature": signature,
            }
        ),
    )
    if subscribers < 1:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Music bot is unavailable",
        )
    
    # Delete from database
    await service.delete_guild(guild_id)
    
    return {"message": "Bot is leaving the server"}


# ── Access Control ───────────────────────────────────────
@router.post("/access", response_model=GuildAccessResponse, status_code=201)
async def grant_access(
    data: GuildAccessCreate,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Grant a user access to a guild (admin only)."""
    service = GuildService(db)
    return await service.grant_access(data.user_id, data.guild_id, data.role)


@router.delete("/access/{user_id}/{guild_id}", response_model=MessageResponse)
async def revoke_access(
    user_id: int,
    guild_id: int,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
):
    """Revoke a user's guild access (admin only)."""
    service = GuildService(db)
    await service.revoke_access(user_id, guild_id)
    return {"message": "Access revoked"}


# ── Server Settings ──────────────────────────────────────
@router.get("/{guild_id}/settings", response_model=ServerSettingsResponse)
async def get_settings(
    guild_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Get server settings for a guild."""
    await require_guild_access_by_id(guild_id, current_user, db)
    service = GuildService(db)
    return await service.get_settings(guild_id)


@router.patch("/{guild_id}/settings", response_model=ServerSettingsResponse)
async def update_settings(
    guild_id: int,
    data: ServerSettingsUpdate,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Update server settings."""
    await require_guild_access_by_id(
        guild_id,
        current_user,
        db,
        allowed_roles={"admin"},
    )
    service = GuildService(db)
    return await service.update_settings(guild_id, **data.model_dump(exclude_unset=True))


@router.get("/{guild_id}/playlists", response_model=list[PlaylistResponse])
async def list_guild_playlists(
    guild_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """List server playlists for a guild."""
    await require_guild_access_by_id(guild_id, current_user, db)

    from app.services.playlist_service import PlaylistService
    playlist_service = PlaylistService(db)
    playlists = await playlist_service.list_guild_playlists(guild_id)
        
    return [
        {
            **{c.name: getattr(p, c.name) for c in p.__table__.columns},
            "track_count": getattr(p, 'track_count', 0),
            "top_artworks": getattr(p, 'top_artworks', []),
        }
        for p in playlists
    ]

@router.get("/{guild_id}/stats", response_model=GuildStatsResponse)
async def get_guild_stats(
    guild_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Get statistics for a specific server (Admin only)."""
    await require_guild_access_by_id(
        guild_id,
        current_user,
        db,
        allowed_roles={"admin"},
    )

    from sqlalchemy import select, func
    from app.models.history import PlayHistory
    from app.models.playlist import Playlist
    
    # Get playbacks
    result_plays = await db.execute(select(func.count(PlayHistory.id)).where(PlayHistory.guild_id == guild_id))
    total_playbacks = result_plays.scalar() or 0
    
    # Get playlists
    result_playlists = await db.execute(select(func.count(Playlist.id)).where(Playlist.owner_guild_id == guild_id))
    total_playlists = result_playlists.scalar() or 0
    
    return GuildStatsResponse(
        total_playbacks=total_playbacks,
        total_playlists=total_playlists,
        total_users=0,  # Not tracked individually in db yet
        total_commands=0,  # Not tracked individually in db yet
    )
