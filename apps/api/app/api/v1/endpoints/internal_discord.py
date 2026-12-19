"""Internal bot-only Discord helper endpoints (authenticated with INTERNAL_API_TOKEN)."""

import hmac
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import get_db
from app.core.exceptions import AuthenticationError, NotFoundError
from app.models.guild import DiscordGuild, UserGuildAccess
from app.models.playlist import Playlist
from app.models.user import User
from app.schemas.favorite import FavoriteCreate, FavoriteResponse
from app.schemas.guild import ServerSettingsResponse, ServerSettingsUpdate
from app.schemas.playlist import PlaylistCreate, PlaylistTrackAdd
from app.services.favorite_service import FavoriteService
from app.services.guild_service import GuildService
from app.services.playlist_service import PlaylistService

router = APIRouter(prefix="/internal/discord", tags=["Internal Discord"])


def verify_internal_token(authorization: str = Header(None)) -> None:
    """Authenticate internal bot requests using constant-time token comparison."""
    settings = get_settings()
    internal_token = settings.internal_api_token
    if not internal_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Internal service authentication is not configured",
        )
    expected = f"Bearer {internal_token}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise AuthenticationError("Invalid internal token")


async def _get_user_by_discord_id(db: AsyncSession, discord_id: str) -> User:
    result = await db.execute(select(User).where(User.discord_id == discord_id))
    user = result.scalar_one_or_none()
    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Discord user has not signed in on the web portal yet.",
        )
    return user


async def _get_guild_by_discord_id(db: AsyncSession, discord_guild_id: str) -> DiscordGuild:
    guild = await GuildService(db).get_guild_by_discord_id(discord_guild_id)
    if not guild:
        raise NotFoundError("Guild not found")
    return guild


async def _resolve_accessible_playlist(
    db: AsyncSession,
    user: User,
    playlist_ref: str,
    discord_guild_id: Optional[str] = None,
) -> Playlist:
    service = PlaylistService(db)
    guild: DiscordGuild | None = None
    if discord_guild_id:
        guild = await GuildService(db).get_guild_by_discord_id(discord_guild_id)

    if playlist_ref.isdigit():
        playlist = await service.get_playlist_for_user(int(playlist_ref), user.id, user.is_admin)
        return playlist

    ref_lower = playlist_ref.strip().lower()
    personal_result = await db.execute(
        select(Playlist)
        .where(Playlist.owner_user_id == user.id)
        .order_by(Playlist.updated_at.desc())
    )
    for item in personal_result.scalars().all():
        if item.name.strip().lower() == ref_lower:
            return await service.get_playlist_for_user(item.id, user.id, user.is_admin)

    if guild:
        guild_result = await db.execute(
            select(Playlist)
            .where(Playlist.owner_guild_id == guild.id, Playlist.playlist_type == "server")
            .order_by(Playlist.updated_at.desc())
        )
        for item in guild_result.scalars().all():
            if item.name.strip().lower() == ref_lower:
                return await service.get_playlist_for_user(item.id, user.id, user.is_admin)

    raise NotFoundError(f"Playlist '{playlist_ref}' not found")


class InternalPlaylistCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    description: Optional[str] = None


class InternalTrackPayload(BaseModel):
    track_title: str = Field(..., min_length=1, max_length=512)
    track_author: Optional[str] = Field(None, max_length=255)
    track_url: str = Field(..., min_length=1, max_length=1024)
    track_identifier: Optional[str] = Field(None, max_length=255)
    source: Optional[str] = Field(None, max_length=64)
    duration_ms: Optional[int] = None
    artwork_url: Optional[str] = Field(None, max_length=1024)


@router.get(
    "/guilds/{discord_guild_id}/settings",
    response_model=ServerSettingsResponse,
    dependencies=[Depends(verify_internal_token)],
)
async def get_guild_settings_internal(
    discord_guild_id: str,
    db: AsyncSession = Depends(get_db),
):
    guild = await _get_guild_by_discord_id(db, discord_guild_id)
    return await GuildService(db).get_settings(guild.id)


@router.patch(
    "/guilds/{discord_guild_id}/settings",
    response_model=ServerSettingsResponse,
    dependencies=[Depends(verify_internal_token)],
)
async def update_guild_settings_internal(
    discord_guild_id: str,
    data: ServerSettingsUpdate,
    db: AsyncSession = Depends(get_db),
):
    guild = await _get_guild_by_discord_id(db, discord_guild_id)
    return await GuildService(db).update_settings(guild.id, **data.model_dump(exclude_unset=True))


