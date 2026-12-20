"""Pre-generate a ~20 second sample clip for every premium voice (one-off Azure cost,
a few thousand characters). Writes audio/samples/<slug>.mp3 plus audio/samples/samples.js,
which the reader and premium-voices.html load to offer "Hear a sample".

Run in the voice server's venv with tts.env loaded (needs AZURE_SPEECH_KEY/REGION):
    set -a; . /home/ubuntu/tts.env; set +a
    python api/make_premium_samples.py            # only voices without a clip
    python api/make_premium_samples.py --force    # redo every clip
Re-run after adding voices with build_premium_catalog.py.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import premium_engine  # noqa: E402

OUT = HERE.parent / "audio" / "samples"

SAMPLES = {
    "en": ("Hello, I'm {name}. This is how I sound on Read-Aloud. Paste in an article, a chapter of a book, "
           "or your own notes, and I'll read it to you at whatever speed you like, while each word lights up "
           "on the page as I say it. It's a comfortable way to get through a long read."),
    "fr": ("Bonjour, je m'appelle {name}. Voici ma voix sur Read-Aloud. Collez un article, un chapitre de livre "
           "ou vos propres notes, et je vous les lis à la vitesse que vous préférez, pendant que chaque mot "
           "s'illumine à l'écran. C'est une façon agréable de venir à bout d'une longue lecture."),
    "de": ("Hallo, ich bin {name}. So klinge ich auf Read-Aloud. Fügen Sie einen Artikel, ein Buchkapitel oder "
           "Ihre eigenen Notizen ein, und ich lese sie Ihnen in jedem gewünschten Tempo vor, während jedes Wort "
           "auf dem Bildschirm aufleuchtet. So wird auch ein langer Text angenehm."),
    "it": ("Ciao, sono {name}. Ecco come suono su Read-Aloud. Incolla un articolo, il capitolo di un libro o i "
           "tuoi appunti, e te li leggo alla velocità che preferisci, mentre ogni parola si illumina sullo "
           "schermo. È un modo comodo per affrontare una lettura lunga."),
    "es": ("Hola, soy {name}. Así sueno en Read-Aloud. Pega un artículo, el capítulo de un libro o tus propias notas, "
           "y te lo leo a la velocidad que prefieras, mientras cada palabra se ilumina en la pantalla. "
           "Es una forma cómoda de disfrutar de una lectura larga."),
    "pt": ("Olá, eu sou {name}. É assim que eu soo no Read-Aloud. Cole um artigo, o capítulo de um livro ou as suas "
           "anotações, e eu leio para você na velocidade que preferir, enquanto cada palavra se destaca na tela. "
           "É um jeito confortável de encarar uma leitura longa."),
    "zh": ("你好，我是{name}。这就是我在 Read-Aloud 上的声音。粘贴一篇文章、一本书的章节或你自己的笔记，"
           "我会按照你喜欢的速度为你朗读，每个词都会在屏幕上同步高亮。这是轻松读完长篇内容的好方法。"),
    "ja": ("こんにちは、{name}です。これが Read-Aloud での私の声です。記事や本の一章、ご自分のメモを貼り付けると、"
           "お好みの速さで読み上げます。読んでいる言葉は画面上でハイライトされます。長い文章も気軽に楽しめます。"),
    "ko": ("안녕하세요, 저는 {name}입니다. Read-Aloud에서 제 목소리는 이렇습니다. 기사나 책의 한 장, 직접 쓴 메모를 "
           "붙여 넣으면 원하는 속도로 읽어 드리고, 읽는 단어가 화면에 하나씩 표시됩니다. 긴 글도 편하게 들을 수 있어요."),
    "hi": ("नमस्ते, मेरा नाम {name} है। Read-Aloud पर मेरी आवाज़ ऐसी है। कोई लेख, किताब का अध्याय या अपने नोट्स पेस्ट "
           "कीजिए, और वे आपकी पसंद की गति से पढ़कर सुनाए जाएँगे, जबकि हर शब्द स्क्रीन पर चमकता रहेगा। "
           "लंबा पढ़ना भी आसान हो जाता है।"),
}

# How each voice says its own name in its language (romanized ids read oddly in CJK/Hindi).
NATIVE_NAMES = {
    "Xiaochen": "晓辰", "Yunfeng": "云枫", "Yunfan": "云帆",
    "Aoi": "アオイ", "Daichi": "ダイチ", "Nanami": "ナナミ", "Masaru": "マサル",
    "JiMin": "지민", "BongJin": "봉진", "SunHi": "선히", "Hyunsu": "현수",
    "Aarti": "आरती", "Arjun": "अर्जुन",
}


def slug(voice_id: str) -> str:
    return voice_id.lower().replace(":", "-")


def short_name(voice_id: str, info: dict) -> str:
    # HD ids look like en-GB-Sonia:DragonHDLatestNeural; their catalog name is long.
    if info.get("tier") == "hd":
        return voice_id.split(":")[0].split("-", 2)[2]
    return info["name"]


def main() -> int:
    force = "--force" in sys.argv
    if not premium_engine.AZURE_KEY or premium_engine._sdk() is None:
        print("needs AZURE_SPEECH_KEY/REGION and the Azure SDK (load tts.env, use the server venv)")
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    entries, billed = [], 0
    for voice_id, info in premium_engine.PREMIUM_VOICES.items():
        lang = info["locale"][:2]
        if lang not in SAMPLES:
            print(f"skip {voice_id}: no sample text for '{lang}' (add one to SAMPLES)")
            continue
        path = OUT / f"{slug(voice_id)}.mp3"
        if force or not path.exists():
            name = short_name(voice_id, info)
            text = SAMPLES[lang].format(name=NATIVE_NAMES.get(name, name))
            result = premium_engine.azure_synthesize(text, voice_id)
            path.write_bytes(result["audio"])
            billed += premium_engine.billable_chars(text) * int(info.get("rate", 1))
            print(f"wrote {path.name}: {result['duration_ms'] / 1000:.1f}s, {path.stat().st_size // 1024} KB")
        entries.append({"id": voice_id, "file": f"/audio/samples/{path.name}"})
    (OUT / "samples.js").write_text(
        "// Generated by api/make_premium_samples.py. Sample clip per premium voice.\n"
        "window.RA_VOICE_SAMPLES = " + json.dumps({e["id"]: e["file"] for e in entries}, indent=1) + ";\n",
        encoding="utf-8")
    print(f"{len(entries)} samples listed; about {billed:,} standard characters billed this run")
    return 0


if __name__ == "__main__":
    sys.exit(main())
