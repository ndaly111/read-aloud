#!/usr/bin/env python3
"""
Edge TTS API Server - Provides high-quality neural voices for Read-Aloud.

This server uses Microsoft Edge's free TTS API to generate natural-sounding
speech. Deploy on Render, Railway, or any Python hosting platform.

Usage:
    POST /api/tts
    {
        "text": "Hello world",
        "voice": "en-US-AriaNeural",
        "rate": "+0%",
        "pitch": "+0Hz"
    }

Returns: audio/mpeg stream
"""

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import sqlite3
import time
import unicodedata
from collections import Counter, OrderedDict
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
from functools import lru_cache
from threading import Lock
from typing import Optional

import threading
import edge_tts
import edge_tts.communicate as _edge_communicate
from edge_tts import constants as _edge_constants

# edge-tts 7.2.8 still uses the retired Bing synthesis host, which started
# rejecting every handshake with HTTP 403 in October 2026. Microsoft's new
# speech host accepts the same voice IDs, token and word-timing protocol.
# Match only the old URL so a future edge-tts release keeps its own transport.
# See https://github.com/rany2/edge-tts/pull/491.
if _edge_communicate.WSS_URL.startswith(
    "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?"
):
    _edge_communicate.WSS_URL = (
        "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1"
        f"?Ocp-Apim-Subscription-Key={_edge_constants.TRUSTED_CLIENT_TOKEN}"
    )

try:
    from . import backup_engine          # loaded as the `api` package
    from . import article_extract
    from . import premium_engine
except ImportError:
    import backup_engine                 # run directly from api/
    import article_extract
    import premium_engine
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

# ----------------------------------------------------------------------
# Optional local usage telemetry
# Activated only when TTS_USAGE_DB env var points at a writeable SQLite path.
# Used on the mini PC; left unset on Render fallback so its ephemeral disk
# stays clean. No PII captured (no IPs, no text content, no user identifiers).
# ----------------------------------------------------------------------
USAGE_DB_PATH = os.environ.get("TTS_USAGE_DB")
_usage_lock = Lock()

if USAGE_DB_PATH:
    try:
        _conn = sqlite3.connect(USAGE_DB_PATH, timeout=5)
        _conn.execute("PRAGMA journal_mode=WAL")
        _conn.execute(
            "CREATE TABLE IF NOT EXISTS tts_requests ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "ts TEXT NOT NULL, "
            "voice TEXT NOT NULL, "
            "char_count INTEGER NOT NULL, "
            "cache_hit INTEGER NOT NULL, "
            "duration_ms INTEGER NOT NULL)"
        )
        _conn.execute("CREATE INDEX IF NOT EXISTS idx_tts_requests_ts ON tts_requests(ts)")
        _conn.commit()
        _conn.close()
    except Exception as _e:
        # if init fails, telemetry simply stays disabled — don't block startup
        print(f"[tts] usage telemetry disabled — init error: {_e}")
        USAGE_DB_PATH = None


def _usage_log(voice: str, char_count: int, cache_hit: bool, duration_ms: int) -> None:
    if not USAGE_DB_PATH:
        return
    try:
        with _usage_lock:
            conn = sqlite3.connect(USAGE_DB_PATH, timeout=2)
            conn.execute("PRAGMA busy_timeout=2000")
            conn.execute(
                "INSERT INTO tts_requests (ts, voice, char_count, cache_hit, duration_ms) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    voice,
                    char_count,
                    int(bool(cache_hit)),
                    int(duration_ms),
                ),
            )
            conn.commit()
            conn.close()
    except Exception as e:
        # never let telemetry failure surface to the user
        print(f"[tts] usage_log error: {e}")

@asynccontextmanager
async def _lifespan(app):
    cleanup = asyncio.create_task(premium_engine.maintain_cache()) if premium_engine.configured() else None
    try:
        yield
    finally:
        if cleanup:
            cleanup.cancel()
            with suppress(asyncio.CancelledError):
                await cleanup


app = FastAPI(
    lifespan=_lifespan,
    title="Read-Aloud TTS API",
    description="High-quality text-to-speech using neural voices",
    version="1.0.0"
)

# CORS - allow your domain
ALLOWED_ORIGINS = [
    "https://read-aloud.com",
    "https://www.read-aloud.com",
    "https://ndaly111.github.io",  # GitHub Pages
    "http://localhost:4000",  # Jekyll dev server
    "http://127.0.0.1:4000",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Chars-Remaining", "X-Credits-Remaining", "X-Engine"],
)

ALLOWED_ORIGIN_PREFIXES = tuple(ALLOWED_ORIGINS)

def _origin_allowed(request: Request) -> bool:
    """Allow only browser callers from a known site (Origin or Referer)."""
    origin = request.headers.get("origin", "")
    referer = request.headers.get("referer", "")
    if origin and origin.startswith(ALLOWED_ORIGIN_PREFIXES):
        return True
    if referer and referer.startswith(ALLOWED_ORIGIN_PREFIXES):
        return True
    return False


def _client_ip(request: Request) -> str:
    """Real client IP behind Render's proxy: first hop in X-Forwarded-For."""
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


# Rate limiting (simple in-memory, use Redis in production)
from collections import defaultdict
from datetime import datetime, timedelta

request_counts = defaultdict(list)
RATE_LIMIT = 50  # requests per minute
RATE_WINDOW = 60  # seconds
_sweep_counter = 0
SWEEP_EVERY = 1000


def check_rate_limit(ip: str) -> bool:
    """Simple rate limiting by IP, with amortized sweep of stale buckets."""
    global _sweep_counter
    now = datetime.now()
    cutoff = now - timedelta(seconds=RATE_WINDOW)

    _sweep_counter += 1
    if _sweep_counter >= SWEEP_EVERY:
        _sweep_counter = 0
        for k in list(request_counts.keys()):
            request_counts[k] = [t for t in request_counts[k] if t > cutoff]
            if not request_counts[k]:
                del request_counts[k]

    request_counts[ip] = [t for t in request_counts[ip] if t > cutoff]

    if len(request_counts[ip]) >= RATE_LIMIT:
        return False

    request_counts[ip].append(now)
    return True


