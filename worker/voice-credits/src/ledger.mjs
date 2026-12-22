// Every read and write of the voice_* tables. Times are unix seconds.
export const now = () => Math.floor(Date.now() / 1000);
// Credits bought in Stripe test mode are only usable while the Worker runs on a test key.
export const liveFlag = env => (/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY || '') ? 1 : 0);

// Crockford base32: no I, L, O or U, and look-alikes are read back as the digit.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const randomText = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => ALPHABET[b & 31]).join('');
const newCode = () => randomText(16).match(/.{4}/g).join('-');
export function normalizeCode(input) {
  const raw = String(input ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return raw.length === 16 ? raw.match(/.{4}/g).join('-') : null;
}

// Usable batches of a code (?1 code id, ?2 livemode, ?3 now), oldest first, with running totals.
const USABLE = `WITH usable AS (
  SELECT session_id, remaining,
    SUM(remaining) OVER (ORDER BY created_at, session_id ROWS UNBOUNDED PRECEDING) - remaining AS before,
    SUM(remaining) OVER () AS total
  FROM voice_batches
  WHERE code_id = ?1 AND livemode = ?2 AND expires_at > ?3 AND refunded_at IS NULL AND remaining > 0)`;

export async function findCode(env, input) {
  const code = normalizeCode(input);
  return code && env.DB.prepare('SELECT id, code FROM voice_codes WHERE code = ? AND disabled_at IS NULL').bind(code).first();
}

export async function balance(env, codeId) {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(remaining), 0) AS chars, MIN(expires_at) AS next_expiry ' +
    'FROM voice_batches WHERE code_id = ? AND livemode = ? AND expires_at > ? AND refunded_at IS NULL AND remaining > 0')
    .bind(codeId, liveFlag(env), now()).first();
  const canReplay = !row.chars && await env.DB.prepare(`SELECT 1 FROM voice_spends s
    JOIN voice_batches b ON b.session_id = s.batch_id
    WHERE s.code_id = ? AND b.livemode = ? AND s.created_at > ? AND b.refunded_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM voice_holds WHERE token = s.token) LIMIT 1`)
    .bind(codeId, liveFlag(env), now() - REREAD_FREE_SECONDS).first();
  return { chars: row.chars, next_expiry: row.next_expiry, can_replay: !!canReplay };
}

// Takes chars from the oldest batches in one statement (the insert trigger lowers `remaining`),
// so parallel requests can never overspend. A ref this code paid for in the last REREAD_FREE_SECONDS
// costs nothing, unless that payment was refunded or made in the other Stripe mode. After that the
// reading is charged again: the voice server only keeps premium audio that long, so a later re-read
// is a new Azure bill. Keep the server's premium audio cache at least this long.
export const REREAD_FREE_SECONDS = 24 * 3600;
const HOLD_SECONDS = 300; // longer than the voice server's hard synthesis timeout
export async function expireHolds(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM voice_spends WHERE token IN (SELECT token FROM voice_holds WHERE deadline <= ?)').bind(t),
    env.DB.prepare('DELETE FROM voice_holds WHERE deadline <= ?').bind(t),
  ]);
}

const PAID = (ref, since) => `SELECT s.token, h.deadline FROM voice_spends s
  JOIN voice_batches b ON b.session_id = s.batch_id LEFT JOIN voice_holds h ON h.token = s.token
  WHERE s.code_id = ?1 AND s.ref = ${ref} AND s.created_at > ${since} AND b.livemode = ?2
  GROUP BY s.token HAVING COUNT(b.refunded_at) = 0`;
export async function spend(env, codeId, ref, chars) {
  const token = crypto.randomUUID();
  const t = now(), since = t - REREAD_FREE_SECONDS;
  const [, , paid] = await env.DB.batch([
    env.DB.prepare(`${USABLE}
      INSERT INTO voice_spends (code_id, ref, token, batch_id, chars, created_at)
      SELECT ?1, ?4, ?6, session_id, MIN(remaining, ?5 - before), ?3 FROM usable
      WHERE total >= ?5 AND before < ?5
        AND NOT EXISTS (${PAID('?4', '?7')})`)
      .bind(codeId, liveFlag(env), t, ref, chars, token, since),
    env.DB.prepare(`INSERT INTO voice_holds (token, deadline)
      SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM voice_spends WHERE token = ?1)`).bind(token, t + HOLD_SECONDS),
    env.DB.prepare(PAID('?3', '?4')).bind(codeId, liveFlag(env), ref, since),
  ]);
  const charged = paid.results.some(row => row.token === token);
  if (!charged && paid.results.some(row => row.deadline)) return { pending: true };
  const b = await balance(env, codeId);
  return { ok: paid.results.length > 0, charged, ...(charged && { token }), remaining: b.chars,
    ...(!paid.results.length && b.can_replay && { can_replay: true }) };
}

