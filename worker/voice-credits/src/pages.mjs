// Wording of the two emails and the private summary page.
import { CHARS_PER_HOUR } from './packs.mjs';
import { liveFlag, now } from './ledger.mjs';
import { voiceRows, ROUND_DAYS } from './dashboard.mjs';
import { styles, sortVoices } from './admin-ui.mjs';

const num = n => n.toLocaleString('en-US');
function money(amount, currency = 'usd') {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  // Stripe amounts are in the smallest unit, and it counts ISK and UGX in hundredths.
  const digits = ['isk', 'ugx'].includes(currency) ? 2 : format.resolvedOptions().maximumFractionDigits;
  return format.format(amount / 10 ** digits);
}
const date = s => new Date(s * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
const hours = chars => { const h = Math.round(chars / CHARS_PER_HOUR * 10) / 10; return `about ${h} ${h === 1 ? 'hour' : 'hours'} at 1x speed`; };
const left = o => (o.refunded_at || o.expires_at <= now() ? 0 : o.remaining);
const shop = env => env.SITE_ORIGIN + '/premium-voices.html';
const sign = 'Questions? Just reply to this email.\n\nRead-Aloud.com';

const send = (env, to, subject, text, html) => env.MAIL.send({
  to, from: { email: env.FROM_ADDRESS, name: 'Read-Aloud' }, replyTo: env.REPLY_TO, subject, text,
  ...(html && { html }) });

export const sendPurchase = (env, o) => send(env, o.email, 'Your Read-Aloud premium voice code', `Thank you! Your premium voice credits are ready.

Your code: ${o.code}

This order: ${num(o.chars)} characters, ${hours(o.chars)}
Order number: ${o.order_no}
Paid: ${money(o.total_cents, o.currency)}
Your credits never expire.

The code is already saved in the browser you bought it with. To use it on another device, enter it at:
${shop(env)}

Anyone with this code can use your credits, so share it only with people you want to have them.

${sign}`);

export const sendMoved = (env, o) => send(env, o.email, 'Your new Read-Aloud premium voice code', `We moved your premium voice credits to a new code. Your old code no longer works.

Your new code: ${o.code}

Left from order ${o.order_no}: ${num(left(o))} characters, ${hours(left(o))}

To use it, open this page. If your old code is still saved there, choose "Forget this code on this device" first, then enter the new one:
${shop(env)}

${sign}`);

export const sendOrders = (env, email, orders) => send(env, email, 'Your Read-Aloud premium voice codes', `Here is every premium voice order made with this email, newest first.

${orders.map(o => `Order ${o.order_no}, ${date(o.created_at)}${o.refunded_at ? ' (Refunded)' : ''}
Code: ${o.code}
Paid: ${money(o.total_cents, o.currency)}
Bought: ${num(o.chars)} characters, ${hours(o.chars)}
Left: ${num(left(o))} characters, ${hours(left(o))}${o.expires_at <= now() ? `\nExpired on: ${date(o.expires_at)}` : ''}`).join('\n\n')}

You can use: ${num(orders.reduce((sum, o) => sum + left(o), 0))} characters, ${hours(orders.reduce((sum, o) => sum + left(o), 0))}

Enter a code or buy more:
${shop(env)}

${sign}`);

const AZURE_USD_PER_MILLION = 16;
const azureCost = chars => money(chars / 1e6 * AZURE_USD_PER_MILLION * 100);

const LANGUAGES = { 'en-GB': 'English (UK)', 'en-US': 'English (US)', 'fr-FR': 'French', 'fr-CA': 'French (Canada)',
  'de-DE': 'German', 'it-IT': 'Italian', 'es-ES': 'Spanish (Spain)', 'es-MX': 'Spanish (Mexico)',
  'pt-BR': 'Portuguese (Brazil)', 'pt-PT': 'Portuguese (Portugal)', 'zh-CN': 'Chinese', 'ja-JP': 'Japanese',
  'ko-KR': 'Korean', 'hi-IN': 'Hindi' };
const voiceName = id => {
  const [base, hd] = id.split(':');
  return base.slice(6).replace(/Neural$/, '') + (hd ? ' Advanced' : '');
};
const voiceLanguage = id => LANGUAGES[id.slice(0, 5)] || id.slice(0, 5);

// "120 visitors (150 page views), 4 opened checkout, 1 bought: 0.8% of visitors"
const funnelLine = f => `${num(f.visitors)} ${f.visitors === 1 ? 'visitor' : 'visitors'} (${num(f.views)} page views), ` +
  `${f.checkouts} opened checkout, ${f.purchases} bought` +
  (f.visitors ? `: ${(Math.round(1000 * f.purchases / f.visitors) / 10)}% of visitors` : '');

// Instant alerts to Nick (12/20). The buyer's address is masked; the admin page has the full one.
const mask = email => (email || '').replace(/^(.)[^@]*@/, '$1***@');
export function sendSaleAlert(env, o, totals) {
  const topUp = o.origin !== o.session_id;
  return send(env, env.REPORT_TO, `New sale: ${money(o.subtotal_cents)} (${num(o.chars)} characters)`,
`A premium voice purchase just came in.

Order ${o.order_no}: ${num(o.chars)} characters, ${hours(o.chars)}
Price: ${money(o.subtotal_cents)} (paid ${money(o.total_cents, o.currency)} including any tax)
Buyer: ${mask(o.email)}${topUp ? ' (a top-up of an existing code)' : ''}

All sales so far: ${totals.orders} ${totals.orders === 1 ? 'purchase' : 'purchases'}, ${money(totals.cents)} before tax and fees.

Admin page: ${env.WORKER_ORIGIN || ''}/admin`);
}
export function sendRefundAlert(env, b, kind) {
  return send(env, env.REPORT_TO, `${kind === 'dispute' ? 'Chargeback' : 'Refund'}: order ${b.order_no} (${money(b.subtotal_cents)})`,
`${kind === 'dispute' ? 'A buyer opened a chargeback on' : 'Stripe recorded a refund for'} order ${b.order_no} (${money(b.subtotal_cents)}).
The ${num(b.remaining)} characters left on it have been removed from the code.

Admin page: ${env.WORKER_ORIGIN || ''}/admin`);
}

// One test in the morning email: the score of each version, then where the decision stands.
function testLines(t) {
  const percent = (n, of) => of ? (Math.round(1000 * n / of) / 10) + '%' : '0%';
  const arms = t.arms.map(a => `- ${a.variant}, ${a.label}: ${num(a.visitors)} visitors, ${num(a.goals)} ${t.goal} (${percent(a.goals, a.visitors)})` +
    (t.test === 'buy' ? `, ${num(a.plays)} played a sample, ${num(a.packs)} picked a pack` : '') + `, ${a.orders} bought, ${money(a.cents)}`);
  const won = t.winner && t.arms.find(a => a.variant === t.winner);
  const status = !t.started ? 'No visitors yet.'
    : won ? `WINNER: ${won.variant}, ${won.label}. Everyone has seen it since ${date(t.decided_at)}.`
    : t.ended_at ? `Day ${t.days}: planned size reached with no clear winner, so all versions keep running until one pulls ahead.`
    : `Day ${t.days}: still running. Planned size is ${num(t.planned)} visitors per version.`;
  return `${t.name}. ${status}\n${arms.join('\n')}`;
}

// Nick's morning email (12/20): usage by day, week and month, purchases, characters used vs outstanding, cost of what is owed, ratings.
export function sendReport(env, d) {
  const totalVotes = d.ratings.reduce((n, r) => n + r.up + r.down, 0);
  const newVotes = d.ratings.reduce((n, r) => n + r.day, 0);
  const day = new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const eastern = (s, options) => new Date(s * 1000).toLocaleDateString('en-US', { timeZone: 'America/New_York', ...options });
  const short = s => eastern(s, { month: 'short', day: 'numeric' });
  const span = p => `${short(p.from)} to ${short(p.to - 1)}`;
  const used = p => `${num(p.chars)} characters, ${hours(p.chars)}, Microsoft cost ${azureCost(p.chars)}; ` +
    `${p.orders} ${p.orders === 1 ? 'purchase' : 'purchases'}, ${money(p.sales)}`;
  const u = d.usage;
  const text = `Read-Aloud premium voices, ${day}

USAGE (through midnight Eastern)
Yesterday (${eastern(u.day.from, { weekday: 'short', month: 'short', day: 'numeric' })}): ${used(u.day)}
This week (${span(u.week)}): ${used(u.week)}
This month (${span(u.month)}): ${used(u.month)}

MONTH BY MONTH
${u.months.map((m, i) => `- ${eastern(m.from, { month: 'long', year: 'numeric' })}${i ? '' : ' so far'}: ${used(m)}`).join('\n')}

PURCHASES
Last 24 hours: ${d.orders_day} ${d.orders_day === 1 ? 'purchase' : 'purchases'}, ${money(d.sales_day)} before tax and fees
All time: ${d.orders_all} purchases, ${money(d.sales_all)}${d.refunds_all ? `, ${d.refunds_all} refunded` : ''}

CHARACTERS
Sold: ${num(d.sold)}
Used: ${num(d.used)} (${num(d.used_day)} in the last 24 hours)
Outstanding: ${num(d.owed)} (${hours(d.owed)})
Cost to serve the outstanding characters: about ${azureCost(d.owed)} (Microsoft, at $${AZURE_USD_PER_MILLION} per million)

BUYING PAGE
Last 24 hours: ${funnelLine(d.funnel_day)}
Since 12/20: ${funnelLine(d.funnel_all)}

${(d.tests || []).length ? `PAGE TESTS\n${d.tests.map(testLines).join('\n\n')}\n\n` : ''}RATINGS
New in the last 24 hours: ${newVotes}. All time: ${totalVotes}.
${usageNote(d.weekly)}`;
  const url = (env.WORKER_ORIGIN || '') + '/admin';
  const rows = voiceRows(d.ratings, d.weekly);
  const plain = [headings, ...rows.map(r => [voiceName(r.voice) + ' · ' + voiceLanguage(r.voice),
    r.up, r.down, share(r.chars, d.weekly?.total)])].map(row => row.join(' | ')).join('\n');
  const html = `<div style="max-width:640px;font:15px/1.5 Arial,sans-serif;color:#242426">
    <p>${esc(text).replaceAll('\n', '<br>')}</p>
    ${voiceTable(rows, d.weekly, true)}
    <p><a href="${esc(url)}">Open dashboard</a></p></div>`;
  return send(env, env.REPORT_TO, `Read-Aloud premium report: ${d.orders_day} sold, ${newVotes} new ratings`,
    text + '\n' + (rows.length ? plain : 'No voice activity yet.') + '\n\nFull details: ' + url, html);
}
const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const stamp = t => new Date(t * 1000).toLocaleString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric',
  year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: false });
