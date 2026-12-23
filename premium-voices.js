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

  const packs = [...document.querySelectorAll('[data-pack]')];
  const selectedPack = () => packs.find(input => input.checked);
  let advanced = false;
  let remaining = null;

  function listeningTime(chars) {
    const minutes = Math.round(chars / CHARS_PER_HOUR * 60 / (advanced ? 1.5 : 1));
    const hr = Math.floor(minutes / 60), min = minutes % 60;
    return [hr && hr + ' hr', min && min + ' min'].filter(Boolean).join(' ') || 'under 1 min';
  }

  function updateEstimates() {
    const tier = advanced ? 'Advanced Premium' : 'Premium';
    $('pv-estimate').textContent = 'Estimates for ' + tier + ' at normal speed.';
    for (const input of packs) {
      input.closest('label').querySelector('.time').textContent = '≈ ' + listeningTime(input.dataset.chars);
    }
    if (remaining > 0) {
      $('pvBalance').textContent = remaining.toLocaleString() + ' characters left · ' +
        listeningTime(remaining) + ' estimated with ' + tier + ' at 1×';
    }
  }

  function updatePurchase() {
    const price = (selectedPack().dataset.cents / 100).toFixed(2).replace(/\.00$/, '');
    $('pvBuyTitle').textContent = !code ? 'Choose your pack' : document.body.classList.contains('pv-b') ? 'Refill your code' : 'Top up your code';
    $('pvCta').textContent = (code ? 'Add $' : 'Continue with $') + price;
    $('pvCheckoutStatus').textContent = '';
  }
  let picked = false;
  $('pvPacks').addEventListener('change', e => {
    updatePurchase();
    if (!e.isTrusted) return;
    picked = true;
    window.raAB?.track('buy', 'pack');
  });

  function toggleAccess(open) {
    $('pvEnter').hidden = !open;
    $('pvAccess').setAttribute('aria-expanded', String(open));
    if (!open) return;
    if (code) $('pvForgot').open = true;
    renderChallenge();
    $(code ? 'pvEmail' : 'pvCodeInput').focus();
  }
  $('pvAccess').addEventListener('click', () => toggleAccess($('pvEnter').hidden));

  async function showBalance() {
    remaining = null;
    toggleAccess(false);
    $('pvMine').hidden = !code;
    $('pvAccess').textContent = code ? 'Recover a code' : 'Use a code';
    $('pvCodeForm').hidden = !!code;
    $('pvForgot').open = false;
    $('pvForgotStatus').textContent = '';
    $('pvEmail').value = '';
    updatePurchase();
    $('pvCode').textContent = code || '';
    const line = $('pvBalance');
    line.textContent = code ? 'Checking your balance…' : '';
    if (!code) return;
    const requestedCode = code;
    try {
      const b = await api('/balance', { code });
      if (code !== requestedCode) return;
      if (b.status === 404) line.textContent = 'This code no longer works. Forget it on this device or choose “Recover a code” above.';
      else if (!b.ok) line.textContent = TROUBLE;
      else if (!b.chars) line.textContent = 'You have no credits left on this code.';
      else {
        remaining = b.chars;
        updateEstimates();
      }
    } catch (_) { if (code === requestedCode) line.textContent = TROUBLE; }
  }

  function useCode(value) { code = value; set(KEY, value); return showBalance(); }

  // The after-checkout screen. Replaces the shop until the reader chooses to buy more.
  function done(title, lead, ready) {
    document.body.classList.add('pv-is-done');
    $('pvDone').hidden = false;
    $('pvDoneTitle').textContent = title;
    $('pvDoneLead').textContent = lead;
    $('pvDoneReady').hidden = !ready;
    $('pvDoneMore').hidden = !ready;
    $('pvDoneCode').textContent = code || '';
    window.scrollTo(0, 0);
    if (ready) $('pvDone').focus({ preventScroll: true });
  }
  $('pvDoneMore').addEventListener('click', () => {
    document.body.classList.remove('pv-is-done');
    $('pvDone').hidden = true;
    say('');
  });
  $('pvDoneCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(code); $('pvDoneCopy').textContent = 'Copied'; }
    catch (_) { getSelection().selectAllChildren($('pvDoneCode')); }
    setTimeout(() => { $('pvDoneCopy').textContent = 'Copy'; }, 2000);
  });
  const hoursText = chars => {
    const h = Math.round(chars / 55000 * 10) / 10;
    return 'about ' + (h === 1 ? 'an hour' : h + ' hours') + ' of listening';
  };

  // Back from Stripe. The payment notice can reach our side a few seconds after the reader does.
  async function finishOrder(session) {
    done('Finishing up…', 'Your payment went through. Getting your listening time ready.', false);
    for (let i = 0; i < 20; i++) {
      try {
        const o = await api('/order?session_id=' + encodeURIComponent(session));
        if (o.ready) {
          try { sessionStorage.removeItem('ra_voice_return'); } catch (_) {}
          if (o.reversed) {
            document.body.classList.remove('pv-is-done');
            $('pvDone').hidden = true;
            if (get(ORDER_KEY) === session) set(ORDER_KEY, null);
            say('Order ' + o.order_no + ' was refunded or disputed. The remaining credits from this order are no longer available.');
            await showBalance();
            return;
          }
          // Only an order started here may change the saved code. Otherwise a link to someone
          // else's order could swap a reader's code, and their next top-up would go to it.
          if (o.code && o.code !== code && get(ORDER_KEY) !== session) {
            document.body.classList.remove('pv-is-done');
            $('pvDone').hidden = true;
            say('This order was started in another browser, so its code is not saved here. The code is ' + o.code + '.');
          } else if (o.code) {
            const topUp = !!code && code === o.code && remaining != null;
            await useCode(o.code);
            const total = remaining != null && remaining > o.chars ? ' You now have ' + remaining.toLocaleString() + ' characters in total.' : '';
            done("You're all set.", o.chars.toLocaleString() + ' characters ' + (topUp ? 'were added to your code' : 'are ready') +
              ' — ' + hoursText(o.chars) + ' at normal speed.' + total + ' Order ' + o.order_no + '.', true);
          } else {
            done("You're all set.", 'Your order is complete. Your code is in the email we sent you: enter it with “Use a code” on this page, then open the reader.', false);
            $('pvDoneMore').hidden = false;
          }
          return;
        }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 1500));
    }
    done('Payment received', 'Stripe is still confirming it. We will email your code as soon as it clears, or reload this page in a minute.', false);
    $('pvDoneMore').hidden = false;
  }

  function setBusy(busy) {
    $('pvBuy').disabled = $('pvPacks').disabled = busy;
  }
  $('pvBuy').addEventListener('click', async () => {
    const pack = selectedPack().dataset.pack;
    const status = $('pvCheckoutStatus');
    setBusy(true);
    status.textContent = 'Opening the payment page…';
    try {
      const r = await api('/checkout', { pack, code: code || undefined, ab: window.raAB?.seen() });
      if (r.url) { window.raAB?.checkedOut(); set(ORDER_KEY, r.session); location.href = r.url; return; }
      status.textContent = r.status === 404 ? 'The saved code no longer works. Forget it on this device, then try again.'
        : r.error === 'off' ? 'Premium voices are not on sale right now.' : TROUBLE;
    } catch (_) { status.textContent = TROUBLE; }
    setBusy(false);
  });
  // A restored page may still have checkout disabled or an out-of-date code.
  function syncSavedCode() {
    code = get(KEY);
    say('');
    showBalance();
  }
  window.addEventListener('storage', e => { if (!e.key || e.key === KEY) syncSavedCode(); });
  window.addEventListener('pageshow', e => {
    if (e.persisted) { setBusy(false); syncSavedCode(); }
    else updatePurchase();
  });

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
  function renderChallenge() {
    if (!window.turnstile?.render || widget !== undefined || !$('pvForgot').open || $('pvEnter').hidden) return;
    // Sitekey must match index.html and contact.html. The other is Cloudflare's always-pass test key.
    widget = window.turnstile.render('#pvTurnstile', { theme: 'light', size: 'compact',
      sitekey: LOCAL ? '1x00000000000000000000AA' : '0x4AAAAAAE2HHCDel9zufmUg' });
  }
  window.pvTurnstileReady = renderChallenge;
  $('pvForgot').addEventListener('toggle', renderChallenge);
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

  setBusy(false);

  // One shared player for the full-length files in audio/samples/samples.js.
  (function samples() {
    const languages = { 'en-GB': 'English (UK)', 'en-US': 'English (US)', 'fr-FR': 'French', 'de-DE': 'German', 'it-IT': 'Italian',
      'es-ES': 'Spanish (Spain)', 'es-MX': 'Spanish (Mexico)', 'pt-BR': 'Portuguese (Brazil)', 'pt-PT': 'Portuguese (Portugal)',
      'zh-CN': 'Chinese (Mandarin)', 'ja-JP': 'Japanese', 'ko-KR': 'Korean', 'hi-IN': 'Hindi' };
    const voices = [];
    for (const [id, file] of Object.entries(window.RA_VOICE_SAMPLES || {})) {
      const match = id.split(':')[0].match(/^([a-z]{2}-[A-Z]{2})-(.+?)(Neural)?$/);
      if (match) voices.push({ file, name: match[2], lang: languages[match[1]] || match[1], hd: id.includes(':') });
    }
    if (!voices.length) return;
    const count = voices.filter(v => v.hd).length;
    $('pv-total').textContent = voices.length;
    document.querySelectorAll('.pv-total').forEach(el => { el.textContent = voices.length; });
    $('pv-standardCount').textContent = voices.length - count;
    $('pv-advancedCount').textContent = count;
    $('pv-advanced').hidden = !count;
    const audio = new Audio();
    audio.preload = 'metadata';
    const select = $('pv-voices'), wave = $('pv-wave');
    let voice;

    function clock(seconds) {
      return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }
    function progress() {
      const total = Number.isFinite(audio.duration) ? clock(Math.round(audio.duration)) : '–:––';
      $('pv-duration').textContent = clock(Math.floor(audio.currentTime)) + ' / ' + total;
      const played = audio.currentTime / audio.duration * wave.childElementCount;
      Array.from(wave.children).forEach((bar, i) => bar.classList.toggle('past', i < played));
    }
    function playerState() {
      $('pv-glyph').setAttribute('d', audio.paused ? 'M6 3L21 12L6 21Z' : 'M5 4h5v16H5ZM14 4h5v16h-5Z');
      $('pv-play').setAttribute('aria-label', (audio.paused ? 'Play ' : 'Pause ') + voice.name);
      $('pv-playing').textContent = audio.error ? 'Audio unavailable' : audio.paused ? 'Free sample' : 'Playing sample';
    }
    audio.ontimeupdate = audio.ondurationchange = progress;
    audio.onplay = audio.onpause = audio.onerror = playerState;
    audio.onended = () => { audio.currentTime = 0; playerState(); };
    $('pv-play').onclick = () => {
      if (!audio.paused) return audio.pause();
      window.raAB?.track('buy', 'play');
      if (audio.error) audio.load();
      audio.play().catch(err => {
        if (err.name !== 'AbortError') $('pv-playing').textContent = 'Audio unavailable';
      });
    };
    function chooseVoice() {
      audio.pause();
      voice = voices.find(v => v.file === select.value);
      audio.src = voice.file;
      $('pv-name').textContent = voice.name;
      $('pv-lang').textContent = voice.lang;
      const bars = window.RA_VOICE_WAVES?.[voice.file] || Array(72).fill(4);
      wave.replaceChildren(...bars.map(height => {
        const bar = document.createElement('b');
        bar.style.height = height + '%';
        return bar;
      }));
      playerState();
      progress();
    }
    function chooseTier(hd) {
      if (voice && advanced === hd) return;
      advanced = hd;
      $('pv-standard').setAttribute('aria-pressed', String(!hd));
      $('pv-advanced').setAttribute('aria-pressed', String(hd));
      $('pv-rate').textContent = hd
        ? 'Advanced Premium uses 1.5× the credits. The time estimates reflect that rate.'
        : 'Advanced Premium voices use 1.5× the credits. You can switch voices anytime.';
      select.replaceChildren();
      const groups = new Map();
      for (const v of voices.filter(v => v.hd === hd)) {
        if (!groups.has(v.lang)) {
          const group = document.createElement('optgroup');
          group.label = v.lang;
          groups.set(v.lang, group);
          select.append(group);
        }
        groups.get(v.lang).append(new Option(v.name + ' · ' + v.lang, v.file, false, v.name === voice?.name));
      }
      if (select.selectedIndex < 0) select.selectedIndex = 0;
      chooseVoice();
      updateEstimates();
    }
    function step(by) {
      select.selectedIndex = (select.selectedIndex + by + select.length) % select.length;
      chooseVoice();
    }
    select.onchange = chooseVoice;
    $('pv-prev').onclick = () => step(-1);
    $('pv-next').onclick = () => step(1);
    $('pv-standard').onclick = () => chooseTier(false);
    $('pv-advanced').onclick = () => chooseTier(true);
    chooseTier(count === voices.length);
    $('pvHear').hidden = false;
  })();

  let session = window.pvReturn;   // set in the page head, which also cleans the address
  try { session = session || sessionStorage.getItem('ra_voice_return'); } catch (_) {}
  showBalance();

  // A/B test: which version of this page to show. Readers who already have a code are not added to it.
  function showVersion(version) {
    if (version === 'B') {
      document.body.classList.add('pv-b');
      if (!picked) packs.find(input => input.dataset.pack === '385k').checked = true;
      updatePurchase();
    }
    document.documentElement.classList.remove('pv-wait');
  }
  if (window.raAB) window.raAB.choose('buy', !code && !session).then(showVersion, () => showVersion('A'));
  else showVersion('A');
  if (!session) window.raAB?.track('home', 'goal');   // only counts readers who saw the homepage note

  // Buying-page funnel: every load is a view; the first load per browser per day is a visitor.
  // Coming back from Stripe is not a new visit. Totals only; nothing identifies the reader.
  if (!session) {
    const today = new Date().toISOString().slice(0, 10);
    const first = get('ra_pv_seen') !== today;
    if (first) set('ra_pv_seen', today);
    const count = event => fetch(API + '/event', { method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event }) }).catch(() => {});
    count('view');
    if (first) count('visitor');
  }
  if (session) finishOrder(session);
  // The reader's "Forgot your code?" link: open the email recovery form straight away.
  else if (location.hash === '#forgot') {
    toggleAccess(true);
    $('pvForgot').open = true;
    renderChallenge();
    $('pvEmail').focus();
  }
})();
