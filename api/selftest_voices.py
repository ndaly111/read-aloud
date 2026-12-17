#!/usr/bin/env python3
"""Self-test for the voice table: retired Edge voices and the site's menu.

Microsoft retires Edge voices without notice. Its service keeps accepting the
old id but speaks it with a different voice, so the site ends up presenting
one voice under another's name (2026-12-16: "Sonia" was really Hollie).

    python api/selftest_voices.py          # unit checks only (no network)
    python api/selftest_voices.py --live   # + compare with Microsoft's live voice list

Run --live whenever a reader says a voice sounds wrong or different.
"""

import asyncio
import re
import sys
from pathlib import Path

sys.path.insert(0, __file__.rsplit("/", 1)[0].rsplit("\\", 1)[0])

import backup_engine
import tts_server

ROOT = Path(__file__).resolve().parent.parent


def check(name, cond, detail=""):
    status = "ok  " if cond else "FAIL"
    print(f"  [{status}] {name}" + (f" — {detail}" if detail and not cond else ""))
    return cond


def site_voice_ids():
    """Voice ids offered in the site's voice menu (readaloud.js NEURAL_VOICES)."""
    source = (ROOT / "readaloud.js").read_text(encoding="utf-8")
    start = source.index("const NEURAL_VOICES")
    block = source[start:source.index("};", start)]
    return re.findall(r"id:\s*'([^']+)'", block)


def unit_checks():
    ok = True
    retired = getattr(tts_server, "RETIRED_VOICES", {})
    canonical = getattr(tts_server, "canonical_voice", lambda v: v)
    site = site_voice_ids()

    ok &= check("retired table lists Sonia", "en-GB-SoniaNeural" in retired)
    ok &= check("Sonia is served as Hollie",
                canonical("en-GB-SoniaNeural") == "en-GB-HollieNeural",
                canonical("en-GB-SoniaNeural"))
    ok &= check("a current voice is left alone",
                canonical("en-US-AriaNeural") == "en-US-AriaNeural")
    ok &= check("an unknown voice is left alone (still rejected later)",
                canonical("xx-XX-NopeNeural") == "xx-XX-NopeNeural")

    bad = [f"{old}->{new}" for old, new in retired.items() if new not in tts_server.VOICES]
    ok &= check("every replacement is a voice the server accepts", not bad, ", ".join(bad))
    chained = [old for old, new in retired.items() if new in retired]
    ok &= check("no replacement is itself retired", not chained, ", ".join(chained))
    listed = [old for old in retired if old in tts_server.VOICES]
    ok &= check("retired voices are not advertised by /api/voices", not listed, ", ".join(listed))

    stale = [v for v in site if v in retired]
    ok &= check("site menu offers no retired voice", not stale, ", ".join(stale))
    unknown = [v for v in site if v not in tts_server.VOICES]
    ok &= check("site menu offers only voices the server accepts", not unknown, ", ".join(unknown))

    # Every retired voice on the site had a Piper backup; its replacement must too.
    lost = sorted(new for new in set(retired.values())
                  if new in site and new not in backup_engine.VOICE_MAP)
    ok &= check("replacements on the site keep a backup voice", not lost, ", ".join(lost))
    orphan = [v for v in backup_engine.VOICE_MAP if v not in tts_server.VOICES]
    ok &= check("backup map only names voices the server accepts", not orphan, ", ".join(orphan))
    return ok


async def live_checks():
    import edge_tts
    listed = {v["ShortName"] for v in await edge_tts.list_voices()}
    gone = [v for v in site_voice_ids() if v not in listed]
    return check("every site voice is in Microsoft's live list", not gone,
                 "retired by Microsoft: " + ", ".join(gone))


def main():
    print("voice table:")
    ok = unit_checks()
    if "--live" in sys.argv:
        print("live:")
        ok &= asyncio.run(live_checks())
    print("PASS" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
