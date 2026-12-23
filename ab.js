// Picks which version of the homepage note ("home") and the buying page ("buy") this browser sees.
// The choice stays in this browser; only totals are sent. Counting and winners: worker/voice-credits/src/ab.mjs.
// Add ?ab=B to either page to look at a version without being counted.
(function () {
  const API = location.hostname === 'localhost' ? 'http://localhost:8787' : 'https://read-aloud-voice-credits.ndaly111.workers.dev';
  const VERSIONS = { home: ['A', 'B', 'C'], buy: ['A', 'B'] };
  const forced = new URLSearchParams(location.search).get('ab');
  const quiet = !!forced || navigator.webdriver === true;
  const read = test => {
    try {
      const s = JSON.parse(localStorage.getItem('ra_ab_' + test));
      return s && VERSIONS[test].includes(s.v) ? s : null;
    } catch (_) { return null; }
  };
  const write = (test, s) => {
    try { localStorage.setItem('ra_ab_' + test, JSON.stringify(s)); return true; } catch (_) { return false; }
  };

  // Counts an event once per browser, and only for readers who are in the test.
  function track(test, event) {
    const s = read(test);
    if (quiet || !s || s[event]) return;
    s[event] = 1;
    if (!write(test, s)) return;
    fetch(API + '/event', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ test: test, variant: s.v, event: event }) }).catch(() => {});
  }

  // The version to show. Without an answer from the server, new readers get A and are not counted.
  async function choose(test, enroll) {
    if (forced) return VERSIONS[test].includes(forced) ? forced : 'A';
    let winner;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 1200);
    try {
      const r = await fetch(API + '/ab', { signal: stop.signal });
      if (r.ok) winner = (await r.json())[test];
    } catch (_) {} finally { clearTimeout(timer); }
    if (VERSIONS[test].includes(winner)) return winner;
    let s = read(test);
    if (!s && winner === null && enroll && !quiet) {
      s = { v: VERSIONS[test][Math.floor(Math.random() * VERSIONS[test].length)] };
      if (!write(test, s)) return 'A';
    }
    if (!s) return 'A';
    track(test, 'visitor');
    return s.v;
  }

  // Sent with a checkout, so a purchase can be credited to the versions this reader saw.
  function seen() {
    const home = read('home'), buy = read('buy');
    return quiet ? undefined : { home: home?.v, buy: buy?.v, first: !!buy && !buy.checkout };
  }
  function checkedOut() {
    const buy = read('buy');
    if (buy && !quiet) { buy.checkout = 1; write('buy', buy); }
  }
  window.raAB = { choose: choose, track: track, seen: seen, checkedOut: checkedOut };
})();