class _AudioCache:
    """Thread-safe LRU bytes cache, capped by entry count and total size."""

    def __init__(self, max_entries: int = 100, max_bytes: int = 64 * 1024 * 1024):
        self._d: "OrderedDict[str, bytes]" = OrderedDict()
        self._size = 0
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._lock = Lock()

    def get(self, key: str) -> Optional[bytes]:
        with self._lock:
            if key in self._d:
                self._d.move_to_end(key)
                return self._d[key]
            return None

    def put(self, key: str, value: bytes) -> None:
        with self._lock:
            if key in self._d:
                self._size -= len(self._d[key])
                del self._d[key]
            self._d[key] = value
            self._size += len(value)
            while (len(self._d) > self._max_entries
                   or self._size > self._max_bytes) and self._d:
                _, evicted = self._d.popitem(last=False)
                self._size -= len(evicted)


audio_cache = _AudioCache()


# Available voices (curated list of best neural voices)
VOICES = {
    # English - US
    "en-US-AriaNeural": {"name": "Aria", "gender": "Female", "locale": "en-US", "style": "friendly"},
    "en-US-GuyNeural": {"name": "Guy", "gender": "Male", "locale": "en-US", "style": "newscast"},
    "en-US-JennyNeural": {"name": "Jenny", "gender": "Female", "locale": "en-US", "style": "assistant"},
    "en-US-DavisNeural": {"name": "Davis", "gender": "Male", "locale": "en-US", "style": "calm"},
    "en-US-AmberNeural": {"name": "Amber", "gender": "Female", "locale": "en-US", "style": "warm"},
    "en-US-AnaNeural": {"name": "Ana", "gender": "Female", "locale": "en-US", "style": "child"},
    "en-US-BrandonNeural": {"name": "Brandon", "gender": "Male", "locale": "en-US", "style": "conversational"},
    "en-US-ChristopherNeural": {"name": "Christopher", "gender": "Male", "locale": "en-US", "style": "reliable"},
    "en-US-CoraNeural": {"name": "Cora", "gender": "Female", "locale": "en-US", "style": "positive"},
    "en-US-ElizabethNeural": {"name": "Elizabeth", "gender": "Female", "locale": "en-US", "style": "elegant"},
    "en-US-EricNeural": {"name": "Eric", "gender": "Male", "locale": "en-US", "style": "rational"},
    "en-US-JacobNeural": {"name": "Jacob", "gender": "Male", "locale": "en-US", "style": "casual"},
    "en-US-MichelleNeural": {"name": "Michelle", "gender": "Female", "locale": "en-US", "style": "friendly"},
    "en-US-MonicaNeural": {"name": "Monica", "gender": "Female", "locale": "en-US", "style": "professional"},
    "en-US-SaraNeural": {"name": "Sara", "gender": "Female", "locale": "en-US", "style": "cheerful"},

    # English - UK
    "en-GB-HollieNeural": {"name": "Hollie", "gender": "Female", "locale": "en-GB", "style": "friendly"},
    "en-GB-OliverNeural": {"name": "Oliver", "gender": "Male", "locale": "en-GB", "style": "friendly"},

    # English - Australia
    "en-AU-NatashaNeural": {"name": "Natasha", "gender": "Female", "locale": "en-AU", "style": "friendly"},
    "en-AU-WilliamNeural": {"name": "William", "gender": "Male", "locale": "en-AU", "style": "conversational"},

    # Spanish
    "es-ES-ElviraNeural": {"name": "Elvira", "gender": "Female", "locale": "es-ES", "style": "standard"},
    "es-ES-AlvaroNeural": {"name": "Alvaro", "gender": "Male", "locale": "es-ES", "style": "standard"},
    "es-MX-DaliaNeural": {"name": "Dalia", "gender": "Female", "locale": "es-MX", "style": "standard"},
    "es-MX-JorgeNeural": {"name": "Jorge", "gender": "Male", "locale": "es-MX", "style": "standard"},

    # French
    "fr-FR-YvetteNeural": {"name": "Yvette", "gender": "Female", "locale": "fr-FR", "style": "standard"},
    "fr-FR-YvesNeural": {"name": "Yves", "gender": "Male", "locale": "fr-FR", "style": "standard"},

    # German
    "de-DE-TanjaNeural": {"name": "Tanja", "gender": "Female", "locale": "de-DE", "style": "standard"},
    "de-DE-ChristophNeural": {"name": "Christoph", "gender": "Male", "locale": "de-DE", "style": "standard"},

    # Italian
    "it-IT-IsabellaNeural": {"name": "Isabella", "gender": "Female", "locale": "it-IT", "style": "standard"},
    "it-IT-DiegoNeural": {"name": "Diego", "gender": "Male", "locale": "it-IT", "style": "standard"},

    # Portuguese
    "pt-BR-FranciscaNeural": {"name": "Francisca", "gender": "Female", "locale": "pt-BR", "style": "standard"},
    "pt-BR-AntonioNeural": {"name": "Antonio", "gender": "Male", "locale": "pt-BR", "style": "standard"},

    # Chinese
    "zh-CN-XiaoxiaoNeural": {"name": "Xiaoxiao", "gender": "Female", "locale": "zh-CN", "style": "standard"},
    "zh-CN-YunxiNeural": {"name": "Yunxi", "gender": "Male", "locale": "zh-CN", "style": "standard"},

    # Japanese
    "ja-JP-NanamiNeural": {"name": "Nanami", "gender": "Female", "locale": "ja-JP", "style": "standard"},
    "ja-JP-KeitaNeural": {"name": "Keita", "gender": "Male", "locale": "ja-JP", "style": "standard"},

    # Korean
    "ko-KR-SunHiNeural": {"name": "SunHi", "gender": "Female", "locale": "ko-KR", "style": "standard"},
    "ko-KR-InJoonNeural": {"name": "InJoon", "gender": "Male", "locale": "ko-KR", "style": "standard"},

    # Vietnamese
    "vi-VN-HoaiMyNeural": {"name": "HoaiMy", "gender": "Female", "locale": "vi-VN", "style": "standard"},
    "vi-VN-NamMinhNeural": {"name": "NamMinh", "gender": "Male", "locale": "vi-VN", "style": "standard"},

    # Hindi
    "hi-IN-SwaraNeural": {"name": "Swara", "gender": "Female", "locale": "hi-IN", "style": "standard"},
    "hi-IN-MadhurNeural": {"name": "Madhur", "gender": "Male", "locale": "hi-IN", "style": "standard"},

    # Marathi
    "mr-IN-AarohiNeural": {"name": "Aarohi", "gender": "Female", "locale": "mr-IN", "style": "standard"},
    "mr-IN-ManoharNeural": {"name": "Manohar", "gender": "Male", "locale": "mr-IN", "style": "standard"},
}

