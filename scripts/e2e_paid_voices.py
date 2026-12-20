"""E2E for the reader side of paid voices (read-aloud-work, branch voice-credits).
Serves the working clone on 127.0.0.1, fakes tts.read-aloud.com, Render and the credits Worker.
Run: py -3.12 scripts/e2e_paid_voices.py (Playwright and Microsoft Edge)
"""
import base64, json, threading, http.server, functools, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parents[1]
PORT = 8941
PAYLOAD = json.loads((REPO / "scripts" / "timed_payload.json").read_text())

CATALOG = {"available": True, "voices": {
    "premium:en-GB-SoniaNeural": {"name": "Sonia", "gender": "Female", "locale": "en-GB", "tier": "standard", "rate": 1},
    "premium:en-US-DavisNeural": {"name": "Davis", "gender": "Male", "locale": "en-US", "tier": "standard", "rate": 1},
    "premium:en-GB-Sonia:DragonHDLatestNeural": {"name": "Sonia Dragon HD Latest HD", "gender": "Female", "locale": "en-GB", "tier": "hd", "rate": 1.5},
    "premium:fr-FR-DeniseNeural": {"name": "Denise", "gender": "Female", "locale": "fr-FR", "tier": "standard", "rate": 1},
}}

results = []
def check(name, ok, info=""):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (f"  [{info}]" if info and not ok else ""))

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

def serve():
    h = functools.partial(Quiet, directory=str(REPO))
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), h).serve_forever()

threading.Thread(target=serve, daemon=True).start()

class Fake:
    def __init__(self):
        self.reset()
    def reset(self, balance=100000, timed_plan=None):
        self.balance = balance
        self.timed = []          # (host, body)
        self.plan = timed_plan or []   # per paid call: status or None(=ok)
        self.paid_calls = 0
        self.balance_calls = 0
        self.checkout_success = False

fake = Fake()
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Expose-Headers": "X-Credits-Remaining, X-Engine"}

def handle(route):
    req = route.request
    u = req.url
    if req.method == "OPTIONS":
        return route.fulfill(status=204, headers=CORS, body="")
    if "voice-credits" in u and u.endswith("/checkout"):
        fake.checkout = req.post_data_json
        if fake.checkout_success:
            return route.fulfill(status=200, headers=CORS, content_type="application/json",
                                 body=json.dumps({"session": "cs_test_ok", "url": base + "mock-checkout"}))
        return route.fulfill(status=503, headers=CORS, content_type="application/json", body='{"error":"off"}')
    if u == base + "mock-checkout":
        return route.fulfill(status=200, content_type="text/html",
                             body='<a href="/premium-voices.html?session_id=cs_test_ok">Return to reader</a>')
    if "voice-credits" in u and u.endswith("/forgot"):
        fake.recovery = req.post_data_json
        return route.fulfill(status=200, headers=CORS, content_type="application/json", body='{"ok":true}')
    if "voice-credits" in u and "/order?session_id=" in u:
        reversed_order = u.endswith("cs_test_reversed")
        return route.fulfill(status=200, headers=CORS, content_type="application/json",
                             body=json.dumps({"ready": True, "reversed": reversed_order,
                                              "order_no": "RA-TEST01", "chars": 0 if reversed_order else 55000,
                                              "code": None if reversed_order else "TEST-CODE-1234"}))
    if "voice-credits" in u and u.endswith("/balance"):
        fake.balance_calls += 1
        code = json.loads(req.post_data or "{}").get("code")
        if code == "DEAD-CODE":
            return route.fulfill(status=404, headers=CORS, content_type="application/json", body='{"ok":false,"error":"unknown_code"}')
        return route.fulfill(status=200, headers=CORS, content_type="application/json",
                             body=json.dumps({"ok": True, "chars": fake.balance, "next_expiry": int(time.time()) + 300 * 86400}))
    if u.startswith("https://tts.read-aloud.com") or "onrender.com" in u:
        host = "primary" if u.startswith("https://tts.read-aloud.com") else "render"
        if u.endswith("/api/premium/voices"):
            return route.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps(CATALOG))
        if u.endswith("/api/tts/timed"):
            body = json.loads(req.post_data or "{}")
            fake.timed.append((host, body))
            if body.get("voice", "").startswith("premium:"):
                i = fake.paid_calls
                fake.paid_calls += 1
                step = fake.plan[i] if i < len(fake.plan) else None
                if step:
                    status, err = step
                    return route.fulfill(status=status, headers=CORS, content_type="application/json",
                                         body=json.dumps({"error": err, "remaining": 0}))
                fake.balance = max(0, fake.balance - len(body["text"]))
                return route.fulfill(status=200, content_type="application/json",
                                     headers={**CORS, "X-Credits-Remaining": str(fake.balance), "X-Engine": "premium"},
                                     body=json.dumps({**PAYLOAD, "engine": "premium"}))
            return route.fulfill(status=200, headers=CORS, content_type="application/json",
                                 body=json.dumps({**PAYLOAD, "engine": "edge"}))
        if u.rstrip("/").endswith(("tts.read-aloud.com", "onrender.com")):
            return route.fulfill(status=200, headers=CORS, body="ok")
        return route.fulfill(status=200, headers=CORS, content_type="application/json", body="[]")
    if any(s in u for s in ("googletagmanager", "googlesyndication", "challenges.cloudflare.com",
                            "read-aloud-feedback", "donation", "workers.dev")):
        return route.abort()
    if u.startswith(f"http://127.0.0.1:{PORT}/"):
        return route.continue_()
    return route.abort()

