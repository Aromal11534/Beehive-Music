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
_VIDEO_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}
_SPOTIFY_HOSTS = {"open.spotify.com", "spotify.com"}
MAX_IMPORT_TRACKS = 1000
SPOTIFY_LOOKUP_CONCURRENCY = 15
QUERY_LOOKUP_CONCURRENCY = 8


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

    def parse_track_url(self, url: str):
        cleaned = (url or "").strip()
        if not cleaned:
            return None, None
        parsed = urlparse(cleaned if "://" in cleaned else f"https://{cleaned}")
        host = (parsed.hostname or "").lower()

        if host in _SPOTIFY_HOSTS and "/track/" in parsed.path:
            match = re.search(r"track/([a-zA-Z0-9]+)", parsed.path)
            return ("spotify_track", match.group(1)) if match else (None, None)

        if host == "youtu.be":
            candidate = parsed.path.lstrip("/").split("/")[0].strip()
            return ("youtube_track", candidate) if _VIDEO_ID_RE.fullmatch(candidate) else (None, None)

        if host in _YOUTUBE_HOSTS:
            values = parse_qs(parsed.query).get("v")
            if values:
                candidate = values[0].strip()
                if _VIDEO_ID_RE.fullmatch(candidate):
                    platform = "youtube_music_track" if host == "music.youtube.com" else "youtube_track"
                    return platform, candidate
            if "/shorts/" in parsed.path:
                candidate = parsed.path.split("/shorts/", 1)[1].split("/")[0].strip()
                if _VIDEO_ID_RE.fullmatch(candidate):
                    return "youtube_track", candidate
        return None, None

    async def fetch_playlist(self, url: str):
        platform, pid = self.parse_url(url)
        if not platform or not pid:
            raise ValueError("Unsupported or invalid playlist URL")

        if platform == "spotify":
            return await self._fetch_spotify(pid)
        if platform in {"youtube", "youtube_music"}:
            return await self._fetch_youtube_playlist(pid, prefer_music=(platform == "youtube_music"))
        raise ValueError("Unsupported or invalid playlist URL")

    async def fetch_playlist_or_track(self, url: str):
        playlist_platform, pid = self.parse_url(url)
        if playlist_platform and pid:
            return await self.fetch_playlist(url)

        track_platform, tid = self.parse_track_url(url)
        if not track_platform or not tid:
            raise ValueError("Unsupported or invalid track or playlist URL")

        if track_platform == "spotify_track":
            return await self._fetch_spotify_track(tid)
        return await self._fetch_youtube_track(tid, prefer_music=(track_platform == "youtube_music_track"))

    async def _fetch_spotify_track(self, track_id: str):
        embed_url = f"https://open.spotify.com/embed/track/{track_id}"
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(embed_url)
            if resp.status_code != 200:
                raise ValueError(f"Failed to fetch Spotify track: HTTP {resp.status_code}")

            match = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.+?)</script>', resp.text)
            if not match:
                raise ValueError("Could not extract track data from Spotify embed.")

            data = json.loads(match.group(1))
            try:
                entity = data['props']['pageProps']['state']['data']['entity']
            except KeyError:
                raise ValueError("Unexpected Spotify track data structure.")

            title = entity.get('name') or entity.get('title') or ''
            artists_raw = entity.get('artists') or []
            if isinstance(artists_raw, list) and artists_raw:
                author = ", ".join(
                    a.get('name', '') for a in artists_raw if isinstance(a, dict) and a.get('name')
                )
            else:
                author = entity.get('subtitle') or ''
            cover_art = None
            visual = entity.get('visualIdentity') or {}
            images = visual.get('image') or []
            if images and isinstance(images[0], dict):
                cover_art = images[0].get('url')
            if not cover_art and entity.get('coverArt') and entity['coverArt'].get('sources'):
                cover_art = entity['coverArt']['sources'][0]['url']
            duration_ms = int(entity.get('duration') or 0)

            track = await self._fetch_youtube_equivalent(
                title, author, cover_art, duration_ms, track_id, 0
            )
            return {
                "name": track["track_title"],
                "description": "",
                "tracks": [track],
            }

    async def _fetch_youtube_track(self, video_id: str, *, prefer_music: bool = False):
        settings = get_settings()
        canonical_url = (
            f"https://music.youtube.com/watch?v={video_id}"
            if prefer_music
            else f"https://www.youtube.com/watch?v={video_id}"
        )
        endpoint = f"http://{settings.lavalink_host}:{settings.lavalink_port}/v4/loadtracks?identifier={quote(canonical_url, safe='')}"

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(endpoint, headers={"Authorization": settings.lavalink_password})
            if resp.status_code == 200:
                payload = resp.json()
                if payload.get("loadType") == "track" and isinstance(payload.get("data"), dict):
                    info = payload["data"].get("info") or {}
                    vid = info.get("identifier") or video_id
                    uri = info.get("uri") or canonical_url
                    artwork = info.get("artworkUrl") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                    return {
                        "name": info.get("title") or "Unknown Track",
                        "description": "",
                        "tracks": [{
                            "track_title": info.get("title") or "Unknown Track",
                            "track_author": info.get("author") or "Unknown Artist",
                            "track_url": uri,
                            "track_identifier": vid,
                            "source": info.get("sourceName") or "youtube",
                            "duration_ms": int(info.get("length") or 0),
                            "artwork_url": artwork,
                            "position": 0,
                        }],
                    }
        except Exception as exc:
            logger.warning("Lavalink track load error vid=%s error=%s", video_id, type(exc).__name__)

        # Fallback to ytmusicapi
        try:
            song = await asyncio.to_thread(self.ytmusic.get_song, video_id)
            details = (song or {}).get("videoDetails") or {}
            title = details.get("title")
            if title:
                thumbs = (details.get("thumbnail") or {}).get("thumbnails") or []
                artwork = thumbs[-1].get("url") if thumbs and isinstance(thumbs[-1], dict) else f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
                length_sec = int(details.get("lengthSeconds") or 0)
                return {
                    "name": title,
                    "description": "",
                    "tracks": [{
                        "track_title": title,
                        "track_author": details.get("author") or "Unknown Artist",
                        "track_url": canonical_url,
                        "track_identifier": video_id,
                        "source": "youtube",
                        "duration_ms": length_sec * 1000,
                        "artwork_url": artwork,
                        "position": 0,
                    }],
                }
        except Exception as exc:
            logger.warning("YTMusic track load error vid=%s error=%s", video_id, type(exc).__name__)

        raise ValueError("Failed to import YouTube track: video is unavailable or private.")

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

    async def resolve_search_query(self, query: str, position: int) -> dict | None:
        """Resolve a free-text track query (e.g., from OCR) to a YouTube Music track."""
        cleaned = (query or "").strip()
        if not cleaned:
            return None

        for search_filter in ("songs", "videos"):
            try:
                results = await asyncio.to_thread(
                    self.ytmusic.search, cleaned, filter=search_filter, limit=1
                )
            except Exception as exc:
                logger.warning("YTMusic OCR search error filter=%s error=%s", search_filter, type(exc).__name__)
                continue

            if not results or not isinstance(results[0], dict):
                continue
            res = results[0]
            video_id = res.get("videoId")
            if not video_id:
                continue

            artists = ", ".join(
                a["name"] for a in (res.get("artists") or []) if isinstance(a, dict) and a.get("name")
            )
            thumbnails = res.get("thumbnails") or []
            artwork_url = (
                thumbnails[-1].get("url")
                if thumbnails and isinstance(thumbnails[-1], dict)
                else f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
            )
            duration_sec = res.get("duration_seconds") or 0
            return {
                "track_title": res.get("title") or cleaned,
                "track_author": artists or "Unknown Artist",
                "track_url": f"https://music.youtube.com/watch?v={video_id}",
                "track_identifier": video_id,
                "source": "youtube",
                "duration_ms": int(duration_sec) * 1000 if duration_sec else 0,
                "artwork_url": artwork_url,
                "position": position,
            }

        return None

    async def resolve_queries(self, queries: list[str], *, name: str = "Screenshot Import") -> dict:
        """Resolve multiple OCR-extracted song queries concurrently into deduplicated tracks."""
        semaphore = asyncio.Semaphore(QUERY_LOOKUP_CONCURRENCY)

        async def _lookup(query: str, idx: int):
            async with semaphore:
                track = await self.resolve_search_query(query, idx)
                return query, track

        pairs = await asyncio.gather(*(_lookup(q, i) for i, q in enumerate(queries)))
        tracks: list[dict] = []
        unmatched: list[str] = []
        seen_urls: set[str] = set()

        for query, track in pairs:
            if not track:
                unmatched.append(query)
                continue
            url = track.get("track_url") or ""
            if url in seen_urls:
                continue
            seen_urls.add(url)
            track["position"] = len(tracks)
            tracks.append(track)

        return {
            "name": name,
            "description": "Imported from screenshot",
            "tracks": tracks,
            "detected_queries": queries,
            "unmatched_queries": unmatched,
        }

    async def _fetch_spotify(self, pid: str):
        if self.sp is not None:
            try:
                api_result = await self._fetch_spotify_api(pid)
                if api_result and api_result["tracks"]:
                    return api_result
            except Exception as exc:
                logger.warning(
                    "Spotify Web API playlist fetch failed pid=%s error=%s; falling back to embed",
                    pid,
                    type(exc).__name__,
                )

        return await self._fetch_spotify_embed(pid)

    def _fetch_spotify_api_pages(self, pid: str):
        meta = self.sp.playlist(pid, fields="name,description,images") or {}
        playlist_name = meta.get("name") or "Unknown Spotify Playlist"
        description = meta.get("description") or ""
        images = meta.get("images") or []
        playlist_cover = (
            images[0].get("url")
            if images and isinstance(images[0], dict)
            else None
        )

        raw_entries: list[dict] = []
        offset = 0
        page_size = 100
        while len(raw_entries) < MAX_IMPORT_TRACKS:
            page = self.sp.playlist_items(pid, limit=page_size, offset=offset) or {}
            items = page.get("items") or []
            if not items:
                break

            for entry in items:
                if len(raw_entries) >= MAX_IMPORT_TRACKS:
                    break
                if not isinstance(entry, dict) or entry.get("is_local"):
                    continue
                # Spotify's newer API schema returns entries under "item"; older responses use "track".
                track_obj = entry.get("item") or entry.get("track")
                if not isinstance(track_obj, dict) or track_obj.get("is_local"):
                    continue
                title = (track_obj.get("name") or "").strip()
                if not title:
                    continue
                artists_raw = track_obj.get("artists") or []
                author = ", ".join(
                    a.get("name", "")
                    for a in artists_raw
                    if isinstance(a, dict) and a.get("name")
                )
                album = track_obj.get("album") or {}
                album_images = album.get("images") or []
                cover_art = (
                    album_images[0].get("url")
                    if album_images and isinstance(album_images[0], dict)
                    else playlist_cover
                )
                raw_entries.append({
                    "title": title,
                    "author": author,
                    "cover_art": cover_art,
                    "duration_ms": int(track_obj.get("duration_ms") or 0),
                    "spotify_id": track_obj.get("id") or "",
                })

            if not page.get("next"):
                break
            offset += len(items)

        return playlist_name, description, raw_entries

    async def _fetch_spotify_api(self, pid: str):
        playlist_name, description, raw_entries = await asyncio.to_thread(
            self._fetch_spotify_api_pages, pid
        )
        if not raw_entries:
            raise ValueError("Spotify playlist is empty or private.")

        semaphore = asyncio.Semaphore(SPOTIFY_LOOKUP_CONCURRENCY)

        async def resolve_entry(entry: dict, idx: int):
            async with semaphore:
                return await self._fetch_youtube_equivalent(
                    entry["title"],
                    entry["author"],
                    entry["cover_art"],
                    entry["duration_ms"],
                    entry["spotify_id"],
                    idx,
                )

        tracks = await asyncio.gather(*(
            resolve_entry(entry, i) for i, entry in enumerate(raw_entries)
        ))
        return {
            "name": playlist_name,
            "description": description,
            "tracks": tracks,
        }

    async def _fetch_spotify_embed(self, pid: str):
        # Fallback when Spotify Web API credentials are unavailable or fail (Spotify caps embed at 100 tracks)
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
