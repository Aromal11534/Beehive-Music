from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api.v1.endpoints import users as user_endpoints
from app.models.user import User
from app.services.user_service import UserService


@pytest.mark.asyncio
async def test_clear_user_data_deletes_only_user_owned_records():
    executed = []

    class _Result:
        def __init__(self, rowcount: int):
            self.rowcount = rowcount

    counts_iter = iter([_Result(6), _Result(2), _Result(4), _Result(9)])

    async def _execute(stmt):
        executed.append(stmt)
        return next(counts_iter)

    db = AsyncMock()
    db.execute = AsyncMock(side_effect=_execute)
    db.flush = AsyncMock()

    counts = await UserService(db).clear_user_data(7)

    assert counts == {
        "playlist_tracks": 6,
        "playlists": 2,
        "favorites": 4,
        "play_history": 9,
    }
    assert len(executed) == 4
    sql_statements = [str(stmt) for stmt in executed]
    assert "DELETE FROM playlist_tracks" in sql_statements[0]
    assert "playlists.owner_user_id" in sql_statements[0]
    assert "DELETE FROM playlists WHERE playlists.owner_user_id =" in sql_statements[1]
    assert "DELETE FROM favorites WHERE favorites.user_id =" in sql_statements[2]
    assert "DELETE FROM play_history WHERE play_history.user_id =" in sql_statements[3]
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_clear_my_data_endpoint_preserves_identity(monkeypatch):
    user = User(
        id=1,
        username="techbee_the_goat",
        display_name="Techbee",
        discord_id="664074849626357761",
        password_hash="x",
        avatar_path="/app/storage/avatars/discord.png",
        is_admin=True,
    )
    clear_mock = AsyncMock(
        return_value={"playlist_tracks": 3, "playlists": 1, "favorites": 2, "play_history": 5}
    )
    monkeypatch.setattr(user_endpoints, "UserService", lambda _db: SimpleNamespace(clear_user_data=clear_mock))

    response = await user_endpoints.clear_my_data(current_user=user, db=AsyncMock())

    clear_mock.assert_awaited_once_with(1)
    assert response["deleted_counts"]["playlists"] == 1
    assert user.username == "techbee_the_goat"
    assert user.discord_id == "664074849626357761"
    assert user.avatar_path == "/app/storage/avatars/discord.png"