@router.get(
    "/users/{discord_id}/favorites",
    response_model=list[FavoriteResponse],
    dependencies=[Depends(verify_internal_token)],
)
async def list_favorites_internal(
    discord_id: str,
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    return await FavoriteService(db).list_favorites(user.id)


@router.post(
    "/users/{discord_id}/favorites",
    response_model=FavoriteResponse,
    status_code=201,
    dependencies=[Depends(verify_internal_token)],
)
async def add_favorite_internal(
    discord_id: str,
    data: InternalTrackPayload,
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    return await FavoriteService(db).add_favorite(
        user.id,
        FavoriteCreate(**data.model_dump()),
    )


@router.delete(
    "/users/{discord_id}/favorites/{favorite_id}",
    dependencies=[Depends(verify_internal_token)],
)
async def remove_favorite_internal(
    discord_id: str,
    favorite_id: int,
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    await FavoriteService(db).remove_favorite(user.id, favorite_id)
    return {"message": "Removed from favorites"}


@router.get(
    "/users/{discord_id}/playlists",
    dependencies=[Depends(verify_internal_token)],
)
async def list_playlists_internal(
    discord_id: str,
    discord_guild_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    service = PlaylistService(db)
    personal = await service.list_user_playlists(user.id)
    combined = list(personal)

    if discord_guild_id:
        guild = await GuildService(db).get_guild_by_discord_id(discord_guild_id)
        if guild:
            has_access = user.is_admin or bool(
                (
                    await db.execute(
                        select(UserGuildAccess.id).where(
                            UserGuildAccess.user_id == user.id,
                            UserGuildAccess.guild_id == guild.id,
                        )
                    )
                ).scalar_one_or_none()
            )
            if has_access:
                guild_playlists = await service.list_guild_playlists(guild.id)
                seen_ids = {p.id for p in combined}
                for gp in guild_playlists:
                    if gp.id not in seen_ids:
                        combined.append(gp)

    return [
        {
            "id": p.id,
            "name": p.name,
            "playlist_type": p.playlist_type,
            "track_count": getattr(p, "track_count", 0),
        }
        for p in combined
    ]


@router.post(
    "/users/{discord_id}/playlists",
    status_code=201,
    dependencies=[Depends(verify_internal_token)],
)
async def create_playlist_internal(
    discord_id: str,
    data: InternalPlaylistCreate,
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    playlist = await PlaylistService(db).create_playlist(
        PlaylistCreate(
            name=data.name,
            description=data.description,
            playlist_type="personal",
            is_public=False,
        ),
        user.id,
    )
    return {
        "id": playlist.id,
        "name": playlist.name,
        "playlist_type": playlist.playlist_type,
        "track_count": 0,
    }


@router.get(
    "/users/{discord_id}/playlists/{playlist_ref}/tracks",
    dependencies=[Depends(verify_internal_token)],
)
async def get_playlist_tracks_internal(
    discord_id: str,
    playlist_ref: str,
    discord_guild_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    playlist = await _resolve_accessible_playlist(db, user, playlist_ref, discord_guild_id)
    return {
        "id": playlist.id,
        "name": playlist.name,
        "tracks": [
            {
                "position": t.position,
                "track_title": t.track_title,
                "track_author": t.track_author,
                "track_url": t.track_url,
                "track_identifier": t.track_identifier,
                "source": t.source,
                "duration_ms": t.duration_ms,
                "artwork_url": t.artwork_url,
            }
            for t in playlist.tracks
        ],
    }


@router.post(
    "/users/{discord_id}/playlists/{playlist_ref}/tracks",
    status_code=201,
    dependencies=[Depends(verify_internal_token)],
)
async def add_playlist_track_internal(
    discord_id: str,
    playlist_ref: str,
    data: InternalTrackPayload,
    discord_guild_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    playlist = await _resolve_accessible_playlist(db, user, playlist_ref, discord_guild_id)
    track = await PlaylistService(db).add_track(
        playlist.id,
        PlaylistTrackAdd(**data.model_dump()),
        user.id,
        user.is_admin,
    )
    return {
        "playlist_name": playlist.name,
        "track_title": track.track_title,
        "position": track.position,
    }


@router.delete(
    "/users/{discord_id}/playlists/{playlist_ref}/tracks/{position}",
    dependencies=[Depends(verify_internal_token)],
)
async def remove_playlist_track_internal(
    discord_id: str,
    playlist_ref: str,
    position: int,
    discord_guild_id: Optional[str] = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    user = await _get_user_by_discord_id(db, discord_id)
    playlist = await _resolve_accessible_playlist(db, user, playlist_ref, discord_guild_id)
    if position < 1 or position > len(playlist.tracks):
        raise NotFoundError("Track position not found in playlist")
    target = playlist.tracks[position - 1]
    await PlaylistService(db).remove_track(playlist.id, target.id, user.id, user.is_admin)
    return {"message": f"Removed '{target.track_title}' from '{playlist.name}'"}