export async function release(env, codeId, ref, token) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM voice_spends WHERE code_id = ? AND ref = ? AND token = ?
      AND token IN (SELECT token FROM voice_holds)`).bind(codeId, ref, token),
    env.DB.prepare('DELETE FROM voice_holds WHERE token = ?1 AND NOT EXISTS (SELECT 1 FROM voice_spends WHERE token = ?1)').bind(token),
  ]);
}

export async function commit(env, codeId, ref, token) {
  // Repeating a successful commit after a lost response is safe. Never revive an expired hold.
  const [, result] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM voice_holds WHERE token = ?1 AND deadline > ?2 AND EXISTS
      (SELECT 1 FROM voice_spends WHERE token = ?1 AND code_id = ?3 AND ref = ?4)`).bind(token, now(), codeId, ref),
    env.DB.prepare(`SELECT 1 FROM voice_spends s JOIN voice_batches b ON b.session_id = s.batch_id
      WHERE s.token = ?1 AND s.code_id = ?2 AND s.ref = ?3 AND b.livemode = ?4
      AND NOT EXISTS (SELECT 1 FROM voice_holds WHERE token = ?1)
      GROUP BY s.token HAVING COUNT(b.refunded_at) = 0`).bind(token, codeId, ref, liveFlag(env)),
  ]);
  return result.results.length > 0;
}

