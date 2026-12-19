"""Discord OAuth login and guild-access reconciliation."""

import logging
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.deps import get_client_ip, get_current_user
from app.api.v1.endpoints.avatars import _sanitize_avatar
from app.core.config import get_settings
from app.core.database import get_db
from app.core.rate_limit import limiter
from app.core.redis import redis_client
from app.models.guild import DiscordGuild, UserGuildAccess
from app.models.user import User
from app.schemas.auth import LoginResponse
from app.services.auth_service import AuthService
from app.storage import get_storage

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/auth/discord", tags=["auth-discord"])

DISCORD_PERMISSION_ADMINISTRATOR = 0x8
DISCORD_PERMISSION_MANAGE_GUILD = 0x20
DISCORD_PERMISSION_MUTE_MEMBERS = 0x400000
DISCORD_PERMISSION_DEAFEN_MEMBERS = 0x800000
DISCORD_PERMISSION_MOVE_MEMBERS = 0x1000000
DISCORD_SERVER_PLAYLIST_MOD_MASK = (
    DISCORD_PERMISSION_MUTE_MEMBERS
    | DISCORD_PERMISSION_DEAFEN_MEMBERS
    | DISCORD_PERMISSION_MOVE_MEMBERS
)
DISCORD_AVATAR_SYNC_TTL_SECONDS = 3600


class DiscordOAuthRequest(BaseModel):
    code: str = Field(..., min_length=1, max_length=512)
    redirect_uri: str = Field(..., min_length=1, max_length=2048)


def _discord_guild_role(guild: dict[str, Any]) -> str:
    """Map current Discord permissions to Beehive guild access."""
    if guild.get("owner"):
        return "admin"

    try:
        permissions = int(guild.get("permissions") or 0)
    except (TypeError, ValueError):
        permissions = 0

    if permissions & (DISCORD_PERMISSION_ADMINISTRATOR | DISCORD_PERMISSION_MANAGE_GUILD):
        return "admin"
    if (permissions & DISCORD_SERVER_PLAYLIST_MOD_MASK) == DISCORD_SERVER_PLAYLIST_MOD_MASK:
        return "dj"
    return "viewer"


def _discord_avatar_url(discord_user: dict[str, Any]) -> str | None:
    """Build the Discord CDN URL for a user's current or default avatar."""
    discord_id = str(discord_user.get("id") or "")
    if not discord_id:
        return None

    avatar_hash = discord_user.get("avatar")
    if isinstance(avatar_hash, str) and avatar_hash:
        ext = "gif" if avatar_hash.startswith("a_") else "png"
        return f"https://cdn.discordapp.com/avatars/{discord_id}/{avatar_hash}.{ext}?size=256"

    discriminator = str(discord_user.get("discriminator") or "0")
    if discriminator != "0" and discriminator.isdigit():
        index = int(discriminator) % 5
    elif discord_id.isdigit():
        index = (int(discord_id) >> 22) % 6
    else:
        index = 0
    return f"https://cdn.discordapp.com/embed/avatars/{index}.png"


async def _sync_discord_avatar(
    user: User,
    discord_user: dict[str, Any],
) -> bool:
    """Download, sanitize, and store the user's Discord profile picture."""
    avatar_url = _discord_avatar_url(discord_user)
    if not avatar_url:
        return False

    settings = get_settings()
    max_bytes = settings.avatar_max_size_mb * 1024 * 1024
    try:
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            response = await client.get(avatar_url)
        if response.status_code != 200 or not response.content:
            logger.warning(
                "Discord avatar fetch failed with status=%s for user_id=%s",
                response.status_code,
                user.id,
            )
            return False
        if len(response.content) > max_bytes:
            logger.warning("Discord avatar exceeds max size for user_id=%s", user.id)
            return False

        sanitized_data, content_type = await run_in_threadpool(
            _sanitize_avatar,
            response.content,
        )
        if len(sanitized_data) > max_bytes:
            logger.warning(
                "Sanitized Discord avatar exceeds max size for user_id=%s",
                user.id,
            )
            return False

        storage = get_storage()
        new_path = await storage.save("avatar", sanitized_data, content_type)
        old_path = user.avatar_path
        user.avatar_path = new_path
        if old_path and old_path != new_path:
            await storage.delete(old_path)
    except Exception as exc:
        logger.warning(
            "Failed to sync Discord avatar for user_id=%s: %s",
            user.id,
            type(exc).__name__,
        )
        return False

    try:
        await redis_client.setex(f"discord:profile_synced:{user.id}", DISCORD_AVATAR_SYNC_TTL_SECONDS, "1")
        await redis_client.set(f"discord:avatar_url:{user.id}", avatar_url)
    except Exception:
        pass
    return True


def _has_local_avatar(avatar_path: str | None) -> bool:
    return bool(avatar_path and Path(avatar_path).is_file())


