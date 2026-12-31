"""Playlist endpoints."""

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.rate_limit import limiter
from app.api.v1.deps import get_current_user
from app.schemas.playlist import (
    PlaylistCreate, PlaylistUpdate, PlaylistResponse,
    PlaylistDetailResponse, PlaylistTrackAdd, PlaylistTrackResponse,
    PlaylistImportRequest, PlaylistAppendRequest, PlaylistImageImportResponse,
)
from app.schemas.common import MessageResponse
from app.services.playlist_service import PlaylistService
from app.models.user import User

router = APIRouter(prefix="/playlists", tags=["Playlists"])


@router.get("", response_model=list[PlaylistResponse])
async def list_my_playlists(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """List the current user's playlists."""
    service = PlaylistService(db)
    playlists = await service.list_user_playlists(current_user.id)
    return [PlaylistResponse(
        **{c.name: getattr(p, c.name) for c in p.__table__.columns},
        track_count=getattr(p, 'track_count', 0),
        top_artworks=getattr(p, 'top_artworks', []),
    ) for p in playlists]


@router.post("", response_model=PlaylistResponse, status_code=201)
async def create_playlist(
    data: PlaylistCreate,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Create a new playlist."""
    service = PlaylistService(db)
    playlist = await service.create_playlist(data, current_user.id, current_user.is_admin)
    return PlaylistResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=0,
    )


@router.post("/import", response_model=PlaylistResponse, status_code=201)
@limiter.limit("10/minute")
async def import_playlist(
    request: Request,
    data: PlaylistImportRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Import a playlist from Spotify, YouTube, or YouTube Music."""
    from app.services.importer import importer

    service = PlaylistService(db)
    if data.playlist_type == "server":
        await service.ensure_can_create_server_playlist(
            data.owner_guild_id,
            current_user.id,
            is_admin=current_user.is_admin,
        )

    try:
        imported_data = await importer.fetch_playlist(data.url)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    # Create the playlist
    playlist_create = PlaylistCreate(
        name=imported_data["name"],
        description=imported_data["description"],
        playlist_type=data.playlist_type,
        owner_guild_id=data.owner_guild_id,
        is_public=False
    )
    playlist = await service.create_playlist(playlist_create, current_user.id, current_user.is_admin)
    
    playlist = await service.append_imported_tracks(
        playlist.id, imported_data["tracks"], current_user.id, current_user.is_admin
    )
    return PlaylistResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks),
    )


@router.post("/{playlist_id}/import", response_model=PlaylistResponse, status_code=201)
@limiter.limit("10/minute")
async def append_playlist(
    request: Request,
    playlist_id: int,
    data: PlaylistAppendRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Append a track or playlist from Spotify, YouTube, or YouTube Music to an existing playlist."""
    from app.services.importer import importer
    
    # First verify the playlist exists and the user can modify it
    service = PlaylistService(db)
    playlist = await service.get_playlist(playlist_id)
    await service._ensure_can_modify(playlist, current_user.id, current_user.is_admin)

    try:
        imported_data = await importer.fetch_playlist_or_track(data.url)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
        
    playlist = await service.append_imported_tracks(
        playlist_id, imported_data["tracks"], current_user.id, current_user.is_admin
    )
    return PlaylistResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks),
    )


async def _read_and_resolve_ocr_image(file: UploadFile, playlist_name: str = "Screenshot Import") -> dict:
    from app.services.importer import importer
    from app.services.ocr_importer import (
        MAX_IMAGE_BYTES,
        OcrUnavailableError,
        extract_track_queries,
    )

    content_type = (file.content_type or "").lower()
    if content_type and not content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="Please paste or upload a valid image file.")

    image_bytes = await file.read(MAX_IMAGE_BYTES + 1)
    if len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Image is too large (max {MAX_IMAGE_BYTES // (1024 * 1024)} MB).",
        )

    try:
        queries = await extract_track_queries(image_bytes)
    except OcrUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if not queries:
        raise HTTPException(
            status_code=400,
            detail="No songs could be detected in the screenshot. Try a clearer crop of the song list.",
        )

    imported_data = await importer.resolve_queries(queries, name=playlist_name)
    if not imported_data["tracks"]:
        raise HTTPException(
            status_code=400,
            detail=f"Detected text ({', '.join(queries[:5])}), but couldn't match any songs on YouTube Music.",
        )
    return imported_data


@router.post("/import-image", response_model=PlaylistImageImportResponse, status_code=201)
@limiter.limit("6/minute")
async def import_playlist_from_image(
    request: Request,
    file: UploadFile = File(...),
    playlist_type: str = Form("personal"),
    owner_guild_id: int | None = Form(None),
    name: str | None = Form(None),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Create a playlist by extracting song titles from a screenshot using OCR."""
    if playlist_type not in {"personal", "server"}:
        raise HTTPException(status_code=400, detail="Invalid playlist_type")

    service = PlaylistService(db)
    if playlist_type == "server":
        await service.ensure_can_create_server_playlist(
            owner_guild_id,
            current_user.id,
            is_admin=current_user.is_admin,
        )

    playlist_name = (name or "").strip()[:128] or "Screenshot Import"
    imported_data = await _read_and_resolve_ocr_image(file, playlist_name=playlist_name)

    playlist_create = PlaylistCreate(
        name=imported_data["name"],
        description=imported_data["description"],
        playlist_type=playlist_type,
        owner_guild_id=owner_guild_id,
        is_public=False,
    )
    playlist = await service.create_playlist(playlist_create, current_user.id, current_user.is_admin)
    playlist = await service.append_imported_tracks(
        playlist.id, imported_data["tracks"], current_user.id, current_user.is_admin
    )

    matched_count = len(imported_data["tracks"])
    added_count = len(playlist.tracks)
    return PlaylistImageImportResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks),
        detected_count=len(imported_data["detected_queries"]),
        matched_count=matched_count,
        added_count=added_count,
        skipped_count=max(0, matched_count - added_count),
        detected_queries=imported_data["detected_queries"],
        unmatched_queries=imported_data["unmatched_queries"],
    )


