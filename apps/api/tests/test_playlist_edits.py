from unittest.mock import MagicMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import ConflictError, ValidationError
from app.models.playlist import Playlist, PlaylistTrack
from app.services.playlist_service import PlaylistService


@pytest.fixture
def playlist_service():
    playlist = Playlist(id=7, owner_user_id=1, tracks=[
        PlaylistTrack(id=11, track_url="A", position=1),
        PlaylistTrack(id=12, track_url="B", position=5),
    ])
    db = MagicMock(spec=AsyncSession)
    db.execute.return_value.scalar_one_or_none = MagicMock(return_value=playlist)
    return playlist, PlaylistService(db)


@pytest.mark.asyncio
async def test_import_appends_after_sparse_positions_in_source_order(playlist_service):
    playlist, service = playlist_service
    rows = [{"track_title": url, "track_url": url, "position": 0} for url in ["B", "C", "C", "D"]]
    rows.insert(2, {"track_title": "Missing URL"})

    updated = await service.append_imported_tracks(playlist.id, rows, 1, False)

    assert [(t.track_url, t.position) for t in updated.tracks] == [
        ("A", 1), ("B", 5), ("C", 6), ("D", 7)
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(("ids", "error"), [
    ([11, 11], ValidationError),
    ([12], ConflictError),
    ([12, 13], ConflictError),
])
async def test_invalid_reorder_preserves_all_positions(playlist_service, ids, error):
    playlist, service = playlist_service
    with pytest.raises(error):
        await service.reorder_tracks(playlist.id, ids, 1)
    assert [t.position for t in playlist.tracks] == [1, 5]
