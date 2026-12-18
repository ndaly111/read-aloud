// Cloudflare Worker for verified aggregate Buy Me a Coffee support totals.
import { ROTATION_EXPERIMENT_ID, hourIndex, scheduledVariant } from './schedule.mjs';
// Stores only transaction IDs, amounts, timestamps and refund status. No donor PII.
const ORIGINS = new Set(['https://read-aloud.com', 'https://www.read-aloud.com']);
const json = (body, status, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }
});
function publicHeaders(request) {
  const origin = request.headers.get('Origin');
  return ORIGINS.has(origin) ? { 'access-control-allow-origin': origin, 'vary': 'Origin' } : {};
}
async function validSignature(body, secret, hex) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(hex || '')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  const actual = [...signature].map(b => b.toString(16).padStart(2, '0')).join('');
  let difference = 0;
  for (let i = 0; i < actual.length; i++) {
    difference |= actual.charCodeAt(i) ^ hex.toLowerCase().charCodeAt(i);
  }
  return difference === 0;
}
async function currentGoal(env, request) {
  const headers = publicHeaders(request);
  const goals = { B: Number(env.GOAL_B_USD) * 100, C: Number(env.GOAL_C_USD) * 100 };
  const rollout = env.SUPPORT_ROLLOUT_VARIANT || '';
  if (rollout && !['A', 'B', 'C'].includes(rollout)) {
    return json({ ready: false }, 200, headers);
  }
  // Fixed owner-selected targets; changing them mid-test invalidates the design.
  if (goals.B !== 5000 || goals.C !== 10000) {
    return json({ ready: false }, 200, headers);
  }
  const today = new Date();
  const year = today.getUTCFullYear();
  const monthNum = today.getUTCMonth();
  const month = year + '-' + String(monthNum + 1).padStart(2, '0');
  // The meter counts only donations made since GOAL_COUNT_FROM_UTC (the test restart), so
  // a goal is never shown already met before the test begins; it still resets each month.
  const countFrom = Date.parse(env.GOAL_COUNT_FROM_UTC || '');
  const start = Math.max(Date.UTC(year, monthNum, 1), Number.isFinite(countFrom) ? countFrom : 0) / 1000;
  const end = Date.UTC(year, monthNum + 1, 1) / 1000;
  // A progress total is published ONLY for a reconciled ledger month. Import individual
  // payment facts rather than an aggregate balance so late refunds and webhook retries
  // can update the same transaction without double counting. Without a verified ledger
  // the goal amount still shows, with no raised figure at all - never a guessed one.
  let raised = null;
  if (env.DB && env.GOAL_DATA_VERIFIED === 'true' && Number.isFinite(countFrom)) {
    const row = await env.DB.prepare(
      'SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM donations ' +
      'WHERE created_at >= ? AND created_at < ? AND refunded = 0'
    ).bind(Math.ceil(start), Math.min(end, Math.floor(today.getTime() / 1000) + 1)).first();
    raised = Number(row?.cents || 0);
    if (!Number.isSafeInteger(raised) || raised < 0) return json({ ready: false }, 200, headers);
  }
  const launch = Date.parse(env.EXPERIMENT_LAUNCH_UTC || '');
  // Donation-level ATTRIBUTION is a reporting label, not a launch gate: Buy Me a Coffee's
  // webhook payload carries no variant/referrer field, so a payment join may never exist.
  // The measurable per-variant outcome is the support click, so the test runs on that.
  const days = Number(env.EXPERIMENT_DAYS || 42);
  const active = !rollout && env.EXPERIMENT_ENABLED === 'true' &&
    Number.isFinite(launch) && launch <= today.getTime() && today.getTime() - launch < days * 86400000;
  return json({
    ready: true, currency: 'USD',
    month_label: new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(today),
    goals_cents: goals,
    totals_verified: raised !== null,
    raised_cents: raised,
    data_scope: 'verified_one_time_usd_donations',
    experiment_id: ROTATION_EXPERIMENT_ID,
    experiment_active: active,
    // The appeal everyone sees this UTC hour. Time-rotated, not per-visitor random.
    schedule_variant: active ? scheduledVariant(today.getTime()) : null,
    rollout_variant: rollout || null,
    launch_at: Number.isFinite(launch) ? new Date(launch).toISOString() : null,
    as_of: today.toISOString()
  }, 200, headers);
}
const EVENT_NAMES = new Set(['view', 'click', 'rollout_view', 'rollout_click']);
const VARIANTS = new Set(['A', 'B', 'C']);
// Own-counter exposure/click logging. GA4 event-scoped custom dimensions are not
// retroactive and are blocked by ad blockers, so the experiment counts its own
// aggregate events here. Stored per UTC hour/variant/event only - no identifiers at all.
// (experiment_events holds the retired per-visitor random design, Oct 12-16.)
async function recordEvent(request, env) {
  const headers = publicHeaders(request);
  if (!headers['access-control-allow-origin']) return new Response('Forbidden', { status: 403 });
  if (!env.DB) return new Response('Not configured', { status: 503 });
  if (Number(request.headers.get('content-length')) > 256) return new Response('Too large', { status: 413 });
  let body;
  try { body = await request.json(); }
  catch (_) { return new Response('Invalid JSON', { status: 400 }); }
  if (!body || typeof body !== 'object' || body.experiment_id !== ROTATION_EXPERIMENT_ID ||
      !VARIANTS.has(body.variant) || !EVENT_NAMES.has(body.event)) {
    return new Response('Invalid event', { status: 400, headers });
  }
  const now = Date.now();
  // Experiment events must carry the appeal scheduled now or in the previous hour (a page
  // opened just before the hour turned). Anything else is a stale client: drop it.
  if ((body.event === 'view' || body.event === 'click') &&
      body.variant !== scheduledVariant(now) && body.variant !== scheduledVariant(now - 3600000)) {
    return new Response(null, { status: 204, headers });
  }
  const increment = () => env.DB.prepare(
    'INSERT INTO rotation_events (hour, variant, event, count) VALUES (?, ?, ?, 1) ' +
    'ON CONFLICT(hour, variant, event) DO UPDATE SET count = rotation_events.count + 1'
  ).bind(hourIndex(now), body.variant, body.event).run();
  try { await increment(); }
  catch (_) {
    // First write on a database that predates the counter table: create it and retry once.
    // Must stay identical to rotation_events in schema.sql, which remains canonical.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS rotation_events (' +
      'hour INTEGER NOT NULL, variant TEXT NOT NULL, event TEXT NOT NULL, ' +
      'count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, variant, event))').run();
    await increment();
  }
  if (body.event === 'click') {
    // Click timestamps back up the hour-based donation credit (a click just before the hour
    // turned). Time + variant only - still no identifiers.
    // Must stay identical to click_times in schema.sql, which remains canonical.
    const ts = Math.floor(now / 1000);
    const log = () => env.DB.prepare('INSERT INTO click_times (ts, variant) VALUES (?, ?)')
      .bind(ts, body.variant).run();
    try { await log(); }
    catch (_) {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS click_times (' +
        'ts INTEGER NOT NULL, variant TEXT NOT NULL)').run();
      await log();
    }
  }
  return new Response(null, { status: 204, headers });
}
// Sonia paywall interest banner (12/18): aggregate per UTC day/item/event counts only, no
// identifiers. Separate from the donation experiment tables. Must match interest_counts in schema.sql.
const INTEREST_ITEMS = new Set(['sonia']);
const INTEREST_EVENTS = new Set(['view', 'click', 'dismiss']);
async function recordInterest(request, env) {
  const headers = publicHeaders(request);
  if (!headers['access-control-allow-origin']) return new Response('Forbidden', { status: 403 });
  if (!env.DB) return new Response('Not configured', { status: 503 });
  if (Number(request.headers.get('content-length')) > 256) return new Response('Too large', { status: 413 });
  let body;
  try { body = await request.json(); }
  catch (_) { return new Response('Invalid JSON', { status: 400, headers }); }
  if (!body || !INTEREST_ITEMS.has(body.item) || !INTEREST_EVENTS.has(body.event)) {
    return new Response('Invalid event', { status: 400, headers });
  }
  const day = new Date().toISOString().slice(0, 10);
  const increment = () => env.DB.prepare(
    'INSERT INTO interest_counts (day, item, event, count) VALUES (?, ?, ?, 1) ' +
    'ON CONFLICT(day, item, event) DO UPDATE SET count = interest_counts.count + 1'
  ).bind(day, body.item, body.event).run();
  try { await increment(); }
  catch (_) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS interest_counts (' +
      'day TEXT NOT NULL, item TEXT NOT NULL, event TEXT NOT NULL, ' +
      'count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, item, event))').run();
    await increment();
  }
  if (body.event === 'click') await recordVoter(request, env, body.item);
  return new Response(null, { status: 204, headers });
}
// One vote per network address: the address is stored only as a salted SHA-256 hash (salt
// lives in D1, not the public repo), plus Cloudflare's country code. Never the raw IP.
async function interestSalt(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS interest_salt (' +
    'id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL)').run();
  const fresh = [...crypto.getRandomValues(new Uint8Array(32))]
    .map(b => b.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare('INSERT OR IGNORE INTO interest_salt (id, salt) VALUES (1, ?)').bind(fresh).run();
  const row = await env.DB.prepare('SELECT salt FROM interest_salt WHERE id = 1').first();
  return row.salt;
}
async function recordVoter(request, env, item) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) return;
  const salt = await interestSalt(env);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '|' + ip));
  const voter = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const country = (request.cf && request.cf.country) || 'XX';
  const insert = () => env.DB.prepare('INSERT OR IGNORE INTO interest_votes (item, voter, country, ts) ' +
    'VALUES (?, ?, ?, ?)').bind(item, voter, country, Math.floor(Date.now() / 1000)).run();
  try { await insert(); }
  catch (_) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS interest_votes (' +
      'item TEXT NOT NULL, voter TEXT NOT NULL, country TEXT NOT NULL, ts INTEGER NOT NULL, ' +
      'PRIMARY KEY (item, voter))').run();
    await insert();
  }
}
// Public read-out: aggregate totals only (no hashes, no times).
async function interestSummary(url, env, request) {
  const item = url.searchParams.get('item') || 'sonia';
  if (!INTEREST_ITEMS.has(item)) return json({ error: 'unknown item' }, 400);
  const out = { item, unique_voters: 0, raw_clicks: 0, views: 0, dismissed: 0, by_country: {}, by_day: {} };
  try {
    const counts = await env.DB.prepare('SELECT day, event, count FROM interest_counts WHERE item = ? ORDER BY day')
      .bind(item).all();
    for (const r of counts.results) {
      if (r.event === 'click') out.raw_clicks += r.count;
      if (r.event === 'view') out.views += r.count;
      if (r.event === 'dismiss') out.dismissed += r.count;
      out.by_day[r.day] = out.by_day[r.day] || {};
      out.by_day[r.day][r.event] = r.count;
    }
  } catch (_) {}
  try {
    const votes = await env.DB.prepare('SELECT country, COUNT(*) AS n FROM interest_votes WHERE item = ? ' +
      'GROUP BY country ORDER BY n DESC').bind(item).all();
    for (const r of votes.results) { out.by_country[r.country] = r.n; out.unique_voters += r.n; }
  } catch (_) {}
  const wantsHtml = (url.searchParams.get('format') !== 'json') &&
    (request.headers.get('accept') || '').includes('text/html');
  if (!wantsHtml) return json(out, 200, { 'cache-control': 'no-store' });
  return new Response(summaryPage(out), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function summaryPage(o) {
  const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (_) {}
  const country = code => { try { return (names && names.of(code)) || code; } catch (_) { return code; } };
  const pct = o.views ? Math.round(1000 * o.unique_voters / o.views) / 10 : 0;
  const countries = Object.entries(o.by_country)
    .map(([c, n]) => `<li><span>${esc(country(c))}</span><b>${n}</b></li>`).join('') || '<li><span>No votes yet</span></li>';
  const days = Object.entries(o.by_day).reverse().map(([d, e]) =>
    `<li><span>${esc(d)}</span><b>${e.click || 0} votes &middot; ${e.view || 0} views</b></li>`).join('');
  const shared = o.raw_clicks > o.unique_voters
    ? `<p class="small">${o.raw_clicks - o.unique_voters} extra clicks came from addresses that had already voted and were not counted.</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="60">
<title>Sonia poll</title><style>
body{margin:0;background:#f3ecdd;color:#1a1c22;font:17px/1.45 Georgia,serif;padding:24px 18px}
main{max-width:520px;margin:0 auto}h1{font-style:italic;font-weight:400;font-size:30px;margin:0 0 4px}
.k{font:12px ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:#9d2613}
.big{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:20px 0}
.card{background:#faf4e6;border:1px solid #b8aa8a;padding:14px}.card.hot{border-left:4px solid #c8341e}
.card b{display:block;font-size:40px;line-height:1.1}.card span{font:12px ui-monospace,monospace;color:#6f6857;text-transform:uppercase;letter-spacing:.06em}
ul{list-style:none;padding:0;margin:8px 0 22px;background:#faf4e6;border:1px solid #b8aa8a}
li{display:flex;justify-content:space-between;padding:9px 14px;border-top:1px solid #ddd0b1}li:first-child{border-top:0}
.small{font-size:14px;color:#6f6857}</style></head><body><main>
<p class="k">Read-Aloud poll</p><h1>Who wants Sonia back?</h1>
<p class="small">Updates every minute. Each network address counts once.</p>
<div class="big">
<div class="card hot"><b>${o.unique_voters}</b><span>Votes for Sonia</span></div>
<div class="card"><b>${pct}%</b><span>Of viewers voted</span></div>
<div class="card"><b>${o.views}</b><span>Saw the note</span></div>
<div class="card"><b>${o.dismissed}</b><span>Hid it, no vote</span></div>
</div>${shared}
<p class="k">Votes by country</p><ul>${countries}</ul>
<p class="k">By day</p><ul>${days || '<li><span>Nothing yet</span></li>'}</ul>
</main></body></html>`;
}
async function processWebhook(request, env) {
  if (!env.DB || !env.BMC_WEBHOOK_SECRET) return new Response('Not configured', { status: 503 });
  if (Number(request.headers.get('content-length')) > 64000) return new Response('Too large', { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return new Response('Invalid body', { status: 400 });
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 64000) {
      await reader.cancel();
      return new Response('Too large', { status: 413 });
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  if (body.byteLength > 64000) return new Response('Too large', { status: 413 });
  if (!await validSignature(body, env.BMC_WEBHOOK_SECRET, request.headers.get('x-signature-sha256'))) {
    return new Response('Invalid signature', { status: 401 });
  }
  let event;
  try { event = JSON.parse(new TextDecoder().decode(body)); }
  catch (_) { return new Response('Invalid JSON', { status: 400 }); }
  // Test events cannot affect public donation totals.
  if (!event || typeof event !== 'object' || Array.isArray(event)) return new Response('Invalid event', { status: 400 });
  if (event.live_mode !== true) return new Response(null, { status: 204 });
  if (event.type !== 'donation.created' && event.type !== 'donation.refunded') {
    return new Response(null, { status: 204 });
  }
  const data = event.data || {};
  if (data.currency !== 'USD') {
    // Non-USD contributions must be reconciled manually; do not use false conversions.
    return new Response(null, { status: 204 });
  }
  const id = String(data.id ?? '');
  const created = data.created_at;
  const cents = Math.round(data.amount * 100);
  if (!Number.isSafeInteger(data.id) || data.id <= 0 || !Number.isSafeInteger(created) || created <= 0 ||
      created > Math.floor(Date.now() / 1000) + 60 || typeof data.amount !== 'number' ||
      !Number.isSafeInteger(cents) || cents <= 0 ||
      Math.abs(data.amount * 100 - cents) > 0.000001) {
    return new Response('Invalid donation', { status: 400 });
  }
  if (event.type === 'donation.created' && data.status !== 'succeeded') {
    return new Response(null, { status: 204 });
  }
  const refunded = event.type === 'donation.refunded' || data.status === 'refunded' ||
    data.refunded === true || data.refunded === 'true';
  // Upsert is idempotent on BMC transaction ID, including retries/refunds out of order.
  const result = await env.DB.prepare(
    'INSERT INTO donations (id, created_at, amount_cents, refunded) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET refunded=MAX(donations.refunded, excluded.refunded) ' +
    'WHERE donations.created_at=excluded.created_at AND donations.amount_cents=excluded.amount_cents'
  ).bind(id, created, cents, refunded ? 1 : 0).run();
  if (result.meta?.changes === 0) return new Response('Payment conflict: reconcile ledger', { status: 409 });
  return new Response(null, { status: 204 });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/goal') {
      if (request.method === 'OPTIONS') return new Response(null, {
        status: 204,
        headers: { ...publicHeaders(request), 'access-control-allow-methods': 'GET, OPTIONS' }
      });
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      try { return await currentGoal(env, request); }
      catch (_) { return json({ ready: false }, 503, publicHeaders(request)); }
    }
    if (url.pathname === '/event') {
      if (request.method === 'OPTIONS') return new Response(null, {
        status: 204,
        headers: { ...publicHeaders(request), 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type' }
      });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // A counter failure must never affect the page or the reading tool.
      try { return await recordEvent(request, env); }
      catch (_) { return new Response(null, { status: 204, headers: publicHeaders(request) }); }
    }
    if (url.pathname === '/interest/summary' && request.method === 'GET') {
      return await interestSummary(url, env, request);
    }
    if (url.pathname === '/interest') {
      if (request.method === 'OPTIONS') return new Response(null, {
        status: 204,
        headers: { ...publicHeaders(request), 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type' }
      });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      try { return await recordInterest(request, env); }
      catch (_) { return new Response(null, { status: 204, headers: publicHeaders(request) }); }
    }
    if (url.pathname === '/webhook' && request.method === 'POST') {
      try { return await processWebhook(request, env); }
      catch (_) { return new Response('Temporary error', { status: 503 }); }
    }
    return new Response('Not found', { status: 404 });
  }
};
