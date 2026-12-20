#!/usr/bin/env python3
"""Lightweight telemetry exporter for Beehive audio nodes (stdlib only)."""

import json
import os
import shutil
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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

_cpu_lock = threading.Lock()
_cpu_percent = 0.0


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
        "timestamp": int(time.time()),
    }


class MetricsHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._send_json(200, {"ok": True, "node_id": NODE_ID})
            return
        if self.path == "/metrics":
            if NODE_AGENT_TOKEN and self.headers.get("X-Node-Token", "") != NODE_AGENT_TOKEN:
                self._send_json(401, {"error": "unauthorized"})
                return
            self._send_json(200, _collect_metrics())
            return
        self._send_json(404, {"error": "not_found"})


if __name__ == "__main__":
    t = threading.Thread(target=_cpu_sampler, daemon=True)
    t.start()
    server = ThreadingHTTPServer((HOST, PORT), MetricsHandler)
    print(f"[node-agent] Listening on {HOST}:{PORT} for node={NODE_ID}", flush=True)
    server.serve_forever()
