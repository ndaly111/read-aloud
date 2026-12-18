// Sonia paywall note (12/18): counts views/clicks per day on the donation-goal Worker.
// No identifiers sent. Voting and hiding are remembered in this browser only.
(function () {
  const ORIGIN = 'https://read-aloud-donation-goal.ndaly111.workers.dev';
  const note = document.getElementById('soniaNote');
  if (!note) return;
  const btn = document.getElementById('soniaBtn');
  const thanks = document.getElementById('soniaThanks');
  const close = document.getElementById('soniaClose');
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  };
  function send(event) {
    try {
      fetch(ORIGIN + '/interest', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'sonia', event: event }), keepalive: true
      }).catch(function () {});
    } catch (_) {}
  }
  if (store.get('ra_sonia_hidden') === '1') return;
  note.hidden = false;
  if (store.get('ra_sonia_voted') === '1') {
    btn.hidden = true; thanks.hidden = false;
  } else {
    send('view');
  }
  btn.addEventListener('click', function () {
    if (store.get('ra_sonia_voted') !== '1') send('click');
    store.set('ra_sonia_voted', '1');
    btn.hidden = true; thanks.hidden = false;
  });
  close.addEventListener('click', function () {
    if (store.get('ra_sonia_voted') !== '1') send('dismiss');
    store.set('ra_sonia_hidden', '1');
    note.hidden = true;
  });
})();
