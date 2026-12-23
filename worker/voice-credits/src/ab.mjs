// A/B tests of the homepage note and the buying page (12/22). Browsers draw their own version (ab.js) and
// send totals only; once a day, before the morning report, decide() may name a winner, which /ab then
// serves to everyone. Rules agreed with Nick 12/22: docs/plans/ab-tests-2026-12.md.
import { liveFlag, now } from './ledger.mjs';

// goal: what a version is judged on. visitors: planned size per version. end: how far ahead (in standard
// errors) the leader must be over every other version on the day that size is reached.
export const TESTS = {
  home: { name: 'Homepage note', goal: 'visited the buying page', visitors: 4000, end: 2.39,
    variants: { A: 'the full note', B: 'the short note', C: 'one line' }, events: ['visitor', 'goal'] },
  buy: { name: 'Buying page', goal: 'opened checkout', visitors: 3000, end: 1.96,
    variants: { A: 'the original page', B: '7 hours for $10 and the promises' }, events: ['visitor', 'play', 'pack'] },
};
const MIN_DAYS = 7, MIN_GOALS = 15;
const EARLY = 3.29;     // daily looks before the planned size: only an overwhelming lead
const AFTER = 2.81;     // daily looks after it, for a test that ended without a winner
const SALES_BEHIND = 1.28;

const known = (test, variant) => Object.hasOwn(TESTS, test) && Object.hasOwn(TESTS[test].variants, variant);

export async function winners(env) {
  const rows = (await env.DB.prepare('SELECT test, winner FROM ab_state').all()).results;
  return Object.fromEntries(Object.keys(TESTS).map(t => [t, rows.find(r => r.test === t)?.winner ?? null]));
}

const add = (env, test, variant, event) => env.DB.prepare(`INSERT INTO ab_counts (test, variant, event, count)
    SELECT ?1, ?2, ?3, 1 WHERE NOT EXISTS (SELECT 1 FROM ab_state WHERE test = ?1 AND winner IS NOT NULL)
  ON CONFLICT (test, variant, event) DO UPDATE SET count = count + 1`).bind(test, variant, event);

// One event from a browser; false if it is not one we count.
export async function count(env, { test, variant, event }) {
  if (!known(test, variant) || !TESTS[test].events.includes(event)) return false;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO ab_state (test, started_at) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(test, now()),
    add(env, test, variant, event)]);
  return true;
}

// Which versions the reader saw before opening this checkout, so a later purchase can be credited to them.
export async function checkout(env, sessionId, seen) {
  if (!seen || typeof seen !== 'object') return;
  const list = Object.keys(TESTS).filter(test => known(test, seen[test])).map(test =>
    env.DB.prepare('INSERT INTO ab_orders (session_id, test, variant) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').bind(sessionId, test, seen[test]));
  if (known('buy', seen.buy) && seen.first === true) list.push(add(env, 'buy', seen.buy, 'goal'));
  if (list.length) await env.DB.batch(list);
}

export async function results(env, t = now()) {
  const states = (await env.DB.prepare('SELECT * FROM ab_state').all()).results;
  const counts = (await env.DB.prepare('SELECT * FROM ab_counts').all()).results;
  const sales = (await env.DB.prepare(`SELECT o.test, o.variant, COUNT(*) AS orders, SUM(b.subtotal_cents) AS cents,
      SUM(1.0 * b.subtotal_cents * b.subtotal_cents) AS squares
    FROM ab_orders o JOIN voice_batches b ON b.session_id = o.session_id
    WHERE b.livemode = ? AND b.refunded_at IS NULL GROUP BY o.test, o.variant`).bind(liveFlag(env)).all()).results;
  return Object.entries(TESTS).map(([test, plan]) => {
    const state = states.find(s => s.test === test);
    const arms = Object.entries(plan.variants).map(([variant, label]) => {
      const n = event => counts.find(c => c.test === test && c.variant === variant && c.event === event)?.count ?? 0;
      const sold = sales.find(s => s.test === test && s.variant === variant);
      return { variant, label, visitors: n('visitor'), goals: n('goal'), plays: n('play'), packs: n('pack'),
        orders: sold?.orders ?? 0, cents: sold?.cents ?? 0, squares: sold?.squares ?? 0 };
    });
    return { test, name: plan.name, goal: plan.goal, planned: plan.visitors, arms, winner: state?.winner ?? null,
      decided_at: state?.decided_at ?? null, ended_at: state?.ended_at ?? null,
      days: state ? Math.floor((t - state.started_at) / 86400) : 0, started: !!state };
  });
}

const rate = a => a.visitors ? a.goals / a.visitors : 0;
function lead(a, b) {
  const p = (a.goals + b.goals) / (a.visitors + b.visitors);
  const error = Math.sqrt(p * (1 - p) * (1 / a.visitors + 1 / b.visitors));
  return error > 0 ? (rate(a) - rate(b)) / error : 0;
}
// Behind on sales dollars per visitor by more than ordinary luck.
function sellsLess(a, b) {
  const mean = x => x.cents / x.visitors, noise = x => (x.squares / x.visitors - mean(x) ** 2) / x.visitors;
  return mean(a) - mean(b) < -SALES_BEHIND * Math.sqrt(noise(a) + noise(b));
}

// The version that has clearly won, or null. Exported for the tests.
export function pick(r) {
  if (r.winner || r.days < MIN_DAYS || r.arms.some(a => !a.visitors)) return null;
  const best = r.arms.reduce((a, b) => rate(b) > rate(a) ? b : a);
  if (best.goals < MIN_GOALS) return null;
  const full = r.arms.every(a => a.visitors >= r.planned);
  const need = !full ? EARLY : r.ended_at ? AFTER : TESTS[r.test].end;
  return r.arms.every(a => a === best || (lead(best, a) >= need && !sellsLess(best, a))) ? best.variant : null;
}

// Once a day. A test that reaches its planned size without a winner keeps running until one pulls ahead.
export async function decide(env, t = now()) {
  for (const r of await results(env, t)) {
    if (!r.started || r.winner) continue;
    const winner = pick(r);
    if (winner) {
      await env.DB.prepare('UPDATE ab_state SET winner = ?, decided_at = ? WHERE test = ? AND winner IS NULL').bind(winner, t, r.test).run();
    } else if (!r.ended_at && r.days >= MIN_DAYS && r.arms.every(a => a.visitors >= r.planned)) {
      await env.DB.prepare('UPDATE ab_state SET ended_at = ? WHERE test = ?').bind(t, r.test).run();
    }
  }
}
