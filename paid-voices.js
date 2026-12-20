// Paid (Azure) voices in the reader: which ones exist, the saved code, and the balance line
// under the voice menu. Playback itself lives in readaloud.js (fetchPaidSegment).
// Buying and managing codes happens on premium-voices.html; both pages share ra_voice_code.
(function () {
  const LOCAL = location.hostname === 'localhost';
  const CREDITS_API = LOCAL ? 'http://localhost:8787' : 'https://read-aloud-voice-credits.ndaly111.workers.dev';
  // Paid voices are only served by the primary voice server (Render never has them).
  const VOICE_API = 'https://tts.read-aloud.com';
  const CHARS_PER_HOUR = 55000;   // same basis as the packs (55,000 characters = about 1 hour at 1x)
  const CODE_KEY = 'ra_voice_code';
  const BUY_PAGE = '/premium-voices.html';
  // Off until launch. Before then, /?paidvoices=1 turns the preview on in this browser
  // (remembered) and /?paidvoices=0 turns it off again.
  const LAUNCHED = true;
  const PREVIEW_KEY = 'ra_paid_preview';
  const LOW_MINUTES = 10;

  const get = key => { try { return localStorage.getItem(key); } catch (_) { return null; } };
  const set = (key, v) => { try { v ? localStorage.setItem(key, v) : localStorage.removeItem(key); } catch (_) {} };

  (function previewFlag() {
    const m = location.search.match(/[?&]paidvoices=([01])/);
    if (!m) return;
    set(PREVIEW_KEY, m[1] === '1' ? '1' : null);
    const rest = location.search.replace(/[?&]paidvoices=[01]/, '').replace(/^&/, '?');
    try { history.replaceState(null, '', location.pathname + (rest === '?' ? '' : rest) + location.hash); } catch (_) {}
  })();
  // Someone who bought via the direct link needs the menu even before the
  // public announcement. The server still validates every spend.
  const code = () => (get(CODE_KEY) || '').trim() || null;
  const wanted = LAUNCHED || get(PREVIEW_KEY) === '1' || !!code();

  let catalog = {};          // azure id -> {name, gender, locale, tier, rate}
  let available = false;
  let balance = null;        // {chars, next_expiry} once checked
  let balanceState = 'none'; // none | loading | ok | unknown_code | error
  let balanceCode = null;
  let checkedAt = 0;
  let lineArgs = null;

  // Same rule as the voice server's billable_chars: Azure bills CJK (and, to be safe, kana,
  // Hangul and full-width forms) as two characters.
  function doubled(cp) {
    return (cp >= 0x2E80 && cp <= 0x9FFF) || (cp >= 0xA960 && cp <= 0xA97F) || (cp >= 0xAC00 && cp <= 0xD7FF) ||
      (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x20000 && cp <= 0x3FFFF) ||
      (cp >= 0x1100 && cp <= 0x11FF);
  }
  function billable(text) {
    let n = 0;
    for (const ch of text) n += doubled(ch.codePointAt(0)) ? 2 : 1;
    return n;
  }
  const rateFor = id => (catalog[id] && Number(catalog[id].rate)) || 1;
  // Apply the catalog multiplier after counting double-width characters.
  const cost = (id, text) => Math.ceil(billable(text) * rateFor(id));

  function label(id) {
    const v = catalog[id];
    // HD ids look like en-GB-Sonia:DragonHDLatestNeural; the catalog name is long, so build our own.
    const base = (v.tier === 'hd' && id.split(':')[0].split('-').slice(2).join('-')) || v.name;
    // Accent label where a language has more than one in the menu.
    const region = ({ 'en-GB': ' (UK)', 'en-US': ' (US)', 'es-ES': ' (Spain)', 'es-MX': ' (Mexico)',
      'pt-BR': ' (Brazil)', 'pt-PT': ' (Portugal)' })[v.locale] || '';
    return base + (v.tier === 'hd' ? ' Advanced' : '') + region + ' - ' + v.gender;
  }
  const nameOf = id => catalog[id] ? label(id).replace(/ - .*$/, '') : 'This voice';

  const ready = !wanted ? Promise.resolve(false) : (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const r = await fetch(VOICE_API + '/api/premium/voices', { signal: controller.signal });
      clearTimeout(timer);
      if (!r.ok) return false;
      const d = await r.json();
      const voices = {};
      for (const [key, v] of Object.entries(d.voices || {})) {
        if (key.startsWith('premium:') && v && v.locale && v.gender) voices[key.slice(8)] = v;
      }
      catalog = voices;
      available = !!d.available && Object.keys(voices).length > 0;
      if (available && code()) refreshBalance();
      return available;
    } catch (_) { return false; }
  })();

  async function refreshBalance() {
    const c = code();
    balanceCode = c;
    if (!c) { balance = null; balanceState = 'none'; render(); return; }
    balanceState = 'loading';
    checkedAt = Date.now();
    render();
    try {
      const r = await fetch(CREDITS_API + '/balance', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: c }) });
      const b = await r.json().catch(() => ({}));
      if (balanceCode !== c) return;   // the code changed while this was in flight
      if (r.status === 404) { balance = null; balanceState = 'unknown_code'; }
      else if (r.ok && b.ok) { balance = { chars: b.chars || 0, canReplay: !!b.can_replay }; balanceState = 'ok'; }
      else balanceState = 'error';
    } catch (_) { if (balanceCode === c) balanceState = 'error'; }
    render();
  }

  // Coming back from the buying page (another tab) or entering a code there.
  function maybeRecheck() {
    if (!available) return;
    if (code() !== balanceCode || (lineArgs && isPaid(lineArgs.value) && Date.now() - checkedAt > 60000)) refreshBalance();
  }
  window.addEventListener('focus', maybeRecheck);
  window.addEventListener('storage', e => { if (e.key === CODE_KEY) maybeRecheck(); });

  const isPaid = value => typeof value === 'string' && value.startsWith('paid:');

  function hoursText(chars, speed) {
    const at1 = chars / CHARS_PER_HOUR;
    const fmt = h => h >= 10 ? String(Math.round(h)) : String(Math.round(h * 10) / 10);
    const unit = h => (fmt(h) === '1' ? ' hour' : ' hours');
    if (at1 < 1 && Math.round(at1 * 60) < 60) {
      const m = Math.max(1, Math.round(at1 * 60 / speed));
      return 'about ' + m + (m === 1 ? ' minute' : ' minutes') + (Math.abs(speed - 1) > 0.01 ? ' at your speed' : '');
    }
    let s = 'about ' + fmt(at1) + unit(at1) + ' at 1x';
    if (Math.abs(speed - 1) > 0.01) s += ', about ' + fmt(at1 / speed) + ' at your speed';
    return s;
  }
  const minutes = (chars, speed) => chars / CHARS_PER_HOUR * 60 / speed;

  // Sample clips (audio/samples, made once by api/make_premium_samples.py). Their own
  // <audio>, so a sample never touches the reader's playback element.
  let sample = null, sampleId = null;
  function stopSample() {
    if (sample) { sample.pause(); sample = null; }
    sampleId = null;
    render();
  }
  function sampleButton(id) {
    const file = (window.RA_VOICE_SAMPLES || {})[id];
    if (!file) return null;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'paid-sample';
    const playing = sampleId === id;
    b.textContent = playing ? '■ Stop sample' : '▶ Hear ' + nameOf(id);
    b.setAttribute('aria-pressed', playing ? 'true' : 'false');
    b.onclick = () => {
      if (sampleId === id) { stopSample(); return; }
      if (sample) sample.pause();
      noteHeard(id, 'sample');
      sample = new Audio(file);
      sampleId = id;
      const mine = sample;
      sample.onended = sample.onerror = () => { if (sample === mine) stopSample(); };
      sample.play().catch(() => { if (sample === mine) stopSample(); });
      render();
    };
    return b;
  }

  // "Help us improve the voices": happy/frowny ratings, offered once this browser has heard the voice
  // (a reading or its sample). Premium voices only; votes are remembered here and can be changed.
  const HEARD_KEY = 'ra_voice_heard', RATED_KEY = 'ra_voice_ratings';
  const readJSON = key => { try { return JSON.parse(get(key)) || {}; } catch (_) { return {}; } };
  function noteHeard(id, source) {
    const heard = readJSON(HEARD_KEY);
    if (heard[id] === 'reading' || heard[id] === source) return;
    heard[id] = source;
    set(HEARD_KEY, JSON.stringify(heard));
    render();
  }
  // "Rate Sonia: :) :(" right above the speed bar (#paidRate), whenever a premium voice is picked.
  // Records whether this browser had heard the voice (reading, sample, or not yet).
  // Green circle + smile, red circle + frown (SVG, so every phone draws them the same).
  const FACE = {
    1: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#2e8540"/>' +
       '<circle cx="8.3" cy="9.5" r="1.5" fill="#fff"/><circle cx="15.7" cy="9.5" r="1.5" fill="#fff"/>' +
       '<path d="M7.2 14.2q4.8 4.6 9.6 0" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/></svg>',
    '-1': '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#c8341e"/>' +
       '<circle cx="8.3" cy="9.5" r="1.5" fill="#fff"/><circle cx="15.7" cy="9.5" r="1.5" fill="#fff"/>' +
       '<path d="M7.2 17.2q4.8 -4.6 9.6 0" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/></svg>',
  };
  function renderRate(id) {
    const el = document.getElementById('paidRate');
    if (!el) return;
    el.hidden = !id;
    if (!id) return;
    const heard = readJSON(HEARD_KEY)[id];
    const mine = readJSON(RATED_KEY)[id];
    const name = nameOf(id).replace(/ \(.*\)$/, '');
    const parts = ['Rate ' + name + ': '];
    for (const [score, label] of [[1, 'I like ' + name], [-1, "I don't like " + name]]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'paid-face ' + (score > 0 ? 'paid-face--up' : 'paid-face--down');
      btn.innerHTML = FACE[score];
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-pressed', String(mine === score));
      btn.onclick = () => {
        const rated = readJSON(RATED_KEY);
        rated[id] = score;
        set(RATED_KEY, JSON.stringify(rated));
        renderRate(id);
        fetch(CREDITS_API + '/rating', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ voice: id, score, source: heard || 'unheard' }) }).catch(() => {});
      };
      parts.push(btn);
    }
    if (mine) parts.push(' Thanks!');
    el.replaceChildren(...parts);
  }

  function link(text) {
    const a = document.createElement('a');
    a.href = BUY_PAGE;
    a.textContent = text;
    return a;
  }

  // The line under the voice menu. Shown only while a paid voice is selected.
  function render(args) {
    if (args) lineArgs = args;
    const el = document.getElementById('paidLine');
    if (!el || !lineArgs) return;
    const { value, text, speed } = lineArgs;
    const id = isPaid(value) && catalog[value.slice(5)] ? value.slice(5) : null;
    // Shown whenever premium voices exist, so the balance and code entry are always on screen.
    el.hidden = !available;
    // Switching voices (or to a free one) silences the previous voice's sample.
    if (sampleId && sampleId !== id) { if (sample) sample.pause(); sample = null; sampleId = null; }
    renderRate(el.hidden ? null : id);
    if (el.hidden) { codeForm(false); return; }
    if (!id) { renderFree(el, speed); return; }
    const parts = [];
    const play = sampleButton(id);
    if (play) parts.push(play, ' ');
    let soon = false;
    const name = nameOf(id);
    const rate = rateFor(id);
    const need = text.trim() ? cost(id, text) : 0;
    const perChar = rate > 1 ? ' ' + name + ' uses ' + rate + ' characters of credit per character.' : '';
    if (!code()) {
      parts.push(name + ' is a premium voice.' + perChar + ' ', codeLink('Enter a code'), ' or ', link('buy listening time'), '.');
    } else if (balanceState === 'loading' || balanceState === 'none') {
      parts.push('Checking your listening time…');
    } else if (balanceState === 'unknown_code') {
      parts.push('The code saved in this browser no longer works. ', codeLink('Enter a different code'));
    } else if (balanceState === 'error') {
      parts.push("Couldn't check your listening time right now. You can still press Start.");
    } else {
      const left = balance.chars;
      const voiceChars = left / rate;   // what the balance buys with this voice
      if (!left) {
        parts.push('You have no listening time left. ', balance.canReplay ? 'You can still replay sections paid for in the last 24 hours. ' : '', link('Buy more'));
      } else {
        parts.push(left.toLocaleString() + ' characters left — ' + hoursText(voiceChars, speed) +
          (rate > 1 ? ' with ' + name : '') + '.' + perChar);
        if (need > left) {
          parts.push(' This text needs ' + hoursText(need / rate, speed) +
            '; after your time runs out the reading switches to a free voice. ', link('Buy more'));
          soon = true;
        } else {
          if (need) parts.push(' This text uses ' + hoursText(need / rate, speed) + '.');
          if (minutes(voiceChars, speed) <= LOW_MINUTES) { parts.push(' Running low. ', link('Buy more')); soon = true; }
        }
      }
    }
    if (code() && balanceState === 'ok') parts.push(' ', codeLink('Change code'));
    el.replaceChildren(...parts.map(p => typeof p === 'string' ? document.createTextNode(p) : p));
    el.classList.toggle('paid-soon', soon);
  }

  // A free voice is selected: show the premium balance (in Premium-voice time) or a way in.
  function renderFree(el, speed) {
    const parts = [];
    let soon = false;
    if (!code()) {
      parts.push('Premium voices: ', codeLink('enter a code'), ' or ', link('buy listening time'), '.');
    } else if (balanceState === 'loading' || balanceState === 'none') {
      parts.push('Checking your premium balance…');
    } else if (balanceState === 'unknown_code') {
      parts.push('The premium code saved in this browser no longer works. ', codeLink('Enter a different code'));
    } else if (balanceState === 'error') {
      parts.push("Couldn't check your premium balance right now.");
    } else if (!balance.chars) {
      parts.push('Premium balance: no listening time left. ', link('Buy more'), ' · ', codeLink('Change code'));
    } else {
      parts.push('Premium balance: ' + balance.chars.toLocaleString() + ' characters — ' + hoursText(balance.chars, speed) +
        '. Pick a Premium voice to use it. ', codeLink('Change code'));
      soon = minutes(balance.chars, speed) <= LOW_MINUTES;
    }
    el.replaceChildren(...parts.map(p => typeof p === 'string' ? document.createTextNode(p) : p));
    el.classList.toggle('paid-soon', soon);
  }

  // Code entry right in the reader (#paidCodeForm, outside the line so re-renders never wipe what is typed).
  function codeLink(text) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'paid-link';
    b.textContent = text;
    b.onclick = () => codeForm(true);
    return b;
  }
  function codeForm(open) {
    const form = document.getElementById('paidCodeForm');
    if (!form) return;
    form.hidden = !open;
    document.getElementById('paidCodeMsg').textContent = '';
    if (open) { const input = document.getElementById('paidCodeInput'); input.value = ''; input.focus(); }
  }
  (function wireCodeForm() {
    const form = document.getElementById('paidCodeForm');
    if (!form) return;
    const msg = document.getElementById('paidCodeMsg');
    document.getElementById('paidCodeCancel').onclick = () => codeForm(false);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const value = document.getElementById('paidCodeInput').value.trim().toUpperCase();
      if (!value) return;
      msg.textContent = 'Checking…';
      try {
        const r = await fetch(CREDITS_API + '/balance', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: value }) });
        const b = await r.json().catch(() => ({}));
        if (r.status === 404) { msg.textContent = "We don't recognise that code. Please check it and try again."; return; }
        if (!r.ok || !b.ok) { msg.textContent = "Sorry, that didn't work. Please try again in a minute."; return; }
        set(CODE_KEY, value);
        balanceCode = value;
        balance = { chars: b.chars || 0, canReplay: !!b.can_replay };
        balanceState = 'ok';
        checkedAt = Date.now();
        codeForm(false);
        render();
      } catch (_) { msg.textContent = "Sorry, that didn't work. Please try again in a minute."; }
    });
  })();

  // A synthesis reply carries the code's balance afterwards (X-Credits-Remaining).
  function noteRemaining(chars, canReplay = true) {
    if (!Number.isFinite(chars) || chars < 0) return;
    balance = { chars, canReplay };
    balanceState = 'ok';
    balanceCode = code();
    render();
  }
  function noteUnknownCode() { balance = null; balanceState = 'unknown_code'; render(); }

  globalThis.paidVoices = {
    ready, isPaid, code, cost, billable, render, noteRemaining, noteUnknownCode, refreshBalance, stopSample, noteHeard,
    shown: () => available,
    endpoint: VOICE_API,
    buyPage: BUY_PAGE,
    name: nameOf,
    has: id => !!catalog[id],
    noTimeLeft: () => balanceState === 'ok' && balance.chars <= 0,
    canReplay: () => !!balance?.canReplay,
    info: id => catalog[id] || null,
    voicesFor: lang => Object.keys(catalog)
      .filter(id => catalog[id].locale.slice(0, 2) === lang)
      .map(id => ({ value: 'paid:' + id, label: label(id), tier: catalog[id].tier === 'hd' ? 'hd' : 'standard' })),
  };
})();
