"""OCR extraction service for importing track lists from screenshots."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from io import BytesIO
import logging
import re
from statistics import median

from PIL import Image, ImageFilter, ImageOps, ImageStat, UnidentifiedImageError

try:
    import pytesseract
    from pytesseract import Output, TesseractNotFoundError
except ImportError:  # pragma: no cover - handled cleanly at runtime
    pytesseract = None
    Output = None

    class TesseractNotFoundError(Exception):
        pass


logger = logging.getLogger(__name__)

MAX_IMAGE_BYTES = 8 * 1024 * 1024  # 8 MB (fits under nginx 10M limit)
MAX_IMAGE_PIXELS = 25_000_000
MAX_OCR_TRACKS = 50
ALLOWED_FORMATS = {"PNG", "JPEG", "WEBP", "BMP", "GIF"}

_MIN_WORD_CONF = 35
_TIMESTAMP_RE = re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?\b")
_LEADING_INDEX_RE = re.compile(r"^\s*(?:[#•·▸►▶▷‣◦▪●○\-\*\|\[\(]?\s*\d{1,3}[\.\)\]\-\s]+|[#•·▸►▶▷‣◦▪●○\|\[\(]+\s*)")
_TRAILING_META_RE = re.compile(
    r"\s+(?:"
    r"\d{1,2}:\d{2}(?::\d{2})?"
    r"|\d+\s*(?:sec|secs|min|mins|hr|hrs|hour|hours|day|days|week|weeks|month|months|year|years)\s+ago"
    r"|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+\d{2,4}"
    r"|\d+(?:\.\d+)?[kmb]?\s*(?:views|plays|streams|likes|saves)"
    r")$",
    re.IGNORECASE,
)
_EXPLICIT_TAG_RE = re.compile(r"(?:\s*[\[(]\s*(?:e|explicit)\s*[\])]|\s+[©®™]+)+$", re.IGNORECASE)
_INLINE_EXPLICIT_BADGE_RE = re.compile(r"^(?:E|©|®)\s+(?=[A-Za-z])")
_TRAILING_SEPARATORS_RE = re.compile(r"[\s\|\-–—·•,;:]+$")
_LEADING_SEPARATORS_RE = re.compile(r"^[\s\|\-–—·•,;:]+")
_MULTI_SPACE_RE = re.compile(r"\s{2,}")
_HAS_SEPARATOR_RE = re.compile(r"\s+(?:[-–—|]|by)\s+", re.IGNORECASE)
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_ALNUM_RE = re.compile(r"[A-Za-z0-9\u00C0-\u024F\u0900-\u0D7F]")
_DATE_ONLY_RE = re.compile(
    r"^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2},?\s*\d{0,4}"
    r"|\d{1,2}[/\-]\d{1,2}[/\-]\d{2,4}"
    r"|\d+\s*(?:s|m|h|d|w|sec|min|hr|day|week|month|year)s?\s+ago"
    r"|yesterday|today)$",
    re.IGNORECASE,
)
_VIEWS_ONLY_RE = re.compile(r"^\d+(?:\.\d+)?[kmb]?\s*(?:views|plays|streams|likes|saves|songs?|tracks?|followers?)$", re.IGNORECASE)
_DURATION_SUMMARY_RE = re.compile(r"^\d+\s*(?:hr|hrs|hour|hours|min|mins|minute|minutes|sec|secs)(?:\s+\d+\s*(?:min|mins|sec|secs))?$", re.IGNORECASE)

_UI_NOISE_PHRASES = {
    "title",
    "album",
    "artist",
    "artists",
    "date added",
    "date",
    "added",
    "added by",
    "duration",
    "time",
    "playlist",
    "public playlist",
    "private playlist",
    "collaborative playlist",
    "your library",
    "library",
    "liked songs",
    "saved songs",
    "songs",
    "tracks",
    "tracklist",
    "spotify",
    "youtube",
    "youtube music",
    "yt music",
    "apple music",
    "soundcloud",
    "play",
    "pause",
    "play all",
    "shuffle",
    "download",
    "share",
    "search",
    "filter",
    "sort",
    "custom order",
    "find in playlist",
    "edit details",
    "more options",
    "explicit",
    "lyrics",
    "video",
    "song",
    "single",
    "ep",
    "home",
    "explore",
    "queue",
    "next up",
    "up next",
    "now playing",
    "playing from",
    "playing from playlist",
    "save to library",
    "create playlist",
    "recommended",
    "based on what's in this playlist",
    "refresh",
    "add",
}


class OcrUnavailableError(RuntimeError):
    """Raised when the Tesseract OCR binary or package is unavailable."""


@dataclass
class OcrLine:
    text: str
    top: int
    bottom: int
    left: int
    height: int


def preprocess_image(image: Image.Image) -> Image.Image:
    """Normalize screenshots (including dark-mode UIs) for optimal Tesseract accuracy."""
    img = ImageOps.exif_transpose(image)
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        background = Image.new("RGB", img.size, (255, 255, 255))
        rgba = img.convert("RGBA")
        background.paste(rgba, mask=rgba.split()[-1])
        img = background
    else:
        img = img.convert("RGB")

    gray = img.convert("L")

    # Dark-mode music apps (Spotify, YouTube Music, Discord) have light text on dark background.
    # Tesseract reads dark text on light background significantly better.
    mean_luma = ImageStat.Stat(gray).mean[0]
    if mean_luma < 128:
        gray = ImageOps.invert(gray)

    # Upscale smaller screenshots so thin UI fonts are clear to Tesseract.
    width, height = gray.size
    scale = 1.0
    if width < 1000 or height < 900:
        scale = 2.0
    if width * scale > 3200:
        scale = 3200 / max(width, 1)
    if height * scale > 3600:
        scale = min(scale, 3600 / max(height, 1))
    if scale > 1.05:
        gray = gray.resize((int(width * scale), int(height * scale)), Image.Resampling.LANCZOS)

    gray = ImageOps.autocontrast(gray, cutoff=1)
    gray = gray.filter(ImageFilter.SHARPEN)
    return gray


def load_and_validate_image(image_bytes: bytes) -> Image.Image:
    """Validate uploaded image payload and open it safely with Pillow."""
    if not image_bytes:
        raise ValueError("Uploaded image is empty.")
    if len(image_bytes) > MAX_IMAGE_BYTES:
        raise ValueError(f"Image is too large (max {MAX_IMAGE_BYTES // (1024 * 1024)} MB).")

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        img = Image.open(BytesIO(image_bytes))
        fmt = (img.format or "").upper()
        if fmt not in ALLOWED_FORMATS:
            raise ValueError("Unsupported image format. Please paste or upload a PNG, JPG, or WebP screenshot.")
        img.load()
    except Image.DecompressionBombError as exc:
        raise ValueError("Image resolution is too large.") from exc
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError("Could not read image. Please paste a valid screenshot.") from exc

    if img.width * img.height > MAX_IMAGE_PIXELS:
        raise ValueError("Image resolution is too large.")
    return img


def clean_ocr_line(raw: str) -> str:
    """Clean UI artifacts, numbering, durations, and noise from a single OCR line."""
    text = (raw or "").replace("\u00a0", " ").strip()
    if not text:
        return ""

    raw_lower = _MULTI_SPACE_RE.sub(" ", text).strip().lower()
    if (
        raw_lower in _UI_NOISE_PHRASES
        or _DATE_ONLY_RE.match(raw_lower)
        or _VIEWS_ONLY_RE.match(raw_lower)
        or _DURATION_SUMMARY_RE.match(raw_lower)
    ):
        return ""

    text = _URL_RE.sub("", text).strip()
    # Replace bullet/pipe column separators with a clean delimiter
    text = text.replace("•", " · ").replace("◦", " · ")
    text = _MULTI_SPACE_RE.sub(" ", text).strip()

    # Drop leading row indices / bullets repeatedly (e.g. "01. ▶ Blinding Lights")
    for _ in range(3):
        updated = _LEADING_INDEX_RE.sub("", text).strip()
        if updated == text:
            break
        text = updated

    text = _INLINE_EXPLICIT_BADGE_RE.sub("", text).strip()

    # Strip trailing timestamps, relative dates, view counts, and explicit badges
    for _ in range(3):
        updated = _TRAILING_META_RE.sub("", text).strip()
        updated = _EXPLICIT_TAG_RE.sub("", updated).strip()
        updated = _TRAILING_SEPARATORS_RE.sub("", updated).strip()
        if updated == text:
            break
        text = updated

    # Strip any remaining inline timestamps
    text = _TIMESTAMP_RE.sub("", text)
    text = _LEADING_SEPARATORS_RE.sub("", text)
    text = _TRAILING_SEPARATORS_RE.sub("", text)
    # Collapse trailing metadata bullets like "Title · " or "Song · Artist"
    text = re.sub(r"\s*·\s*", " ", text)
    text = _MULTI_SPACE_RE.sub(" ", text).strip()

    if not text:
        return ""

    lower = text.lower()
    if lower in _UI_NOISE_PHRASES:
        return ""
    if _DATE_ONLY_RE.match(lower) or _VIEWS_ONLY_RE.match(lower) or _DURATION_SUMMARY_RE.match(lower):
        return ""

    # Must contain at least 2 real alphanumeric characters and not be pure numbers/punctuation
    alnum_chars = _ALNUM_RE.findall(text)
    if len(alnum_chars) < 2:
        return ""
    if re.fullmatch(r"[\d\s\W]+", text):
        return ""

    # Ignore lines dominated by OCR garbage symbols
    if len(alnum_chars) / max(len(text.replace(" ", "")), 1) < 0.45:
        return ""

    # Ignore pure single-letter/badge leftovers
    if len(text) <= 2 and lower not in {"ok", "om", "hi", "me", "us"}:
        return ""

    return text


def _build_lines_from_tesseract_data(data: dict) -> list[OcrLine]:
    """Group Tesseract word-level output into cleaned lines with vertical bounds."""
    groups: dict[tuple[int, int, int], list[dict]] = {}
    total = len(data.get("text", []))

    for i in range(total):
        word = (data["text"][i] or "").strip()
        if not word:
            continue
        try:
            conf = float(data["conf"][i])
        except (TypeError, ValueError):
            conf = -1.0
        if conf < _MIN_WORD_CONF:
            continue

        key = (
            int(data["block_num"][i]),
            int(data["par_num"][i]),
            int(data["line_num"][i]),
        )
        left = int(data["left"][i])
        top = int(data["top"][i])
        width = int(data["width"][i])
        height = int(data["height"][i])
        groups.setdefault(key, []).append({
            "text": word,
            "left": left,
            "top": top,
            "right": left + width,
            "bottom": top + height,
            "height": height,
        })

    raw_lines: list[OcrLine] = []
    for words in groups.values():
        words.sort(key=lambda w: w["left"])
        # Filter out tiny outlier icons/artifacts sitting inside album thumbnails
        heights = [w["height"] for w in words if w["height"] > 0]
        if not heights:
            continue
        line_h = int(median(heights))
        filtered_words = [
            w for w in words
            if w["height"] >= max(6, int(line_h * 0.45)) or len(w["text"]) >= 3
        ]
        if not filtered_words:
            continue

        joined = " ".join(w["text"] for w in filtered_words)
        cleaned = clean_ocr_line(joined)
        if not cleaned:
            continue

        raw_lines.append(OcrLine(
            text=cleaned,
            top=min(w["top"] for w in filtered_words),
            bottom=max(w["bottom"] for w in filtered_words),
            left=min(w["left"] for w in filtered_words),
            height=max(w["height"] for w in filtered_words),
        ))

    raw_lines.sort(key=lambda ln: (ln.top, ln.left))
    return raw_lines


def pair_track_lines(lines: list[OcrLine]) -> list[str]:
    """
    Convert ordered OCR lines into song search queries.
    Handles both single-line lists ("Song - Artist") and stacked UI layouts
    (Spotify / YouTube Music where the artist sits directly beneath the title).
    """
    if not lines:
        return []

    heights = [ln.height for ln in lines if ln.height > 0]
    median_h = median(heights) if heights else 20.0

    # Calculate gaps between consecutive lines to distinguish intra-row vs inter-row spacing.
    gaps: list[int] = []
    for i in range(len(lines) - 1):
        gaps.append(max(0, lines[i + 1].top - lines[i].bottom))

    # A tight gap looks like title + artist of the same track row.
    tight_threshold = max(int(median_h * 0.72), 10)
    has_two_line_pattern = False
    if len(gaps) >= 3:
        tight_count = sum(1 for g in gaps if g <= tight_threshold)
        wide_count = sum(1 for g in gaps if g > tight_threshold * 1.4)
        has_two_line_pattern = tight_count >= 1 and wide_count >= 1

    queries: list[str] = []
    i = 0
    while i < len(lines) and len(queries) < MAX_OCR_TRACKS:
        curr = lines[i]
        can_pair = False

        if has_two_line_pattern and i + 1 < len(lines):
            nxt = lines[i + 1]
            gap_curr = max(0, nxt.top - curr.bottom)
            gap_next = gaps[i + 1] if i + 1 < len(gaps) else gap_curr + int(median_h)
            left_aligned = abs(nxt.left - curr.left) <= max(int(median_h * 2.5), 40)
            not_already_full = not _HAS_SEPARATOR_RE.search(curr.text) and not _HAS_SEPARATOR_RE.search(nxt.text)
            if (
                left_aligned
                and not_already_full
                and gap_curr <= tight_threshold
                and (gap_next > gap_curr + 4 or nxt.height < curr.height * 0.92)
            ):
                can_pair = True

        if can_pair:
            nxt = lines[i + 1]
            combined = f"{curr.text} {nxt.text}".strip()
            queries.append(combined)
            i += 2
        else:
            queries.append(curr.text)
            i += 1

    # Deduplicate case-insensitively while preserving order.
    deduped: list[str] = []
    seen: set[str] = set()
    for q in queries:
        key = re.sub(r"\s+", " ", q).strip().lower()
        if not key or key in seen:
            continue
        seen.add(key)
        deduped.append(q)
        if len(deduped) >= MAX_OCR_TRACKS:
            break

    return deduped


def extract_track_queries_sync(image_bytes: bytes) -> list[str]:
    """Synchronously validate, preprocess, OCR, and parse song queries from image bytes."""
    if pytesseract is None or Output is None:
        raise OcrUnavailableError("OCR service (pytesseract) is not installed on the server.")

    raw_image = load_and_validate_image(image_bytes)
    processed = preprocess_image(raw_image)

    last_error: Exception | None = None
    for psm in (6, 4):
        try:
            data = pytesseract.image_to_data(
                processed,
                output_type=Output.DICT,
                config=f"--oem 3 --psm {psm}",
                lang="eng",
            )
        except TesseractNotFoundError as exc:
            raise OcrUnavailableError("OCR service (Tesseract) is not installed on the server.") from exc
        except Exception as exc:
            last_error = exc
            logger.warning("Tesseract OCR failed psm=%s error=%s", psm, type(exc).__name__)
            continue

        lines = _build_lines_from_tesseract_data(data)
        queries = pair_track_lines(lines)
        if queries:
            return queries

    if last_error is not None:
        raise ValueError("Failed to analyze screenshot with OCR.") from last_error
    return []


async def extract_track_queries(image_bytes: bytes) -> list[str]:
    """Run Tesseract OCR in a worker thread so the event loop stays responsive."""
    return await asyncio.to_thread(extract_track_queries_sync, image_bytes)
