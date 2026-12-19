from collections import deque
from unittest.mock import AsyncMock

import pytest

from app.api.v1.endpoints import auth_discord as auth_discord_endpoints
from app.api.v1.endpoints import guilds as guild_endpoints
from app.api.v1.endpoints import history as history_endpoints
from app.api.v1.endpoints import playlists as playlist_endpoints
from app.api.v1.deps import require_guild_access_by_id
from app.core.exceptions import AuthorizationError, NotFoundError
from app.models.guild import DiscordGuild, ServerSettings, UserGuildAccess
from app.models.playlist import Playlist
from app.models.user import User
from app.schemas.guild import ServerSettingsUpdate
from app.schemas.playlist import PlaylistCreate, PlaylistImportRequest
from app.services import playlist_service as playlist_service_module
from app.services.guild_service import GuildService
from app.services.playlist_service import PlaylistService


class _ScalarResult:
    def __init__(self, value):
        self.value = value

    def scalar_one_or_none(self):
        return self.value


class _FakeSession:
    def __init__(self, *results):
        self.results = deque(results)
        self.execute_count = 0

    async def execute(self, _statement):
        self.execute_count += 1
        return _ScalarResult(self.results.popleft())


def _user(*, is_admin: bool = False) -> User:
    return User(id=7, username="member", display_name="Member", password_hash="x", is_admin=is_admin)


def _guild() -> DiscordGuild:
    return DiscordGuild(id=11, discord_guild_id="123456789", name="Test Guild")


@pytest.mark.asyncio
async def test_settings_patch_can_clear_a_duration_limit(monkeypatch):
    settings = ServerSettings(guild_id=11, max_song_duration=90, default_volume=60)
    service = GuildService(AsyncMock())
    monkeypatch.setattr(service, "get_settings", AsyncMock(return_value=settings))
    patch = ServerSettingsUpdate(max_song_duration=None)

    await service.update_settings(11, **patch.model_dump(exclude_unset=True))

    assert settings.max_song_duration is None
    assert settings.default_volume == 60


@pytest.mark.asyncio
async def test_missing_guild_is_not_found():
    db = _FakeSession(None)

    with pytest.raises(NotFoundError) as exc_info:
        await require_guild_access_by_id(11, _user(), db)

    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_outsider_cannot_read_guild():
    db = _FakeSession(_guild(), None)

    with pytest.raises(AuthorizationError) as exc_info:
        await require_guild_access_by_id(11, _user(), db)

    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["viewer", "dj", "moderator", "admin"])
async def test_every_guild_role_can_read(role: str):
    guild = _guild()
    access = UserGuildAccess(user_id=7, guild_id=guild.id, role=role)
    db = _FakeSession(guild, access)

    authorized_guild = await require_guild_access_by_id(guild.id, _user(), db)

    assert authorized_guild is guild


@pytest.mark.asyncio
async def test_non_admin_member_cannot_change_admin_settings():
    guild = _guild()
    access = UserGuildAccess(user_id=7, guild_id=guild.id, role="moderator")
    db = _FakeSession(guild, access)

    with pytest.raises(AuthorizationError) as exc_info:
        await require_guild_access_by_id(
            guild.id,
            _user(),
            db,
            allowed_roles={"admin"},
        )

    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_guild_admin_can_change_admin_settings():
    guild = _guild()
    access = UserGuildAccess(user_id=7, guild_id=guild.id, role="admin")
    db = _FakeSession(guild, access)

    authorized_guild = await require_guild_access_by_id(
        guild.id,
        _user(),
        db,
        allowed_roles={"admin"},
    )

    assert authorized_guild is guild


@pytest.mark.asyncio
async def test_global_admin_bypasses_membership_and_role_checks():
    guild = _guild()
    db = _FakeSession(guild)

    authorized_guild = await require_guild_access_by_id(
        guild.id,
        _user(is_admin=True),
        db,
        allowed_roles={"admin"},
    )

    assert authorized_guild is guild
    assert db.execute_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", [False, True], ids=["outsider", "missing-guild"])
