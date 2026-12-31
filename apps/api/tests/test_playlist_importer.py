import pytest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import quote

from app.services.importer import MAX_IMPORT_TRACKS, PlaylistImporter


def test_parse_url_recognizes_youtube_youtube_music_and_spotify():
    importer = PlaylistImporter()

    assert importer.parse_url(
        "https://youtube.com/playlist?list=PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe&si=kd2zjgu7PJs3xhwF"
    ) == ("youtube", "PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe")

    assert importer.parse_url(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe"
    ) == ("youtube", "PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe")

    assert importer.parse_url(
        "https://m.youtube.com/playlist?list=PL_mobile_123"
    ) == ("youtube", "PL_mobile_123")

    assert importer.parse_url(
        "https://youtu.be/dQw4w9WgXcQ?list=PL_short_456"
    ) == ("youtube", "PL_short_456")

    assert importer.parse_url(
        "https://music.youtube.com/playlist?list=PL_ytmusic_789&si=abc"
    ) == ("youtube_music", "PL_ytmusic_789")

    assert importer.parse_url(
        "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=xyz"
    ) == ("spotify", "37i9dQZF1DXcBWIGoYBM5M")


def test_parse_url_rejects_untrusted_hosts_and_invalid_urls():
    importer = PlaylistImporter()

    assert importer.parse_url("https://evil.example.com/playlist?list=PL123") == (None, None)
    assert importer.parse_url("http://127.0.0.1/?list=PL123") == (None, None)
    assert importer.parse_url("https://youtube.com.evil.com/playlist?list=PL123") == (None, None)
    assert importer.parse_url("not a url at all") == (None, None)
    assert importer.parse_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ") == (None, None)


@pytest.mark.asyncio
async def test_fetch_youtube_playlist_prefers_lavalink_for_normal_youtube():
    importer = PlaylistImporter()
    lavalink_result = {
        "name": "Normal YouTube Playlist",
        "description": "",
        "tracks": [
            {
                "track_title": f"Track {i}",
                "track_author": "Creator",
                "track_url": f"https://www.youtube.com/watch?v=vid_{i}",
                "track_identifier": f"vid_{i}",
                "source": "youtube",
                "duration_ms": 180000,
                "artwork_url": f"https://i.ytimg.com/vi/vid_{i}/hqdefault.jpg",
                "position": i - 1,
            }
            for i in range(1, 25)
        ],
    }

    with (
        patch.object(
            importer, "_try_fetch_youtube_lavalink", new=AsyncMock(return_value=lavalink_result)
        ) as mock_ll,
        patch.object(
            importer, "_try_fetch_youtube_ytmusic", new=AsyncMock(return_value=None)
        ) as mock_ytm,
    ):
        result = await importer._fetch_youtube_playlist(
            "PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe", prefer_music=False
        )

    assert result["name"] == "Normal YouTube Playlist"
    assert len(result["tracks"]) == 24
    mock_ll.assert_awaited_once_with("PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe", prefer_music=False)
    mock_ytm.assert_not_called()


@pytest.mark.asyncio
async def test_fetch_youtube_playlist_falls_back_from_lavalink_to_ytmusic():
    importer = PlaylistImporter()
    ytmusic_result = {
        "name": "Fallback Playlist",
        "description": "",
        "tracks": [
            {
                "track_title": "Song 1",
                "track_author": "Artist 1",
                "track_url": "https://music.youtube.com/watch?v=abc123",
                "track_identifier": "abc123",
                "source": "youtube",
                "duration_ms": 200000,
                "artwork_url": None,
                "position": 0,
            }
        ],
    }

    with (
        patch.object(
            importer, "_try_fetch_youtube_lavalink", new=AsyncMock(return_value=None)
        ) as mock_ll,
        patch.object(
            importer, "_try_fetch_youtube_ytmusic", new=AsyncMock(return_value=ytmusic_result)
        ) as mock_ytm,
    ):
        result = await importer._fetch_youtube_playlist("PL_fallback", prefer_music=False)

    assert result == ytmusic_result
    mock_ll.assert_awaited_once_with("PL_fallback", prefer_music=False)
    mock_ytm.assert_awaited_once_with("PL_fallback")


