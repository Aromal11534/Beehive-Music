#!/usr/bin/env python3
"""Lightweight telemetry + authenticated audio cache relay agent for Beehive nodes."""

import hmac
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

NODE_ID = os.environ.get("NODE_ID", "unknown")
NODE_LABEL = os.environ.get("NODE_LABEL", NODE_ID)
NODE_REGION = os.environ.get("NODE_REGION", "unknown")
NODE_COUNTRY = os.environ.get("NODE_COUNTRY", "XX")
NODE_LOCATION = os.environ.get("NODE_LOCATION", "Unknown")
NODE_DATA_CENTER = os.environ.get("NODE_DATA_CENTER", "Unknown")
NODE_AGENT_TOKEN = os.environ.get("NODE_AGENT_TOKEN", "")
HOST = os.environ.get("AGENT_HOST", "0.0.0.0")
PORT = int(os.environ.get("AGENT_PORT", "9100"))
DISK_PATH = os.environ.get("DISK_PATH", "/")

CACHE_ENABLED = os.environ.get("CACHE_ENABLED", "false").lower() in ("1", "true", "yes")
CACHE_DIR = Path(os.environ.get("CACHE_DIR", "/cache/audio"))
CACHE_MAX_BYTES = int(os.environ.get("CACHE_MAX_BYTES", str(3 * 1024 * 1024 * 1024)))
CACHE_MAX_FILES = int(os.environ.get("CACHE_MAX_FILES", "250"))
MAX_FILE_BYTES = int(os.environ.get("MAX_FILE_BYTES", str(60 * 1024 * 1024)))

ENABLE_FETCH = os.environ.get("ENABLE_FETCH", "false").lower() in ("1", "true", "yes")
FETCH_TMP_DIR = os.environ.get("FETCH_TMP_DIR", "/dev/shm")
FETCH_TIMEOUT_S = int(os.environ.get("FETCH_TIMEOUT_S", "55"))
YTDLP_BIN = os.environ.get("YTDLP_BIN", "yt-dlp")

KEY_RE = re.compile(r"^[a-f0-9]{16,64}$")
YT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
ALLOWED_EXTS = ("webm", "m4a", "opus", "ogg", "mp3", "flac")
EXT_CONTENT_TYPE = {
    "webm": "audio/webm",
    "m4a": "audio/mp4",
    "opus": "audio/opus",
    "ogg": "audio/ogg",
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
}

_cpu_lock = threading.Lock()
_cpu_percent = 0.0
_cache_lock = threading.Lock()
_fetch_sem = threading.Semaphore(2)


def _read_proc_stat() -> tuple[int, int]:
    try:
        with open("/proc/stat", "r", encoding="utf-8") as fh:
            first = fh.readline().split()
        values = [int(v) for v in first[1:]]
        idle = values[3] + (values[4] if len(values) > 4 else 0)
        return sum(values), idle
    except OSError:
        return 0, 0


def _cpu_sampler() -> None:
    global _cpu_percent
    prev_total, prev_idle = _read_proc_stat()
    while True:
        time.sleep(2.0)
        total, idle = _read_proc_stat()
        dt = total - prev_total
        di = idle - prev_idle
        prev_total, prev_idle = total, idle
        if dt > 0:
            pct = max(0.0, min(100.0, (1.0 - (di / dt)) * 100.0))
            with _cpu_lock:
                _cpu_percent = round(pct, 1)


def _read_meminfo() -> tuple[int, int]:
    total_kb = 0
    avail_kb = 0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    total_kb = int(line.split()[1])
                elif line.startswith("MemAvailable:"):
                    avail_kb = int(line.split()[1])
    except OSError:
        pass
    return total_kb // 1024, avail_kb // 1024


def _read_uptime() -> int:
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as fh:
            return int(float(fh.readline().split()[0]))
    except (OSError, ValueError):
        return 0


def _collect_metrics() -> dict:
    load_1m = 0.0
    try:
        load_1m = round(os.getloadavg()[0], 2)
    except OSError:
        pass

    ram_total_mb, ram_avail_mb = _read_meminfo()
    disk = shutil.disk_usage(DISK_PATH)
    with _cpu_lock:
        cpu_pct = _cpu_percent

    cache_files = 0
    cache_bytes = 0
    if CACHE_ENABLED and CACHE_DIR.is_dir():
        try:
            for p in CACHE_DIR.iterdir():
                if p.is_file() and not p.name.startswith("."):
                    st = p.stat()
                    cache_files += 1
                    cache_bytes += st.st_size
        except OSError:
            pass

    return {
        "node_id": NODE_ID,
        "label": NODE_LABEL,
        "region": NODE_REGION,
        "country": NODE_COUNTRY,
        "location": NODE_LOCATION,
        "data_center": NODE_DATA_CENTER,
        "architecture": os.uname().machine,
        "cpu_cores": os.cpu_count() or 1,
        "cpu_percent": cpu_pct,
        "load_1m": load_1m,
        "ram_total_mb": ram_total_mb,
        "ram_avail_mb": ram_avail_mb,
        "disk_total_gb": round(disk.total / (1024 ** 3), 1),
        "disk_avail_gb": round(disk.free / (1024 ** 3), 1),
        "uptime_s": _read_uptime(),
        "cache_enabled": CACHE_ENABLED,
        "fetch_enabled": ENABLE_FETCH,
        "cache_files": cache_files,
        "cache_bytes": cache_bytes,
        "timestamp": int(time.time()),
    }


