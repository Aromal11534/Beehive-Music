import re
import os
import json
import asyncio
import logging
from urllib.parse import parse_qs, quote, urlparse

import httpx
import spotipy
from spotipy.oauth2 import SpotifyClientCredentials
from ytmusicapi import YTMusic

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_PLAYLIST_ID_RE = re.compile(r"^[a-zA-Z0-9_-]+$")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}
_SPOTIFY_HOSTS = {"open.spotify.com", "spotify.com"}
MAX_IMPORT_TRACKS = 200
SPOTIFY_LOOKUP_CONCURRENCY = 5


class PlaylistImporter:
    def __init__(self):
        self.ytmusic = YTMusic()

        client_id = os.environ.get("SPOTIFY_CLIENT_ID")
        client_secret = os.environ.get("SPOTIFY_CLIENT_SECRET")
        if client_id and client_secret:
            self.sp = spotipy.Spotify(auth_manager=SpotifyClientCredentials(client_id=client_id, client_secret=client_secret))
        else:
            self.sp = None

    def parse_url(self, url: str):
        cleaned = (url or "").strip()
        if not cleaned:
            return None, None
        parsed = urlparse(cleaned if "://" in cleaned else f"https://{cleaned}")
        host = (parsed.hostname or "").lower()

        if host in _SPOTIFY_HOSTS and "playlist" in parsed.path:
            return "spotify", self._extract_spotify_id(parsed.path)
        if host in _YOUTUBE_HOSTS:
            pid = self._extract_youtube_id(parsed.query)
            if pid:
                platform = "youtube_music" if host == "music.youtube.com" else "youtube"
                return platform, pid
        return None, None

    def _extract_spotify_id(self, path_or_url: str):
        match = re.search(r"playlist/([a-zA-Z0-9]+)", path_or_url)
        return match.group(1) if match else None

    def _extract_youtube_id(self, query_or_url: str):
        if "=" in query_or_url and not query_or_url.startswith("http"):
            values = parse_qs(query_or_url).get("list")
            if values:
                candidate = values[0].strip()
                return candidate if _PLAYLIST_ID_RE.fullmatch(candidate) else None
        match = re.search(r"list=([a-zA-Z0-9_-]+)", query_or_url)
        return match.group(1) if match else None

    async def fetch_playlist(self, url: str):
        platform, pid = self.parse_url(url)
        if not platform or not pid:
            raise ValueError("Unsupported or invalid playlist URL")

        if platform == "spotify":
            return await self._fetch_spotify(pid)
        if platform in {"youtube", "youtube_music"}:
            return await self._fetch_youtube_playlist(pid, prefer_music=(platform == "youtube_music"))
        raise ValueError("Unsupported or invalid playlist URL")

    async def _fetch_youtube_equivalent(self, title: str, author: str, fallback_cover: str, original_duration: int, spotify_id: str, position: int):
        if title:
            query = f"{title} {author}"
            try:
                results = await asyncio.to_thread(self.ytmusic.search, query, filter="songs", limit=1)
                if results and results[0].get('videoId'):
                    res = results[0]
                    artists = ", ".join([a['name'] for a in (res.get('artists') or []) if isinstance(a, dict) and a.get('name')])
                    thumbnails = res.get('thumbnails') or []
                    artwork_url = thumbnails[-1].get('url') if thumbnails and isinstance(thumbnails[-1], dict) else fallback_cover

                    return {
                        "track_title": res.get('title', title),
                        "track_author": artists or author,
                        "track_url": f"https://music.youtube.com/watch?v={res['videoId']}",
                        "track_identifier": res['videoId'],
                        "source": "youtube",
                        "duration_ms": res.get('duration_seconds', 0) * 1000 or original_duration,
                        "artwork_url": artwork_url,
                        "position": position
                    }
            except Exception:
                pass

        # Fallback to Spotify if no YT equivalent found
        return {
            "track_title": title or 'Unknown Track',
            "track_author": author,
            "track_url": f"https://open.spotify.com/track/{spotify_id}" if spotify_id else '',
            "track_identifier": spotify_id,
            "source": "spotify",
            "duration_ms": original_duration,
            "artwork_url": fallback_cover,
            "position": position
        }

    async def _fetch_spotify(self, pid: str):
        # We use the unauthenticated Spotify Embed player to bypass API restrictions
        embed_url = f"https://open.spotify.com/embed/playlist/{pid}"

        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(embed_url)
            if resp.status_code != 200:
                raise ValueError(f"Failed to fetch Spotify playlist: HTTP {resp.status_code}")

            # Extract JSON payload
            match = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.+?)</script>', resp.text)
            if not match:
                raise ValueError("Could not extract playlist data from Spotify embed.")

            data = json.loads(match.group(1))
            try:
                entity = data['props']['pageProps']['state']['data']['entity']
            except KeyError:
                raise ValueError("Unexpected Spotify data structure.")

            playlist_name = entity.get('name') or 'Unknown Spotify Playlist'
            cover_art = None
            if entity.get('coverArt') and entity['coverArt'].get('sources'):
                cover_art = entity['coverArt']['sources'][0]['url']

            tracks_raw = (entity.get('trackList') or [])[:MAX_IMPORT_TRACKS]
            semaphore = asyncio.Semaphore(SPOTIFY_LOOKUP_CONCURRENCY)

            async def resolve_track(track_item: dict, idx: int):
                title = track_item.get('title', '')
                author = track_item.get('subtitle', '')
                original_duration = track_item.get('duration', 0)
                spotify_id = track_item.get('uri', '').split(':')[-1] if track_item.get('uri') else ''
                async with semaphore:
                    return await self._fetch_youtube_equivalent(
                        title, author, cover_art, original_duration, spotify_id, idx
                    )

            tasks = [
                resolve_track(track, i)
                for i, track in enumerate(tracks_raw)
                if isinstance(track, dict) and track.get('title')
            ]

            tracks = await asyncio.gather(*tasks)
            if not tracks:
                raise ValueError("Spotify playlist is empty or private.")

            return {
                "name": playlist_name,
                "description": entity.get('description') or '',
                "tracks": tracks
            }

    async def _fetch_youtube_playlist(self, pid: str, *, prefer_music: bool = False):
        if prefer_music:
            ytm_result = await self._try_fetch_youtube_ytmusic(pid)
            if ytm_result and ytm_result["tracks"]:
                return ytm_result
            lavalink_result = await self._try_fetch_youtube_lavalink(pid, prefer_music=True)
            if lavalink_result and lavalink_result["tracks"]:
                return lavalink_result
        else:
            # Standard YouTube playlists (including non-music videos) are resolved most
            # completely by Lavalink's YouTube plugin, with ytmusicapi as fallback.
            lavalink_result = await self._try_fetch_youtube_lavalink(pid, prefer_music=False)
            if lavalink_result and lavalink_result["tracks"]:
                return lavalink_result
            ytm_result = await self._try_fetch_youtube_ytmusic(pid)
            if ytm_result and ytm_result["tracks"]:
                return ytm_result

        raise ValueError("Failed to import YouTube playlist: playlist is empty, private, or unavailable.")

    async def _try_fetch_youtube_lavalink(self, pid: str, *, prefer_music: bool) -> dict | None:
        settings = get_settings()
        host = settings.lavalink_host
        port = settings.lavalink_port
        password = settings.lavalink_password
        canonical_url = (
            f"https://music.youtube.com/playlist?list={pid}"
            if prefer_music
            else f"https://www.youtube.com/playlist?list={pid}"
        )
        endpoint = f"http://{host}:{port}/v4/loadtracks?identifier={quote(canonical_url, safe='')}"

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(endpoint, headers={"Authorization": password})
            if resp.status_code != 200:
                logger.warning("Lavalink playlist load failed status=%s pid=%s", resp.status_code, pid)
                return None
            payload = resp.json()
        except Exception as exc:
            logger.warning("Lavalink playlist load error pid=%s error=%s", pid, type(exc).__name__)
            return None

        if payload.get("loadType") != "playlist":
            return None

        data = payload.get("data") or {}
        playlist_info = data.get("info") or {}
        tracks = []
        watch_host = "music.youtube.com" if prefer_music else "www.youtube.com"

        for i, item in enumerate((data.get("tracks") or [])[:MAX_IMPORT_TRACKS]):
            info = item.get("info") or {}
            video_id = info.get("identifier")
            uri = info.get("uri") or (f"https://{watch_host}/watch?v={video_id}" if video_id else None)
            if not uri:
                continue
            artwork = info.get("artworkUrl") or (
                f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg" if video_id else None
            )
            tracks.append({
                "track_title": info.get("title") or "Unknown Track",
                "track_author": info.get("author") or "Unknown Artist",
                "track_url": uri,
                "track_identifier": video_id,
                "source": info.get("sourceName") or "youtube",
                "duration_ms": int(info.get("length") or 0),
                "artwork_url": artwork,
                "position": i,
            })

        return {
            "name": playlist_info.get("name") or "Imported YouTube Playlist",
            "description": "",
            "tracks": tracks,
        }

    async def _try_fetch_youtube_ytmusic(self, pid: str) -> dict | None:
        try:
            return await asyncio.to_thread(self._fetch_youtube, pid)
        except ValueError as exc:
            logger.warning("YTMusic playlist load error pid=%s error=%s", pid, exc)
            return None

    def _fetch_youtube(self, pid: str):
        try:
            playlist = self.ytmusic.get_playlist(pid, limit=MAX_IMPORT_TRACKS)
        except Exception as e:
            logger.warning("YTMusic playlist fetch failed pid=%s error=%s", pid, type(e).__name__)
            raise ValueError("Failed to fetch YouTube playlist.")

        tracks = []
        for i, track in enumerate((playlist.get('tracks') or [])[:MAX_IMPORT_TRACKS]):
            if not isinstance(track, dict):
                continue
            video_id = track.get('videoId')
            if not video_id:
                continue

            artists = ", ".join([
                a['name'] for a in (track.get('artists') or [])
                if isinstance(a, dict) and a.get('name')
            ])
            thumbnails = track.get('thumbnails') or []
            art_url = thumbnails[-1].get('url') if thumbnails and isinstance(thumbnails[-1], dict) else (
                f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
            )
            duration_sec = track.get('duration_seconds') or 0

            tracks.append({
                "track_title": track.get('title') or 'Unknown Track',
                "track_author": artists,
                "track_url": f"https://music.youtube.com/watch?v={video_id}",
                "track_identifier": video_id,
                "source": "youtube",
                "duration_ms": int(duration_sec) * 1000 if duration_sec else 0,
                "artwork_url": art_url,
                "position": i
            })

        return {
            "name": playlist.get('title') or 'Imported YouTube Playlist',
            "description": playlist.get('description') or '',
            "tracks": tracks
        }


importer = PlaylistImporter()