@pytest.mark.asyncio
async def test_fetch_youtube_playlist_prefers_ytmusic_and_falls_back_to_lavalink():
    importer = PlaylistImporter()
    lavalink_result = {
        "name": "YT Music Fallback",
        "description": "",
        "tracks": [
            {
                "track_title": "Track A",
                "track_author": "Artist A",
                "track_url": "https://music.youtube.com/watch?v=vidA",
                "track_identifier": "vidA",
                "source": "youtube",
                "duration_ms": 150000,
                "artwork_url": None,
                "position": 0,
            }
        ],
    }

    with (
        patch.object(
            importer, "_try_fetch_youtube_ytmusic", new=AsyncMock(return_value=None)
        ) as mock_ytm,
        patch.object(
            importer, "_try_fetch_youtube_lavalink", new=AsyncMock(return_value=lavalink_result)
        ) as mock_ll,
    ):
        result = await importer._fetch_youtube_playlist("PL_music", prefer_music=True)

    assert result == lavalink_result
    mock_ytm.assert_awaited_once_with("PL_music")
    mock_ll.assert_awaited_once_with("PL_music", prefer_music=True)


@pytest.mark.asyncio
async def test_fetch_youtube_playlist_raises_when_both_sources_empty():
    importer = PlaylistImporter()

    with (
        patch.object(
            importer, "_try_fetch_youtube_lavalink", new=AsyncMock(return_value={"name": "Empty", "description": "", "tracks": []})
        ),
        patch.object(
            importer, "_try_fetch_youtube_ytmusic", new=AsyncMock(return_value=None)
        ),
    ):
        with pytest.raises(ValueError):
            await importer._fetch_youtube_playlist("PL_empty", prefer_music=False)


def test_fetch_youtube_ytmusic_handles_none_artists_thumbnails_and_limit_none():
    importer = PlaylistImporter()
    mock_ytm = MagicMock()
    mock_ytm.get_playlist.return_value = {
        "title": "Mixed Playlist",
        "tracks": [
            {
                "videoId": "vid1",
                "title": "Track With Nones",
                "artists": None,
                "thumbnails": None,
                "duration_seconds": 210,
            },
            {
                "videoId": None,
                "title": "Unavailable Track",
                "artists": [{"name": "Ghost"}],
                "thumbnails": [],
                "duration_seconds": 100,
            },
            {
                "videoId": "vid2",
                "title": "Track Two",
                "artists": [{"name": "Artist One"}, {"name": None}],
                "thumbnails": [{"url": "https://img.example/2.jpg"}],
                "duration_seconds": 185,
            },
        ],
    }
    importer.ytmusic = mock_ytm

    result = importer._fetch_youtube("PL_mixed")

    mock_ytm.get_playlist.assert_called_once_with("PL_mixed", limit=MAX_IMPORT_TRACKS)
    assert result["name"] == "Mixed Playlist"
    assert len(result["tracks"]) == 2
    assert result["tracks"][0]["track_identifier"] == "vid1"
    assert result["tracks"][0]["artwork_url"] == "https://i.ytimg.com/vi/vid1/hqdefault.jpg"
    assert result["tracks"][0]["duration_ms"] == 210000
    assert result["tracks"][1]["track_identifier"] == "vid2"
    assert result["tracks"][1]["track_author"] == "Artist One"
    assert result["tracks"][1]["artwork_url"] == "https://img.example/2.jpg"


@pytest.mark.asyncio
async def test_try_fetch_youtube_lavalink_loads_canonical_url_and_all_tracks():
    importer = PlaylistImporter()
    fake_payload = {
        "loadType": "playlist",
        "data": {
            "info": {"name": "24-Track YouTube Playlist"},
            "tracks": [
                {
                    "info": {
                        "identifier": f"yt_id_{i}",
                        "title": f"Video {i}",
                        "author": "Channel",
                        "length": 120000 + i,
                        "artworkUrl": f"https://i.ytimg.com/vi/yt_id_{i}/hqdefault.jpg",
                        "sourceName": "youtube",
                    }
                }
                for i in range(1, 25)
            ],
        },
    }

    fake_response = MagicMock()
    fake_response.status_code = 200
    fake_response.json.return_value = fake_payload

    fake_client = MagicMock()
    fake_client.get = AsyncMock(return_value=fake_response)
    fake_client.__aenter__ = AsyncMock(return_value=fake_client)
    fake_client.__aexit__ = AsyncMock(return_value=None)

    fake_settings = SimpleNamespace(
        lavalink_host="lavalink",
        lavalink_port=2333,
        lavalink_password="secret_pw",
    )

    with (
        patch("app.services.importer.get_settings", return_value=fake_settings),
        patch("app.services.importer.httpx.AsyncClient", return_value=fake_client),
    ):
        result = await importer._try_fetch_youtube_lavalink(
            "PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe", prefer_music=False
        )

    assert result is not None
    assert result["name"] == "24-Track YouTube Playlist"
    assert len(result["tracks"]) == 24
    assert result["tracks"][0]["track_identifier"] == "yt_id_1"
    assert result["tracks"][0]["track_url"] == "https://www.youtube.com/watch?v=yt_id_1"
    expected_canonical = quote(
        "https://www.youtube.com/playlist?list=PLOnVRe_34A144aOr0hr-7k_dV2HV3VYHe",
        safe="",
    )
    called_url, called_kwargs = fake_client.get.call_args.args[0], fake_client.get.call_args.kwargs
    assert called_url == f"http://lavalink:2333/v4/loadtracks?identifier={expected_canonical}"
    assert called_kwargs["headers"] == {"Authorization": "secret_pw"}


