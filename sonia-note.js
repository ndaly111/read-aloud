// "Sonia is back" note (premium voices launch). Replaces the 12/18 paywall poll; the poll's counts
// stay on the donation-goal Worker. Hiding is remembered in this browser only; nothing is sent.
(function () {
  const note = document.getElementById('soniaNote');
  if (!note) return;
  const KEY = 'ra_sonia_back_hidden';
  try { if (localStorage.getItem(KEY) === '1') return; } catch (_) {}
  // Three versions are being tested (ab.js). The note appears once the version is known.
  const show = function (version) {
    note.querySelectorAll('[data-ab]').forEach(function (el) { el.hidden = el.dataset.ab !== version; });
    note.hidden = false;
  };
  if (window.raAB) window.raAB.choose('home', true).then(show, function () { show('A'); });
  else show('A');
  document.getElementById('soniaClose').addEventListener('click', function () {
    try { localStorage.setItem(KEY, '1'); } catch (_) {}
    note.hidden = true;
  });
})();