const pct = (n, d) => d ? (100 * n / d).toFixed(2) + '%' : '—';
const share = (chars, total) => !total ? '—' : chars && chars / total < 0.0005 ? '<0.1%' : (100 * chars / total).toFixed(1) + '%';
const headings = ['Voice & language', 'Likes', 'Dislikes', 'Character share'];
function usageNote(u) {
  if (!u) return 'All-time ratings. Weekly character usage is unavailable.';
  return 'All-time ratings. ' + num(u.total) + ' premium characters generated in the past 7 days, excluding cached replays.' +
    (u.total ? '' : ' No shares to calculate.');
}

function voiceTable(rows, u, email = false) {
  if (!rows.length) return '<p>No voice activity yet.</p>';
  const attr = i => email ? ` style="padding:7px 4px;border-bottom:1px solid #d5cdbf;overflow-wrap:anywhere;text-align:${i ? 'right' : 'left'}"` : '';
  const header = headings.map((h, i) => email ? `<th${attr(i)}>${esc(h)}</th>` :
    `<th scope="col"${i === 3 && u?.total ? ' aria-sort="descending"' : ''}><button type="button">${esc(h)}</button></th>`).join('');
  const body = rows.map(r => {
    const name = esc(voiceName(r.voice)), lang = esc(voiceLanguage(r.voice));
    const percent = esc(share(r.chars, u?.total));
    const bar = !email && u?.total && r.chars ?
      `<span class="track"><i style="width:${100 * r.chars / u.total}%"></i></span>` : '';
    const cells = [`${name}<br><small>${lang}</small>`, num(r.up), num(r.down),
      `${bar}<b>${percent}</b>${!email && u ? '<small>' + num(r.chars) + ' chars</small>' : ''}`];
    return '<tr>' + cells.map((value, i) => {
      const sort = [name + ' ' + lang, r.up, r.down, r.chars][i];
      return `<td${email ? attr(i) : ' data-value="' + sort + '"'}>${value}</td>`;
    }).join('') + '</tr>';
  }).join('');
  return `<table ${email ? 'style="width:100%;border-collapse:collapse;font-size:14px"' : 'id="voice-table"'}>
    <thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`;
}

