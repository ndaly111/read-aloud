#!/usr/bin/env python3
"""Build api/premium_voices.json: every Azure voice readers can buy with credits.

Rule (Nick 12/19): credits unlock ALL of Microsoft's paid voices, not just
Sonia. A voice is in the catalog when it is
  - on Azure's voice list for our region, plain standard neural
    (VoiceType "Neural", id "<locale>-<Name>Neural" - no ":DragonHD..." or
    ":MAI-Voice..." variants, which may bill above the standard rate the
    packs are priced on),
  - generally available (Status "GA"; Preview voices can change or vanish),
  - NOT on the free Edge list (never sell a voice that is free on the site).

Run in the WSL venv with AZURE_SPEECH_KEY / AZURE_SPEECH_REGION set
(listing voices is free; nothing is synthesized):

    python api/build_premium_catalog.py           # writes api/premium_voices.json
    python api/build_premium_catalog.py --check   # exit 1 if the file is stale

Re-run when Microsoft retires or adds voices (selftest_voices.py --live finds
Edge retirements; a retired Edge voice becomes a premium voice here).
The JSON is gitignored by pattern: commit it with `git add -f`.
"""

import asyncio
import json
import os
import sys
import urllib.request
from pathlib import Path

import edge_tts

OUT = Path(__file__).with_name("premium_voices.json")


def azure_voices(key: str, region: str) -> list:
    req = urllib.request.Request(f"https://{region}.tts.speech.microsoft.com/cognitiveservices/voices/list",
                                 headers={"Ocp-Apim-Subscription-Key": key})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def build(azure: list, edge_ids: set) -> dict:
    voices = {}
    for v in azure:
        vid = v["ShortName"]
        if (v.get("VoiceType") != "Neural" or ":" in vid or not vid.endswith("Neural")
                or v.get("Status") != "GA" or vid in edge_ids):
            continue
        voices[vid] = {
            "name": v.get("DisplayName") or vid.split("-")[-1].replace("Neural", ""),
            "gender": v.get("Gender", ""),
            "locale": v["Locale"],
            "locale_name": v.get("LocaleName", v["Locale"]),
        }
    return dict(sorted(voices.items(), key=lambda kv: (kv[1]["locale"], kv[1]["name"])))


def main() -> int:
    key, region = os.environ.get("AZURE_SPEECH_KEY"), os.environ.get("AZURE_SPEECH_REGION")
    if not (key and region):
        print("set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION")
        return 2
    edge_ids = {v["ShortName"] for v in asyncio.run(edge_tts.list_voices())}
    catalog = build(azure_voices(key, region), edge_ids)
    text = json.dumps({"region": region, "voices": catalog}, indent=1, ensure_ascii=False) + "\n"
    if "--check" in sys.argv:
        stale = not OUT.exists() or json.loads(OUT.read_text(encoding="utf-8"))["voices"] != catalog
        print("premium_voices.json is", "STALE" if stale else "current", f"({len(catalog)} voices)")
        return 1 if stale else 0
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT.name}: {len(catalog)} voices, {len({v['locale'] for v in catalog.values()})} locales")
    return 0


if __name__ == "__main__":
    sys.exit(main())
