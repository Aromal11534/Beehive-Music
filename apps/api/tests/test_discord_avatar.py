from io import BytesIO
from unittest.mock import AsyncMock

import httpx
import pytest
from PIL import Image

from app.api.v1.endpoints import auth_discord
from app.models.user import User


def _make_png_bytes() -> bytes:
    image = Image.new("RGBA", (16, 16), (255, 190, 0, 255))
    buf = BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def test_discord_avatar_url_custom_png():
    url = auth_discord._discord_avatar_url({"id": "1234567890", "avatar": "hash123"})
    assert url == "https://cdn.discordapp.com/avatars/1234567890/hash123.png?size=256"


def test_discord_avatar_url_animated_gif():
    url = auth_discord._discord_avatar_url({"id": "1234567890", "avatar": "a_hash123"})
    assert url == "https://cdn.discordapp.com/avatars/1234567890/a_hash123.gif?size=256"


def test_discord_avatar_url_default_avatars():
    legacy = auth_discord._discord_avatar_url({"id": "12345", "avatar": None, "discriminator": "0007"})
    assert legacy == "https://cdn.discordapp.com/embed/avatars/2.png"

    modern_id = str(3 << 22)
    modern = auth_discord._discord_avatar_url({"id": modern_id, "avatar": None, "discriminator": "0"})
    assert modern == "https://cdn.discordapp.com/embed/avatars/3.png"


@pytest.mark.asyncio
async def test_sync_discord_avatar_saves_sanitized_image_and_deletes_old(monkeypatch):
    png_bytes = _make_png_bytes()
    response = httpx.Response(200, content=png_bytes)

    class _FakeAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def get(self, _url):
            return response

    fake_storage = AsyncMock()
    fake_storage.save = AsyncMock(return_value="/app/storage/avatars/new-avatar.png")
    fake_storage.delete = AsyncMock()

    monkeypatch.setattr(auth_discord.httpx, "AsyncClient", _FakeAsyncClient)
    monkeypatch.setattr(auth_discord, "get_storage", lambda: fake_storage)

    user = User(
        id=42,
        username="techbee98",
        display_name="Aromal",
        password_hash="x",
        avatar_path="/app/storage/avatars/old-avatar.png",
    )

    await auth_discord._sync_discord_avatar(user, {"id": "1234567890", "avatar": "hash123"})

    fake_storage.save.assert_awaited_once()
    saved_args = fake_storage.save.await_args.args
    assert saved_args[0] == "avatar"
    assert saved_args[2] == "image/png"
    fake_storage.delete.assert_awaited_once_with("/app/storage/avatars/old-avatar.png")
    assert user.avatar_path == "/app/storage/avatars/new-avatar.png"


@pytest.mark.asyncio
async def test_sync_discord_avatar_keeps_existing_on_fetch_failure(monkeypatch):
    class _FailingAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def get(self, _url):
            return httpx.Response(503, content=b"unavailable")

    fake_storage = AsyncMock()
    monkeypatch.setattr(auth_discord.httpx, "AsyncClient", _FailingAsyncClient)
    monkeypatch.setattr(auth_discord, "get_storage", lambda: fake_storage)

    user = User(
        id=42,
        username="techbee98",
        display_name="Aromal",
        password_hash="x",
        avatar_path="/app/storage/avatars/existing.png",
    )

    await auth_discord._sync_discord_avatar(user, {"id": "1234567890", "avatar": "hash123"})

    fake_storage.save.assert_not_called()
    assert user.avatar_path == "/app/storage/avatars/existing.png"


@pytest.mark.asyncio
async def test_sync_discord_profile_from_bot_fetches_and_updates_when_uncached(monkeypatch):
    png_bytes = _make_png_bytes()

    class _FakeAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def get(self, url, **_kwargs):
            if url.endswith("/users/1234567890"):
                return httpx.Response(
                    200,
                    json={
                        "id": "1234567890",
                        "username": "techbee_the_goat",
                        "global_name": "Techbee Display",
                        "avatar": "hash999",
                    },
                )
            return httpx.Response(200, content=png_bytes)

    class _ScalarResult:
        def scalar_one_or_none(self):
            return None

    class _FakeDb:
        async def execute(self, _stmt):
            return _ScalarResult()

    class _FakeRedis:
        def __init__(self):
            self.data = {}

        async def get(self, key):
            return self.data.get(key)

        async def setex(self, key, _ttl, val):
            self.data[key] = val

        async def set(self, key, val):
            self.data[key] = val

    fake_storage = AsyncMock()
    fake_storage.save = AsyncMock(return_value="/app/storage/avatars/discord-sync.png")
    fake_storage.delete = AsyncMock()
    fake_redis = _FakeRedis()

    class _FakeSettings:
        discord_bot_token = "bot-token"
        avatar_max_size_mb = 5

    monkeypatch.setattr(auth_discord.httpx, "AsyncClient", _FakeAsyncClient)
    monkeypatch.setattr(auth_discord, "get_storage", lambda: fake_storage)
    monkeypatch.setattr(auth_discord, "redis_client", fake_redis)
    monkeypatch.setattr(auth_discord, "get_settings", lambda: _FakeSettings())
    monkeypatch.setattr(auth_discord, "_has_local_avatar", lambda path: bool(path))

    user = User(
        id=42,
        username="techbee98",
        display_name="Old Name",
        discord_id="1234567890",
        password_hash="x",
        avatar_path="/app/storage/avatars/old-custom.jpg",
    )

    updated = await auth_discord.sync_discord_profile_from_bot(user, _FakeDb())
    assert updated is True
    assert user.username == "techbee_the_goat"
    assert user.display_name == "Techbee Display"
    assert user.avatar_path == "/app/storage/avatars/discord-sync.png"
    fake_storage.delete.assert_awaited_once_with("/app/storage/avatars/old-custom.jpg")

    # Subsequent call within cooldown should be skipped without fetching
    updated_again = await auth_discord.sync_discord_profile_from_bot(user, _FakeDb())
    assert updated_again is False
