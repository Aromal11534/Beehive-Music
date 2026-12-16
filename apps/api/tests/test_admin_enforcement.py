from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api.v1 import deps
from app.core.config import Settings
from app.core.exceptions import AuthorizationError
from app.models.user import User
from app.schemas.user import UserUpdate
from app.services.user_service import UserService


def test_settings_admin_discord_ids_parsing():
    settings = Settings(ADMIN_DISCORD_IDS=" 664074849626357761 , 1234567890 ")
    assert settings.admin_discord_id_set == {"664074849626357761", "1234567890"}
    assert settings.is_admin_discord_user("664074849626357761") is True
    assert settings.is_admin_discord_user("999999999999999999") is False
    assert settings.is_admin_discord_user(None) is False


@pytest.mark.asyncio
async def test_get_current_user_enforces_admin_discord_ids(monkeypatch):
    admin_candidate = User(
        id=1,
        username="renamed_discord_user",
        display_name="New Display Name",
        discord_id="664074849626357761",
        password_hash="x",
        is_admin=False,
        is_active=True,
    )
    non_admin_user = User(
        id=2,
        username="other_user",
        display_name="Other",
        discord_id="778871320816910336",
        password_hash="x",
        is_admin=True,
        is_active=True,
    )

    monkeypatch.setattr(deps, "decode_access_token", lambda _t: {"sub": "1"})
    monkeypatch.setattr(
        deps,
        "get_settings",
        lambda: Settings(ADMIN_DISCORD_IDS="664074849626357761"),
    )

    fake_db = AsyncMock()
    monkeypatch.setattr(
        deps,
        "UserService",
        lambda _db: SimpleNamespace(get_user=AsyncMock(return_value=admin_candidate)),
    )
    req = SimpleNamespace(headers={}, client=None)

    resolved = await deps.get_current_user(req, authorization="Bearer token", db=fake_db)
    assert resolved.is_admin is True
    fake_db.flush.assert_awaited_once()

    fake_db.flush.reset_mock()
    monkeypatch.setattr(
        deps,
        "UserService",
        lambda _db: SimpleNamespace(get_user=AsyncMock(return_value=non_admin_user)),
    )
    resolved_other = await deps.get_current_user(req, authorization="Bearer token", db=fake_db)
    assert resolved_other.is_admin is False
    fake_db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_user_service_blocks_admin_override_when_enforced(monkeypatch):
    from app.services import user_service

    monkeypatch.setattr(
        user_service,
        "get_settings",
        lambda: Settings(ADMIN_DISCORD_IDS="664074849626357761"),
    )

    non_admin = User(
        id=2,
        username="other",
        display_name="Other",
        discord_id="778871320816910336",
        password_hash="x",
        is_admin=False,
    )
    service = UserService(AsyncMock())
    monkeypatch.setattr(service, "get_user", AsyncMock(return_value=non_admin))

    with pytest.raises(AuthorizationError):
        await service.update_user(2, UserUpdate(is_admin=True))