@pytest.mark.parametrize(
    ("module", "endpoint", "extra_kwargs"),
    [
        (guild_endpoints, guild_endpoints.get_guild, {}),
        (guild_endpoints, guild_endpoints.get_settings, {}),
        (
            guild_endpoints,
            guild_endpoints.update_settings,
            {"data": ServerSettingsUpdate(default_volume=75)},
        ),
        (
            history_endpoints,
            history_endpoints.get_guild_history,
            {"limit": 1, "offset": 0},
        ),
    ],
)
async def test_affected_routes_enforce_the_shared_guard(
    monkeypatch,
    missing,
    module,
    endpoint,
    extra_kwargs,
):
    error = NotFoundError("Guild not found") if missing else AuthorizationError("No access")
    guard = AsyncMock(side_effect=error)
    monkeypatch.setattr(module, "require_guild_access_by_id", guard)

    if module is guild_endpoints:
        monkeypatch.setattr(
            guild_endpoints,
            "GuildService",
            lambda _db: pytest.fail("service ran before authorization"),
        )
    else:
        monkeypatch.setattr(
            history_endpoints,
            "HistoryService",
            lambda _db: pytest.fail("service ran before authorization"),
        )

    with pytest.raises(type(error)) as exc_info:
        await endpoint(
            guild_id=11,
            current_user=_user(),
            db=object(),
            **extra_kwargs,
        )

    assert exc_info.value.status_code == (404 if missing else 403)
    guard.assert_awaited_once()


@pytest.mark.asyncio
async def test_member_read_routes_continue_to_return_data(monkeypatch):
    guild = _guild()
    settings = object()
    history = [object()]
    guild_guard = AsyncMock(return_value=guild)
    history_guard = AsyncMock(return_value=guild)
    get_settings = AsyncMock(return_value=settings)
    get_history = AsyncMock(return_value=history)

    monkeypatch.setattr(guild_endpoints, "require_guild_access_by_id", guild_guard)
    monkeypatch.setattr(history_endpoints, "require_guild_access_by_id", history_guard)
    monkeypatch.setattr(
        guild_endpoints,
        "GuildService",
        lambda _db: type("GuildServiceStub", (), {"get_settings": get_settings})(),
    )
    monkeypatch.setattr(
        history_endpoints,
        "HistoryService",
        lambda _db: type("HistoryServiceStub", (), {"get_guild_history": get_history})(),
    )

    user = _user()
    db = object()
    assert await guild_endpoints.get_guild(11, user, db) is guild
    assert await guild_endpoints.get_settings(11, user, db) is settings
    assert await history_endpoints.get_guild_history(11, 1, 0, user, db) is history
    assert guild_guard.await_count == 2
    history_guard.assert_awaited_once_with(11, user, db)


@pytest.mark.asyncio
async def test_settings_route_requires_admin_role_before_update(monkeypatch):
    guard = AsyncMock(side_effect=AuthorizationError("Admin access required"))
    monkeypatch.setattr(guild_endpoints, "require_guild_access_by_id", guard)
    monkeypatch.setattr(
        guild_endpoints,
        "GuildService",
        lambda _db: pytest.fail("settings changed before authorization"),
    )

    user = _user()
    db = object()
    with pytest.raises(AuthorizationError):
        await guild_endpoints.update_settings(
            11,
            ServerSettingsUpdate(default_volume=75),
            user,
            db,
        )

    guard.assert_awaited_once_with(11, user, db, allowed_roles={"admin"})


@pytest.mark.asyncio
async def test_guild_admin_and_global_admin_reach_settings_update(monkeypatch):
    updated = object()

    for user in (_user(), _user(is_admin=True)):
        guard = AsyncMock(return_value=_guild())
        update = AsyncMock(return_value=updated)
        monkeypatch.setattr(guild_endpoints, "require_guild_access_by_id", guard)
        monkeypatch.setattr(
            guild_endpoints,
            "GuildService",
            lambda _db, update=update: type(
                "GuildServiceStub",
                (),
                {"update_settings": update},
            )(),
        )

        db = object()
        result = await guild_endpoints.update_settings(
            11,
            ServerSettingsUpdate(default_volume=75),
            user,
            db,
        )

        assert result is updated
        guard.assert_awaited_once_with(11, user, db, allowed_roles={"admin"})
        update.assert_awaited_once_with(11, default_volume=75)