# Voices Microsoft has retired from Edge (found 2026-12-16). Its service still
# accepts each old id but speaks it with the voice on the right — measured:
# identical audio and word timings — so the site was presenting e.g. Hollie
# under Sonia's name. Old ids stay accepted (pages already open, cached
# scripts, direct API callers) and are served as the voice that really speaks,
# which also keeps them working if Microsoft ever drops the old ids outright.
# Check for new retirements with: python api/selftest_voices.py --live
RETIRED_VOICES = {
    "en-GB-SoniaNeural": "en-GB-HollieNeural",
    "en-GB-LibbyNeural": "en-GB-HollieNeural",
    "en-GB-RyanNeural": "en-GB-OliverNeural",
    "en-GB-ThomasNeural": "en-GB-OliverNeural",
    "fr-FR-DeniseNeural": "fr-FR-YvetteNeural",
    "fr-FR-HenriNeural": "fr-FR-YvesNeural",
    "de-DE-KatjaNeural": "de-DE-TanjaNeural",
    "de-DE-ConradNeural": "de-DE-ChristophNeural",
    "it-IT-ElsaNeural": "it-IT-IsabellaNeural",
}


def canonical_voice(voice: str) -> str:
    """The voice id that is actually spoken for a requested id."""
    return RETIRED_VOICES.get(voice, voice)


class TTSRequest(BaseModel):
    """TTS request body."""
    text: str = Field(..., min_length=1, max_length=5000, description="Text to convert to speech")
    voice: str = Field(default="en-US-AriaNeural", description="Voice ID")
    rate: str = Field(default="+0%", description="Speed adjustment (e.g., +20%, -10%)")
    pitch: str = Field(default="+0Hz", description="Pitch adjustment (e.g., +5Hz, -10Hz)")


class TimedTTSRequest(BaseModel):
    """Timed TTS request body. No rate/pitch: audio is always synthesized at
    natural speed and the client adjusts tempo via HTMLMediaElement.playbackRate,
    so one cache entry serves every speed setting."""
    text: str = Field(..., min_length=1, max_length=5000, description="Text to convert to speech")
    voice: str = Field(default="en-US-AriaNeural", description="Voice ID")
    engine: str = Field(default="auto", pattern="^(auto|edge|backup)$",
                        description="auto = Edge, falling back to the local backup engine when Edge fails")
    credit_code: Optional[str] = Field(default=None, max_length=40,
                                       description="Voice credits code; required for premium:<voice> ids")


# ----------------------------------------------------------------------
# Edge circuit breaker. Edge failures are usually an upstream outage that
# lasts minutes; without this every segment would burn the full synthesis
# timeout before falling back. After BREAKER_FAILS failures within
# BREAKER_WINDOW_S, requests go straight to the backup engine for BREAKER_OPEN_S, then
# one request is allowed through to probe Edge again.
# ----------------------------------------------------------------------
BREAKER_FAILS = 3
BREAKER_WINDOW_S = 120
BREAKER_OPEN_S = 120
_edge_failures: list = []      # timestamps of recent failures
_edge_open_until: float = 0.0
_fallback_count = 0


def _edge_breaker_open() -> bool:
    return time.time() < _edge_open_until


def _note_edge_failure() -> None:
    global _edge_open_until
    now = time.time()
    _edge_failures.append(now)
    while _edge_failures and now - _edge_failures[0] > BREAKER_WINDOW_S:
        _edge_failures.pop(0)
    if len(_edge_failures) >= BREAKER_FAILS:
        _edge_open_until = now + BREAKER_OPEN_S
        _edge_failures.clear()
        print(f"[tts] Edge breaker OPEN for {BREAKER_OPEN_S}s")


def _note_edge_success() -> None:
    global _edge_open_until
    _edge_failures.clear()
    _edge_open_until = 0.0


# WordBoundary offsets/durations arrive in 100-nanosecond ticks.
TICKS_PER_MS = 10_000

# Healthy 1,200-character segments normally finish in a few seconds. After 20
# seconds the local Piper backup is more useful than waiting on a wedged Edge
# websocket, and still fits inside the client's 30-second primary ceiling.
SYNTH_TIMEOUT_S = 20