def _discord_display_name(discord_user: dict[str, Any]) -> str | None:
    """Resolve the Discord display name (global_name falling back to username)."""
    raw = str(discord_user.get("global_name") or discord_user.get("username") or "").strip()
    return raw[:128] if raw else None


async def _sync_discord_names(
    db: AsyncSession,
    user: User,
    discord_user: dict[str, Any],
) -> bool:
    """Update display_name and username from the Discord user payload."""
    changed = False
    resolved_display_name = _discord_display_name(discord_user)
    if resolved_display_name and user.display_name != resolved_display_name:
        user.display_name = resolved_display_name
        changed = True

    discord_username = str(discord_user.get("username") or "").strip()
    if discord_username and user.username != discord_username:
        user.username = await AuthService(db)._unique_discord_username(
            discord_username,
            exclude_user_id=user.id,
        )
        changed = True
    return changed


async def sync_discord_profile_from_bot(user: User, db: AsyncSession) -> bool:
    """Refresh a Discord-linked user's names and avatar using the configured bot token."""
    if not user.discord_id:
        return False

    settings = get_settings()
    if not settings.discord_bot_token:
        return False

    sync_key = f"discord:profile_synced:{user.id}"
    url_key = f"discord:avatar_url:{user.id}"
    has_avatar = _has_local_avatar(user.avatar_path)

    try:
        if has_avatar and await redis_client.get(sync_key):
            return False
    except Exception:
        pass

    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(
                f"https://discord.com/api/v10/users/{user.discord_id}",
                headers={"Authorization": f"Bot {settings.discord_bot_token}"},
            )
        if response.status_code != 200:
            logger.warning(
                "Discord user lookup failed with status=%s for user_id=%s",
                response.status_code,
                user.id,
            )
            return False
        discord_user = response.json()
    except Exception as exc:
        logger.warning(
            "Discord user lookup failed for user_id=%s: %s",
            user.id,
            type(exc).__name__,
        )
        return False

    if not isinstance(discord_user, dict):
        return False

    changed = await _sync_discord_names(db, user, discord_user)
    avatar_url = _discord_avatar_url(discord_user)
    avatar_updated = False
    if avatar_url:
        try:
            cached_url = await redis_client.get(url_key)
        except Exception:
            cached_url = None
        if not has_avatar or cached_url != avatar_url:
            avatar_updated = await _sync_discord_avatar(user, discord_user)
            changed = changed or avatar_updated

    try:
        await redis_client.setex(sync_key, DISCORD_AVATAR_SYNC_TTL_SECONDS, "1")
        if avatar_url and (has_avatar or avatar_updated):
            await redis_client.set(url_key, avatar_url)
    except Exception:
        pass

    return changed


def _validate_redirect_uri(redirect_uri: str) -> None:
    settings = get_settings()
    if redirect_uri not in settings.allowed_discord_redirect_uris:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid Discord OAuth redirect URI.",
        )


