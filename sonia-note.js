// "Sonia is back" note (premium voices launch). Replaces the 12/18 paywall poll; the poll's counts
// stay on the donation-goal Worker. Hiding is remembered in this browser only; nothing is sent.
(function () {
  const note = document.getElementById('soniaNote');
  if (!note) return;
  const KEY = 'ra_sonia_back_hidden';
  try { if (localStorage.getItem(KEY) === '1') return; } catch (_) {}
  note.hidden = false;
  document.getElementById('soniaClose').addEventListener('click', function () {
    try { localStorage.setItem(KEY, '1'); } catch (_) {}
    note.hidden = true;
  });
})();