def _map_word_offsets(text: str, boundaries: list) -> list:
    """Map spoken WordBoundary events onto character offsets in the source text.

    boundaries: [(offset_ticks, duration_ticks, spoken_word), ...] in spoken order.
    Returns [[t_ms, char_offset], ...] for every boundary word that could be
    located in the source. Edge TTS normalizes some tokens before speaking them
    ("123" -> "one hundred twenty-three", "Dr." -> "Doctor"), so those words
    don't exist in the source; they are skipped and the client interpolates
    between the surrounding anchors. The 200-char window keeps a normalized
    token from false-matching far ahead and derailing the cursor.
    """
    words = []
    lower = text.lower()
    # Lowercasing can expand a character (e.g. U+0130 -> i + combining dot).
    # Keep lookup positions tied to the original text's code points.
    original_positions = [i for i, char in enumerate(text) for _ in char.lower()]
    cursor = 0
    for offset_ticks, _duration_ticks, spoken in boundaries:
        w = (spoken or "").strip().lower()
        if not w:
            continue
        idx = lower.find(w, cursor)
        if idx != -1 and idx - cursor <= 200:
            words.append([offset_ticks // TICKS_PER_MS, original_positions[idx]])
            cursor = idx + len(w)
    return words


# ----------------------------------------------------------------------
# Text a voice cannot read
#
# A voice passes over text written in a script it does not read, and says
# nothing about it: an English voice given English then Arabic returns audio
# and word events for the English only. Text with nothing it can read returns
# no audio at all. (12/27/2026: a reader in Dubai heard 40% of a text and
# wrote "I did not get any audio"; all-foreign text showed "voice temporarily
# unavailable".) Both were probed on every language the site offers.
# ----------------------------------------------------------------------
SKIPPED_MIN_LETTERS = 40  # about one sentence; shorter runs are names and quotes


class NoAudio(RuntimeError):
    """Edge finished the request and sent no audio."""


def _no_audio(error: Exception) -> bool:
    return isinstance(error, (NoAudio, edge_tts.exceptions.NoAudioReceived))


@lru_cache(maxsize=8192)
def _script_of(char: str) -> Optional[str]:
    """Script of a letter ("LATIN", "ARABIC", "CJK", ...); None for anything else."""
    if not unicodedata.category(char).startswith("L"):
        return None
    return unicodedata.name(char, "").split(" ")[0] or None


def _script_letters(text: str) -> Counter:
    counts: Counter = Counter()
    # NFKC folds full-width and styled letters onto the plain ones.
    for char in unicodedata.normalize("NFKC", text):
        script = _script_of(char)
        if script:
            counts[script] += 1
    return counts


def _skipped_text(text: str, boundaries: list) -> tuple:
    """(letters, scripts) of the text that the voice passed over in silence.

    Word events echo the words that were spoken. A script that fills a
    sentence of the text and appears in almost no word event was skipped.
    No word events at all proves nothing either way.
    """
    if not boundaries:
        return 0, []
    spoken = _script_letters(" ".join(b[2] or "" for b in boundaries))
    skipped = {script: n for script, n in _script_letters(text).items()
               if n >= SKIPPED_MIN_LETTERS and spoken[script] < n * 0.2}
    return sum(skipped.values()), sorted(skipped)


# Scripts each language's voices may read. Only used to explain an empty
# answer from Edge, so it errs towards "may read": a wrong entry here keeps
# the ordinary failure path, it never hides a real Edge fault. A language
# missing from the table is never judged.
_ANY_VOICE = {"LATIN", "GREEK"}
VOICE_SCRIPTS = {
    **{lang: _ANY_VOICE for lang in ("en", "es", "pt", "fr", "de", "it", "vi")},
    "hi": _ANY_VOICE | {"DEVANAGARI"},
    "mr": _ANY_VOICE | {"DEVANAGARI"},
    "zh": _ANY_VOICE | {"CJK"},
    "ja": _ANY_VOICE | {"CJK", "HIRAGANA", "KATAKANA", "KATAKANA-HIRAGANA"},
    "ko": _ANY_VOICE | {"HANGUL", "CJK"},
}


def _nothing_readable(text: str, voice: str) -> bool:
    """True when the text holds nothing this voice is known to say: no letter
    in a script it reads, no digit and no symbol (voices read "$", "+", emoji)."""
    scripts = VOICE_SCRIPTS.get(voice.split("-")[0])
    if scripts is None:
        return False
    for char in unicodedata.normalize("NFKC", text):
        kind = unicodedata.category(char)[0]
        if kind in "NS":
            return False
        if kind == "L" and (_script_of(char) or "LATIN") in scripts:
            return False
    return True


def _timed_payload(result: dict, spoken_text: str) -> dict:
    """Serialize all text positions in JavaScript's UTF-16 units.

    Synthesis engines work with Python code-point positions internally. Convert
    only at the API boundary, for Edge and local backup output alike. Existing
    browsers already expect UTF-16 counts; the marker also lets new browsers
    safely consume older servers that still return code-point positions.
    """
    positions = [0]
    for char in spoken_text:
        positions.append(positions[-1] + (2 if ord(char) > 0xFFFF else 1))
    return {
        "words": [[time_ms, positions[offset]] for time_ms, offset in result["words"]],
        "duration_ms": result["duration_ms"],
        "engine": result["engine"],
        "spoken_chars": positions[-1],
        # Letters the voice passed over in silence (another language). The
        # audio is still complete for everything the voice can read.
        "skipped_letters": result.get("skipped_letters", 0),
        "text_units": "utf16",
        "audio": base64.b64encode(result["audio"]).decode("ascii"),
    }


if backup_engine.available() and os.environ.get("BACKUP_WARM", "1") == "1":
    threading.Thread(target=backup_engine.warm, name="backup-warm", daemon=True).start()


@app.get("/")
async def root():
    """Health check endpoint."""
    return {"status": "ok", "service": "Read-Aloud TTS API"}


@app.get("/api/voices")
async def list_voices(locale: Optional[str] = None):
    """List available voices, optionally filtered by locale."""
    if locale:
        filtered = {k: v for k, v in VOICES.items() if v["locale"].startswith(locale)}
        return {"voices": filtered}
    return {"voices": VOICES}


@app.get("/api/voices/{locale}")
async def get_voices_by_locale(locale: str):
    """Get voices for a specific locale (e.g., en-US, es-ES)."""
    filtered = {k: v for k, v in VOICES.items() if v["locale"] == locale or v["locale"].startswith(locale.split("-")[0])}
    if not filtered:
        raise HTTPException(status_code=404, detail=f"No voices found for locale: {locale}")
    return {"voices": filtered}


@app.post("/api/tts")
async def text_to_speech(request: Request, body: TTSRequest):
    """
    Convert text to speech using Edge TTS neural voices.

    Returns an audio/mpeg stream that can be played directly.
    """
    if not _origin_allowed(request):
        raise HTTPException(status_code=403, detail="origin not allowed")

    if not check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Please wait a moment.")

    # Validate voice
    body.voice = canonical_voice(body.voice)
    if body.voice not in VOICES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid voice: {body.voice}. Use GET /api/voices to see available options."
        )

    # Validate rate format
    if not (body.rate.endswith("%") and body.rate[:-1].lstrip("+-").isdigit()):
        raise HTTPException(status_code=400, detail="Invalid rate format. Use +20% or -10%")

    _t0 = time.time()
    char_count = len(body.text)

    cache_key = hashlib.sha256(
        f"{body.text}|{body.voice}|{body.rate}|{body.pitch}".encode("utf-8")
    ).hexdigest()
    cached = audio_cache.get(cache_key)
    if cached is not None:
        _usage_log(body.voice, char_count, True, int((time.time() - _t0) * 1000))
        return StreamingResponse(
            io.BytesIO(cached),
            media_type="audio/mpeg",
            headers={
                "Content-Disposition": "inline",
                "Cache-Control": "public, max-age=3600",
                "X-Cache": "hit",
            },
        )

    # Generate audio
    try:
        communicate = edge_tts.Communicate(
            text=body.text,
            voice=body.voice,
            rate=body.rate,
            pitch=body.pitch
        )

        audio_stream = io.BytesIO()

        async def _synthesize():
            async for chunk in communicate.stream():
                if chunk["type"] == "audio":
                    audio_stream.write(chunk["data"])

        await asyncio.wait_for(_synthesize(), timeout=SYNTH_TIMEOUT_S)

        audio_bytes = audio_stream.getvalue()
        audio_cache.put(cache_key, audio_bytes)
        _usage_log(body.voice, char_count, False, int((time.time() - _t0) * 1000))

        return StreamingResponse(
            io.BytesIO(audio_bytes),
            media_type="audio/mpeg",
            headers={
                "Content-Disposition": "inline",
                "Cache-Control": "public, max-age=3600",
                "X-Cache": "miss",
            },
        )

    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="TTS generation timed out")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"TTS generation failed: {str(e)}")