async def _exchange_discord_code(
    request: DiscordOAuthRequest,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Exchange a one-time code and fetch the identity plus current guild list."""
    settings = get_settings()
    _validate_redirect_uri(request.redirect_uri)

    if not settings.discord_client_id or not settings.discord_client_secret:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Discord OAuth is not configured on the server.",
        )

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            token_response = await client.post(
                "https://discord.com/api/oauth2/token",
                data={
                    "client_id": settings.discord_client_id,
                    "client_secret": settings.discord_client_secret,
                    "grant_type": "authorization_code",
                    "code": request.code,
                    "redirect_uri": request.redirect_uri,
                },
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            )
            if token_response.status_code != 200:
                logger.warning(
                    "Discord token exchange failed with status=%s",
                    token_response.status_code,
                )
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Failed to exchange Discord authorization code.",
                )

            access_token = token_response.json().get("access_token")
            if not access_token:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Discord did not return an access token.",
                )

            headers = {"Authorization": f"Bearer {access_token}"}
            user_response, guilds_response = await asyncio_gather_responses(
                client,
                headers,
            )
    except HTTPException:
        raise
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Discord OAuth request failed: %s", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Discord OAuth is temporarily unavailable.",
        ) from exc

    if user_response.status_code != 200 or guilds_response.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to fetch Discord account details.",
        )

    try:
        identity = user_response.json()
        guilds = guilds_response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Discord returned an invalid response.",
        ) from exc
    if not isinstance(identity, dict) or not isinstance(guilds, list):
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Discord returned an invalid response.",
        )
    return identity, guilds


async def asyncio_gather_responses(
    client: httpx.AsyncClient,
    headers: dict[str, str],
) -> tuple[httpx.Response, httpx.Response]:
    """Fetch independent Discord resources concurrently."""
    import asyncio

    user_response, guilds_response = await asyncio.gather(
        client.get("https://discord.com/api/users/@me", headers=headers),
        client.get("https://discord.com/api/users/@me/guilds", headers=headers),
    )
    return user_response, guilds_response


async def _reconcile_guild_access(
    db: AsyncSession,
    user: User,
    discord_guilds: list[dict[str, Any]],
) -> int:
    """Make stored access exactly match the user's current shared Discord guilds."""
    guild_roles = {
        str(guild["id"]): _discord_guild_role(guild)
        for guild in discord_guilds
        if guild.get("id")
    }

    bot_guilds: list[DiscordGuild] = []
    if guild_roles:
        result = await db.execute(
            select(DiscordGuild).where(
                DiscordGuild.discord_guild_id.in_(guild_roles.keys())
            )
        )
        bot_guilds = list(result.scalars().all())

    existing_result = await db.execute(
        select(UserGuildAccess).where(UserGuildAccess.user_id == user.id)
    )
    existing_access = {
        access.guild_id: access for access in existing_result.scalars().all()
    }
    shared_guild_ids = {guild.id for guild in bot_guilds}

    for guild in bot_guilds:
        desired_role = guild_roles[guild.discord_guild_id]
        access = existing_access.get(guild.id)
        if access is None:
            db.add(
                UserGuildAccess(
                    user_id=user.id,
                    guild_id=guild.id,
                    role=desired_role,
                )
            )
        else:
            # Discord is authoritative: upgrades and downgrades are both applied.
            access.role = desired_role

    # Discord-only access is authoritative; remove guilds the user left or lost.
    for guild_id, access in existing_access.items():
        if guild_id not in shared_guild_ids:
            await db.delete(access)

    await db.flush()
    return len(bot_guilds)


async def _ensure_discord_login_allowed(
    db: AsyncSession,
    discord_id: str,
    discord_guilds: list[dict[str, Any]],
) -> None:
    """Enforce optional user allowlist and shared-guild policy before creating user rows."""
    settings = get_settings()
    is_admin = settings.is_admin_discord_user(discord_id)
    allowed_ids = settings.allowed_discord_user_id_set
    if allowed_ids and not is_admin and discord_id not in allowed_ids:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This Discord account is not authorized to access Beehive.",
        )

    if settings.require_bot_guild_for_login and not is_admin:
        guild_ids = [str(g["id"]) for g in discord_guilds if g.get("id")]
        has_shared_guild = False
        if guild_ids:
            shared = await db.execute(
                select(DiscordGuild.id)
                .where(DiscordGuild.discord_guild_id.in_(guild_ids))
                .limit(1)
            )
            has_shared_guild = shared.scalar_one_or_none() is not None
        if not has_shared_guild:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Join a Discord server connected to Beehive before signing in.",
            )


@router.post("/login", response_model=LoginResponse)
@limiter.limit("15/minute")
async def login_with_discord(
    request: Request,
    payload: DiscordOAuthRequest,
    db: AsyncSession = Depends(get_db),
):
    """Authenticate with Discord and reconcile guild access in one flow."""
    discord_user, discord_guilds = await _exchange_discord_code(payload)
    discord_id = str(discord_user.get("id") or "")
    username = str(discord_user.get("username") or "")
    if not discord_id or not username:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Discord account details are incomplete.",
        )

    await _ensure_discord_login_allowed(db, discord_id, discord_guilds)

    # Only retain an email that Discord explicitly says it verified. It is never
    # used as an automatic account-linking key.
    email = (
        discord_user.get("email")
        if discord_user.get("verified") is True
        else None
    )
    service = AuthService(db)
    login_result, user = await service.login_with_discord(
        discord_id=discord_id,
        email=email,
        username=username,
        ip=get_client_ip(request),
        user_agent=request.headers.get("user-agent"),
        display_name=_discord_display_name(discord_user),
    )
    await _sync_discord_avatar(user, discord_user)
    await _reconcile_guild_access(db, user, discord_guilds)
    return login_result


@router.post("/sync")
@limiter.limit("15/minute")
async def sync_discord_account(
    request: Request,
    payload: DiscordOAuthRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Refresh Discord identity and reconcile the complete guild access set."""
    discord_user, discord_guilds = await _exchange_discord_code(payload)
    discord_id = str(discord_user.get("id") or "")
    if not discord_id:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Discord account details are incomplete.",
        )

    if current_user.discord_id and current_user.discord_id != discord_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This session belongs to a different Discord account.",
        )

    linked_result = await db.execute(
        select(User).where(
            User.discord_id == discord_id,
            User.id != current_user.id,
        )
    )
    if linked_result.scalar_one_or_none():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This Discord account is already linked.",
        )

    current_user.discord_id = discord_id
    await _sync_discord_names(db, current_user, discord_user)
    await _sync_discord_avatar(current_user, discord_user)
    synced_count = await _reconcile_guild_access(db, current_user, discord_guilds)
    return {
        "message": f"Discord access refreshed for {synced_count} server(s).",
        "discord_username": discord_user.get("username"),
        "synced_guilds": synced_count,
    }
