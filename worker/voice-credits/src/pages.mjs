// Wording of the two emails and the private summary page.
import { CHARS_PER_HOUR } from './packs.mjs';
import { liveFlag, now } from './ledger.mjs';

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

const send = (env, to, subject, text) => env.MAIL.send({
  to, from: { email: env.FROM_ADDRESS, name: 'Read-Aloud' }, replyTo: env.REPLY_TO, subject, text });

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
  const pct = (up, down) => up + down ? Math.round(100 * up / (up + down)) + '% liked' : 'no votes';
  const totalVotes = d.ratings.reduce((n, r) => n + r.up + r.down, 0);
  const newVotes = d.ratings.reduce((n, r) => n + r.day, 0);
  const lines = d.ratings.map(r => `- ${voiceName(r.voice)} (${voiceLanguage(r.voice)}): ${r.up} like, ${r.down} dislike, ` +
    `${pct(r.up, r.down)}${r.day ? `, ${r.day} new today` : ''}`);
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
${lines.length ? lines.join('\n') : 'No ratings yet.'}

Full details: ${env.WORKER_ORIGIN || ''}/admin`;
  return send(env, env.REPORT_TO, `Read-Aloud premium report: ${d.orders_day} sold, ${newVotes} new ratings`, text);
}
export function adminPage(env, d) {
  const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const card = (label, value, note = '') => `<div class="card"><span>${label}</span><b>${value}</b><small>${note}</small></div>`;
  const chars = (label, n) => card(label, num(n), `characters, ${hours(n)}`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Voice credits</title><style>
body{margin:0;background:#f3ecdd;color:#1a1c22;font:16px/1.45 Georgia,serif;padding:24px 18px}main{max-width:900px;margin:0 auto}
h1{font-style:italic;font-weight:400}.test{background:#f4d75e;padding:8px 12px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}.card{background:#faf4e6;border:1px solid #b8aa8a;padding:12px}
.card span,.card small{display:block;color:#6f6857;font-size:13px}.card b{font-size:26px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;margin-top:22px;background:#faf4e6}td,th{border:1px solid #d6c8a8;padding:7px 9px;text-align:left;font-size:14px}
</style></head><body><main><h1>Premium voice credits</h1>
${liveFlag(env) ? '' : '<p class="test">TEST MODE: no real money on this page.</p>'}
${env.PREMIUM_ENABLED === 'true' ? '' : '<p class="test">Premium voices are switched OFF.</p>'}
<div class="cards">${card('Sales before tax and fees', money(d.sales_cents), `${d.orders} orders, ${d.refunds} refunded`)}
${chars('Sold', d.sold)}${chars('Used', d.used)}
${card('Still owed to readers', num(d.owed), `characters, ${hours(d.owed)}<br>Est. Microsoft cost to serve: <strong>${azureCost(d.owed)}</strong>`)}
${card('Est. Microsoft bill this month', azureCost(d.month_chars), `${num(d.month_chars)} characters at $${AZURE_USD_PER_MILLION} per million`)}</div>
<div class="scroll"><table><tr><th>Order</th><th>Date</th><th>Email</th><th>Price</th><th>Bought</th><th>Left</th></tr>
${d.recent.map(o => `<tr><td>${esc(o.order_no)}</td><td>${date(o.created_at)}</td><td>${esc(o.email)}</td><td>${money(o.subtotal_cents)}</td><td>${num(o.chars)}</td><td>${o.refunded_at ? 'Refunded' : num(left(o))}</td></tr>`).join('')}
</table></div>
<h2>Buying page</h2>
<p>Last 24 hours: ${esc(funnelLine(d.funnel_day))}<br>Since 12/20: ${esc(funnelLine(d.funnel_all))}</p>
<h2>Voice ratings</h2>
${(d.ratings || []).length ? `<div class="scroll"><table><tr><th>Voice</th><th>&#128578; Like</th><th>&#128577; Dislike</th><th>Liked</th></tr>
${d.ratings.map(r => `<tr><td>${esc(r.voice.replace(/Neural$/, '').replace(':DragonHDLatest', ' (Advanced)'))}</td><td>${r.up}</td><td>${r.down}</td><td>${Math.round(100 * r.up / Math.max(1, r.up + r.down))}%</td></tr>`).join('')}
</table></div>` : '<p>No ratings yet.</p>'}
</main></body></html>`;
}
