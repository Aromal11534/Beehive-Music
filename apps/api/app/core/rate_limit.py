"""Rate limiting configuration using slowapi."""

import ipaddress

from slowapi import Limiter
from slowapi.util import get_remote_address


def _parse_ip(candidate: str | None) -> str | None:
    if not candidate:
        return None
    raw = candidate.strip()
    if not raw:
        return None
    try:
        return str(ipaddress.ip_address(raw))
    except ValueError:
        return None


_TRUSTED_PROXY_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
)


def _is_trusted_proxy(host: str | None) -> bool:
    parsed = _parse_ip(host)
    if not parsed:
        return False
    ip = ipaddress.ip_address(parsed)
    return any(ip in net for net in _TRUSTED_PROXY_NETWORKS if ip.version == net.version)


def extract_client_ip(request) -> str | None:
    """Return the verified client IP, trusting proxy headers only from private/loopback hops."""
    direct_host = request.client.host if getattr(request, "client", None) else None
    if _is_trusted_proxy(direct_host):
        for header in ("x-real-ip", "cf-connecting-ip"):
            resolved = _parse_ip(request.headers.get(header))
            if resolved:
                return resolved
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            for hop in reversed(forwarded.split(",")):
                resolved = _parse_ip(hop)
                if resolved and not _is_trusted_proxy(resolved):
                    return resolved
            for hop in forwarded.split(","):
                resolved = _parse_ip(hop)
                if resolved:
                    return resolved
    return _parse_ip(direct_host) or direct_host


def _get_real_ip(request) -> str:
    """Extract real client IP for rate limiting without trusting spoofed external headers."""
    return extract_client_ip(request) or get_remote_address(request)


# Global limiter instance — import this wherever rate limiting is needed
limiter = Limiter(key_func=_get_real_ip, default_limits=["200/minute"])
