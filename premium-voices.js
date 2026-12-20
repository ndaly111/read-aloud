// Buying page for premium voice credits. Talks to worker/voice-credits.
// The code is kept in this browser only, under ra_voice_code.
(function () {
  const LOCAL = location.hostname === 'localhost';
  const API = LOCAL ? 'http://localhost:8787' : 'https://read-aloud-voice-credits.ndaly111.workers.dev';
  const CHARS_PER_HOUR = 55000;
  const KEY = 'ra_voice_code';
  const $ = id => document.getElementById(id);
  const ORDER_KEY = 'ra_voice_order';   // the checkout this browser started last
  const get = key => { try { return localStorage.getItem(key); } catch (_) { return null; } };
  const set = (key, v) => { try { v ? localStorage.setItem(key, v) : localStorage.removeItem(key); } catch (_) {} };
  let code = get(KEY);
  const say = text => { $('pvStatus').textContent = text; };
  const TROUBLE = "Sorry, that didn't work. Please try again in a minute.";

  async function api(path, body) {
    const r = await fetch(API + path, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return Object.assign(await r.json(), { status: r.status });
  }

  function hours(chars) {
    const h = Math.round(chars / CHARS_PER_HOUR * 10) / 10;
    return 'about ' + h + (h === 1 ? ' hour' : ' hours') + ' at 1x speed';
  }

  async function showBalance() {
    $('pvMine').hidden = !code;
    $('pvEnter').hidden = !!code;
    $('pvBuyTitle').textContent = code ? 'Add more time to your code' : 'Buy listening time';
    if (!code) {
      $('pvCode').textContent = '';
      $('pvBalance').textContent = '';
      return;
    }
    $('pvCode').textContent = code;
    const line = $('pvBalance');
    line.textContent = 'Checking your balance…';
    line.className = '';
    try {
      const b = await api('/balance', { code: code });
      if (b.status === 404) line.textContent = 'This code no longer works. Choose “Forget this code”, or use “Forgot your code?” below to get your current one.';
      else if (!b.ok) line.textContent = TROUBLE;
      else if (!b.chars) line.textContent = 'You have no credits left on this code.';
      else {
        line.textContent = b.chars.toLocaleString() + ' characters left, ' + hours(b.chars) + '. Credits never expire.';
      }
    } catch (_) { line.textContent = TROUBLE; }
  }

  function useCode(value) { code = value; set(KEY, value); return showBalance(); }

  // Back from Stripe. The payment notice can reach our side a few seconds after the reader does.
  async function finishOrder(session) {
    say('Thank you! Getting your code…');
    for (let i = 0; i < 20; i++) {
      try {
        const o = await api('/order?session_id=' + encodeURIComponent(session));
        if (o.ready) {
          try { sessionStorage.removeItem('ra_voice_return'); } catch (_) {}
          // Only an order started here may change the saved code. Otherwise a link to someone
          // else's order could swap a reader's code, and their next top-up would go to it.
          if (o.code && o.code !== code && get(ORDER_KEY) !== session) {
            say('This order was started in another browser, so its code is not saved here. The code is ' + o.code + '.');
          } else if (o.code) {
            await useCode(o.code);
            say('Thank you! ' + o.chars.toLocaleString() + ' characters were added. Your order number is ' + o.order_no + ', and we are emailing you the code.');
          } else say('This order is complete. Your code is in the email we sent you.');
          return;
        }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 1500));
    }
    say('Your payment is still being confirmed. We will email your code as soon as it clears, or you can reload this page in a minute.');
  }

  const buttons = [...document.querySelectorAll('[data-pack]')];
  buttons.forEach(button => button.addEventListener('click', async () => {
    buttons.forEach(b => { b.disabled = true; });
    say('Opening the payment page…');
    try {
      const r = await api('/checkout', { pack: button.dataset.pack, code: code || undefined });
      if (r.url) { set(ORDER_KEY, r.session); location.href = r.url; return; }
      say(r.status === 404 ? 'The code saved in this browser no longer works. Choose “Forget this code on this device”, then try again.'
        : r.error === 'off' ? 'Premium voices are not on sale right now.' : TROUBLE);
    } catch (_) { say(TROUBLE); }
    buttons.forEach(b => { b.disabled = false; });
  }));
  // Coming back with the browser's Back button can restore the page with the buttons still off.
  function syncSavedCode() {
    code = get(KEY);
    say('');
    showBalance();
  }
  window.addEventListener('storage', e => { if (!e.key || e.key === KEY) syncSavedCode(); });
  window.addEventListener('pageshow', e => { if (e.persisted) { buttons.forEach(b => { b.disabled = false; }); syncSavedCode(); } });

  $('pvCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(code); $('pvCopy').textContent = 'Copied'; }
    catch (_) { getSelection().selectAllChildren($('pvCode')); }
    setTimeout(() => { $('pvCopy').textContent = 'Copy code'; }, 2000);
  });
  $('pvForget').addEventListener('click', () => {
    if (!confirm('Forget this code on this device? Make sure you have it saved or emailed first.')) return;
    set(ORDER_KEY, null);
    try { sessionStorage.removeItem('ra_voice_return'); } catch (_) {}
    useCode(null);
    say('The code is no longer saved on this device.');
  });
  $('pvCodeForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const value = $('pvCodeInput').value.trim().toUpperCase();
      const b = await api('/balance', { code: value });
      if (!b.ok) { say(b.status === 404 ? "We don't recognise that code. Please check it and try again." : TROUBLE); return; }
      await useCode(value);
      $('pvCodeInput').value = '';
      say('Your code is saved on this device.');
    } catch (_) { say(TROUBLE); }
  });

  let widget;
  window.pvTurnstileReady = () => {
    // Sitekey must match index.html and contact.html. The other is Cloudflare's always-pass test key.
    widget = window.turnstile.render('#pvTurnstile', { theme: 'light',
      sitekey: LOCAL ? '1x00000000000000000000AA' : '0x4AAAAAAE2HHCDel9zufmUg' });
  };
  $('pvForgotForm').addEventListener('submit', async e => {
    e.preventDefault();
    const out = $('pvForgotStatus');
    const token = window.turnstile && widget !== undefined && window.turnstile.getResponse(widget);
    if (!token) { out.textContent = 'Please wait for the security check, then try again.'; return; }
    out.textContent = 'Sending…';
    try {
      const r = await api('/forgot', { email: $('pvEmail').value, turnstile: token });
      out.textContent = r.ok ? "If that email has credits, we've sent your codes."
        : r.error === 'bad_email' ? 'Please check the email address.' : TROUBLE;
    } catch (_) { out.textContent = TROUBLE; }
    window.turnstile.reset(widget);
  });

  // Sample clip per voice (audio/samples/samples.js, made by api/make_premium_samples.py).
  (function samples() {
    const list = Object.entries(window.RA_VOICE_SAMPLES || {});
    if (!list.length) return;
    const REGION = { 'en-GB': 'UK', 'en-US': 'US', 'fr-FR': 'French', 'de-DE': 'German', 'it-IT': 'Italian' };
    let audio = null, current = null;
    const stop = () => {
      if (audio) audio.pause();
      if (current) { current.setAttribute('aria-pressed', 'false'); current.textContent = current.dataset.label; }
      audio = current = null;
    };
    for (const [id, file] of list) {
      const hd = id.includes(':');
      const m = id.split(':')[0].match(/^([a-z]{2}-[A-Z]{2})-(.+?)(Neural)?$/);
      if (!m) continue;
      const label = '▶ ' + m[2] + (hd ? ' Advanced' : '') + ' (' + (REGION[m[1]] || m[1]) + ')';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'note-btn';
      b.dataset.label = label;
      b.textContent = label;
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        const again = current === b;
        stop();
        if (again) return;
        audio = new Audio(file);
        current = b;
        b.setAttribute('aria-pressed', 'true');
        b.textContent = '■ Stop';
        const mine = audio;
        audio.onended = audio.onerror = () => { if (audio === mine) stop(); };
        audio.play().catch(() => { if (audio === mine) stop(); });
      });
      $(hd ? 'pvVoicesAdvanced' : 'pvVoicesPremium').appendChild(b);
    }
    $('pvHear').hidden = false;
  })();

  let session = window.pvReturn;   // set in the page head, which also cleans the address
  try { session = session || sessionStorage.getItem('ra_voice_return'); } catch (_) {}
  showBalance();
  if (session) finishOrder(session);
})();