def _find_cached(key: str) -> Path | None:
    if not CACHE_ENABLED or not CACHE_DIR.is_dir():
        return None
    for ext in ALLOWED_EXTS:
        candidate = CACHE_DIR / f"{key}.{ext}"
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    return None


def _prune_cache_locked() -> None:
    if not CACHE_DIR.is_dir():
        return
    entries: list[tuple[float, int, Path]] = []
    total_bytes = 0
    for p in CACHE_DIR.iterdir():
        if not p.is_file() or p.name.startswith("."):
            continue
        try:
            st = p.stat()
            entries.append((st.st_mtime, st.st_size, p))
            total_bytes += st.st_size
        except OSError:
            continue
    entries.sort(key=lambda item: item[0])
    while entries and (len(entries) > CACHE_MAX_FILES or total_bytes > CACHE_MAX_BYTES):
        _, size, victim = entries.pop(0)
        try:
            victim.unlink(missing_ok=True)
            total_bytes -= size
        except OSError:
            continue


class MetricsHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _authorized(self) -> bool:
        if not NODE_AGENT_TOKEN:
            return False
        provided = self.headers.get("X-Node-Token", "")
        return hmac.compare_digest(provided, NODE_AGENT_TOKEN)

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _parse_cache_key(self, path: str) -> str | None:
        if not path.startswith("/cache/"):
            return None
        key = path[len("/cache/"):].strip("/")
        return key if KEY_RE.match(key) else None

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._send_json(200, {"ok": True, "node_id": NODE_ID, "cache": CACHE_ENABLED, "fetch": ENABLE_FETCH})
            return
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        if parsed.path == "/metrics":
            self._send_json(200, _collect_metrics())
            return

        key = self._parse_cache_key(parsed.path)
        if key is not None:
            if not CACHE_ENABLED:
                self._send_json(404, {"exists": False, "error": "cache_disabled"})
                return
            with _cache_lock:
                found = _find_cached(key)
                if not found:
                    self._send_json(200, {"exists": False})
                    return
                try:
                    os.utime(found, None)
                    size = found.stat().st_size
                except OSError:
                    self._send_json(200, {"exists": False})
                    return
                ext = found.suffix.lstrip(".")
                self._send_json(200, {
                    "exists": True,
                    "path": f"/cache/audio/{found.name}",
                    "ext": ext,
                    "size": size,
                })
            return

        self._send_json(404, {"error": "not_found"})

    def do_PUT(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        key = self._parse_cache_key(parsed.path)
        if key is None:
            self._send_json(400, {"error": "invalid_key"})
            return
        if not CACHE_ENABLED:
            self._send_json(404, {"error": "cache_disabled"})
            return

        qs = parse_qs(parsed.query)
        ext = (qs.get("ext", ["webm"])[0] or "webm").lower().strip()
        if ext not in ALLOWED_EXTS:
            self._send_json(400, {"error": "invalid_ext"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid_length"})
            return
        if length <= 0 or length > MAX_FILE_BYTES:
            self._send_json(413, {"error": "invalid_size"})
            return

        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp_path = CACHE_DIR / f".{key}.{os.getpid()}.{threading.get_ident()}.tmp"
        final_path = CACHE_DIR / f"{key}.{ext}"
        written = 0
        try:
            with open(tmp_path, "wb") as fh:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    written += len(chunk)
                    remaining -= len(chunk)
            if written != length:
                tmp_path.unlink(missing_ok=True)
                self._send_json(400, {"error": "incomplete_upload"})
                return
            os.chmod(tmp_path, 0o644)
            with _cache_lock:
                # Remove any prior format variant for this key.
                for old_ext in ALLOWED_EXTS:
                    if old_ext != ext:
                        (CACHE_DIR / f"{key}.{old_ext}").unlink(missing_ok=True)
                os.replace(tmp_path, final_path)
                _prune_cache_locked()
            self._send_json(200, {
                "ok": True,
                "path": f"/cache/audio/{final_path.name}",
                "ext": ext,
                "size": written,
            })
        except OSError as exc:
            tmp_path.unlink(missing_ok=True)
            self._send_json(500, {"error": str(exc)[:120]})

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        key = self._parse_cache_key(parsed.path)
        if key is None:
            self._send_json(400, {"error": "invalid_key"})
            return
        removed = False
        if CACHE_ENABLED and CACHE_DIR.is_dir():
            with _cache_lock:
                for ext in ALLOWED_EXTS:
                    p = CACHE_DIR / f"{key}.{ext}"
                    if p.exists():
                        try:
                            p.unlink()
                            removed = True
                        except OSError:
                            pass
        self._send_json(200, {"ok": True, "removed": removed})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized"})
            return
        if parsed.path != "/fetch":
            self._send_json(404, {"error": "not_found"})
            return
        if not ENABLE_FETCH:
            self._send_json(403, {"error": "fetch_disabled"})
            return

        qs = parse_qs(parsed.query)
        video_id = (qs.get("id", [""])[0] or "").strip()
        if not YT_ID_RE.match(video_id):
            self._send_json(400, {"error": "invalid_video_id"})
            return

        if not _fetch_sem.acquire(timeout=15):
            self._send_json(503, {"error": "busy"})
            return

        tmp_root = FETCH_TMP_DIR if os.path.isdir(FETCH_TMP_DIR) else None
        tmp_dir = tempfile.mkdtemp(prefix="beehive-fetch-", dir=tmp_root)
        try:
            url = f"https://www.youtube.com/watch?v={video_id}"
            out_tmpl = os.path.join(tmp_dir, "audio.%(ext)s")
            node_bin = shutil.which("node")
            base_cmd = [
                YTDLP_BIN,
                "--ignore-config",
                "-4",
                "--no-warnings",
                "--no-playlist",
                "--no-part",
                "--socket-timeout", "15",
                "--retries", "2",
                "--max-filesize", f"{MAX_FILE_BYTES // (1024 * 1024)}M",
            ]
            if node_bin:
                base_cmd.extend(["--js-runtimes", f"node:{node_bin}"])

            client_attempts: list[list[str]] = [
                [],
                ["--extractor-args", "youtube:player_client=android_vr"],
            ]
            proc = None
            last_msg = "yt-dlp failed"
            deadline = time.monotonic() + FETCH_TIMEOUT_S
            for idx, extra_args in enumerate(client_attempts):
                remaining_s = max(5.0, deadline - time.monotonic())
                for stale in Path(tmp_dir).iterdir():
                    try:
                        stale.unlink()
                    except OSError:
                        pass
                cmd = base_cmd + extra_args + [
                    "-f", "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
                    "-o", out_tmpl,
                    "--",
                    url,
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=remaining_s)
                if proc.returncode == 0:
                    break
                last_msg = (proc.stderr or proc.stdout or "yt-dlp failed").strip()[:300]
                lower_msg = last_msg.lower()
                # Only retry with fallback client on 403/bot/signature failures, not deleted videos.
                retryable = any(tok in lower_msg for tok in ("403", "forbidden", "nsig", "sign in", "bot", "signature"))
                if not retryable or idx == len(client_attempts) - 1:
                    break

            if proc is None or proc.returncode != 0:
                self._send_json(502, {"error": "fetch_failed", "detail": last_msg})
                return

            files = [p for p in Path(tmp_dir).iterdir() if p.is_file() and p.stat().st_size > 0]
            if not files:
                self._send_json(502, {"error": "no_output"})
                return
            audio_file = files[0]
            size = audio_file.stat().st_size
            if size > MAX_FILE_BYTES:
                self._send_json(413, {"error": "too_large"})
                return
            ext = audio_file.suffix.lstrip(".").lower()
            if ext not in ALLOWED_EXTS:
                ext = "webm"

            self.send_response(200)
            self.send_header("Content-Type", EXT_CONTENT_TYPE.get(ext, "application/octet-stream"))
            self.send_header("Content-Length", str(size))
            self.send_header("X-Audio-Ext", ext)
            self.end_headers()
            with open(audio_file, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except subprocess.TimeoutExpired:
            self._send_json(504, {"error": "fetch_timeout"})
        except Exception as exc:
            try:
                self._send_json(500, {"error": str(exc)[:160]})
            except OSError:
                pass
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _fetch_sem.release()


if __name__ == "__main__":
    if CACHE_ENABLED:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
    t = threading.Thread(target=_cpu_sampler, daemon=True)
    t.start()
    server = ThreadingHTTPServer((HOST, PORT), MetricsHandler)
    print(
        f"[node-agent] Listening on {HOST}:{PORT} node={NODE_ID} cache={CACHE_ENABLED} fetch={ENABLE_FETCH}",
        flush=True,
    )
    server.serve_forever()