@router.post("/{playlist_id}/import-image", response_model=PlaylistImageImportResponse, status_code=201)
@limiter.limit("6/minute")
async def append_playlist_from_image(
    request: Request,
    playlist_id: int,
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Append tracks extracted from a screenshot using OCR to an existing playlist."""
    service = PlaylistService(db)
    playlist = await service.get_playlist(playlist_id)
    await service._ensure_can_modify(playlist, current_user.id, current_user.is_admin)
    before_count = len(playlist.tracks)

    imported_data = await _read_and_resolve_ocr_image(file, playlist_name=playlist.name)
    playlist = await service.append_imported_tracks(
        playlist_id, imported_data["tracks"], current_user.id, current_user.is_admin
    )

    matched_count = len(imported_data["tracks"])
    added_count = max(0, len(playlist.tracks) - before_count)
    return PlaylistImageImportResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks),
        detected_count=len(imported_data["detected_queries"]),
        matched_count=matched_count,
        added_count=added_count,
        skipped_count=max(0, matched_count - added_count),
        detected_queries=imported_data["detected_queries"],
        unmatched_queries=imported_data["unmatched_queries"],
    )



@router.get("/{playlist_id}", response_model=PlaylistDetailResponse)
async def get_playlist(
    playlist_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Get playlist with tracks."""
    service = PlaylistService(db)
    playlist = await service.get_playlist_for_user(playlist_id, current_user.id, current_user.is_admin)
    return PlaylistDetailResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks),
        tracks=playlist.tracks,
    )


@router.patch("/{playlist_id}", response_model=PlaylistResponse)
async def update_playlist(
    playlist_id: int,
    data: PlaylistUpdate,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Update a playlist."""
    service = PlaylistService(db)
    playlist = await service.update_playlist(playlist_id, data, current_user.id, current_user.is_admin)
    return PlaylistResponse(
        **{c.name: getattr(playlist, c.name) for c in playlist.__table__.columns},
        track_count=len(playlist.tracks) if playlist.tracks else 0,
    )


@router.delete("/{playlist_id}", response_model=MessageResponse)
async def delete_playlist(
    playlist_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Delete a playlist."""
    service = PlaylistService(db)
    await service.delete_playlist(playlist_id, current_user.id, current_user.is_admin)
    return {"message": "Playlist deleted"}


@router.post("/{playlist_id}/tracks", response_model=PlaylistTrackResponse, status_code=201)
async def add_track(
    playlist_id: int,
    data: PlaylistTrackAdd,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Add a track to a playlist."""
    service = PlaylistService(db)
    return await service.add_track(playlist_id, data, current_user.id, current_user.is_admin)


@router.delete("/{playlist_id}/tracks/{track_id}", response_model=MessageResponse)
async def remove_track(
    playlist_id: int,
    track_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Remove a track from a playlist."""
    service = PlaylistService(db)
    await service.remove_track(playlist_id, track_id, current_user.id, current_user.is_admin)
    return {"message": "Track removed"}


@router.put("/{playlist_id}/tracks/reorder", response_model=MessageResponse)
async def reorder_tracks(
    playlist_id: int,
    track_ids: list[int],
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Reorder tracks in a playlist."""
    service = PlaylistService(db)
    await service.reorder_tracks(playlist_id, track_ids, current_user.id, current_user.is_admin)
    return {"message": "Tracks reordered"}
