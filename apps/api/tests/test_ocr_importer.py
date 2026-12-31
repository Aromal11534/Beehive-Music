from io import BytesIO
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from PIL import Image, ImageDraw

from app.services.importer import PlaylistImporter
from app.services.ocr_importer import (
    MAX_IMAGE_BYTES,
    OcrLine,
    clean_ocr_line,
    extract_track_queries_sync,
    load_and_validate_image,
    pair_track_lines,
    preprocess_image,
)


def _png_bytes(color=(18, 18, 18), size=(600, 300)) -> bytes:
    img = Image.new("RGB", size, color)
    draw = ImageDraw.Draw(img)
    draw.text((20, 20), "Blinding Lights - The Weeknd", fill=(255, 255, 255))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_clean_ocr_line_strips_indices_timestamps_and_ui_noise():
    assert clean_ocr_line("1. Blinding Lights - The Weeknd 3:20") == "Blinding Lights - The Weeknd"
    assert clean_ocr_line("02) Starboy · Daft Punk 3:50") == "Starboy Daft Punk"
    assert clean_ocr_line("▶ Levitating [E] 3:23") == "Levitating"
    assert clean_ocr_line("3:45") == ""
    assert clean_ocr_line("TITLE") == ""
    assert clean_ocr_line("Date added") == ""
    assert clean_ocr_line("2 weeks ago") == ""
    assert clean_ocr_line("1.2M views") == ""
    assert clean_ocr_line("Spotify") == ""
    assert clean_ocr_line("!!!") == ""


def test_pair_track_lines_combines_two_line_music_app_rows():
    lines = [
        OcrLine(text="Blinding Lights", top=100, bottom=124, left=80, height=24),
        OcrLine(text="The Weeknd", top=128, bottom=146, left=80, height=18),
        OcrLine(text="Starboy", top=185, bottom=209, left=80, height=24),
        OcrLine(text="Daft Punk", top=213, bottom=231, left=80, height=18),
        OcrLine(text="Levitating", top=270, bottom=294, left=80, height=24),
        OcrLine(text="Dua Lipa", top=298, bottom=316, left=80, height=18),
    ]
    assert pair_track_lines(lines) == [
        "Blinding Lights The Weeknd",
        "Starboy Daft Punk",
        "Levitating Dua Lipa",
    ]


def test_pair_track_lines_keeps_single_line_dash_entries_separate_and_dedupes():
    lines = [
        OcrLine(text="Blinding Lights - The Weeknd", top=100, bottom=120, left=40, height=20),
        OcrLine(text="Starboy - Daft Punk", top=126, bottom=146, left=40, height=20),
        OcrLine(text="blinding lights - the weeknd", top=152, bottom=172, left=40, height=20),
    ]
    assert pair_track_lines(lines) == [
        "Blinding Lights - The Weeknd",
        "Starboy - Daft Punk",
    ]


def test_preprocess_image_inverts_dark_mode_and_upscales_small_screenshots():
    dark_img = Image.new("RGB", (400, 300), (15, 15, 15))
    processed = preprocess_image(dark_img)
    assert processed.mode == "L"
    assert processed.width >= 800
    # Dark background should be inverted to bright for Tesseract
    assert processed.getpixel((5, 5)) > 200


def test_load_and_validate_image_rejects_oversized_and_invalid_payloads():
    with pytest.raises(ValueError, match="empty"):
        load_and_validate_image(b"")
    with pytest.raises(ValueError, match="too large"):
        load_and_validate_image(b"x" * (MAX_IMAGE_BYTES + 1))
    with pytest.raises(ValueError, match="valid screenshot"):
        load_and_validate_image(b"not an image")


def test_extract_track_queries_sync_filters_low_confidence_tokens():
    fake_data = {
        "text": ["#", "Blinding", "Lights", "The", "Weeknd", "3:20", "garbage"],
        "conf": ["95", "92", "90", "88", "89", "91", "12"],
        "block_num": [1, 1, 1, 1, 1, 1, 2],
        "par_num": [1, 1, 1, 1, 1, 1, 1],
        "line_num": [1, 1, 1, 2, 2, 1, 1],
        "left": [10, 80, 170, 80, 120, 420, 10],
        "top": [100, 100, 100, 128, 128, 100, 50],
        "width": [20, 80, 70, 35, 70, 50, 40],
        "height": [22, 24, 24, 18, 18, 20, 10],
    }

    with (
        patch("app.services.ocr_importer.pytesseract") as mock_tess,
        patch("app.services.ocr_importer.Output") as mock_output,
    ):
        mock_output.DICT = "dict"
        mock_tess.image_to_data.return_value = fake_data
        queries = extract_track_queries_sync(_png_bytes())

    assert queries == ["Blinding Lights", "The Weeknd"]


@pytest.mark.asyncio
async def test_resolve_queries_falls_back_to_videos_and_deduplicates():
    importer = PlaylistImporter()
    mock_ytm = MagicMock()

    def fake_search(query, filter="songs", limit=1):
        if "Blinding" in query and filter == "songs":
            return [{
                "videoId": "vid_blinding",
                "title": "Blinding Lights",
                "artists": [{"name": "The Weeknd"}],
                "duration_seconds": 200,
                "thumbnails": [{"url": "https://img.example/bl.jpg"}],
            }]
        if "Malayalam" in query and filter == "songs":
            return []
        if "Malayalam" in query and filter == "videos":
            return [{
                "videoId": "vid_ml",
                "title": "Malayalam Cover",
                "artists": [{"name": "Singer"}],
                "duration_seconds": 180,
                "thumbnails": [],
            }]
        if "Dup" in query and filter == "songs":
            return [{
                "videoId": "vid_blinding",
                "title": "Blinding Lights",
                "artists": [{"name": "The Weeknd"}],
                "duration_seconds": 200,
                "thumbnails": [],
            }]
        return []

    mock_ytm.search.side_effect = fake_search
    importer.ytmusic = mock_ytm

    result = await importer.resolve_queries(
        ["Blinding Lights", "Malayalam Cover", "Dup Track", "Nonexistent xyz"],
        name="OCR Mix",
    )

    assert result["name"] == "OCR Mix"
    assert len(result["tracks"]) == 2
    assert result["tracks"][0]["track_identifier"] == "vid_blinding"
    assert result["tracks"][1]["track_identifier"] == "vid_ml"
    assert result["tracks"][1]["position"] == 1
    assert result["unmatched_queries"] == ["Nonexistent xyz"]