@pytest.mark.asyncio
async def test_get_active_guild_prefers_live_bot_lookup_and_falls_back_to_redis(monkeypatch):
    import json

    accesses = [
        UserGuildAccess(
            id=1,
            user_id=7,
            guild_id=10,
            role="viewer",
            guild=DiscordGuild(id=10, discord_guild_id="1001", name="Server A"),
        ),
        UserGuildAccess(
            id=2,
            user_id=7,
            guild_id=20,
            role="viewer",
            guild=DiscordGuild(id=20, discord_guild_id="2002", name="Server B"),
        ),
    ]
    monkeypatch.setattr(
        guild_endpoints,
        "GuildService",
        lambda _db: type("GuildServiceStub", (), {"get_user_guilds": AsyncMock(return_value=accesses)})(),
    )

    class _FakeRedis:
        def __init__(self, subscribers=1, rpc_payload=None, mget_values=None):
            self.subscribers = subscribers
            self.rpc_payload = rpc_payload
            self.mget_values = mget_values or [None, None]
            self.deleted = []

        async def publish(self, _channel, _msg):
            return self.subscribers

        async def blpop(self, _key, timeout=2):
            return ("ready", "1") if self.rpc_payload is not None else None

        async def get(self, _key):
            return json.dumps(self.rpc_payload) if self.rpc_payload is not None else None

        async def delete(self, *keys):
            self.deleted.extend(keys)

        async def mget(self, _keys):
            return self.mget_values

    user = _user()
    user.discord_id = "999"

    # Case 1: Live bot reports user connected in guild 2002
    monkeypatch.setattr(
        guild_endpoints,
        "redis_client",
        _FakeRedis(subscribers=1, rpc_payload={"discord_guild_id": "2002", "reason": "user_vc"}),
    )
    resp = await guild_endpoints.get_active_guild(current_user=user, db=object())
    assert resp.discord_guild_id == "2002"
    assert resp.source == "user_vc"

    # Case 2: Bot rejects/returns guild not in allowed list -> falls back cleanly to Redis player_state
    monkeypatch.setattr(
        guild_endpoints,
        "redis_client",
        _FakeRedis(
            subscribers=0,
            mget_values=[None, json.dumps({"isPlaying": True, "currentTrack": {"title": "Track"}})],
        ),
    )
    resp_fallback = await guild_endpoints.get_active_guild(current_user=user, db=object())
    assert resp_fallback.discord_guild_id == "2002"
    assert resp_fallback.source == "player_state"

    # Case 3: Unauthorized guild returned by RPC cannot be selected -> returns None if no Redis state
    monkeypatch.setattr(
        guild_endpoints,
        "redis_client",
        _FakeRedis(subscribers=1, rpc_payload={"discord_guild_id": "9999", "reason": "user_vc"}),
    )
    resp_none = await guild_endpoints.get_active_guild(current_user=user, db=object())
    assert resp_none.discord_guild_id is None


def test_discord_guild_role_maps_voice_mod_permissions_to_dj():
    voice_mod_mask = (
        auth_discord_endpoints.DISCORD_PERMISSION_MUTE_MEMBERS
        | auth_discord_endpoints.DISCORD_PERMISSION_DEAFEN_MEMBERS
        | auth_discord_endpoints.DISCORD_PERMISSION_MOVE_MEMBERS
    )

    assert auth_discord_endpoints._discord_guild_role({"owner": True, "permissions": "0"}) == "admin"
    assert (
        auth_discord_endpoints._discord_guild_role(
            {"permissions": str(auth_discord_endpoints.DISCORD_PERMISSION_MANAGE_GUILD)}
        )
        == "admin"
    )
    assert auth_discord_endpoints._discord_guild_role({"permissions": str(voice_mod_mask)}) == "dj"
    assert (
        auth_discord_endpoints._discord_guild_role(
            {
                "permissions": str(
                    auth_discord_endpoints.DISCORD_PERMISSION_MUTE_MEMBERS
                    | auth_discord_endpoints.DISCORD_PERMISSION_MOVE_MEMBERS
                )
            }
        )
        == "viewer"
    )


