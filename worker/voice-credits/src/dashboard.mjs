// Read-only sources for the private dashboard. No checkout, experimental
// assignment or decision is triggered when the page refreshes.
import { adminTotals, liveFlag, now } from './ledger.mjs';
import { results } from './ab.mjs';
import { ROUND2_LAUNCH_UTC, armsAt, hourIndex, scheduledVariant } from '../../donation-goal/src/schedule.mjs';

const DAY = 86400;
const START = Date.parse(ROUND2_LAUNCH_UTC) / 1000;
export const ROUND_DAYS = 84; // Matches donation-goal/wrangler.toml. Keep round 1 out of these counts.
const END = START + ROUND_DAYS * DAY;
const monthOf = t => new Date(t * 1000).toISOString().slice(0, 7);

async function optional(name, load) {
  try { return await load(); }
  catch { console.warn(name + ' unavailable'); return null; }
}

export async function weeklyUsage(env, status = {}) {
  if (!liveFlag(env) || !env.SERVER_KEY) return null;
  try {
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', bytes.encode(env.SERVER_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, bytes.encode('read-aloud/weekly-voice-usage/v1'));
    const token = Array.from(new Uint8Array(signature), n => n.toString(16).padStart(2, '0')).join('');
    const response = await fetch('https://tts.read-aloud.com/admin/premium/voice-usage', {
      // Keep the read credential on this origin. Reject 3xx below without following it.
      headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal: AbortSignal.timeout(4000)
    });
    status.source = 'HTTP ' + response.status;
    if (!response.ok) return null;
    const { from, to, chars } = await response.json();
    if (!Number.isSafeInteger(to) || !Number.isSafeInteger(from) || to - from !== 7 * DAY ||
        Math.abs(now() - to) > 300 || !chars || typeof chars !== 'object' || Array.isArray(chars) ||
        !Object.values(chars).every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    return { from, to, chars, total: Object.values(chars).reduce((n, count) => n + count, 0) };
  } catch (err) {
    status.source = (status.source || 'connection') + ' ' + err.name;
    return null;
  }
}

// A voice can be popular with paying readers without ever receiving a vote.
export function voiceRows(ratings, usage) {
  const rows = new Map(ratings.map(r => [r.voice, { ...r, chars: 0 }]));
  for (const [voice, chars] of Object.entries(usage?.chars ?? {})) {
    const row = rows.get(voice) ?? { voice, up: 0, down: 0 };
    rows.set(voice, { ...row, chars });
  }
  return [...rows.values()].sort((a, b) => b.chars - a.chars || b.up + b.down - a.up - a.down ||
    a.voice.localeCompare(b.voice));
}

// All verified one-time USD gifts, including those before the experiment.
export async function donationHistory(env, t) {
  const { results: gifts } = await env.DB.prepare(`SELECT created_at, amount_cents, refunded
    FROM donations WHERE created_at <= ? ORDER BY created_at DESC, id DESC`).bind(t).all();
  const months = new Map();
  const period = () => ({ count: 0, cents: 0, refunds: 0 });
  const total = period();
  const first = gifts.at(-1)?.created_at ?? t;
  const date = new Date(t * 1000);
  date.setUTCDate(1);
  while (date.toISOString().slice(0, 7) >= monthOf(first)) {
    const key = date.toISOString().slice(0, 7);
    months.set(key, { key, ...period() });
    date.setUTCMonth(date.getUTCMonth() - 1);
  }
  for (const gift of gifts) {
    for (const item of [total, months.get(monthOf(gift.created_at))]) {
      if (gift.refunded) item.refunds++;
      else { item.count++; item.cents += gift.amount_cents; }
    }
  }
  return { total, months: [...months.values()], gifts };
}

// Same per-hour attribution as scripts/donation_rotation_report.mjs. These
// are time-based estimates, unlike the checkout-linked premium orders.
export async function appealResults(env, gifts, t) {
  const arms = armsAt(START * 1000).map(variant => ({ variant, views: 0, clicks: 0, count: 0, cents: 0 }));
  const { results: rows } = await env.DB.prepare(`SELECT variant, event, SUM(count) AS n
    FROM rotation_events WHERE hour >= ? AND hour < ? AND event IN ('view', 'click')
    GROUP BY variant, event`).bind(hourIndex(START * 1000), Math.min(hourIndex(t * 1000) + 1, hourIndex(END * 1000))).all();
  for (const r of rows) {
    const a = arms.find(a => a.variant === r.variant);
    if (a) a[r.event === 'view' ? 'views' : 'clicks'] = r.n;
  }
  for (const gift of gifts) {
    if (gift.refunded || gift.created_at < START || gift.created_at >= END || gift.created_at > t) continue;
    const a = arms.find(a => a.variant === scheduledVariant(gift.created_at * 1000));
    a.count++;
    a.cents += gift.amount_cents;
  }
  return { arms, start: START, end: END, day: Math.floor((t - START) / DAY) + 1 };
}

export async function dashboard(env) {
  const t = now();
  const status = {};
  const donations = liveFlag(env) ? optional('Donation history', () => donationHistory(env, t)) : null;
  const [totals, tests, usage, history, appeal] = await Promise.all([
    adminTotals(env), optional('Page tests', () => results(env, t)), weeklyUsage(env, status), donations,
    donations?.then(h => h && optional('Appeal test', () => appealResults(env, h.gifts, t)))
  ]);
  return { ...totals, tests, usage, history, appeal, asOf: t, status };
}
