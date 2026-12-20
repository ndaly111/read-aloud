"""Premium voices: Microsoft's paid Azure voices, paid for with voice credits.

Plan: docs/plans/premium-voices-2026-12.md. Ledger: worker/voice-credits.

A premium request names a voice as "premium:<azure id>" so it can never be
caught by RETIRED_VOICES (which serves e.g. the free Sonia id as Hollie) and
carries the reader's credit code. For each request this module:

  1. charges the code through the ledger's POST /spend (chars = len(text),
     ref = hash of voice + text; the ledger makes a re-read within 24 hours
     free and answers 402 when the code is short),
  2. serves the audio from a disk cache if it has it, otherwise asks Azure,
  3. gives the charge back (POST /release) if Azure fails.

Only one synthesis per ref runs at a time (the ledger contract asks for it).
Premium runs on the mini PC only: Render has no Azure key, so available() is
False there and the client falls back to a free voice.

Leak check: credits are prepaid, so Azure can only bill more than readers paid
through a bug. This module counts characters sent to Azure and characters the
ledger charged, per UTC day, in a small SQLite file next to the cache. When
Azure exceeds charged by more than LEAK_RATIO (after LEAK_FLOOR_CHARS of
slack), premium switches itself off on this server until an admin resets it.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Optional

import httpx

# The launch list from the plan: voices Microsoft pulled from the free Edge
# service. Display names match the Azure voice. Extend after the catalog diff.
PREMIUM_VOICES = {
    "en-GB-SoniaNeural": {"name": "Sonia", "gender": "Female", "locale": "en-GB"},
    "en-GB-LibbyNeural": {"name": "Libby", "gender": "Female", "locale": "en-GB"},
    "en-GB-RyanNeural": {"name": "Ryan", "gender": "Male", "locale": "en-GB"},
    "en-GB-ThomasNeural": {"name": "Thomas", "gender": "Male", "locale": "en-GB"},
    "fr-FR-DeniseNeural": {"name": "Denise", "gender": "Female", "locale": "fr-FR"},
    "fr-FR-HenriNeural": {"name": "Henri", "gender": "Male", "locale": "fr-FR"},
    "de-DE-KatjaNeural": {"name": "Katja", "gender": "Female", "locale": "de-DE"},
    "de-DE-ConradNeural": {"name": "Conrad", "gender": "Male", "locale": "de-DE"},
    "it-IT-ElsaNeural": {"name": "Elsa", "gender": "Female", "locale": "it-IT"},
}
PREFIX = "premium:"

AZURE_KEY = os.environ.get("AZURE_SPEECH_KEY", "")
AZURE_REGION = os.environ.get("AZURE_SPEECH_REGION", "")
CREDITS_URL = os.environ.get("VOICE_CREDITS_URL", "").rstrip("/")
CREDITS_KEY = os.environ.get("VOICE_CREDITS_SERVER_KEY", "")
CACHE_DIR = Path(os.environ.get("PREMIUM_CACHE_DIR", "/home/ubuntu/tts_premium_cache"))
# Must outlast the ledger's free re-read window (REREAD_FREE_SECONDS = 24h), or
# a free re-read becomes an Azure bill nobody paid. 26h covers clock skew.
CACHE_SECONDS = int(os.environ.get("PREMIUM_CACHE_HOURS", "26")) * 3600
CACHE_MAX_BYTES = int(os.environ.get("PREMIUM_CACHE_MAX_MB", "2048")) * 1024 * 1024
SYNTH_TIMEOUT_S = 30
LEAK_RATIO = 1.10
LEAK_FLOOR_CHARS = 20_000


class PremiumError(Exception):
    """Ends a premium request. status is the HTTP status for the client."""

    def __init__(self, status: int, error: str, **extra):
        super().__init__(error)
        self.status = status
        self.body = {"error": error, **extra}


def is_premium(voice: str) -> bool:
    return voice.startswith(PREFIX)


def azure_id(voice: str) -> Optional[str]:
    vid = voice[len(PREFIX):] if is_premium(voice) else None
    return vid if vid in PREMIUM_VOICES else None


def _sdk():
    try:
        import azure.cognitiveservices.speech as speechsdk  # noqa: WPS433
        return speechsdk
    except Exception:
        return None


def configured() -> bool:
    return bool(AZURE_KEY and AZURE_REGION and CREDITS_URL and CREDITS_KEY)


def available() -> bool:
    return configured() and _sdk() is not None and not tripped()


def ref_for(voice: str, text: str) -> str:
    return hashlib.sha256(f"premium|{voice}|{text}".encode("utf-8")).hexdigest()


# ----------------------------------------------------------------------
# Disk cache: one JSON payload per ref, expired by age, capped by size.
# ----------------------------------------------------------------------
_cache_lock = threading.Lock()
_puts_since_sweep = 0


def _cache_path(ref: str) -> Path:
    return CACHE_DIR / f"{ref}.json"


def cache_get(ref: str) -> Optional[bytes]:
    path = _cache_path(ref)
    try:
        if time.time() - path.stat().st_mtime > CACHE_SECONDS:
            return None
        return path.read_bytes()
    except OSError:
        return None


def cache_put(ref: str, payload: bytes) -> None:
    global _puts_since_sweep
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = _cache_path(ref).with_suffix(".tmp")
    tmp.write_bytes(payload)
    os.replace(tmp, _cache_path(ref))
    with _cache_lock:
        _puts_since_sweep += 1
        due = _puts_since_sweep >= 50
        if due:
            _puts_since_sweep = 0
    if due:
        sweep()


def sweep() -> None:
    """Delete expired files, then oldest files until under the size cap."""
    with _cache_lock:
        now = time.time()
        files = []
        for path in CACHE_DIR.glob("*.json"):
            try:
                st = path.stat()
            except OSError:
                continue
            if now - st.st_mtime > CACHE_SECONDS:
                path.unlink(missing_ok=True)
            else:
                files.append((st.st_mtime, st.st_size, path))
        total = sum(size for _, size, _ in files)
        for _, size, path in sorted(files):
            if total <= CACHE_MAX_BYTES:
                break
            path.unlink(missing_ok=True)
            total -= size


# ----------------------------------------------------------------------
# Leak check counters (survive restarts).
# ----------------------------------------------------------------------
_db_lock = threading.Lock()


def _db() -> sqlite3.Connection:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(CACHE_DIR / "premium_usage.db", timeout=5)
    conn.execute("CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, azure_chars INTEGER NOT NULL DEFAULT 0, "
                 "charged_chars INTEGER NOT NULL DEFAULT 0)")
    conn.execute("CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT)")
    return conn


def _today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime())


def _count(column: str, chars: int) -> None:
    with _db_lock:
        conn = _db()
        try:
            conn.execute(f"INSERT INTO usage (day, {column}) VALUES (?, ?) "
                         f"ON CONFLICT(day) DO UPDATE SET {column} = {column} + excluded.{column}", (_today(), chars))
            row = conn.execute("SELECT azure_chars, charged_chars FROM usage WHERE day = ?", (_today(),)).fetchone()
            if row[0] > row[1] * LEAK_RATIO + LEAK_FLOOR_CHARS:
                conn.execute("INSERT OR REPLACE INTO state (k, v) VALUES ('tripped', ?)",
                             (json.dumps({"at": int(time.time()), "day": _today(),
                                          "azure_chars": row[0], "charged_chars": row[1]}),))
                print(f"[premium] LEAK CHECK TRIPPED: azure {row[0]} chars vs charged {row[1]} today; premium off")
            conn.commit()
        finally:
            conn.close()


def tripped() -> Optional[dict]:
    with _db_lock:
        try:
            conn = _db()
        except sqlite3.Error:
            return {"error": "usage db unavailable"}
        try:
            row = conn.execute("SELECT v FROM state WHERE k = 'tripped'").fetchone()
            return json.loads(row[0]) if row else None
        finally:
            conn.close()


def reset_trip() -> None:
    with _db_lock:
        conn = _db()
        try:
            conn.execute("DELETE FROM state WHERE k = 'tripped'")
            conn.commit()
        finally:
            conn.close()


def usage(days: int = 7) -> list:
    with _db_lock:
        conn = _db()
        try:
            return [dict(zip(("day", "azure_chars", "charged_chars"), r)) for r in
                    conn.execute("SELECT day, azure_chars, charged_chars FROM usage ORDER BY day DESC LIMIT ?", (days,))]
        finally:
            conn.close()


# ----------------------------------------------------------------------
# Ledger calls.
# ----------------------------------------------------------------------
async def _ledger(path: str, body: dict) -> httpx.Response:
    async with httpx.AsyncClient(timeout=10) as client:
        return await client.post(CREDITS_URL + path, json=body,
                                 headers={"authorization": "Bearer " + CREDITS_KEY})


async def _spend(code: str, chars: int, ref: str) -> dict:
    try:
        r = await _ledger("/spend", {"code": code, "chars": chars, "ref": ref})
    except httpx.HTTPError as e:
        raise PremiumError(503, "credits_unreachable") from e
    data = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
    if r.status_code == 200 and data.get("ok"):
        return data
    if r.status_code == 402:
        raise PremiumError(402, "not_enough", remaining=data.get("remaining", 0))
    if r.status_code == 404:
        raise PremiumError(404, "unknown_code")
    if r.status_code == 503:
        raise PremiumError(503, "premium_off")
    raise PremiumError(502, "credits_error")


async def _release(code: str, ref: str, token: str) -> None:
    try:
        await _ledger("/release", {"code": code, "ref": ref, "token": token})
    except httpx.HTTPError as e:
        # The charge stays; it shows up as a refund request, never as a leak.
        print(f"[premium] release failed for ref {ref[:12]}: {e}")


# ----------------------------------------------------------------------
# Azure synthesis (blocking; run in a thread).
# ----------------------------------------------------------------------
def azure_synthesize(text: str, voice_id: str) -> dict:
    """Return {audio, boundaries: [(offset_ticks, duration_ticks, word)], duration_ms}."""
    speechsdk = _sdk()
    if speechsdk is None:
        raise RuntimeError("azure speech sdk not installed")
    config = speechsdk.SpeechConfig(subscription=AZURE_KEY, region=AZURE_REGION)
    config.speech_synthesis_voice_name = voice_id
    # Same format Edge returns, so the client plays both the same way.
    config.set_speech_synthesis_output_format(
        speechsdk.SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3)
    synth = speechsdk.SpeechSynthesizer(speech_config=config, audio_config=None)
    boundaries = []

    def on_word(evt):
        if evt.boundary_type == speechsdk.SpeechSynthesisBoundaryType.Word:
            boundaries.append((evt.audio_offset, int(evt.duration.total_seconds() * 10_000_000), evt.text))

    synth.synthesis_word_boundary.connect(on_word)
    result = synth.speak_text_async(text).get()
    if result.reason != speechsdk.ResultReason.SynthesizingAudioCompleted:
        details = getattr(result, "cancellation_details", None)
        raise RuntimeError(f"azure synthesis {result.reason}: {getattr(details, 'error_details', '')}")
    if not result.audio_data:
        raise RuntimeError("azure produced no audio")
    return {"audio": bytes(result.audio_data), "boundaries": boundaries,
            "duration_ms": int(result.audio_duration.total_seconds() * 1000)}


# ----------------------------------------------------------------------
# One premium request.
# ----------------------------------------------------------------------
_ref_locks: dict = {}
_inflight: dict = {}   # ref -> (asyncio.Task, started) still synthesizing after its request timed out
INFLIGHT_GIVE_UP_S = 120   # a synthesis this old is treated as hung; the next request starts afresh


def _lock_for(ref: str) -> asyncio.Lock:
    lock = _ref_locks.get(ref)
    if lock is None:
        if len(_ref_locks) > 10_000:
            for key in [k for k, v in _ref_locks.items() if not v.locked()]:
                _ref_locks.pop(key, None)
        lock = _ref_locks[ref] = asyncio.Lock()
    return lock


async def serve(voice: str, text: str, code: Optional[str], build_payload, run_blocking) -> tuple:
    """Return (payload_bytes, info) or raise PremiumError.

    build_payload(result_dict, text) -> bytes turns a synthesis into the
    /api/tts/timed JSON (the server's own helper, so both paths match).
    run_blocking(fn, *args) -> awaitable runs a blocking call off the event loop.

    Failure rules: Azure answered with an error -> the charge is given back.
    Azure too slow -> the charge stays and the synthesis keeps running; when it
    lands it is cached, so the client's retry (free: same ref within 24h) gets
    it without a second Azure bill.
    """
    voice_id = azure_id(voice)
    if voice_id is None:
        raise PremiumError(400, "unknown_premium_voice")
    if not code:
        raise PremiumError(402, "no_code")
    if not configured() or _sdk() is None:
        raise PremiumError(503, "premium_unavailable_here")
    if tripped():
        raise PremiumError(503, "premium_paused")

    ref = ref_for(voice_id, text)
    async with _lock_for(ref):
        spent = await _spend(code, len(text), ref)
        charged = bool(spent.get("charged"))
        if charged:
            _count("charged_chars", len(text))
        info = {"charged": charged, "remaining": spent.get("remaining")}
        cached = cache_get(ref)
        if cached is not None:
            return cached, {**info, "cache": "hit"}

        task, started = _inflight.get(ref, (None, 0.0))
        if task is not None and time.time() - started > INFLIGHT_GIVE_UP_S:
            task = None
        mine = task is None
        # If this request gives up waiting and Azure then fails, the late
        # failure gives this request's charge back (nobody else will).
        owner = {"waiting": True, "token": spent.get("token") if charged else None}
        if mine:
            async def synthesize():
                try:
                    result = await run_blocking(azure_synthesize, text, voice_id)
                except Exception:
                    if not owner["waiting"] and owner["token"]:
                        await _release(code, ref, owner["token"])
                        _count("charged_chars", -len(text))
                    raise
                _count("azure_chars", len(text))
                payload = build_payload(result, text)
                cache_put(ref, payload)
                return payload
            task = asyncio.ensure_future(synthesize())
            _inflight[ref] = (task, time.time())

            def done(t, ref=ref):
                if _inflight.get(ref, (None,))[0] is t:
                    _inflight.pop(ref, None)
                if not t.cancelled():
                    t.exception()   # mark retrieved; the waiting request already logged it
            task.add_done_callback(done)
        try:
            payload = await asyncio.wait_for(asyncio.shield(task), timeout=SYNTH_TIMEOUT_S)
        except asyncio.TimeoutError as e:
            if mine:
                owner["waiting"] = False
            print(f"[premium] azure slow for ref {ref[:12]}; charge kept, audio will be cached when it lands")
            raise PremiumError(504, "premium_voice_slow") from e
        except Exception as e:
            print(f"[premium] azure failed ({type(e).__name__}: {e})")
            if charged and spent.get("token"):
                await _release(code, ref, spent["token"])
                _count("charged_chars", -len(text))
            raise PremiumError(502, "premium_voice_failed") from e
        return payload, {**info, "cache": "miss"}


def status() -> dict:
    return {"configured": configured(), "sdk": _sdk() is not None, "paused": tripped(),
            "voices": len(PREMIUM_VOICES)}
