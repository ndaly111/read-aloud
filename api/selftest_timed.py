#!/usr/bin/env python3
"""Self-test for the /api/tts/timed word-timing pipeline.

Run from the api/ directory (or repo root) inside the venv:

    python api/selftest_timed.py          # unit checks only (no network)
    python api/selftest_timed.py --live   # + real Edge TTS synthesis round-trip

No pytest dependency on purpose — this repo has no test infra and the API
requirements stay untouched.
"""

import asyncio
import sys

sys.path.insert(0, __file__.rsplit("/", 1)[0].rsplit("\\", 1)[0])

from tts_server import TICKS_PER_MS, _map_word_offsets, _timed_payload


def t(ms):
    return ms * TICKS_PER_MS


def check(name, cond, detail=""):
    status = "ok  " if cond else "FAIL"
    print(f"  [{status}] {name}" + (f" — {detail}" if detail and not cond else ""))
    return cond


def unit_checks():
    print("Unit checks: _map_word_offsets")
    ok = True

    # Plain sentence: every word maps, offsets are the char positions.
    text = "The quick brown fox jumps."
    b = [(t(0), t(200), "The"), (t(250), t(200), "quick"), (t(500), t(200), "brown"),
         (t(750), t(200), "fox"), (t(1000), t(300), "jumps")]
    words = _map_word_offsets(text, b)
    ok &= check("plain sentence maps all words", len(words) == 5, str(words))
    ok &= check("char offsets correct", [w[1] for w in words] == [0, 4, 10, 16, 20], str(words))
    ok &= check("times in ms", [w[0] for w in words] == [0, 250, 500, 750, 1000], str(words))

    # Repeated words advance the cursor, not re-match the first occurrence.
    text = "go go go"
    b = [(t(0), t(100), "go"), (t(200), t(100), "go"), (t(400), t(100), "go")]
    words = _map_word_offsets(text, b)
    ok &= check("repeated words advance", [w[1] for w in words] == [0, 3, 6], str(words))

    # Normalized token ("2026" spoken as words) is skipped, following words recover.
    text = "In 2026 we shipped it."
    b = [(t(0), t(100), "In"), (t(150), t(300), "twenty"), (t(450), t(300), "twenty-six"),
         (t(800), t(100), "we"), (t(950), t(200), "shipped"), (t(1200), t(100), "it")]
    words = _map_word_offsets(text, b)
    ok &= check("normalized number skipped", [w[1] for w in words] == [0, 8, 11, 19], str(words))

    # A skipped token must not false-match far ahead (window guard).
    text = "Price: 100. " + "x" * 300 + " one more thing"
    b = [(t(0), t(100), "Price"), (t(200), t(300), "one hundred"), (t(600), t(100), "one")]
    words = _map_word_offsets(text, b)
    # "one hundred" isn't in the text; bare "one" appears 300+ chars ahead — outside
    # the window from cursor (after "Price"), so it must be skipped too.
    ok &= check("window guard blocks far match", [w[1] for w in words] == [0], str(words))

    # Case-insensitive match.
    text = "HELLO world"
    b = [(t(0), t(100), "hello"), (t(200), t(100), "World")]
    words = _map_word_offsets(text, b)
    ok &= check("case-insensitive", [w[1] for w in words] == [0, 6], str(words))

    # CJK: boundary text is a substring of the source (no spaces).
    text = "今日は良い天気です。"
    b = [(t(0), t(300), "今日は"), (t(300), t(300), "良い"), (t(600), t(300), "天気です")]
    words = _map_word_offsets(text, b)
    ok &= check("CJK substrings map", [w[1] for w in words] == [0, 3, 5], str(words))

    # Monotonic char offsets guaranteed by cursor advance.
    ok &= check("offsets monotonic", all(a[1] < b_[1] for a, b_ in zip(words, words[1:])))

    text = "\U0001f680 Hello \U00020bb7 world"
    b = [(t(0), t(100), "Hello"), (t(200), t(100), "world")]
    words = _map_word_offsets(text, b)
    result = {"audio": b"synthetic", "words": words, "engine": "edge", "duration_ms": 300}
    payload = _timed_payload(result, text)
    ok &= check("API declares UTF-16 units", payload["text_units"] == "utf16")
    ok &= check("emoji and supplementary CJK count as two units",
                payload["spoken_chars"] == len(text.encode("utf-16-le")) // 2)
    ok &= check("word anchors use browser positions", [w[1] for w in payload["words"]] == [3, 12], str(payload["words"]))
    ok &= check("conversion does not mutate internal engine positions", [w[1] for w in words] == [2, 10])
    backup_payload = _timed_payload({**result, "engine": "backup"}, text)
    ok &= check("backup uses identical text units", backup_payload["words"] == payload["words"])
    for text in ["Hello world", "Cafe\u0301", "\U0001f469\u200d\U0001f4bb works", "\U0001D400 math"]:
        payload = _timed_payload({**result, "words": []}, text)
        ok &= check("Unicode count round trip " + ascii(text),
                    payload["spoken_chars"] == len(text.encode("utf-16-le")) // 2)

    words = _map_word_offsets("\u0130stanbul world", [(t(0), t(100), "world")])
    ok &= check("lowercase expansion preserves original position", words == [[0, 9]], str(words))
    return ok


EN = "The committee met on Tuesday to review the plans for the new library and the garden. "
AR = "\u0627\u062c\u062a\u0645\u0639\u062a \u0627\u0644\u0644\u062c\u0646\u0629 \u064a\u0648\u0645 \u0627\u0644\u062b\u0644\u0627\u062b\u0627\u0621 \u0644\u0645\u0631\u0627\u062c\u0639\u0629 \u062e\u0637\u0637 \u0627\u0644\u0645\u0643\u062a\u0628\u0629 \u0627\u0644\u062c\u062f\u064a\u062f\u0629 \u0648\u0627\u0644\u062d\u062f\u064a\u0642\u0629. "
ZH = "\u59d4\u5458\u4f1a\u661f\u671f\u4e8c\u5f00\u4f1a\u5ba1\u67e5\u65b0\u56fe\u4e66\u9986\u548c\u82b1\u56ed\u7684\u8ba1\u5212\uff0c\u5927\u5bb6\u90fd\u540c\u610f\u9605\u89c8\u5ba4\u5e94\u8be5\u671d\u5411\u82b1\u56ed\u3002"
JA_KANA = "\u307f\u3093\u306a\u304c\u3055\u3093\u305b\u3044\u3057\u307e\u3057\u305f\u3002\u3042\u305f\u3089\u3057\u3044\u3068\u3057\u3087\u304b\u3093\u3068\u306b\u308f\u306e\u3051\u3044\u304b\u304f\u3092\u3051\u3093\u3068\u3046\u3057\u307e\u3057\u305f\u3002\u307f\u3093\u306a\u304c\u3055\u3093\u305b\u3044\u3057\u307e\u3057\u305f\u3002"
KO = "\uc704\uc6d0\ud68c\ub294 \ud654\uc694\uc77c\uc5d0 \ubaa8\uc5ec \uc0c8 \ub3c4\uc11c\uad00\uacfc \uc815\uc6d0 \uacc4\ud68d\uc744 \uac80\ud1a0\ud588\uc2b5\ub2c8\ub2e4. \ubaa8\ub450\uac00 \ub3d9\uc758\ud588\uc2b5\ub2c8\ub2e4. "
HI = "\u0938\u092e\u093f\u0924\u093f \u0928\u0947 \u092e\u0902\u0917\u0932\u0935\u093e\u0930 \u0915\u094b \u0928\u0908 \u0932\u093e\u0907\u092c\u094d\u0930\u0947\u0930\u0940 \u0914\u0930 \u092c\u0917\u0940\u091a\u0947 \u0915\u0940 \u092f\u094b\u091c\u0928\u093e\u0913\u0902 \u0915\u0940 \u0938\u092e\u0940\u0915\u094d\u0937\u093e \u0915\u0947 \u0932\u093f\u090f \u092c\u0948\u0920\u0915 \u0915\u0940\u0964 "
EL = "\u0397 \u03b5\u03c0\u03b9\u03c4\u03c1\u03bf\u03c0\u03ae \u03c3\u03c5\u03bd\u03b5\u03b4\u03c1\u03af\u03b1\u03c3\u03b5 \u03c4\u03b7\u03bd \u03a4\u03c1\u03af\u03c4\u03b7 \u03b3\u03b9\u03b1 \u03bd\u03b1 \u03b5\u03be\u03b5\u03c4\u03ac\u03c3\u03b5\u03b9 \u03c4\u03b1 \u03c3\u03c7\u03ad\u03b4\u03b9\u03b1 \u03c4\u03b7\u03c2 \u03bd\u03ad\u03b1\u03c2 \u03b2\u03b9\u03b2\u03bb\u03b9\u03bf\u03b8\u03ae\u03ba\u03b7\u03c2. "


def spoken(text):
    """Word events as Edge sends them for the words it actually said."""
    return [(t(i * 300), t(200), w) for i, w in enumerate(text.split())]


def letters(text):
    return sum(1 for c in text if c.isalpha())


def skipped_checks():
    """A voice passes over text in a script it cannot read, and says nothing
    about it (12/27/2026: an English voice read 40% of a reader's text)."""
    from tts_server import _skipped_text, _nothing_readable
    print("Unit checks: text the voice cannot read")
    ok = True

    ok &= check("all spoken: nothing skipped", _skipped_text(EN * 3, spoken(EN * 3)) == (0, []))
    got = _skipped_text(EN * 2 + AR * 4, spoken(EN * 2))
    ok &= check("English voice, English then Arabic: the Arabic is counted",
                got == (letters(AR * 4), ["ARABIC"]), str(got))
    got = _skipped_text((EN + AR) * 3, spoken(EN * 3))
    ok &= check("alternating paragraphs are counted too", got == (letters(AR * 3), ["ARABIC"]), str(got))
    got = _skipped_text(ZH * 2 + JA_KANA, spoken(ZH * 2))
    ok &= check("Chinese voice skips Japanese kana", got == (letters(JA_KANA), ["HIRAGANA"]), str(got))
    got = _skipped_text(EN * 2 + AR * 2 + KO * 2, spoken(EN * 2))
    ok &= check("two skipped scripts add up", got == (letters(AR * 2 + KO * 2), ["ARABIC", "HANGUL"]), str(got))

    ok &= check("a foreign name or short quote is not worth a warning",
                _skipped_text(EN * 3 + "\u0645\u0631\u062d\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645 \u064a\u0627 \u0635\u062f\u064a\u0642\u064a", spoken(EN * 3)) == (0, []))
    ok &= check("Greek that was spoken is not skipped",
                _skipped_text(EN + EL * 2, spoken(EN + EL * 2)) == (0, []))
    ok &= check("Hindi voice reading English is not skipped",
                _skipped_text(HI * 2 + EN * 2, spoken(HI * 2 + EN * 2)) == (0, []))
    numbers = "Dr. Smith paid $1,234.56 on 12/27/2026 for 17 items, per St. John's Rd. memo no. 42. " * 3
    said = "Doctor Smith paid one thousand dollars on December twenty seventh for seventeen items per Saint John's Road memo number forty two " * 3
    ok &= check("numbers and abbreviations spoken as other words are not skipped",
                _skipped_text(numbers, spoken(said)) == (0, []))
    import unicodedata
    fr = "Le comit\u00e9 s'est r\u00e9uni pour \u00e9tudier les projets de la biblioth\u00e8que tr\u00e8s \u00e9l\u00e9gante. " * 3
    ok &= check("decomposed accents are not skipped",
                _skipped_text(unicodedata.normalize("NFD", fr), spoken(fr)) == (0, []))
    wide = "\uff34\uff28\uff25\u3000\uff23\uff2f\uff2d\uff2d\uff29\uff34\uff34\uff25\uff25\u3000\uff2d\uff25\uff34\u3000\uff2f\uff2e\u3000\uff34\uff35\uff25\uff33\uff24\uff21\uff39\u3000\uff34\uff2f\u3000\uff32\uff25\uff36\uff29\uff25\uff37\u3000\uff34\uff28\uff25\u3000\uff30\uff2c\uff21\uff2e\uff33"
    ok &= check("full-width letters count as the plain ones",
                _skipped_text(wide, spoken("THE COMMITTEE MET ON TUESDAY TO REVIEW THE PLANS")) == (0, []))
    ok &= check("no word events at all proves nothing", _skipped_text(EN * 2 + AR * 4, []) == (0, []))
    ok &= check("digits only: nothing to skip", _skipped_text("12345 67890 2026", spoken("2026")) == (0, []))

    aria, hindi, chinese, japanese, korean = ("en-US-AriaNeural", "hi-IN-SwaraNeural",
        "zh-CN-XiaoxiaoNeural", "ja-JP-NanamiNeural", "ko-KR-SunHiNeural")
    for name, text, voice, expected in [
        ("Arabic for an English voice", AR * 4, aria, True),
        ("Chinese for an English voice", ZH, aria, True),
        ("punctuation only", "!!! ??? ... --- *** !!!", aria, True),
        ("English for an English voice", EN, aria, False),
        ("one English word among Arabic", AR + "BBC " + AR, aria, False),
        ("digits (voices read them)", "12345 67890", aria, False),
        ("emoji (voices read them)", "\U0001f600 \U0001f389", aria, False),
        ("Greek for an English voice (Aria reads it)", EL, aria, False),
        ("full-width English", "\uff28\uff25\uff2c\uff2c\uff2f\u3000\uff37\uff2f\uff32\uff2c\uff24", aria, False),
        ("Arabic for a Hindi voice", AR, hindi, True),
        ("English for a Hindi voice", EN, hindi, False),
        ("Hindi for a Hindi voice", HI, hindi, False),
        ("kana for a Chinese voice", JA_KANA, chinese, True),
        ("Korean for a Japanese voice", KO, japanese, True),
        ("kana for a Japanese voice", JA_KANA, japanese, False),
        ("Chinese for a Korean voice (it reads hanja)", ZH, korean, False),
        ("a language this table does not know", ZH, "ar-SA-ZariyahNeural", False),
    ]:
        got = _nothing_readable(text, voice)
        ok &= check(f"nothing readable? {name} -> {expected}", got is expected, str(got))
    return ok


def endpoint_checks():
    """The timed endpoint: say how much was skipped, and answer 422 instead of
    a server error when the voice has nothing to say for the text."""
    import edge_tts
    import tts_server
    from starlette.testclient import TestClient
    print("Endpoint checks: /api/tts/timed with a scripted Edge")
    ok = True
    client = TestClient(tts_server.app)
    headers = {"Origin": "https://read-aloud.com"}
    real = tts_server._edge_timed
    state = {}

    async def fake(text, voice):
        if state.get("raise"):
            raise state["raise"]
        return {"audio": b"x" * 500, "words": [[0, 0]], "duration_ms": 900, "engine": "edge",
                **state.get("extra", {})}

    def post(text):
        return client.post("/api/tts/timed", headers=headers,
                           json={"text": text, "voice": "en-US-AriaNeural", "engine": "edge"})

    tts_server._edge_timed = fake
    try:
        state.update({"raise": None, "extra": {}})
        r = post("An ordinary sentence, number one.")
        ok &= check("plain reading reports nothing skipped",
                    r.status_code == 200 and r.json().get("skipped_letters") == 0, r.text[:200])

        state["extra"] = {"skipped_letters": 220, "skipped_scripts": ["ARABIC"]}
        r = post("An ordinary sentence, number two. " + AR)
        ok &= check("skipped letters reach the browser",
                    r.status_code == 200 and r.json().get("skipped_letters") == 220, r.text[:200])
        ok &= check("the reading is still called complete (old pages keep playing)",
                    r.json().get("spoken_chars") == len("An ordinary sentence, number two. " + AR))

        state.update({"raise": edge_tts.exceptions.NoAudioReceived("no audio"), "extra": {}})
        tts_server._edge_failures.clear()
        r = post(AR * 2)
        ok &= check("nothing readable -> 422 unreadable_text",
                    r.status_code == 422 and r.json().get("code") == "unreadable_text", f"{r.status_code} {r.text[:200]}")
        ok &= check("422 carries a plain message", isinstance(r.json().get("detail"), str), r.text[:200])
        ok &= check("an unreadable text is not an Edge failure", len(tts_server._edge_failures) == 0)

        r = post("English text that Edge returned no audio for.")
        ok &= check("no audio for readable text stays a server error (failover still runs)",
                    r.status_code == 500, f"{r.status_code} {r.text[:200]}")
        ok &= check("and it counts against Edge", len(tts_server._edge_failures) == 1)

        state["raise"] = RuntimeError("websocket closed")
        tts_server._edge_failures.clear()
        r = post(AR * 3)
        ok &= check("a real Edge failure on foreign text stays a server error",
                    r.status_code == 500, f"{r.status_code} {r.text[:200]}")
    finally:
        tts_server._edge_timed = real
        tts_server._edge_failures.clear()
    return ok


async def live_check():
    import edge_tts
    print("Live check: real Edge TTS synthesis with word boundaries")
    text = ("Read-Aloud converts text to natural speech. "
            "In 2026 the reader got word-accurate highlighting, "
            "so every spoken word lights up exactly on time.")
    communicate = edge_tts.Communicate(text=text, voice="en-US-AriaNeural",
                                       boundary="WordBoundary")
    audio = bytearray()
    boundaries = []
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            audio.extend(chunk["data"])
        elif chunk["type"] == "WordBoundary":
            boundaries.append((chunk.get("offset", 0), chunk.get("duration", 0),
                               chunk.get("text", "")))

    ok = True
    ok &= check("audio produced", len(audio) > 10_000, f"{len(audio)} bytes")
    ok &= check("boundaries emitted", len(boundaries) >= 20, f"{len(boundaries)} boundaries")
    offs = [b[0] for b in boundaries]
    ok &= check("boundary times monotonic", all(a <= b_ for a, b_ in zip(offs, offs[1:])))

    words = _map_word_offsets(text, boundaries)
    ok &= check("most words mapped", len(words) >= 0.8 * len(boundaries),
                f"{len(words)}/{len(boundaries)} mapped")
    chars = [w[1] for w in words]
    ok &= check("mapped offsets monotonic", all(a < b_ for a, b_ in zip(chars, chars[1:])))
    ok &= check("first word at char 0", bool(words) and words[0][1] == 0, str(words[:3]))
    last_ms = words[-1][0] if words else 0
    ok &= check("duration sane (5-20s)", 5_000 < last_ms < 20_000, f"last anchor {last_ms}ms")

    print("  sample anchors:", [(w[0], text[w[1]:w[1] + 8]) for w in words[:6]])

    # The real voice, the real skip: English then Arabic, and Arabic alone.
    from tts_server import _edge_timed
    mixed = await _edge_timed(EN * 2 + AR * 4, "en-US-AriaNeural")
    ok &= check("live: Aria skips the Arabic and the server counts it",
                mixed.get("skipped_letters") == letters(AR * 4) and mixed.get("skipped_scripts") == ["ARABIC"],
                f"{mixed.get('skipped_letters')} {mixed.get('skipped_scripts')}")
    plain = await _edge_timed(EN * 2, "en-US-AriaNeural")
    ok &= check("live: plain English reports nothing skipped", plain.get("skipped_letters") == 0,
                str(plain.get("skipped_letters")))
    try:
        await _edge_timed(AR * 4, "en-US-AriaNeural")
        ok &= check("live: Arabic alone gives no audio", False, "audio came back")
    except Exception as e:
        from tts_server import _no_audio
        ok &= check("live: Arabic alone gives no audio", _no_audio(e), type(e).__name__)
    return ok


if __name__ == "__main__":
    passed = unit_checks()
    passed = skipped_checks() and passed
    passed = endpoint_checks() and passed
    if "--live" in sys.argv:
        passed = asyncio.run(live_check()) and passed
    print("PASS" if passed else "FAIL")
    sys.exit(0 if passed else 1)