@pytest.mark.asyncio
async def test_dj_role_can_create_and_modify_server_playlist_but_cannot_admin_guild():
    guild = _guild()
    access = UserGuildAccess(user_id=7, guild_id=guild.id, role="dj", guild=guild)
    user = _user()
    user.discord_id = "user-discord-7"
    access.user = user

    # Admin-only guild action still rejects dj
    admin_db = _FakeSession(guild, access)
    with pytest.raises(AuthorizationError):
        await require_guild_access_by_id(guild.id, user, admin_db, allowed_roles={"admin"})

    # Server playlist create & modify allow dj
    class _PlaylistDb(_FakeSession):
        def __init__(self, *results):
            super().__init__(*results)
            self.added = []
            self.flushed = 0

        def add(self, item):
            self.added.append(item)

        async def flush(self):
            self.flushed += 1

    db = _PlaylistDb(access)
    service = PlaylistService(db)
    # Bypass Redis in this unit check (already role="dj")
    async def _no_live_lookup(_gid, _uid):
        return None

    orig_fetch = playlist_service_module.fetch_live_guild_role
    playlist_service_module.fetch_live_guild_role = _no_live_lookup
    try:
        created = await service.create_playlist(
            PlaylistCreate(name="Raid Mix", playlist_type="server", owner_guild_id=guild.id),
            user_id=7,
        )
        assert created.owner_guild_id == guild.id
        server_playlist = Playlist(id=50, name="Raid Mix", playlist_type="server", owner_guild_id=guild.id)
        await service._ensure_can_modify(server_playlist, user_id=7, is_admin=False)
    finally:
        playlist_service_module.fetch_live_guild_role = orig_fetch


@pytest.mark.asyncio
async def test_live_bot_permission_sync_upgrades_viewer_for_server_playlists(monkeypatch):
    guild = _guild()
    user = _user()
    user.discord_id = "user-discord-7"
    access = UserGuildAccess(user_id=7, guild_id=guild.id, role="viewer", guild=guild, user=user)

    class _FlushDb(_FakeSession):
        def __init__(self, *results):
            super().__init__(*results)
            self.added = []
            self.flushed = 0

        def add(self, item):
            self.added.append(item)

        async def flush(self):
            self.flushed += 1

    monkeypatch.setattr(
        playlist_service_module,
        "fetch_live_guild_role",
        AsyncMock(return_value="dj"),
    )

    db = _FlushDb(access)
    service = PlaylistService(db)
    created = await service.create_playlist(
        PlaylistCreate(name="Voice Mod Queue", playlist_type="server", owner_guild_id=guild.id),
        user_id=7,
    )
    assert created.owner_guild_id == guild.id
    assert access.role == "dj"
    assert db.flushed >= 2

    # Unprivileged viewer remains blocked even before external import fetch runs
    viewer_access = UserGuildAccess(user_id=8, guild_id=guild.id, role="viewer", guild=guild, user=user)
    monkeypatch.setattr(
        playlist_service_module,
        "fetch_live_guild_role",
        AsyncMock(return_value="viewer"),
    )
    fetch_mock = AsyncMock(side_effect=AssertionError("importer should not run for unauthorized users"))
    from app.services import importer as importer_module
    monkeypatch.setattr(importer_module.importer, "fetch_playlist", fetch_mock)

    viewer = _user()
    viewer.id = 8
    viewer.discord_id = "user-discord-8"
    from starlette.requests import Request
    fake_request = Request({
        "type": "http",
        "method": "POST",
        "path": "/api/v1/playlists/import",
        "headers": [],
        "client": ("127.0.0.1", 12345),
    })
    with pytest.raises(AuthorizationError):
        await playlist_endpoints.import_playlist(
            request=fake_request,
            data=PlaylistImportRequest(
                url="https://www.youtube.com/playlist?list=PL123456",
                playlist_type="server",
                owner_guild_id=guild.id,
            ),
            current_user=viewer,
            db=_FlushDb(viewer_access),
        )
    fetch_mock.assert_not_awaited()
