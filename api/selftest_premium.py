#!/usr/bin/env python3
"""Self-test for premium (paid Azure) voices. No network: the ledger and Azure are fakes.

    python api/selftest_premium.py           # fakes only
    python api/selftest_premium.py --live    # also one real Azure synthesis (needs
                                             # AZURE_SPEECH_KEY + AZURE_SPEECH_REGION; ~60 chars billed)

Checks the money rules from docs/plans/premium-voices-2026-12.md: charge before
Azure, free re-read from the disk cache, give the charge back when Azure fails,
keep it (and cache the late audio) when Azure is slow, one synthesis per text,
and the leak check pausing premium when Azure outruns what readers paid.
"""

import asyncio
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("BACKUP_WARM", "0")

from fastapi.testclient import TestClient  # noqa: E402

import premium_engine as pe  # noqa: E402
import tts_server  # noqa: E402

ORIGIN = "https://read-aloud.com"
CODE = "AAAA-BBBB-CCCC-DDDD"
failures = []


def check(name, cond, detail=""):
    print(f"  [{'ok  ' if cond else 'FAIL'}] {name}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(name)


class FakeLedger:
    """Mimics worker/voice-credits /spend and /release, incl. the 24h free re-read."""

    def __init__(self, chars=10_000):
        self.chars = chars
        self.paid = {}          # ref -> token
        self.calls = []
        self.never_charge = False

    async def __call__(self, path, body):
        self.calls.append((path, dict(body)))
        if body["code"] != CODE:
            return Resp(404, {"ok": False, "error": "unknown_code"})
        if path == "/commit":
            return Resp(200, {"ok": self.paid.get(body["ref"]) == body["token"]})
        if path == "/release":
            if self.paid.get(body["ref"]) == body["token"]:
                del self.paid[body["ref"]]
                self.chars += self.last_chars.pop(body["ref"])
            return Resp(200, {"ok": True})
        if body["ref"] in self.paid or self.never_charge:
            return Resp(200, {"ok": True, "charged": False, "remaining": self.chars})
        if body["chars"] > self.chars:
            return Resp(402, {"ok": False, "error": "not_enough", "remaining": self.chars})
        self.chars -= body["chars"]
        token = f"tok-{len(self.calls)}"
        self.paid[body["ref"]] = token
        self.last_chars = getattr(self, "last_chars", {})
        self.last_chars[body["ref"]] = body["chars"]
        return Resp(200, {"ok": True, "charged": True, "token": token, "remaining": self.chars})


class Resp:
    def __init__(self, status, data):
        self.status_code, self._data = status, data
        self.headers = {"content-type": "application/json"}

    def json(self):
        return self._data


class FakeAzure:
    def __init__(self):
        self.calls = []
        self.fail = False
        self.delay = 0.0
        self.lock = threading.Lock()

    def __call__(self, text, voice_id):
        with self.lock:
            self.calls.append((text, voice_id))
        if self.delay:
            time.sleep(self.delay)
        if self.fail:
            raise RuntimeError("azure says no")
        words = text.split()
        return {"audio": b"ID3fake-mp3", "duration_ms": 300 * len(words),
                "boundaries": [(i * 3_000_000, 2_000_000, w) for i, w in enumerate(words)]}


def fresh():
    """Configure the engine against fakes with an empty cache dir."""
    pe.CACHE_DIR = Path(tempfile.mkdtemp(prefix="premium_cache_"))
    pe.AZURE_KEY, pe.AZURE_REGION = "k", "eastus"
    pe.CREDITS_URL, pe.CREDITS_KEY = "https://credits.test", "server-key"
    pe.SYNTH_TIMEOUT_S = 30
    pe.LEAK_FLOOR_CHARS = 20_000
    pe._sdk = lambda: object()
    pe._inflight.clear()
    pe._ref_locks.clear()
    ledger, azure = FakeLedger(), FakeAzure()
    pe._ledger = ledger
    pe.azure_synthesize = azure
    return ledger, azure


def post(client, text, voice="premium:en-GB-SoniaNeural", code=CODE):
    body = {"text": text, "voice": voice}
    if code is not None:
        body["credit_code"] = code
    return client.post("/api/tts/timed", json=body, headers={"Origin": ORIGIN})


def main():
    tts_server.check_rate_limit = lambda ip: True
    # One event loop for every request, like uvicorn: a synthesis that outlives
    # its request (the slow-Azure cases) must keep running.
    with TestClient(tts_server.app) as client:
        return run_checks(client)


def run_checks(client):
    text = "Sonia is back and she brought friends."

    print("Routing and refusals")
    ledger, azure = fresh()
    pe.AZURE_KEY = ""
    r = post(client, text)
    check("no Azure key (Render) -> 503, ledger untouched", r.status_code == 503 and not ledger.calls, r.text)
    ledger, azure = fresh()
    check("no code -> 402 no_code", post(client, text, code=None).json().get("error") == "no_code")
    check("unknown premium voice -> 400", post(client, text, voice="premium:en-US-Nobody").status_code == 400)
    check("unknown code -> 404", post(client, text, code="ZZZZ-ZZZZ-ZZZZ-ZZZZ").status_code == 404)
    check("refusals never reach Azure", not azure.calls)

    print("Charging and the disk cache")
    ledger, azure = fresh()
    r = post(client, text)
    data = r.json()
    check("first read: 200, engine premium", r.status_code == 200 and data.get("engine") == "premium", r.text[:200])
    check("charge confirmed after audio", [path for path, _ in ledger.calls] == ["/spend", "/commit"])
    check("charged len(text) before Azure", ledger.calls[0][1]["chars"] == len(text) and ledger.chars == 10_000 - len(text))
    check("Azure got the real Sonia id (not RETIRED_VOICES' Hollie)", azure.calls == [(text, "en-GB-SoniaNeural")])
    check("word timings mapped onto the text", len(data.get("words", [])) == len(text.split()))
    check("remaining credits in a header", r.headers.get("x-credits-remaining") == str(10_000 - len(text)))
    check("private cache header (paid audio)", r.headers.get("cache-control", "").startswith("private"))
    r2 = post(client, text)
    check("re-read: served from disk, no second Azure call", r2.status_code == 200 and len(azure.calls) == 1
          and r2.headers.get("x-cache") == "hit")
    check("re-read: no second charge", ledger.chars == 10_000 - len(text))
    check("leak counters: azure == charged", pe.usage()[0]["azure_chars"] == pe.usage()[0]["charged_chars"] == len(text))

    print("Catalog and billing")
    std = [k for k, v in pe.PREMIUM_VOICES.items() if v.get("tier") == "standard"]
    hd = [k for k, v in pe.PREMIUM_VOICES.items() if v.get("tier") == "hd"]
    check("catalog: 30 standard + 21 HD (12/20 languages)", (len(std), len(hd)) == (30, 21), f"{len(std)} + {len(hd)}")
    check("all December retirements are in it", all(v in pe.PREMIUM_VOICES for v in tts_server.RETIRED_VOICES))
    check("a free Edge voice can't be bought", post(client, text, voice="premium:en-US-AriaNeural").status_code == 400)
    check("CJK billed as Azure bills it (x2)", pe.billable_chars("你好，世界。Hi") == 14)
    ledger, azure = fresh()
    r = post(client, text, voice="premium:en-GB-Sonia:DragonHDLatestNeural")
    hd_chars = -(-len(text) * 3 // 2)   # rate 1.5, rounded up
    check("HD voice: charged at its rate (1.5 per character, rounded up)", r.status_code == 200
          and ledger.calls[0][1]["chars"] == hd_chars, str(ledger.calls[:1]))
    check("HD voice: Azure got the HD id", azure.calls[-1][1] == "en-GB-Sonia:DragonHDLatestNeural")
    check("HD voice: leak check counts the same units", pe.usage()[0]["azure_chars"] == pe.usage()[0]["charged_chars"] == hd_chars)

    print("Not enough credits")
    ledger, azure = fresh()
    ledger.chars = 5
    r = post(client, text)
    check("402 not_enough with remaining", r.status_code == 402 and r.json() == {"error": "not_enough", "remaining": 5}, r.text)
    check("no Azure call when short", not azure.calls)

    print("Azure fails -> charge given back")
    ledger, azure = fresh()
    azure.fail = True
    r = post(client, text)
    check("502 premium_voice_failed", r.status_code == 502, r.text)
    check("release sent with the spend token", ledger.calls[-1][0] == "/release" and ledger.chars == 10_000)
    check("charged counter back to zero", pe.usage()[0]["charged_chars"] == 0)

    print("Azure slow -> charge kept, late audio cached, retry free")
    ledger, azure = fresh()
    pe.SYNTH_TIMEOUT_S = 0.2
    azure.delay = 0.6
    r = post(client, text)
    check("504 premium_voice_slow", r.status_code == 504, r.text)
    check("hold pending until audio is ready", all(c[0] == "/spend" for c in ledger.calls) and ledger.chars == 10_000 - len(text))
    time.sleep(0.8)
    check("late success committed", ledger.calls[-1][0] == "/commit")
    r = post(client, text)
    check("retry: cache hit, no second Azure call", r.status_code == 200 and len(azure.calls) == 1, r.text[:200])
    check("retry: not charged again", ledger.chars == 10_000 - len(text))

    print("Azure slow then fails -> the waiting request's charge is given back late")
    ledger, azure = fresh()
    pe.SYNTH_TIMEOUT_S = 0.2
    azure.delay, azure.fail = 0.5, True
    r = post(client, text)
    check("504 first", r.status_code == 504)
    check("retry waits without another hold", post(client, text).status_code == 504 and len(ledger.calls) == 1)
    time.sleep(0.8)
    check("late failure released the charge", ledger.chars == 10_000 and ledger.calls[-1][0] == "/release")

    print("Credit service failures")
    ledger, azure = fresh()
    async def failed_commit(path, body):
        return Resp(503, {}) if path == "/commit" else await ledger(path, body)
    pe._ledger = failed_commit
    check("unconfirmed charge released", post(client, text).status_code == 503 and ledger.chars == 10_000)
    pe._ledger = ledger
    check("retry reuses audio and confirms once", post(client, text).status_code == 200
          and len(azure.calls) == 1 and ledger.chars == 10_000 - len(text))
    ledger, azure = fresh()
    azure.fail = True
    async def failed_release(path, body):
        if path == "/release" and ledger.calls[-1][0] != "failed":
            ledger.calls.append(("failed", {}))
            return Resp(500, {})
        return await ledger(path, body)
    pe._ledger = failed_release
    check("failed release retried", post(client, text).status_code == 502 and ledger.chars == 10_000)

    print("One synthesis per text")
    ledger, azure = fresh()
    azure.delay = 0.3

    async def both():
        build = tts_server._premium_payload

        async def run(fn, *a):
            return await asyncio.to_thread(fn, *a)
        return await asyncio.gather(*[pe.serve("premium:en-GB-SoniaNeural", text, CODE, build, run) for _ in range(3)])
    results = asyncio.run(both())
    check("three parallel requests -> one Azure call", len(azure.calls) == 1, str(len(azure.calls)))
    check("charged once", ledger.chars == 10_000 - len(text) and sum(r[1]["charged"] for r in results) == 1)

    print("Leak check")
    ledger, azure = fresh()
    pe.LEAK_FLOOR_CHARS = 50
    ledger.never_charge = True          # a ledger bug: everything looks paid
    post(client, text)
    post(client, text + " Again.")
    check("Azure outran charges -> paused", pe.tripped() is not None, str(pe.usage()))
    r = post(client, text + " Third.")
    check("paused -> 503 premium_paused, no Azure call", r.status_code == 503 and len(azure.calls) == 2, r.text)
    tok = tts_server.ADMIN_TOKEN = "admin-tok"
    check("admin view shows usage", client.get("/admin/premium", headers={"x-admin-token": tok}).json()["usage"][0]["azure_chars"] > 0)
    check("admin needs the token", client.get("/admin/premium").status_code == 401)
    print("Weekly voice usage")
    import sqlite3
    import hmac
    from datetime import datetime, timezone, timedelta
    from unittest.mock import patch
    path = "/admin/premium/voice-usage"
    key = hmac.digest(pe.CREDITS_KEY.encode(), b"read-aloud/weekly-voice-usage/v1", "sha256").hex()
    headers = {"Authorization": "Bearer " + key}
    check("weekly totals require a scoped header", client.get(path + "?token=" + key).status_code == 401
          and client.get(path, headers={"Authorization": "Bearer " + pe.CREDITS_KEY}).status_code == 401)
    with tempfile.TemporaryDirectory() as tmp, patch.object(tts_server, "USAGE_DB_PATH", str(Path(tmp) / "test.db")):
        db = sqlite3.connect(tts_server.USAGE_DB_PATH)
        db.execute("CREATE TABLE tts_requests(ts TEXT, voice TEXT, char_count INTEGER, cache_hit INTEGER)")
        voice = "premium:en-GB-SoniaNeural"
        for days, name, chars, hit in [(1, voice, 20, 0), (6.99, voice, 5, 0), (7.01, voice, 40, 0),
                                       (1, voice, 90, 1), (1, "en-GB-SoniaNeural", 10, 0), (-1, voice, 50, 0)]:
            ts = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")
            db.execute("INSERT INTO tts_requests VALUES (?,?,?,?)", (ts, name, chars, hit))
        db.commit()
        db.close()
        usage = client.get(path, headers=headers)
        check("weekly generated characters only", usage.json()["chars"] == {"en-GB-SoniaNeural": 25}
              and usage.json()["to"] - usage.json()["from"] == 7 * 86400 and "no-store" in usage.headers["cache-control"])
    with patch.object(tts_server, "USAGE_DB_PATH", None):
        check("missing usage is unavailable", client.get(path, headers=headers).status_code == 503)
    client.post("/admin/premium/resume", headers={"x-admin-token": tok})
    check("resume clears the pause", pe.tripped() is None)

    print("Cache housekeeping")
    ledger, azure = fresh()
    post(client, text)
    files = list(pe.CACHE_DIR.glob("*.json"))
    old = time.time() - pe.CACHE_SECONDS - 60
    os.utime(files[0], (old, old))
    check("expired entry is not served", pe.cache_get(files[0].stem) is None)
    pe.sweep()
    check("sweep deletes expired files", not files[0].exists())
    check("cache outlives the 24h free re-read", pe.CACHE_SECONDS >= 24 * 3600)

    print("Public endpoints")
    voices = client.get("/api/premium/voices").json()
    check("premium voice list uses premium: ids", "premium:en-GB-SoniaNeural" in voices["voices"])
    check("/api/engines reports premium", "premium" in client.get("/api/engines").json())

    print()
    print("FAILED: " + ", ".join(failures) if failures else "All premium checks passed.")
    return 1 if failures else 0


def live():
    """One real Sonia synthesis straight to Azure: audio, word timings, real duration."""
    print("Live Azure check")
    key, region = os.environ.get("AZURE_SPEECH_KEY"), os.environ.get("AZURE_SPEECH_REGION")
    if not (key and region):
        print("  set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION"); return 1
    import importlib
    real = importlib.reload(pe)
    real.AZURE_KEY, real.AZURE_REGION = key, region
    check("SDK installed", real._sdk() is not None)
    sample = "Hello, this is Sonia. I'm back on Read-Aloud."
    out = real.azure_synthesize(sample, "en-GB-SoniaNeural")
    check("audio is MP3", out["audio"][:3] == b"ID3" or out["audio"][:1] == bytes([0xFF]), out["audio"][:8].hex())
    check("word boundaries arrive", len(out["boundaries"]) >= 6, str(out["boundaries"][:3]))
    check("duration looks real", 1500 < out["duration_ms"] < 8000, str(out["duration_ms"]))
    words = tts_server._map_word_offsets(sample, out["boundaries"])
    check("words map onto the text", len(words) >= 6, str(words))
    Path("premium_live_sample.mp3").write_bytes(out["audio"])
    print("  wrote premium_live_sample.mp3 — listen to confirm it is really Sonia")
    return 1 if failures else 0


if __name__ == "__main__":
    code = main()
    if "--live" in sys.argv and not code:
        code = live()
    sys.exit(code)