// Records a paid Checkout Session. Repeats are no-ops: the session id is the key everywhere.
const NEVER_YEARS = 100;
export async function recordPurchase(env, session) {
  const t = now();
  // Credits never expire (Nick 12/19): codes are transferable like gift cards, and California and
  // others ban expiry on those. The column stays (and is still checked) with a 100-year date.
  const expires = new Date(t * 1000);
  expires.setUTCFullYear(expires.getUTCFullYear() + NEVER_YEARS);
  const topUp = Number(session.metadata.code_id) || 0;
  const local = session.presentment_details;   // set when Stripe charged in the reader's own currency
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO voice_codes (code, origin, created_at)
      SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM voice_codes WHERE id = ?4 AND disabled_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM voice_batches WHERE session_id = ?2)
      ON CONFLICT (origin) DO NOTHING`).bind(newCode(), session.id, t, topUp),
    env.DB.prepare(`INSERT INTO voice_batches (session_id, order_no, code_id, email, livemode, payment_intent,
        chars, remaining, subtotal_cents, total_cents, currency, created_at, expires_at, refunded_at)
      SELECT ?1, ?2, id, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10, ?11,
        (SELECT refunded_at FROM voice_refunds WHERE payment_intent = ?5)
      FROM voice_codes WHERE origin = ?1 OR (id = ?12 AND disabled_at IS NULL) ORDER BY origin = ?1 DESC LIMIT 1
      ON CONFLICT (session_id) DO NOTHING`).bind(session.id, 'RA-' + randomText(6),
      normalizeEmail(session.customer_details?.email), liveFlag(env), session.payment_intent ?? null,
      Number(session.metadata.chars), session.amount_subtotal,
      local?.presentment_amount ?? session.amount_total, local?.presentment_currency ?? session.currency,
      t, Math.floor(expires.getTime() / 1000), topUp),
  ]);
  return getOrder(env, session.id);
}

// Refunds and chargebacks both end what is left of the purchase.
// For Nick's alerts: the still-active purchase a refund is about to end, and running sales totals.
export const activeBatchFor = (env, paymentIntent) => env.DB.prepare(
  'SELECT order_no, chars, remaining, subtotal_cents FROM voice_batches WHERE payment_intent = ? AND refunded_at IS NULL LIMIT 1')
  .bind(paymentIntent).first();
export const salesTotals = env => env.DB.prepare(`SELECT COUNT(*) AS orders,
    COALESCE(SUM(CASE WHEN refunded_at IS NULL THEN subtotal_cents END), 0) AS cents
  FROM voice_batches WHERE livemode = ?`).bind(liveFlag(env)).first();

export async function recordRefund(env, paymentIntent) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO voice_refunds (payment_intent, refunded_at) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(paymentIntent, t),
    env.DB.prepare('UPDATE voice_batches SET refunded_at = ? WHERE payment_intent = ? AND refunded_at IS NULL').bind(t, paymentIntent),
  ]);
}

const ORDER = 'SELECT b.*, c.code, c.origin, c.created_at AS code_created FROM voice_batches b JOIN voice_codes c ON c.id = b.code_id';
export const getOrder = (env, sessionId) => env.DB.prepare(ORDER + ' WHERE b.session_id = ?').bind(sessionId).first();
export const markEmailed = (env, sessionId) =>
  env.DB.prepare('UPDATE voice_batches SET emailed_at = ? WHERE session_id = ?').bind(now(), sessionId).run();
export async function ordersByEmail(env, email) {
  return (await env.DB.prepare(ORDER + ' WHERE b.email = ? AND b.livemode = ? ORDER BY b.created_at DESC')
    .bind(normalizeEmail(email), liveFlag(env)).all()).results;
}
export const normalizeEmail = email => String(email ?? '').trim().toLowerCase();

// Lost inbox: everything on the order's code moves to a new code and the old code stops working.
export async function moveOrder(env, orderNo, email) {
  const order = await env.DB.prepare(ORDER + ' WHERE b.order_no = ? AND c.disabled_at IS NULL')
    .bind(String(orderNo ?? '').trim().toUpperCase()).first();
  if (!order) return null;
  const origin = 'move:' + crypto.randomUUID();
  const fresh = '(SELECT id FROM voice_codes WHERE origin = ?1)';
  await env.DB.batch([
    env.DB.prepare('INSERT INTO voice_codes (code, origin, created_at) VALUES (?, ?, ?)').bind(newCode(), origin, now()),
    env.DB.prepare('UPDATE voice_batches SET email = ? WHERE code_id = ? AND email = ?').bind(normalizeEmail(email), order.code_id, order.email),
    env.DB.prepare(`UPDATE voice_batches SET code_id = ${fresh} WHERE code_id = ?2`).bind(origin, order.code_id),
    env.DB.prepare(`UPDATE voice_spends SET code_id = ${fresh} WHERE code_id = ?2`).bind(origin, order.code_id),
    env.DB.prepare('UPDATE voice_codes SET disabled_at = ? WHERE id = ?').bind(now(), order.code_id),
  ]);
  return getOrder(env, order.session_id);
}

export async function rate(env, voice, who, score, source, country) {
  await env.DB.prepare(`INSERT INTO voice_ratings (voice, who, score, source, country, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT (voice, who) DO UPDATE SET score = ?3, source = ?4, country = ?5, updated_at = ?6`)
    .bind(voice, who, score, source, country, now()).run();
}

export async function countEvent(env, event) {
  await env.DB.prepare(`INSERT INTO page_events (hour, event, count) VALUES (?, ?, 1)
    ON CONFLICT (hour, event) DO UPDATE SET count = count + 1`).bind(Math.floor(now() / 3600), event).run();
}

// Buying-page funnel since `since` (unix seconds): visitors, views, checkouts opened, purchases.
async function funnel(env, since) {
  const ev = await env.DB.prepare(`SELECT
      COALESCE(SUM(CASE WHEN event = 'view' THEN count END), 0) AS views,
      COALESCE(SUM(CASE WHEN event = 'visitor' THEN count END), 0) AS visitors,
      COALESCE(SUM(CASE WHEN event = 'checkout' THEN count END), 0) AS checkouts
    FROM page_events WHERE hour >= ?`).bind(Math.floor(since / 3600)).first();
  const bought = await env.DB.prepare('SELECT COUNT(*) AS n FROM voice_batches WHERE livemode = ? AND created_at >= ?')
    .bind(liveFlag(env), since).first();
  return { ...ev, purchases: bought.n };
}
const FUNNEL_START = Date.UTC(2026, 11, 20, 19) / 1000;   // page counting began 12/20

// Nick's calendar is Eastern time.
const EASTERN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric' });
export function eastern(t) {
  const p = Object.fromEntries(EASTERN.formatToParts(new Date(t * 1000)).map(x => [x.type, Number(x.value)]));
  return { year: p.year, month: p.month - 1, day: p.day, hour: p.hour };
}
// Unix seconds of midnight Eastern; day and month may run over or under, as in Date.UTC.
function easternMidnight(year, month, day) {
  const t = Date.UTC(year, month, day, 5) / 1000;      // midnight in winter, 1 am in summer
  return t - eastern(t).hour * 3600;
}

// Characters read and sales over whole Eastern days, all ending at last midnight: yesterday, the week
// (Monday to Sunday) and month yesterday belongs to, and each month back to the first sale (12 at most).
async function usage(env, t) {
  const live = liveFlag(env), today = eastern(t);
  const end = easternMidnight(today.year, today.month, today.day);
  const y = eastern(end - 1);
  const weekday = (new Date(Date.UTC(y.year, y.month, y.day)).getUTCDay() + 6) % 7;   // Monday = 0
  const total = async (from, to) => {
    const spent = await env.DB.prepare(`SELECT COALESCE(SUM(s.chars), 0) AS chars FROM voice_spends s
      JOIN voice_batches b ON b.session_id = s.batch_id
      WHERE s.created_at >= ? AND s.created_at < ? AND b.livemode = ?`).bind(from, to, live).first();
    const sold = await env.DB.prepare(`SELECT COUNT(*) AS orders,
        COALESCE(SUM(CASE WHEN refunded_at IS NULL THEN subtotal_cents END), 0) AS sales
      FROM voice_batches WHERE created_at >= ? AND created_at < ? AND livemode = ?`).bind(from, to, live).first();
    return { from, to, chars: spent.chars, orders: sold.orders, sales: sold.sales };
  };
  const first = await env.DB.prepare('SELECT MIN(created_at) AS t FROM voice_batches WHERE livemode = ?').bind(live).first();
  const months = [];
  for (let i = 0; i < 12; i++) {
    const from = easternMidnight(y.year, y.month - i, 1), to = i ? months[i - 1].from : end;
    if (i && to <= (first.t ?? end)) break;
    months.push(await total(from, to));
  }
  return { day: await total(easternMidnight(y.year, y.month, y.day), end),
    week: await total(easternMidnight(y.year, y.month, y.day - weekday), end), month: months[0], months };
}

// Figures for Nick's morning email: last 24 hours, all time and usage by period, live money only.
export async function report(env, t = now()) {
  const since = t - 86400, live = liveFlag(env);
  const money = await env.DB.prepare(`SELECT
      COUNT(*) AS orders_all, COUNT(refunded_at) AS refunds_all,
      COALESCE(SUM(CASE WHEN refunded_at IS NULL THEN subtotal_cents END), 0) AS sales_all,
      COALESCE(SUM(created_at >= ?2), 0) AS orders_day,
      COALESCE(SUM(CASE WHEN created_at >= ?2 AND refunded_at IS NULL THEN subtotal_cents END), 0) AS sales_day,
      COALESCE(SUM(chars), 0) AS sold, COALESCE(SUM(chars - remaining), 0) AS used,
      COALESCE(SUM(CASE WHEN refunded_at IS NULL AND expires_at > ?3 THEN remaining END), 0) AS owed
    FROM voice_batches WHERE livemode = ?1`).bind(live, since, t).first();
  const usedDay = await env.DB.prepare(`SELECT COALESCE(SUM(s.chars), 0) AS chars FROM voice_spends s
    JOIN voice_batches b ON b.session_id = s.batch_id WHERE s.created_at >= ? AND b.livemode = ?`).bind(since, live).first();
  const ratings = await env.DB.prepare(`SELECT voice, SUM(score = 1) AS up, SUM(score = -1) AS down,
      SUM(updated_at >= ?) AS day FROM voice_ratings GROUP BY voice ORDER BY COUNT(*) DESC, voice`).bind(since).all();
  return { ...money, used_day: usedDay.chars, ratings: ratings.results, usage: await usage(env, t),
    funnel_day: await funnel(env, since), funnel_all: await funnel(env, FUNNEL_START) };
}

export async function adminTotals(env) {
  const t = now(), live = liveFlag(env), d = new Date(t * 1000);
  const month = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  const open = `refunded_at IS NULL AND expires_at > ${t}`;
  const totals = await env.DB.prepare(`SELECT COUNT(*) AS orders, COUNT(refunded_at) AS refunds,
      COALESCE(SUM(CASE WHEN refunded_at IS NULL THEN subtotal_cents END), 0) AS sales_cents,
      COALESCE(SUM(chars), 0) AS sold, COALESCE(SUM(chars - remaining), 0) AS used,
      COALESCE(SUM(CASE WHEN ${open} THEN remaining END), 0) AS owed,
      COALESCE(SUM(CASE WHEN ${open} AND expires_at < ${t + 30 * 86400} THEN remaining END), 0) AS expiring
    FROM voice_batches WHERE livemode = ?`).bind(live).first();
  const spent = await env.DB.prepare('SELECT COALESCE(SUM(s.chars), 0) AS chars FROM voice_spends s ' +
    'JOIN voice_batches b ON b.session_id = s.batch_id WHERE s.created_at >= ? AND b.livemode = ?').bind(month, live).first();
  const recent = await env.DB.prepare('SELECT order_no, email, created_at, subtotal_cents, chars, remaining, expires_at, refunded_at ' +
    'FROM voice_batches WHERE livemode = ? ORDER BY created_at DESC LIMIT 25').bind(live).all();
  const ratings = await env.DB.prepare(`SELECT voice, SUM(score = 1) AS up, SUM(score = -1) AS down
    FROM voice_ratings GROUP BY voice ORDER BY COUNT(*) DESC, voice`).all();
  return { ...totals, month_chars: spent.chars, recent: recent.results, ratings: ratings.results,
    funnel_day: await funnel(env, t - 86400), funnel_all: await funnel(env, FUNNEL_START) };
}
