#!/usr/bin/env python3
"""Build api/premium_voices.json: the paid Azure voices readers can buy with credits.

Curated list (Nick 12/19; the full 246-voice diff was "way too many"):
  STANDARD - the voices Microsoft pulled from free Edge in December plus the US
             voices Microsoft features (emotion styles). Rate 1: one credit
             character per billed character.
  HD       - "deluxe" Dragon HD versions of the top voices. Rate HD_RATE: each
             character uses HD_RATE credit characters, because Azure bills HD
             above standard: $22 vs $15 per 1M chars (Azure retail price list,
             "Neural HD Text to Speech", eastus, checked 12/19) = 1.47, so 1.5.
Each id is checked against Azure's live list (must exist, GA) and standard ids
against Edge (never sell a voice that is free on the site).

Run in the WSL venv with AZURE_SPEECH_KEY / AZURE_SPEECH_REGION set
(listing voices is free; nothing is synthesized):

    python api/build_premium_catalog.py           # writes api/premium_voices.json
    python api/build_premium_catalog.py --check   # exit 1 if the file is stale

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


STANDARD = [
    "en-GB-SoniaNeural", "en-GB-LibbyNeural", "en-GB-RyanNeural", "en-GB-ThomasNeural",
    "en-US-DavisNeural", "en-US-JaneNeural", "en-US-JasonNeural", "en-US-NancyNeural", "en-US-SaraNeural",
    "fr-FR-DeniseNeural", "fr-FR-HenriNeural", "it-IT-ElsaNeural", "de-DE-KatjaNeural", "de-DE-ConradNeural",
    # Other site languages (Nick 12/20): a female + male per main accent, none free on Edge.
    "it-IT-BenignoNeural",
    "es-ES-AbrilNeural", "es-ES-DarioNeural", "es-MX-BeatrizNeural", "es-MX-CecilioNeural",
    "pt-BR-ThalitaNeural", "pt-BR-FabioNeural", "pt-PT-FernandaNeural",
    "zh-CN-XiaochenNeural", "zh-CN-YunfengNeural",
    "ja-JP-AoiNeural", "ja-JP-DaichiNeural",
    "ko-KR-JiMinNeural", "ko-KR-BongJinNeural",
    "hi-IN-AartiNeural", "hi-IN-ArjunNeural",
]
HD = [
    "en-GB-Sonia:DragonHDLatestNeural", "en-GB-Ryan:DragonHDLatestNeural",
    "en-US-Davis:DragonHDLatestNeural", "en-US-Jane:DragonHDLatestNeural", "en-US-Ava:DragonHDLatestNeural",
    # Other languages (12/20). Plain DragonHDLatest only (same HD meter); no Flash/Omni variants.
    "fr-FR-Vivienne:DragonHDLatestNeural", "fr-FR-Remy:DragonHDLatestNeural",
    "de-DE-Seraphina:DragonHDLatestNeural", "de-DE-Florian:DragonHDLatestNeural",
    "it-IT-Isabella:DragonHDLatestNeural", "it-IT-Alessio:DragonHDLatestNeural",
    "es-ES-Ximena:DragonHDLatestNeural", "es-ES-Tristan:DragonHDLatestNeural",
    "pt-BR-Thalita:DragonHDLatestNeural", "pt-BR-Macerio:DragonHDLatestNeural",
    "zh-CN-Xiaochen:DragonHDLatestNeural", "zh-CN-Yunfan:DragonHDLatestNeural",
    "ja-JP-Nanami:DragonHDLatestNeural", "ja-JP-Masaru:DragonHDLatestNeural",
    "ko-KR-SunHi:DragonHDLatestNeural", "ko-KR-Hyunsu:DragonHDLatestNeural",
]
HD_RATE = 1.5


def build(azure: list, edge_ids: set) -> dict:
    live = {v["ShortName"]: v for v in azure}
    voices, problems = {}, []
    for vid in STANDARD + HD:
        v = live.get(vid)
        hd = vid in HD
        if v is None or v.get("Status") != "GA":
            problems.append(f"{vid}: {'missing' if v is None else v.get('Status')} on Azure")
            continue
        if not hd and vid in edge_ids:
            problems.append(f"{vid}: free on Edge, not sold")
            continue
        name = v.get("DisplayName") or vid.split("-")[2].split(":")[0].replace("Neural", "")
        voices[vid] = {"name": name + (" HD" if hd else ""), "gender": v.get("Gender", ""),
                       "locale": v["Locale"], "locale_name": v.get("LocaleName", v["Locale"]),
                       "tier": "hd" if hd else "standard", "rate": HD_RATE if hd else 1}
    for p in problems:
        print("skipped", p)
    return voices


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
    hd = sum(v["tier"] == "hd" for v in catalog.values())
    print(f"wrote {OUT.name}: {len(catalog) - hd} standard + {hd} HD voices")
    return 0


if __name__ == "__main__":
    sys.exit(main())