SENTENCE = "This is a plain test sentence that fills space in the reader. "
TEXT = SENTENCE * 45   # 3 segments of <=1200 chars

def options(page):
    return page.evaluate("[...document.getElementById('voice').options].map(o => o.value)")

def pick(page, value):
    page.evaluate("""v => { const s = document.getElementById('voice'); s.value = v;
        s.dispatchEvent(new Event('change', {bubbles: true})); }""", value)

def set_text(page, t):
    page.evaluate("""t => { const el = document.getElementById('txt'); el.value = t;
        el.dispatchEvent(new Event('input', {bubbles: true})); }""", t)

def line(page):
    return page.evaluate("(() => { const e = document.getElementById('paidLine'); return e.hidden ? null : e.textContent; })()")

with sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge", headless=True,
                                args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
    base = f"http://127.0.0.1:{PORT}/"

    # 1. Not launched, no preview: no paid voices in the menu.
    ctx = browser.new_context(); ctx.route("**/*", handle); page = ctx.new_page()
    page.goto(base); page.wait_for_function("[...document.getElementById('voice').options].some(o => o.value.startsWith('neural:'))")
    page.wait_for_timeout(800)
    check("paid voices listed without the preview flag (launched)", any(v.startswith("paid:") for v in options(page)))

    # 2. Preview on, no code.
    page.goto(base + "?paidvoices=1")
    page.wait_for_function("[...document.getElementById('voice').options].some(o => o.value.startsWith('paid:'))", timeout=10000)
    opts = options(page)
    check("preview flag removed from address", "paidvoices" not in page.url, page.url)
    check("English paid voices listed (incl. HD id with colon)",
          "paid:en-GB-SoniaNeural" in opts and "paid:en-GB-Sonia:DragonHDLatestNeural" in opts and "paid:fr-FR-DeniseNeural" not in opts, str(opts))
    check("free voice still the default", page.evaluate("document.getElementById('voice').value").startswith("neural:"))
    labels = page.evaluate("[...document.getElementById('voice').options].filter(o => o.value.startsWith('paid:')).map(o => o.textContent)")
    check("labels readable", "Sonia (UK) - Female" in labels and "Sonia Advanced (UK) - Female" in labels, str(labels))
    set_text(page, TEXT)
    pick(page, "paid:en-GB-SoniaNeural")
    l = line(page) or ""
    check("no-code line offers a code or buying", "premium voice" in l and "Enter a code" in l and "buy listening time" in l, l)
    check("buy link points at buying page", page.evaluate("document.querySelector('#paidLine a').getAttribute('href')") == "/premium-voices.html")
    fake.reset()
    page.click("#start")
    page.wait_for_timeout(500)
    err = page.text_content("#error") or ""
    check("Start without code explains, does not play", "premium voice" in err and not fake.timed and not page.evaluate("isSpeaking"), err)

    # 3. With a code: balance line, paid playback, header updates balance.
    page.evaluate("localStorage.setItem('ra_voice_code', 'TEST-CODE-1234')")
    fake.reset(balance=100000)
    page.reload()
    page.wait_for_function("[...document.getElementById('voice').options].some(o => o.value.startsWith('paid:'))")
    set_text(page, TEXT)
    pick(page, "paid:en-GB-SoniaNeural")
    page.wait_for_function("(document.getElementById('paidLine').textContent || '').includes('characters left')", timeout=5000)
    l = line(page)
    check("balance line shows characters and hours", "100,000 characters left" in l and "hour" in l and "This text uses" in l, l)
    page.evaluate("document.getElementById('rate').value = '1.5'; document.getElementById('rate').dispatchEvent(new Event('input'))")
    check("speed changes the estimate", "at your speed" in (line(page) or ""), line(page))
    page.evaluate("document.getElementById('rate').value = '1'; document.getElementById('rate').dispatchEvent(new Event('input'))")
    page.click("#start")
    page.wait_for_function("/Playing/.test(document.getElementById('status').textContent)", timeout=15000)
    page.wait_for_timeout(600)
    paid = [b for h, b in fake.timed if b.get("voice", "").startswith("premium:")]
    check("paid request has voice + code", paid and paid[0]["voice"] == "premium:en-GB-SoniaNeural" and paid[0]["credit_code"] == "TEST-CODE-1234", str(paid[:1]))
    check("paid requests only to primary", all(h == "primary" for h, b in fake.timed), str([h for h, _ in fake.timed]))
    check("paid prefetch limited to next segment", len(paid) <= 2, f"{len(paid)} paid calls while playing seg 1")
    check("status has no backup label", "backup" not in page.text_content("#status"), page.text_content("#status"))
    check("balance updated from header", f"{fake.balance:,} characters left" in (line(page) or ""), line(page))
    page.click("#stop")

    # 4. Out of credit on segment 2 -> free voice for the rest, with a notice.
    fake.reset(balance=100000, timed_plan=[None, (402, "not_enough")])
    page.evaluate("localStorage.clear(); localStorage.setItem('ra_voice_code', 'TEST-CODE-1234')")
    set_text(page, TEXT + " ")   # new text so nothing is cached
    pick(page, "paid:en-GB-SoniaNeural")
    page.click("#start")
    page.wait_for_function("timed && timed.segments[1] && timed.segments[1].blob", timeout=15000)
    page.wait_for_timeout(300)
    free_calls = [b for h, b in fake.timed if not b.get("voice", "").startswith("premium:")]
    err = page.text_content("#error") or ""
    check("fallback uses same-locale free voice", free_calls and free_calls[0]["voice"] == "en-GB-HollieNeural", str(free_calls[:1]))
    check("fallback notice shown", "ran out" in err and "Hollie" in err and "Sonia" in err, err)
    check("seg 2 marked as fallen back", page.evaluate("timed.segments[1].paidFellBack === true"))
    check("no more paid calls after fallback", fake.paid_calls == 2, str(fake.paid_calls))
    check("balance line shows nothing left", "no listening time left" in (line(page) or ""), line(page))
    page.click("#stop")
    page.wait_for_timeout(300)
    fake.reset(balance=0)
    page.click("#start")
    page.wait_for_timeout(500)
    check("Start with zero balance explains, does not play", not fake.timed and "no listening time left" in (page.text_content("#error") or ""), page.text_content("#error"))

    # At zero the ledger may still authorize a replay, even after a reload.
    fake.reset(balance=0)
    page.evaluate("paidVoices.noteRemaining(0, true)")
    set_text(page, SENTENCE * 4)
    page.click("#start")
    page.wait_for_function("/Playing/.test(document.getElementById('status').textContent)", timeout=10000)
    check("replay still plays with zero credits", fake.paid_calls == 1 and fake.balance == 0)
    page.click("#stop")
    fake.reset(balance=0, timed_plan=[(402, "not_enough")])
    set_text(page, "New text that isn't eligible for replay.")
    page.click("#start")
    page.wait_for_function("/no listening time left/.test(document.getElementById('error').textContent)")
    check("new text at zero does not play or fall back", len(fake.timed) == 1 and not page.evaluate("isSpeaking"))

    # 5. Server unavailable (503) -> generic notice; HD id sent intact.
    fake.reset(balance=100000, timed_plan=[(503, "premium_unavailable_here")])
    page.evaluate("localStorage.setItem('ra_voice_code', 'TEST-CODE-1234')")
    page.evaluate("paidVoices.refreshBalance()")
    page.wait_for_timeout(300)
    set_text(page, "A short reading for the HD voice. It has two sentences.")
    pick(page, "paid:en-GB-Sonia:DragonHDLatestNeural")
    hd_line = line(page) or ""
    check("HD line mentions 1.5x credit use", "1.5 characters of credit" in hd_line, hd_line)
    page.click("#start")
    page.wait_for_timeout(1500)
    paid = [b for h, b in fake.timed if b.get("voice", "").startswith("premium:")]
    err = page.text_content("#error") or ""
    check("HD voice id sent intact", paid and paid[0]["voice"] == "premium:en-GB-Sonia:DragonHDLatestNeural", str(paid[:1]))
    check("503 falls back with 'not available' notice", "isn't available right now" in err, err)
    check("503 not retried", fake.paid_calls == 1, str(fake.paid_calls))
    page.click("#stop")

    # 6. 504 slow is retried once, then succeeds.
    fake.reset(balance=100000, timed_plan=[(504, "premium_voice_slow")])
    set_text(page, SENTENCE * 4)
    pick(page, "paid:en-GB-SoniaNeural")
    page.evaluate("document.getElementById('error').textContent = ''")
    msgs = []
    page.on("console", lambda m: msgs.append(m.text[:160]))
    page.click("#start")
    page.wait_for_timeout(3000)
    if fake.paid_calls != 2 or (page.text_content("#error") or ""): print(chr(10).join(msgs[-15:])); print(fake.timed)
    check("504 retried and played as paid", fake.paid_calls == 2 and not (page.text_content("#error") or ""),
          f"calls={fake.paid_calls} err={page.text_content('#error')}")
    page.click("#stop")

    # 7. Dead code: line says so.
    page.evaluate("localStorage.setItem('ra_voice_code', 'DEAD-CODE')")
    page.evaluate("paidVoices.refreshBalance()")
    page.wait_for_timeout(400)
    check("unknown code line", "no longer works" in (line(page) or ""), line(page))

    # 8. Free voice selected: line hidden.
    pick(page, "neural:en-US-AriaNeural")
    check("free voice still shows the premium balance line", "Premium balance" in (line(page) or "") or "no longer works" in (line(page) or ""), line(page))

    # 9. French: Denise listed, falls back to a French free voice.
    page.select_option("#lang", "fr")
    check("French paid voice listed", "paid:fr-FR-DeniseNeural" in options(page), str(options(page)))
    # 10. Samples in the reader line.
    page.select_option("#lang", "en")
    pick(page, "paid:en-GB-SoniaNeural")
    btn = page.locator("#paidLine .paid-sample")
    check("sample button in line", btn.count() == 1 and "Hear Sonia" in btn.text_content(), btn.text_content() if btn.count() else "none")
    btn.click()
    page.wait_for_timeout(700)
    check("sample plays and button flips", "Stop sample" in page.locator("#paidLine .paid-sample").text_content())
    r = page.request.get(base + "audio/samples/en-gb-sonianeural.mp3")
    check("sample file served", r.ok and len(r.body()) > 50000, str(r.status))
    pick(page, "neural:en-US-AriaNeural")
    pick(page, "paid:en-GB-SoniaNeural")
    check("switching voice stops sample", "Hear Sonia" in page.locator("#paidLine .paid-sample").text_content())

    # 11. Browse both tiers with a single player. Keep the selected pack across tier changes.
    page.evaluate("localStorage.clear()")
    page.goto(base + "premium-voices.html")
    page.wait_for_selector("#pvHear")
    choices = page.locator("#pv-voices option")
    prem = choices.all_text_contents()
    check("buying page labels", "Sonia · English (UK)" in prem and "Denise · French" in prem)
    check("Premium pack estimates", page.locator(".time").all_text_contents() ==
          ["≈ 1 hr", "≈ 3 hr", "≈ 7 hr", "≈ 15 hr", "≈ 40 hr"])
    page.click("#pv-play")
    page.wait_for_selector("#pv-wave .past")
    check("sample plays", page.get_attribute("#pv-play", "aria-label") == "Pause Sonia")
    page.click("#pv-play")
    page.wait_for_selector('[aria-label="Play Sonia"]')
    page.click("#pv-next")
    check("next voice", page.text_content("#pv-name") == "Libby")
    page.click("#pv-prev")
    page.click("#pv-play")
    page.check('[data-pack="385k"]')
    page.click("#pv-advanced")
    adv = choices.all_text_contents()
    check("buying page: 30 premium + 21 advanced", len(prem) == 30 and len(adv) == 21, f"{len(prem)} {len(adv)}")
    check("tier keeps Sonia, stops playback and changes clip",
          page.get_attribute("#pv-play", "aria-label") == "Play Sonia" and
          "sonia-dragon" in page.input_value("#pv-voices"))
    page.select_option("#pv-voices", label="Ava · English (US)")
    check("voice dropdown", page.text_content("#pv-name") == "Ava")
    check("Advanced pack estimates", page.locator(".time").all_text_contents() ==
          ["≈ 40 min", "≈ 2 hr", "≈ 4 hr 40 min", "≈ 10 hr", "≈ 26 hr 40 min"])
    check("pack stays selected", page.text_content("#pvCta") == "Continue with $10" and
          page.is_checked('[data-pack="385k"]'))
    for width in (320, 390, 740, 1280):
        page.set_viewport_size({"width": width, "height": 800})
        samples = page.locator("#pvHear").bounding_box()
        packs = page.locator("#pvBuyTitle").bounding_box()
        check(f"responsive layout at {width}px", page.evaluate("document.body.scrollWidth <= innerWidth") and
              (packs["y"] > samples["y"] + samples["height"] if width < 740 else packs["x"] > samples["x"] + samples["width"]))
    page.click("#pvBuy")
    page.wait_for_selector("#pvBuy:enabled")
    check("checkout uses selected pack and handles unavailability", fake.checkout == {"pack": "385k"} and
          "not on sale" in page.text_content("#pvCheckoutStatus"))

    # 12. Exercise code recovery and a top-up without sending email or opening Stripe.
    fake.reset(balance=165000)
    page.evaluate("""window.turnstile = {
        render: () => "widget", getResponse: () => "test-token", reset: () => {}
    }""")
    page.click("#pvAccess")
    page.click("#pvForgot summary")
    page.fill("#pvEmail", "reader@example.com")
    page.click("#pvForgotForm button")
    page.wait_for_function("document.getElementById('pvForgotStatus').textContent.includes('sent')")
    check("recovery submits verified email", fake.recovery == {"email": "reader@example.com", "turnstile": "test-token"})
    page.fill("#pvCodeInput", "test-code-1234")
    page.click("#pvCodeForm button")
    page.wait_for_function("document.getElementById('pvBalance').textContent.includes('165')")
    check("saved code and Advanced balance", "2 hr" in page.text_content("#pvBalance") and
          page.text_content("#pvCta") == "Add $10" and not page.is_visible("#pvEnter"))
    page.click("#pv-standard")
    check("balance updates for Premium", "3 hr" in page.text_content("#pvBalance"))
    page.click("#pvBuy")
    page.wait_for_selector("#pvBuy:enabled")
    check("top-up sends saved code", fake.checkout == {"pack": "385k", "code": "TEST-CODE-1234"})
    page.once("dialog", lambda d: d.accept())
    page.click("#pvForget")
    check("forget removes saved code", not page.is_visible("#pvMine") and not page.evaluate("localStorage.getItem('ra_voice_code')"))

    # A direct checkout can precede the public announcement.
    page.evaluate("localStorage.clear(); localStorage.setItem('ra_voice_order', 'cs_test_reversed')")
    page.goto(base + "premium-voices.html?session_id=cs_test_reversed")
    page.wait_for_function("document.getElementById('pvStatus').textContent.includes('refunded or disputed')")
    check("reversed order explains the reversal and saves no code",
          not page.evaluate("localStorage.getItem('ra_voice_code')") and not page.is_visible("#pvMine"))
    fake.reset(balance=55000)
    fake.checkout_success = True
    page.click("#pvBuy")
    page.wait_for_url(base + "mock-checkout")
    check("checkout redirect remembers the order", fake.checkout == {"pack": "55k"} and
          page.evaluate("localStorage.getItem('ra_voice_order')") == "cs_test_ok")
    page.click("a")
    page.wait_for_function("document.getElementById('pvDoneTitle').textContent.includes('all set')")
    check("checkout return saves the code and strips the session ID",
          "session_id" not in page.url and page.evaluate("localStorage.getItem('ra_voice_code')") == "TEST-CODE-1234")
    check("checkout return replaces the shop with next steps",
          page.is_visible("#pvDoneGo") and not page.is_visible("#pvBuy") and page.text_content("#pvDoneCode") == "TEST-CODE-1234")
    page.click("#pvDoneGo")
    page.wait_for_function("document.getElementById('voice').value === 'paid:en-GB-SoniaNeural'")
    check("a buyer lands in the reader with Sonia picked, without the preview flag",
          not page.evaluate("localStorage.getItem('ra_paid_preview')") and "voice=" not in page.url)
    browser.close()

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