@pytest.mark.asyncio
async def test_fetch_spotify_paginates_web_api_and_supports_item_and_track_keys():
    importer = PlaylistImporter()
    mock_sp = MagicMock()
    mock_sp.playlist.return_value = {
        "name": "Big Spotify Playlist",
        "description": "500+ songs",
        "images": [{"url": "https://img.example/cover.jpg"}],
    }

    page1_items = [
        {
            "is_local": False,
            "item": {
                "id": f"sp_{i}",
                "name": f"Song {i}",
                "artists": [{"name": "Artist A"}],
                "duration_ms": 180000,
                "album": {"images": [{"url": f"https://img.example/{i}.jpg"}]},
            },
        }
        for i in range(100)
    ]
    page2_items = [
        {"is_local": True, "item": {"id": "local_1", "name": "Local File"}},
        {"is_local": False, "item": None, "track": None},
    ] + [
        {
            "is_local": False,
            "track": {
                "id": f"sp_{i}",
                "name": f"Song {i}",
                "artists": [{"name": "Artist B"}],
                "duration_ms": 200000,
                "album": {},
            },
        }
        for i in range(100, 150)
    ]

    mock_sp.playlist_items.side_effect = [
        {"items": page1_items, "next": "https://api.spotify.com/page2"},
        {"items": page2_items, "next": None},
    ]
    importer.sp = mock_sp

    async def fake_yt(title, author, cover_art, duration_ms, spotify_id, idx):
        return {
            "track_title": title,
            "track_author": author,
            "track_url": f"https://music.youtube.com/watch?v={spotify_id}",
            "track_identifier": spotify_id,
            "source": "youtube",
            "duration_ms": duration_ms,
            "artwork_url": cover_art,
            "position": idx,
        }

    with (
        patch.object(importer, "_fetch_youtube_equivalent", side_effect=fake_yt),
        patch.object(importer, "_fetch_spotify_embed", new=AsyncMock()) as mock_embed,
    ):
        result = await importer._fetch_spotify("0wY7MCfeJkoUk1jqms9Jss")

    assert result["name"] == "Big Spotify Playlist"
    assert result["description"] == "500+ songs"
    assert len(result["tracks"]) == 150
    assert result["tracks"][0]["artwork_url"] == "https://img.example/0.jpg"
    assert result["tracks"][100]["artwork_url"] == "https://img.example/cover.jpg"
    assert mock_sp.playlist_items.call_count == 2
    assert mock_sp.playlist_items.call_args_list[0].kwargs == {"limit": 100, "offset": 0}
    assert mock_sp.playlist_items.call_args_list[1].kwargs == {"limit": 100, "offset": 100}
    mock_embed.assert_not_called()


@pytest.mark.asyncio
async def test_fetch_spotify_falls_back_to_embed_when_api_fails():
    importer = PlaylistImporter()
    mock_sp = MagicMock()
    mock_sp.playlist.side_effect = RuntimeError("Spotify API down")
    importer.sp = mock_sp

    embed_result = {
        "name": "Embed Fallback",
        "description": "",
        "tracks": [{"track_title": "T1", "track_url": "https://music.youtube.com/watch?v=1", "position": 0}],
    }
    with patch.object(importer, "_fetch_spotify_embed", new=AsyncMock(return_value=embed_result)) as mock_embed:
        result = await importer._fetch_spotify("0wY7MCfeJkoUk1jqms9Jss")

    assert result == embed_result
    mock_embed.assert_awaited_once_with("0wY7MCfeJkoUk1jqms9Jss")
