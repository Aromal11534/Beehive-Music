"""Playlist management service."""

from datetime import datetime, timezone
import json
import logging
import uuid

from fastapi import HTTPException
from pydantic import ValidationError as ModelValidationError
from sqlalchemy import select, func
from sqlalchemy.exc import DataError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.exceptions import NotFoundError, AuthorizationError, ConflictError, ValidationError
from app.core.redis import redis_client
from app.models.guild import DiscordGuild, UserGuildAccess
from app.models.history import PlayHistory
from app.models.playlist import Playlist, PlaylistTrack
from app.models.user import User
from app.schemas.playlist import PlaylistCreate, PlaylistUpdate, PlaylistTrackAdd
from app.services.importer import MAX_IMPORT_TRACKS

logger = logging.getLogger(__name__)
SERVER_PLAYLIST_WRITE_ROLES = {"admin", "moderator", "dj"}


async def fetch_live_guild_role(discord_guild_id: str, discord_user_id: str) -> str | None:
    """Query the live Discord bot for a member's current playlist permission role."""
    request_id = str(uuid.uuid4())
    result_key = f"bot_perms_result:{request_id}"
    ready_key = f"bot_perms_ready:{request_id}"
    try:
        subscribers = await redis_client.publish(
            "bot_member_perms:request",
            json.dumps({
                "request_id": request_id,
                "discord_guild_id": discord_guild_id,
                "discord_user_id": discord_user_id,
            }),
        )
        if subscribers >= 1:
            await redis_client.blpop(ready_key, timeout=2)
            raw_result = await redis_client.get(result_key)
            await redis_client.delete(result_key, ready_key)
            if raw_result:
                parsed = json.loads(raw_result)
                role = parsed.get("role")
                if isinstance(role, str) and role in {"admin", "dj", "viewer"}:
                    return role
    except Exception as exc:
        logger.debug("Live guild permission lookup failed: %s", exc)
    return None


class PlaylistService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self._synced_guild_roles: dict[tuple[int, int], str] = {}

    async def ensure_can_create_server_playlist(
        self,
        owner_guild_id: int | None,
        user_id: int,
        is_admin: bool = False,
    ) -> None:
        if owner_guild_id is None:
            raise AuthorizationError("Server playlist requires a guild")
        if is_admin:
            return
        if not await self._has_guild_playlist_write_access(user_id, owner_guild_id):
            raise AuthorizationError("You don't have permission to create server playlists")

    async def create_playlist(
        self,
        data: PlaylistCreate,
        user_id: int,
        is_admin: bool = False,
    ) -> Playlist:
        if data.playlist_type == "server":
            await self.ensure_can_create_server_playlist(
                data.owner_guild_id,
                user_id,
                is_admin=is_admin,
            )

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
        if not playlists:
            return
        playlist_ids = [p.id for p in playlists]

        # Batch track counts in a single query (eliminates N+1 round-trips).
        count_result = await self.db.execute(
            select(PlaylistTrack.playlist_id, func.count(PlaylistTrack.id))
            .where(PlaylistTrack.playlist_id.in_(playlist_ids))
            .group_by(PlaylistTrack.playlist_id)
        )
        counts_by_id = {pid: count for pid, count in count_result.all()}

        # Batch top-4 artworks per playlist in a single window query.
        grouped_artworks = (
            select(
                PlaylistTrack.playlist_id.label("playlist_id"),
                PlaylistTrack.artwork_url.label("artwork_url"),
                func.count(PlayHistory.id).label("play_count"),
                func.min(PlaylistTrack.position).label("min_pos"),
            )
            .outerjoin(PlayHistory, PlayHistory.track_url == PlaylistTrack.track_url)
            .where(
                PlaylistTrack.playlist_id.in_(playlist_ids),
                PlaylistTrack.artwork_url.isnot(None),
            )
            .group_by(PlaylistTrack.playlist_id, PlaylistTrack.artwork_url)
            .subquery()
        )
        ranked_artworks = (
            select(
                grouped_artworks.c.playlist_id,
                grouped_artworks.c.artwork_url,
                func.row_number().over(
                    partition_by=grouped_artworks.c.playlist_id,
                    order_by=(
                        grouped_artworks.c.play_count.desc(),
                        grouped_artworks.c.min_pos.asc(),
                    ),
                ).label("rn"),
            )
            .subquery()
        )
        artwork_result = await self.db.execute(
            select(ranked_artworks.c.playlist_id, ranked_artworks.c.artwork_url)
            .where(ranked_artworks.c.rn <= 4)
            .order_by(ranked_artworks.c.playlist_id.asc(), ranked_artworks.c.rn.asc())
        )
        artworks_by_id: dict[int, list[str]] = {}
        for pid, url in artwork_result.all():
            artworks_by_id.setdefault(pid, []).append(url)

        for p in playlists:
            p.track_count = counts_by_id.get(p.id, 0)
            p.top_artworks = artworks_by_id.get(p.id, [])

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
        for raw in tracks[:MAX_IMPORT_TRACKS]:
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
        if playlist.owner_guild_id and await self._has_guild_playlist_write_access(user_id, playlist.owner_guild_id):
            return
        raise AuthorizationError("You don't have permission to modify this playlist")

    async def _has_guild_playlist_write_access(self, user_id: int, guild_id: int) -> bool:
        cache_key = (user_id, guild_id)
        cached_role = self._synced_guild_roles.get(cache_key)
        if cached_role is not None:
            return cached_role in SERVER_PLAYLIST_WRITE_ROLES

        access = await self._get_guild_access(user_id, guild_id)
        if not access:
            return False

        role = await self._resolve_live_guild_role(access, user_id)
        self._synced_guild_roles[cache_key] = role
        return role in SERVER_PLAYLIST_WRITE_ROLES

    async def _resolve_live_guild_role(self, access: UserGuildAccess, user_id: int) -> str:
        role = access.role
        if role == "admin":
            return role
        try:
            loaded_guild = access.__dict__.get("guild")
            discord_guild_id = getattr(loaded_guild, "discord_guild_id", None)
            if not isinstance(discord_guild_id, str) or not discord_guild_id:
                guild_res = await self.db.execute(
                    select(DiscordGuild.discord_guild_id).where(DiscordGuild.id == access.guild_id)
                )
                discord_guild_id = guild_res.scalar_one_or_none()

            loaded_user = access.__dict__.get("user")
            discord_user_id = getattr(loaded_user, "discord_id", None)
            if not isinstance(discord_user_id, str) or not discord_user_id:
                user_res = await self.db.execute(
                    select(User.discord_id).where(User.id == user_id)
                )
                discord_user_id = user_res.scalar_one_or_none()

            if (
                not isinstance(discord_guild_id, str)
                or not discord_guild_id
                or not isinstance(discord_user_id, str)
                or not discord_user_id
            ):
                return role

            live_role = await fetch_live_guild_role(discord_guild_id, discord_user_id)
            if live_role in {"admin", "dj", "viewer"} and live_role != access.role:
                access.role = live_role
                await self.db.flush()
                return live_role
        except Exception as exc:
            logger.debug("Live guild role sync skipped: %s", exc)
        return role

    async def _get_guild_access(self, user_id: int, guild_id: int) -> UserGuildAccess | None:
        result = await self.db.execute(
            select(UserGuildAccess)
            .options(
                selectinload(UserGuildAccess.guild),
                selectinload(UserGuildAccess.user),
            )
            .where(
                UserGuildAccess.user_id == user_id,
                UserGuildAccess.guild_id == guild_id,
            )
        )
        return result.scalar_one_or_none()