@app.post("/api/tts/timed")
async def text_to_speech_timed(request: Request, body: TimedTTSRequest):
    """
    Convert text to speech and return audio WITH word-level timings.

    Response JSON:
        audio        base64 MP3
        words        [[t_ms, char_offset], ...] — spoken-word anchors into the
                     submitted text, for timestamp-accurate highlighting/seeking
        duration_ms  approximate audio duration from the last word boundary

    Always synthesized at natural rate; clients change speed via playbackRate.
    """
    if not _origin_allowed(request):
        raise HTTPException(status_code=403, detail="origin not allowed")

    if not check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Please wait a moment.")

    if premium_engine.is_premium(body.voice):
        return await _premium_timed(body)

    body.voice = canonical_voice(body.voice)
    if body.voice not in VOICES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid voice: {body.voice}. Use GET /api/voices to see available options."
        )

    _t0 = time.time()
    char_count = len(body.text)

    cache_key = hashlib.sha256(
        f"timed-utf16|{body.text}|{body.voice}".encode("utf-8")
    ).hexdigest()
    cached = audio_cache.get(cache_key)
    if cached is not None:
        _usage_log(body.voice, char_count, True, int((time.time() - _t0) * 1000))
        return StreamingResponse(
            io.BytesIO(cached),
            media_type="application/json",
            headers={"Cache-Control": "public, max-age=3600", "X-Cache": "hit"},
        )

    # Engine selection: Edge unless it is known-down or the caller asked for
    # the backup. Whatever spoke, the response shape is identical.
    edge_err = None
    result = None
    engine = body.engine
    can_fallback = backup_engine.supports(body.voice)
    if engine == "edge" and _edge_breaker_open():
        # The client asked for this exact voice and has another host to try.
        # Failing fast moves it there now instead of after a 20s timeout, and
        # gives Edge's per-address rate limit a rest (10/29: HTTP 429s).
        raise HTTPException(status_code=503, detail="Edge temporarily unavailable on this server")
    try_edge = engine == "edge" or (engine == "auto" and not (_edge_breaker_open() and can_fallback))

    if try_edge:
        try:
            result = await _edge_timed(body.text, body.voice)
            _note_edge_success()
        except Exception as e:
            if _no_audio(e) and _nothing_readable(body.text, body.voice):
                # Edge is healthy and every host would answer the same: tell
                # the page, instead of a 500 that sends it round the hosts.
                print(f"[tts] nothing readable for {body.voice}: "
                      f"{dict(_script_letters(body.text))}")
                return JSONResponse(status_code=422, content={
                    "code": "unreadable_text",
                    "detail": "The selected voice cannot read this text."})
            edge_err = e
            _note_edge_failure()
            print(f"[tts] Edge failed ({type(e).__name__}: {e}); "
                  f"backup {'available' if can_fallback else 'unavailable'} for {body.voice}")

    spoken_text = body.text
    if result is None and engine != "edge" and can_fallback:
        spoken_text = _fallback_prefix(body.text)
        try:
            result = await asyncio.wait_for(
                run_in_threadpool(backup_engine.synthesize, spoken_text, body.voice),
                timeout=BACKUP_TIMEOUT_S,
            )
            result["engine"] = "backup"
            global _fallback_count
            _fallback_count += 1
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail="Backup voice timed out")
        except Exception as e:
            detail = f"Backup voice failed: {e}"
            if edge_err is not None:
                detail = f"Edge failed ({edge_err}); {detail}"
            raise HTTPException(status_code=500, detail=detail)

    if result is None:
        if isinstance(edge_err, asyncio.TimeoutError):
            raise HTTPException(status_code=504, detail="TTS generation timed out")
        if edge_err is not None:
            raise HTTPException(status_code=500, detail=f"TTS generation failed: {edge_err}")
        raise HTTPException(status_code=503, detail="No voice engine available for this voice")

    if result.get("skipped_letters"):
        print(f"[tts] {body.voice} skipped {result['skipped_letters']} letters "
              f"({', '.join(result.get('skipped_scripts', []))})")
    payload = json.dumps(_timed_payload(result, spoken_text)).encode("utf-8")

    # Only Edge output goes in the cache; a cached backup rendition would keep
    # serving the backup voice for an hour after Edge recovered.
    if result["engine"] == "edge":
        audio_cache.put(cache_key, payload)
    _usage_log(body.voice if result["engine"] == "edge" else f"backup:{body.voice}",
               char_count, False, int((time.time() - _t0) * 1000))

    return StreamingResponse(
        io.BytesIO(payload),
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600", "X-Cache": "miss",
                 "X-Engine": result["engine"]},
    )