// On small screens each version becomes a labeled group, without horizontal scrolling.
function table(headers, rows, style = '') {
  return `<table class="${style}"><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(row => '<tr>' + row.map((v, i) => `<td data-label="${esc(headers[i])}">${v}</td>`).join('') + '</tr>').join('')}</tbody></table>`;
}
const badge = (label, win = false) => `<span class="badge${win ? ' win' : ''}">${esc(label)}</span>`;
function pageTest(t) {
  const buy = t.test === 'buy';
  const status = t.winner ? 'Winner · ' + t.winner : !t.started ? 'Awaiting visitors' :
    t.ended_at ? 'Extended · No winner yet' : 'Running · Day ' + (t.days + 1);
  const note = t.winner ? 'Shown to everyone since ' + date(t.decided_at) + '.' :
    'Target of ' + num(t.planned) + ' visitors per version.';
  const headers = ['Version', 'Visitors', ...(buy ? ['Played sample', 'Picked pack'] : []),
    buy ? 'Checkouts' : 'Page visits', 'Goal rate', 'Orders', 'Sales'];
  return `<article><header><h3>${esc(t.name)}</h3>${badge(status, !!t.winner)}</header>
    <p>Goal &middot; ${buy ? 'Open checkout' : 'Visit the buying page'}. ${note}</p>
    ${table(headers, t.arms.map(a => [
      `<b class="letter">${esc(a.variant)}</b> ${buy && a.variant === 'B' ? '$10 pack highlighted with purchase terms' : esc(a.label)}`, num(a.visitors),
      ...(buy ? [num(a.plays), num(a.packs)] : []), num(a.goals),
      `<strong>${pct(a.goals, a.visitors)}</strong>`, num(a.orders), money(a.cents)
    ]), 'compare')}</article>`;
}
function appealTest(a) {
  if (!a) return '<p>Donation test results are unavailable.</p>';
  const status = a.day < 1 ? 'Scheduled' : a.day > ROUND_DAYS ? 'Complete' : 'Day ' + a.day + ' of ' + ROUND_DAYS;
  return `<article><header><h3>Donation appeal</h3>${badge(status)}</header>
    <p>Gifts per 1,000 views &middot; ${date(a.start)} to ${date(a.end)}</p>
    ${table(['Version', 'Views', 'Clicks', 'Click rate', 'Gifts', 'Raised', 'Gifts / 1k views'], a.arms.map(r => [
      `<b class="letter">${esc(r.variant)}</b> ${r.variant === 'A' ? 'Coffee link' : '$50 monthly goal'}`,
      num(r.views), num(r.clicks), pct(r.clicks, r.views), num(r.count), money(r.cents),
      `<strong>${r.views ? (1000 * r.count / r.views).toFixed(3) : '—'}</strong>`
    ]), 'compare')}
    <p class="foot">Each gift is credited to the version scheduled that hour. This estimates which appeal the donor saw.</p></article>`;
}
function donations(h) {
  if (!h) return '<p>Donation history is unavailable.</p>';
  if (!h.gifts.length) return '<p>No donations recorded yet.</p>';
  const month = key => new Date(key + '-01T00:00:00Z').toLocaleString('en-US',
    { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `<p>One-time USD gifts recorded since ${date(h.gifts.at(-1).created_at)}. Months use UTC, like the public goal.
    Totals exclude refunded gifts and are before fees.</p>
    ${table(['Month', 'Gifts', 'Refunds', 'Raised'], h.months.map(m => [
      month(m.key), num(m.count), num(m.refunds), `<strong>${money(m.cents)}</strong>`]), 'months')}
    <details><summary>Donation history <small>${num(h.gifts.length)} ${h.gifts.length === 1 ? 'payment' : 'payments'}</small></summary>
    <div class="history">${table(['Date & time (UTC)', 'Amount', 'Status'], h.gifts.map(g => [
      stamp(g.created_at), money(g.amount_cents), g.refunded ? 'Refunded' : 'Received']))}</div>
    </details>`;
}

export function adminPage(env, d) {
  const live = liveFlag(env);
  const card = (label, value, note) => `<div class="metric"><span>${label}</span><b>${value}</b><small>${note}</small></div>`;
  const period = (name, f) => [name, num(f.views), num(f.visitors), num(f.checkouts), num(f.purchases), pct(f.purchases, f.visitors)];
  const rows = voiceRows(d.ratings, d.usage);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Premium voice credits · Read-Aloud</title><style>${styles}</style></head>
<body><main><header class="mast"><span>Read-Aloud <em>/</em> Private dashboard</span>
<small>As of ${stamp(d.asOf)} UTC</small></header>
<h1>Premium voice credits</h1>
${live ? '' : '<p class="test">TEST MODE: no real money on this page.</p>'}
${env.PREMIUM_ENABLED === 'true' ? '' : '<p class="test">Premium voices are switched OFF.</p>'}
<nav aria-label="Dashboard"><a href="#purchases">Purchases</a><a href="#tests">Marketing tests</a>
${live ? '<a href="#donations">Donations</a>' : ''}<a href="#voices">Voice ratings</a></nav>
<section id="purchases" aria-label="Purchases">
<div class="metrics">
${card('Premium sales', money(d.sales_cents), num(d.orders) + ' orders · ' + num(d.refunds) + ' refunded')}
${card('Characters sold', num(d.sold), hours(d.sold))}
${card('Characters used', num(d.used), hours(d.used))}
${card('Still owed to readers', num(d.owed), hours(d.owed) + '<br>Est. cost to serve ' + azureCost(d.owed))}
${card('Est. Microsoft bill', azureCost(d.month_chars), num(d.month_chars) + ' characters this month at $' + AZURE_USD_PER_MILLION + ' per million')}
</div>
<details class="orders" open><summary>Recent purchases <small>Up to 25 orders · Before tax and fees</small></summary>
${d.recent.length ? table(['Order', 'Date', 'Email', 'Price', 'Bought', 'Left'], d.recent.map(o => [
  esc(o.order_no), date(o.created_at), esc(o.email), money(o.subtotal_cents), num(o.chars),
  o.refunded_at ? 'Refunded' : num(left(o))]), 'compare orders-table') : '<p>No purchases yet.</p>'}
</details></section>
<section id="tests"><h2>Marketing tests</h2>
<p>Orders and sales exclude refunds. One purchase can count toward both page tests.</p>
${d.tests ? d.tests.map(pageTest).join('') : '<p>Page test results are unavailable.</p>'}
${live ? appealTest(d.appeal) : ''}
<details><summary>Buying page activity</summary>
${table(['Period', 'Views', 'Visitors', 'Checkouts', 'Purchases', 'Purchase rate'], [
  period('Last 24 hours', d.funnel_day), period('Since Dec 20, 2026', d.funnel_all)], 'compare')}</details>
</section>
${live ? `<section id="donations"><header><h2>Donations</h2>
${d.history ? `<b class="total">${money(d.history.total.cents)} <small>from ${num(d.history.total.count)} gifts</small></b>` : ''}</header>
${donations(d.history)}</section>` : ''}
<section id="voices"><h2>Voice ratings</h2>
<p>${usageNote(d.usage)} ${rows.length ? 'Select a column to sort.' : ''}</p>
${voiceTable(rows, d.usage)}</section>
<a class="top" href="#">Back to top &uarr;</a>
</main><script>${sortVoices}</script></body></html>`;
}
