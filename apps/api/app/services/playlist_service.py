"""Playlist management service."""

from datetime import datetime, timezone
import logging

from fastapi import HTTPException
from pydantic import ValidationError as ModelValidationError
from sqlalchemy import select, func
from sqlalchemy.exc import DataError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import NotFoundError, AuthorizationError, ConflictError, ValidationError
from app.models.guild import UserGuildAccess
from app.models.history import PlayHistory
from app.models.playlist import Playlist, PlaylistTrack
from app.schemas.playlist import PlaylistCreate, PlaylistUpdate, PlaylistTrackAdd

logger = logging.getLogger(__name__)


class PlaylistService:
    def __init__(self, db: AsyncSession):
        self.db = db

    async def create_playlist(self, data: PlaylistCreate, user_id: int) -> Playlist:
        if data.playlist_type == "server":
            if data.owner_guild_id is None:
                raise AuthorizationError("Server playlist requires a guild")
            access = await self._get_guild_access(user_id, data.owner_guild_id)
            if not access or access.role not in {"admin", "moderator", "dj"}:
                raise AuthorizationError("You don't have permission to create server playlists")

        playlist = Playlist(
            name=data.name,
            description=data.description,
            playlist_type=data.playlist_type,
            is_public=data.is_public,
            owner_user_id=user_id if data.playlist_type in {"personal", "shared"} else None,
            owner_guild_id=data.owner_guild_id if data.playlist_type == "server" else None,
        )
        self.db.add(playlist)
        await self.db.flush()
        return playlist

    async def get_playlist(self, playlist_id: int, *, for_update: bool = False) -> Playlist:
        query = select(Playlist).options(selectinload(Playlist.tracks)).where(Playlist.id == playlist_id)
        if for_update:
            # Serialize edits on the parent row, then load the latest track list
            # even when the permission check already loaded it in this session.
            query = query.with_for_update().execution_options(populate_existing=True)
        result = await self.db.execute(query)
        playlist = result.scalar_one_or_none()
        if not playlist:
            raise NotFoundError("Playlist not found")
        return playlist

    async def _lock_for_edit(self, playlist_id: int, user_id: int, is_admin: bool) -> Playlist:
        playlist = await self.get_playlist(playlist_id, for_update=True)
        await self._ensure_can_modify(playlist, user_id, is_admin)
        return playlist

    async def get_playlist_for_user(self, playlist_id: int, user_id: int, is_admin: bool = False) -> Playlist:
        playlist = await self.get_playlist(playlist_id)
        await self._ensure_can_view(playlist, user_id, is_admin)
        return playlist

    async def list_user_playlists(self, user_id: int):
        result = await self.db.execute(
            select(Playlist).where(Playlist.owner_user_id == user_id).order_by(Playlist.updated_at.desc())
        )
        playlists = list(result.scalars().all())
        await self._populate_playlist_metadata(playlists)
        return playlists

    async def list_guild_playlists(self, guild_id: int):
        result = await self.db.execute(
            select(Playlist).where(
                Playlist.owner_guild_id == guild_id,
                Playlist.playlist_type == "server",
            ).order_by(Playlist.updated_at.desc())
        )
        playlists = list(result.scalars().all())
        await self._populate_playlist_metadata(playlists)
        return playlists

    async def _populate_playlist_metadata(self, playlists: list[Playlist]):
        for p in playlists:
            count_result = await self.db.execute(
                select(func.count()).where(PlaylistTrack.playlist_id == p.id)
            )
            p.track_count = count_result.scalar() or 0
            
            artwork_query = (
                select(PlaylistTrack.artwork_url)
                .outerjoin(PlayHistory, PlayHistory.track_url == PlaylistTrack.track_url)
                .where(PlaylistTrack.playlist_id == p.id, PlaylistTrack.artwork_url.isnot(None))
                .group_by(PlaylistTrack.artwork_url)
                .order_by(func.count(PlayHistory.id).desc(), func.min(PlaylistTrack.position).asc())
                .limit(4)
            )
            artwork_result = await self.db.execute(artwork_query)
            p.top_artworks = list(artwork_result.scalars().all())

    async def update_playlist(self, playlist_id: int, data: PlaylistUpdate, user_id: int, is_admin: bool = False) -> Playlist:
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        update_data = data.model_dump(exclude_unset=True)
        for key, value in update_data.items():
            setattr(playlist, key, value)
        playlist.updated_at = datetime.now(timezone.utc)
        await self.db.flush()
        return playlist

    async def delete_playlist(self, playlist_id: int, user_id: int, is_admin: bool = False):
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        await self.db.delete(playlist)
        await self.db.flush()

    async def add_track(self, playlist_id: int, data: PlaylistTrackAdd, user_id: int, is_admin: bool = False) -> PlaylistTrack:
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        if any(track.track_url == data.track_url for track in playlist.tracks):
            raise HTTPException(status_code=400, detail="Track already exists in this playlist")

        position = data.position
        index = len(playlist.tracks)
        if position is None:
            position = self._next_position(playlist)
        else:
            index = next((i for i, t in enumerate(playlist.tracks) if t.position >= position), index)
            for existing in playlist.tracks[index:]:
                existing.position += 1
        track = self._make_track(playlist_id, data, position, user_id)
        playlist.tracks.insert(index, track)
        playlist.updated_at = datetime.now(timezone.utc)
        await self.db.flush()
        return track

    @staticmethod
    def _next_position(playlist: Playlist) -> int:
        return playlist.tracks[-1].position + 1 if playlist.tracks else 0

    @staticmethod
    def _make_track(playlist_id: int, data: PlaylistTrackAdd, position: int, user_id: int) -> PlaylistTrack:
        return PlaylistTrack(
            **data.model_dump(exclude={"position"}),
            playlist_id=playlist_id, position=position, added_by_user_id=user_id,
        )

    async def append_imported_tracks(
        self, playlist_id: int, tracks: list[dict], user_id: int, is_admin: bool
    ) -> Playlist:
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        seen_urls = {track.track_url for track in playlist.tracks}
        original_count = len(playlist.tracks)
        position = self._next_position(playlist)
        for raw in tracks:
            try:
                data = PlaylistTrackAdd.model_validate(raw)
                if data.track_url in seen_urls:
                    continue
                track = self._make_track(playlist_id, data, position, user_id)
                async with self.db.begin_nested():
                    self.db.add(track)
                    await self.db.flush()
            except (ModelValidationError, DataError) as exc:
                logger.warning("Skipped invalid imported track (%s)", type(exc).__name__)
                continue
            playlist.tracks.append(track)
            seen_urls.add(data.track_url)
            position += 1
        if len(playlist.tracks) > original_count:
            playlist.updated_at = datetime.now(timezone.utc)
        await self.db.flush()
        return playlist

    async def remove_track(self, playlist_id: int, track_id: int, user_id: int, is_admin: bool = False):
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        track = next((t for t in playlist.tracks if t.id == track_id), None)
        if not track:
            raise NotFoundError("Track not found in playlist")
        playlist.tracks.remove(track)
        playlist.updated_at = datetime.now(timezone.utc)
        await self.db.flush()

    async def reorder_tracks(self, playlist_id: int, track_ids: list[int], user_id: int, is_admin: bool = False):
        """Reorder tracks by providing the list of track IDs in desired order."""
        playlist = await self._lock_for_edit(playlist_id, user_id, is_admin)
        tracks = {track.id: track for track in playlist.tracks}
        requested_ids = set(track_ids)
        if len(requested_ids) != len(track_ids):
            raise ValidationError("Each track must appear exactly once")
        if requested_ids != tracks.keys():
            raise ConflictError("The playlist tracks have changed. Reload before reordering.")
        for position, track_id in enumerate(track_ids):
            tracks[track_id].position = position
        playlist.updated_at = datetime.now(timezone.utc)
        await self.db.flush()

    async def _ensure_can_view(self, playlist: Playlist, user_id: int, is_admin: bool = False):
        if is_admin or playlist.is_public or playlist.owner_user_id == user_id:
            return
        if playlist.owner_guild_id and await self._get_guild_access(user_id, playlist.owner_guild_id):
            return
        raise AuthorizationError("You don't have permission to view this playlist")

    async def _ensure_can_modify(self, playlist: Playlist, user_id: int, is_admin: bool = False):
        if is_admin or playlist.owner_user_id == user_id:
            return
        if playlist.owner_guild_id:
            access = await self._get_guild_access(user_id, playlist.owner_guild_id)
            if access and access.role in {"admin", "moderator", "dj"}:
                return
        raise AuthorizationError("You don't have permission to modify this playlist")

    async def _get_guild_access(self, user_id: int, guild_id: int) -> UserGuildAccess | None:
        result = await self.db.execute(
            select(UserGuildAccess).where(
                UserGuildAccess.user_id == user_id,
                UserGuildAccess.guild_id == guild_id,
            )
        )
        return result.scalar_one_or_none()