def _premium_payload(result: dict, text: str) -> bytes:
    return json.dumps(_timed_payload({
        "audio": result["audio"],
        "words": _map_word_offsets(text, result["boundaries"]),
        "duration_ms": result["duration_ms"],
        "engine": "premium",
    }, text)).encode("utf-8")


async def _premium_timed(body: TimedTTSRequest):
    """Paid Azure voice. Errors are JSON {error, ...}; 402/404/502/503/504 mean
    the client should switch to a free voice (402 also shows "buy more")."""
    _t0 = time.time()
    try:
        payload, info = await premium_engine.serve(
            body.voice, body.text, body.credit_code, _premium_payload, run_in_threadpool)
    except premium_engine.PremiumError as e:
        return JSONResponse(status_code=e.status, content=e.body)
    _usage_log(body.voice, len(body.text), info["cache"] == "hit", int((time.time() - _t0) * 1000))
    return StreamingResponse(
        io.BytesIO(payload),
        media_type="application/json",
        # Private: the response is paid audio for one reader's code.
        headers={"Cache-Control": "private, max-age=3600", "X-Cache": info["cache"], "X-Engine": "premium",
                 "X-Credits-Remaining": str(info.get("remaining") if info.get("remaining") is not None else "")},
    )


@app.get("/api/premium/voices")
async def premium_voices():
    """Premium voice list and whether this server can speak them right now."""
    return {"available": premium_engine.available(),
            "voices": {premium_engine.PREFIX + k: v for k, v in premium_engine.PREMIUM_VOICES.items()}}


BACKUP_TIMEOUT_S = 60
# The backup engine renders on the mini PC's CPU (~5x real time with Piper,
# less when the box is busy). It never renders a whole 1200-char client segment
# at once: it speaks a sentence-bounded prefix and reports `spoken_chars`; the
# client re-segments the remainder and keeps two requests in flight, so the
# first sound arrives in a few seconds.
FALLBACK_MAX_CHARS = int(os.environ.get("FALLBACK_MAX_CHARS", "400"))


def _fallback_prefix(text: str, limit: int = FALLBACK_MAX_CHARS) -> str:
    if len(text) <= limit:
        return text
    window = text[:limit]
    cut = -1
    for m in re.finditer(r"[.!?…]+[\"'”’)]*(?=\s)", window):
        cut = m.end()
    if cut < limit // 3:
        cut = window.rfind(" ")
    if cut < limit // 3:
        cut = limit
    return text[:cut]


async def _edge_timed(text: str, voice: str) -> dict:
    """Synthesize with Edge and return {audio, words, duration_ms, engine}."""
    # boundary="WordBoundary" is required on edge-tts 7.x — the default is
    # SentenceBoundary, which emits no per-word events at all.
    communicate = edge_tts.Communicate(text=text, voice=voice, boundary="WordBoundary")
    audio_stream = io.BytesIO()
    boundaries = []

    async def _synthesize():
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                audio_stream.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                boundaries.append(
                    (chunk.get("offset", 0), chunk.get("duration", 0), chunk.get("text", ""))
                )

    await asyncio.wait_for(_synthesize(), timeout=SYNTH_TIMEOUT_S)
    audio_bytes = audio_stream.getvalue()
    if not audio_bytes:
        raise NoAudio("TTS produced no audio")
    skipped_letters, skipped_scripts = _skipped_text(text, boundaries)
    return {
        "audio": audio_bytes,
        "words": _map_word_offsets(text, boundaries),
        "duration_ms": (boundaries[-1][0] + boundaries[-1][1]) // TICKS_PER_MS if boundaries else None,
        "engine": "edge",
        "skipped_letters": skipped_letters,
        "skipped_scripts": skipped_scripts,
    }


@app.get("/api/engines")
async def engines_status():
    """Which engines are live. Public, tiny, no secrets — for the dashboard and curl."""
    return {
        "edge": {"breaker_open": _edge_breaker_open(),
                 "open_for_s": max(0, int(_edge_open_until - time.time())),
                 "recent_failures": len(_edge_failures)},
        "backup": backup_engine.status(),
        "premium": premium_engine.status(),
        "fallbacks_served": _fallback_count,
    }


class ExtractRequest(BaseModel):
    url: str = Field(..., min_length=8, max_length=2048)


# Separate, tighter budget than speech: each call makes an outbound fetch.
extract_counts = defaultdict(list)
EXTRACT_LIMIT = 10  # per minute per IP


@app.post("/api/extract")
async def extract_article(request: Request, body: ExtractRequest):
    """Fetch a web page and return its article text (reader view)."""
    if not _origin_allowed(request):
        raise HTTPException(status_code=403, detail="origin not allowed")
    ip = _client_ip(request)
    now = time.time()
    extract_counts[ip] = [t for t in extract_counts[ip] if t > now - 60]
    if len(extract_counts[ip]) >= EXTRACT_LIMIT:
        raise HTTPException(status_code=429, detail="Too many links at once. Please wait a moment.")
    extract_counts[ip].append(now)
    if len(extract_counts) > 5000:
        for k in [k for k, v in extract_counts.items() if not v or v[-1] <= now - 60]:
            del extract_counts[k]
    try:
        return await article_extract.fetch_article(body.url)
    except article_extract.ExtractError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@app.get("/api/tts")
async def text_to_speech_get(
    request: Request,
    text: str,
    voice: str = "en-US-AriaNeural",
    rate: str = "+0%",
    pitch: str = "+0Hz"
):
    """GET endpoint for simple TTS (useful for <audio> src)."""
    body = TTSRequest(text=text, voice=voice, rate=rate, pitch=pitch)
    return await text_to_speech(request, body)


