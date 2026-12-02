// Time-rotated donation test report: credits every donation to the appeal that was live in
// the UTC hour it was made, then applies the pre-registered rule in
// docs/experiments/donation-goal-2026-10.md ("Round 2 - A vs B" for the current round;
// "Time-rotated restart" for round 1, reproducible from git history before 12/02).
// Usage: node scripts/donation_rotation_report.mjs   (reads the live D1 via npx wrangler)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hourIndex, scheduledVariant, armsAt, ROUND2_LAUNCH_UTC } from '../worker/donation-goal/src/schedule.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = path.join(here, '..', 'worker', 'donation-goal', 'wrangler.toml');
const toml = readFileSync(config, 'utf8');
const launch = Date.parse(toml.match(/EXPERIMENT_LAUNCH_UTC = "([^"]+)"/)[1]);
const DAYS = Number((toml.match(/EXPERIMENT_DAYS = "(\d+)"/) || [0, 42])[1]);
if (launch !== Date.parse(ROUND2_LAUNCH_UTC)) throw new Error('wrangler.toml launch and schedule.mjs ROUND2_LAUNCH_UTC differ');
const ARMS = armsAt(launch);
const PAIRS = ARMS.flatMap((a, i) => ARMS.slice(i + 1).map(b => [a, b]));
// Round 2 (A vs B, 84 days): an early look at day 42 needs p < 0.005, the final look at
// day 84 needs p < 0.048 (O'Brien-Fleming-style split of 0.05 two-sided).
const LOOKS = [DAYS / 2, DAYS];
const ALPHAS = { [DAYS / 2]: 0.005, [DAYS]: 0.048 };

function query(sql) {
  // npx is a .cmd shim on Windows, so it needs a shell; quote every argument (the SQL has >=).
  const args = ['wrangler', 'd1', 'execute', 'read-aloud-donations', '--remote',
    '--config', config, '--json', '--command', sql].map(x => `"${x}"`);
  const out = execFileSync('npx', args, { encoding: 'utf8', shell: true });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

// Two-sided exact test that two arms donate at the same rate per view: given n donations
// between them, the first arm's count is Binomial(n, its share of the views).
function rateTest(d1, v1, d2, v2) {
  const n = d1 + d2;
  if (n === 0) return 1;
  const p = v1 / (v1 + v2);
  const pmf = [];
  let c = 1;
  for (let k = 0; k <= n; k++) {
    pmf.push(c * p ** k * (1 - p) ** (n - k));
    c = c * (n - k) / (k + 1);
  }
  return Math.min(1, pmf.filter(x => x <= pmf[d1] * (1 + 1e-9)).reduce((a, b) => a + b, 0));
}

const now = Date.now();
const day = (now - launch) / 86400000;
// First FULL hour: a mid-hour launch shares its hour bucket with the previous run.
const startHour = Math.ceil(launch / 3600000);
const arm = () => ({ hours: 0, views: 0, clicks: 0, donations: 0, cents: 0, clickCredited: 0 });
const stats = Object.fromEntries(ARMS.map(a => [a, arm()]));
for (let h = startHour; h < hourIndex(Math.min(now, launch + DAYS * 86400000)); h++) {
  stats[scheduledVariant(h * 3600000)].hours++;
}
for (const r of query('SELECT variant, event, SUM(count) AS n FROM rotation_events ' +
    `WHERE hour >= ${startHour} GROUP BY 1, 2`)) {
  if (r.event === 'view') stats[r.variant].views += r.n;
  if (r.event === 'click') stats[r.variant].clicks += r.n;
}
const since = Math.floor(launch / 1000);
const until = Math.floor((launch + DAYS * 86400000) / 1000);
const clicks = query(`SELECT ts, variant FROM click_times WHERE ts >= ${since - 1800}`);
for (const d of query(`SELECT created_at, amount_cents FROM donations WHERE refunded = 0 AND created_at >= ${since} AND created_at < ${until}`)) {
  const s = stats[scheduledVariant(d.created_at * 1000)];
  s.donations++;
  s.cents += d.amount_cents;
  // Backup credit (sensitivity only): the single appeal clicked in the 30 minutes before.
  const prior = new Set(clicks.filter(c => c.ts <= d.created_at && c.ts >= d.created_at - 1800).map(c => c.variant));
  if (prior.size === 1) stats[[...prior][0]].clickCredited++;
}

const usd = c => '$' + (c / 100).toFixed(2);
console.log(`Time-rotated donation test (${ARMS.join(' vs ')}) - day ${day.toFixed(1)} of ${DAYS} (launch ${new Date(launch).toISOString()})`);
console.log('Arm  Hours  Views  Clicks  Click%  Donations  Raised   Don/1k views  $/1k views  Click-credited');
for (const a of ARMS) {
  const s = stats[a];
  const per = x => (s.views ? (x / s.views * 1000).toFixed(2) : 'NA').padStart(12);
  console.log(`${a}    ${String(s.hours).padStart(5)}  ${String(s.views).padStart(5)}  ${String(s.clicks).padStart(6)}  ` +
    `${(s.views ? (s.clicks / s.views * 100).toFixed(2) : 'NA').padStart(6)}  ${String(s.donations).padStart(9)}  ` +
    `${usd(s.cents).padStart(7)}  ${per(s.donations)}  ${per(s.cents / 100)}  ${String(s.clickCredited).padStart(14)}`);
}

const look = LOOKS.find(l => Math.abs(day - l) < 1) ?? (day >= DAYS ? DAYS : null);
const alpha = ALPHAS[look ?? DAYS];
const rate = a => stats[a].views ? stats[a].donations / stats[a].views : 0;
const pOf = (x, y) => rateTest(stats[x].donations, stats[x].views, stats[y].donations, stats[y].views);
let winner = null;
for (const a of ARMS) {
  const others = ARMS.filter(b => b !== a);
  if (stats[a].donations >= 10 && others.every(b => rate(a) >= 1.2 * rate(b) && pOf(a, b) < alpha)) winner = a;
}
for (const [x, y] of PAIRS) {
  console.log(`${x} vs ${y} donation rate: p = ${pOf(x, y).toFixed(4)} (early look needs < ${ALPHAS[DAYS / 2]}, final < ${ALPHAS[DAYS]})`);
}
// Practical rule at the final look when nothing is proven (pre-registered 12/02): keep the
// leader if it has >= 10 payments and a rate >= 20% above the other; otherwise keep A.
const leader = [...ARMS].sort((a, b) => rate(b) - rate(a))[0];
const practical = stats[leader].donations >= 10 && ARMS.every(b => b === leader || rate(leader) >= 1.2 * rate(b)) ? leader : 'A';
if (look === null) console.log(`Health check only - formal looks are days ${LOOKS.join(' and ')}.`);
else if (winner) console.log(`Formal look day ${look}: WINNER ${winner} (proven; check the month total did not fall before rollout).`);
else if (look === DAYS) console.log(`Final look: nothing proven - practical rule keeps ${practical}.`);
else console.log(`Formal look day ${look}: no winner yet - continue to day ${DAYS}.`);