# ----------------------------------------------------------------------
# Local-only usage dashboard
# Disabled unless both TTS_USAGE_DB and TTS_ADMIN_TOKEN env vars are set.
# Returns a server-rendered HTML page; no JS, no chart library.
# ----------------------------------------------------------------------
ADMIN_TOKEN = os.environ.get("TTS_ADMIN_TOKEN")

try:
    from .playback_diagnostics import install_diagnostics
except ImportError:
    from playback_diagnostics import install_diagnostics

install_diagnostics(app, os.environ.get("TTS_DIAGNOSTICS_DB") or USAGE_DB_PATH,
                    ALLOWED_ORIGINS, ADMIN_TOKEN)


def _require_admin(request: Request, token: Optional[str]) -> None:
    import hmac
    supplied = token or request.headers.get("x-admin-token", "")
    if not ADMIN_TOKEN or not hmac.compare_digest(supplied, ADMIN_TOKEN):
        raise HTTPException(status_code=401, detail="Unauthorized")


@app.get("/admin/premium")
async def admin_premium(request: Request, token: Optional[str] = None):
    """Leak check: chars sent to Azure vs chars charged, last 7 days, and pause state."""
    _require_admin(request, token)
    return {"status": premium_engine.status(), "usage": premium_engine.usage()}


@app.get("/admin/premium/voice-usage", include_in_schema=False)
def premium_voice_usage(request: Request):
    """Only weekly aggregate text lengths for the private credits dashboard."""
    import hmac
    from contextlib import closing
    from datetime import timedelta
    # The Worker sends a scoped read credential, never the billing or admin key.
    key = premium_engine.CREDITS_KEY
    expected = hmac.digest(key.encode(), b"read-aloud/weekly-voice-usage/v1", "sha256").hex()
    if not key or not hmac.compare_digest(request.headers.get("authorization", "").encode(),
                                          ("Bearer " + expected).encode()):
        raise HTTPException(status_code=401, detail="Unauthorized")
    if not USAGE_DB_PATH:
        raise HTTPException(status_code=503, detail="Usage unavailable")
    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(days=7)
    # Index range over stored UTC strings. Count successful generations once,
    # excluding cache hits and avoiding HD/CJK billing multipliers.
    try:
        with closing(sqlite3.connect(USAGE_DB_PATH, timeout=0.5)) as db:
            rows = db.execute(
                "SELECT voice, SUM(char_count) FROM tts_requests "
                "WHERE ts >= ? AND ts < ? AND cache_hit = 0 AND voice GLOB 'premium:*' "
                "GROUP BY voice", (start.isoformat(), end.isoformat()))
            chars = {v.removeprefix(premium_engine.PREFIX): n for v, n in rows}
    except sqlite3.Error:
        raise HTTPException(status_code=503, detail="Usage unavailable")
    return JSONResponse({"from": int(start.timestamp()), "to": int(end.timestamp()), "chars": chars},
                        headers={"Cache-Control": "private, no-store"})


@app.post("/admin/premium/resume")
async def admin_premium_resume(request: Request, token: Optional[str] = None):
    """Clear a tripped leak check after the cause is understood."""
    _require_admin(request, token)
    premium_engine.reset_trip()
    return {"status": premium_engine.status()}


@app.get("/admin/stats")
async def admin_stats(request: Request, token: Optional[str] = None):
    if not USAGE_DB_PATH or not ADMIN_TOKEN:
        raise HTTPException(status_code=404, detail="Not found")
    supplied = token or request.headers.get("x-admin-token", "")
    # constant-time comparison
    import hmac
    if not hmac.compare_digest(supplied, ADMIN_TOKEN):
        raise HTTPException(status_code=401, detail="Unauthorized")

    conn = sqlite3.connect(USAGE_DB_PATH, timeout=2)
    conn.row_factory = sqlite3.Row

    def q(sql, *args):
        return [dict(r) for r in conn.execute(sql, args).fetchall()]

    today = q(
        "SELECT COUNT(*) AS reqs, COALESCE(SUM(char_count),0) AS chars, "
        "COALESCE(SUM(cache_hit),0) AS hits, COALESCE(AVG(duration_ms),0) AS avg_ms "
        "FROM tts_requests WHERE ts >= datetime('now','-24 hours')"
    )[0]
    all_time = q(
        "SELECT COUNT(*) AS reqs, COALESCE(SUM(char_count),0) AS chars, "
        "MIN(ts) AS first_seen FROM tts_requests"
    )[0]
    daily = q(
        "SELECT date(ts) AS d, COUNT(*) AS n, SUM(char_count) AS chars "
        "FROM tts_requests WHERE ts >= datetime('now','-14 days') "
        "GROUP BY date(ts) ORDER BY d"
    )
    voices = q(
        "SELECT voice, COUNT(*) AS n, SUM(char_count) AS chars "
        "FROM tts_requests WHERE ts >= datetime('now','-7 days') "
        "GROUP BY voice ORDER BY n DESC LIMIT 12"
    )
    buckets = q(
        "SELECT CASE "
        "  WHEN char_count < 100 THEN '<100' "
        "  WHEN char_count < 500 THEN '100-500' "
        "  WHEN char_count < 2000 THEN '500-2k' "
        "  WHEN char_count < 5000 THEN '2k-5k' "
        "  ELSE '5k+' END AS bucket, COUNT(*) AS n "
        "FROM tts_requests WHERE ts >= datetime('now','-7 days') "
        "GROUP BY bucket ORDER BY MIN(char_count)"
    )
    hourly = q(
        "SELECT strftime('%H', ts) AS h, COUNT(*) AS n "
        "FROM tts_requests WHERE ts >= datetime('now','-24 hours') "
        "GROUP BY h ORDER BY h"
    )
    conn.close()

    hit_pct = (today["hits"] / today["reqs"] * 100) if today["reqs"] else 0
    max_daily = max((d["n"] for d in daily), default=1) or 1
    max_hourly = max((h["n"] for h in hourly), default=1) or 1
    max_voice = max((v["n"] for v in voices), default=1) or 1
    max_bucket = max((b["n"] for b in buckets), default=1) or 1

    def bar_row(label, n, total, max_n, extra=""):
        pct = (n / max_n * 100) if max_n else 0
        return (
            f'<tr><td class="lbl">{label}</td>'
            f'<td class="num">{n:,}</td>'
            f'<td class="bar"><span style="width:{pct:.1f}%"></span></td>'
            f'<td class="num">{extra}</td></tr>'
        )

    daily_rows = "".join(bar_row(d["d"], d["n"], None, max_daily, f"{d['chars']:,} ch") for d in daily) or '<tr><td colspan="4" class="muted">No data yet.</td></tr>'
    voice_rows = "".join(bar_row(v["voice"], v["n"], None, max_voice, f"{v['chars']:,} ch") for v in voices) or '<tr><td colspan="4" class="muted">No data yet.</td></tr>'
    bucket_rows = "".join(bar_row(b["bucket"], b["n"], None, max_bucket) for b in buckets) or '<tr><td colspan="3" class="muted">No data yet.</td></tr>'
    hour_rows = "".join(bar_row(h["h"] + ":00", h["n"], None, max_hourly) for h in hourly) or '<tr><td colspan="3" class="muted">No data yet.</td></tr>'

    html = f"""<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><title>Read-Aloud · Usage</title>
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="300">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
@import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400..700&family=Source+Serif+4:wght@400;600&family=Space+Mono:wght@400;700&display=swap');
:root {{
  --paper:#f3ecdd;--surface:#faf4e6;--ink:#1a1c22;--ink-soft:#3f3f3a;
  --ink-faded:#6f6857;--rule:#b8aa8a;--rule-soft:#d6c8a8;--vermilion:#c8341e;
  --shadow:4px 4px 0 0 var(--ink);
}}
body {{font-family:"Source Serif 4",Georgia,serif;background:var(--paper);color:var(--ink);
  margin:0;padding:32px 24px;max-width:980px;margin-left:auto;margin-right:auto;}}
h1 {{font-family:"Fraunces",serif;font-weight:500;font-size:2.2rem;
  letter-spacing:-.02em;margin:0 0 4px;font-variation-settings:"opsz" 144;}}
h1 em {{font-style:italic;color:var(--vermilion);}}
h2 {{font-family:"Fraunces",serif;font-weight:500;font-size:1.2rem;
  margin:32px 0 8px;border-bottom:1px solid var(--ink);padding-bottom:6px;}}
.eyebrow {{font-family:"Space Mono",monospace;font-size:.7rem;
  letter-spacing:.2em;text-transform:uppercase;color:var(--ink-faded);
  margin:0 0 24px;}}
.cards {{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));
  gap:16px;margin:16px 0 24px;}}
.card {{background:var(--surface);border:1px solid var(--ink);box-shadow:var(--shadow);
  padding:16px;}}
.card .lbl {{font-family:"Space Mono",monospace;font-size:.68rem;
  letter-spacing:.2em;text-transform:uppercase;color:var(--ink-faded);
  margin:0 0 6px;}}
.card .val {{font-family:"Fraunces",serif;font-weight:500;font-size:1.8rem;
  letter-spacing:-.02em;line-height:1;font-variation-settings:"opsz" 100;}}
.card .sub {{font-family:"Space Mono",monospace;font-size:.7rem;
  letter-spacing:.05em;color:var(--ink-faded);margin-top:4px;}}
table {{width:100%;border-collapse:collapse;font-family:"Source Serif 4",serif;
  font-size:.95rem;}}
table td {{padding:6px 10px;border-bottom:1px dotted var(--rule-soft);}}
.lbl {{font-family:"Space Mono",monospace;font-size:.78rem;letter-spacing:.04em;
  white-space:nowrap;width:140px;}}
.num {{text-align:right;font-variant-numeric:tabular-nums;color:var(--ink-faded);
  font-family:"Space Mono",monospace;font-size:.78rem;white-space:nowrap;}}
.bar {{width:60%;}}
.bar span {{display:block;height:14px;background:var(--vermilion);
  box-shadow:1px 1px 0 0 var(--ink);}}
.muted {{color:var(--ink-faded);font-style:italic;}}
.foot {{font-family:"Space Mono",monospace;font-size:.7rem;letter-spacing:.06em;
  color:var(--ink-faded);margin-top:32px;padding-top:14px;
  border-top:1px solid var(--ink);}}
</style></head>
<body>
<p class="eyebrow">Read-Aloud · Usage telemetry · auto-refresh 60s</p>
<h1>Who's using the <em>instrument.</em></h1>

<div class="cards">
  <div class="card"><p class="lbl">Last 24 hrs</p><p class="val">{today['reqs']:,}</p><p class="sub">requests</p></div>
  <div class="card"><p class="lbl">Characters</p><p class="val">{today['chars']:,}</p><p class="sub">read aloud</p></div>
  <div class="card"><p class="lbl">Cache hit</p><p class="val">{hit_pct:.0f}%</p><p class="sub">{today['hits']:,} of {today['reqs']:,}</p></div>
  <div class="card"><p class="lbl">Avg latency</p><p class="val">{int(today['avg_ms']):,}<span style="font-size:.5em">ms</span></p><p class="sub">end to end</p></div>
</div>


<h2>Daily, last 14 days</h2>
<table><tbody>{daily_rows}</tbody></table>

<h2>Hourly, last 24 hrs</h2>
<table><tbody>{hour_rows}</tbody></table>

<h2>Top voices, last 7 days</h2>
<table><tbody>{voice_rows}</tbody></table>

<h2>Text length distribution, last 7 days</h2>
<table><tbody>{bucket_rows}</tbody></table>

<p class="foot">All-time: {all_time['reqs']:,} requests, {all_time['chars']:,} characters
since {all_time['first_seen'] or 'never'}. Local mini-PC telemetry; no IPs, no text content.</p>
</body></html>"""

    from fastapi.responses import HTMLResponse
    return HTMLResponse(content=html)


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run(app, host="0.0.0.0", port=port)
