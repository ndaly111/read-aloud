// Go-live for premium voices: every technical step after Nick's account steps, in order, each safe to rerun.
//
// Nick first (accounts only he can open):
//   1. Stripe: live account verified and Managed Payments approved (dashboard.stripe.com/settings/managed-payments).
//      Put the live secret key in C:/Users/ndaly/.secrets/stripe_readaloud_live.env as STRIPE_SECRET_KEY=sk_live_...
//   2. Cloudflare: Workers Paid plan, and read-aloud.com added as an Email Service sending domain.
//   3. Azure: Speech resource "Read-Aloud" switched from Free F0 to Standard S0, plus a budget alert.
//
// Then:
//   a. Merge voice-credits into main (paid voices still hidden: LAUNCHED=false). The mini PC updater pulls
//      it within 5 minutes and restarts tts-api with the premium code (inert until step "voice-server").
//   b. node worker/voice-credits/go_live.mjs C:/Users/ndaly/.secrets/stripe_readaloud_live.env [step ...]
//      Steps: stripe webhook secrets schema deploy voice-server check   (default: all, in that order)
//   c. When "check" passes, merge launch/premium-voices into main: shows the paid voices, swaps the Sonia
//      poll for "Sonia is back", adds the Latest-updates entry.
// Generated secrets (SERVER_KEY, ADMIN_KEY, webhook secret) are kept in C:/Users/ndaly/.secrets/voice_credits_live.env.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STRIPE_VERSION } from './src/packs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_URL = 'https://read-aloud-voice-credits.ndaly111.workers.dev';
const VOICE_URL = 'https://tts.read-aloud.com';
const KEEP = 'C:/Users/ndaly/.secrets/voice_credits_live.env';
const EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'charge.refunded', 'charge.dispute.created'];

const [liveFile, ...wanted] = process.argv.slice(2);
if (!liveFile) throw new Error('Usage: node go_live.mjs <stripe live .env> [step ...]');
const readEnv = file => fs.existsSync(file) ? Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
  .map(l => l.match(/^([A-Z_]+)=["']?([^"'\r\n]*)/)).filter(Boolean).map(m => [m[1], m[2]])) : {};
const live = readEnv(liveFile);
if (!/^(sk|rk)_live_/.test(live.STRIPE_SECRET_KEY || '')) throw new Error('No live STRIPE_SECRET_KEY in ' + liveFile);
const kept = readEnv(KEEP);
const keep = (name, value) => {
  kept[name] = value;
  fs.writeFileSync(KEEP, Object.entries(kept).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
};

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: HERE, encoding: 'utf8', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}
const wrangler = (args, input) => run('npx', ['wrangler', ...args], { input });

async function stripe(method, p, params) {
  const r = await fetch('https://api.stripe.com/v1/' + p, { method,
    headers: { authorization: 'Bearer ' + live.STRIPE_SECRET_KEY, 'stripe-version': STRIPE_VERSION },
    body: params && new URLSearchParams(params) });
  const data = await r.json();
  if (!r.ok) throw new Error(`Stripe ${method} ${p}: ${data.error?.message}`);
  return data;
}

const steps = {
  // The five live products and prices (same script as test mode).
  stripe() { console.log(run('node', ['setup_stripe.mjs', liveFile, '--live'])); },

  // Stripe only shows a webhook secret when the endpoint is created, so an endpoint whose secret we
  // don't hold is replaced.
  async webhook() {
    const url = WORKER_URL + '/webhook';
    const existing = (await stripe('GET', 'webhook_endpoints?limit=100')).data.filter(e => e.url === url);
    if (existing.length === 1 && kept.STRIPE_WEBHOOK_SECRET) return console.log('webhook: already set up');
    for (const e of existing) await stripe('DELETE', 'webhook_endpoints/' + e.id);
    const params = { url, description: 'Read-Aloud premium voice credits' };
    EVENTS.forEach((ev, i) => { params[`enabled_events[${i}]`] = ev; });
    const made = await stripe('POST', 'webhook_endpoints', params);
    keep('STRIPE_WEBHOOK_SECRET', made.secret);
    console.log('webhook: created ' + made.id);
  },

  // Worker secrets. TURNSTILE_SECRET is the feedback Worker's widget secret (same sitekey): put it in
  // the live .env file (Cloudflare dashboard > Turnstile > the read-aloud widget > Secret key).
  secrets() {
    if (!kept.SERVER_KEY) keep('SERVER_KEY', crypto.randomBytes(32).toString('base64url'));
    if (!kept.ADMIN_KEY) keep('ADMIN_KEY', crypto.randomBytes(18).toString('base64url'));
    const turnstile = live.TURNSTILE_SECRET || kept.TURNSTILE_SECRET;
    if (!turnstile) throw new Error('Add TURNSTILE_SECRET=... to ' + liveFile + ' (see comment above), then rerun "secrets".');
    keep('TURNSTILE_SECRET', turnstile);
    if (!kept.STRIPE_WEBHOOK_SECRET) throw new Error('Run the "webhook" step first.');
    for (const [name, value] of Object.entries({ STRIPE_SECRET_KEY: live.STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: kept.STRIPE_WEBHOOK_SECRET, TURNSTILE_SECRET: turnstile,
      SERVER_KEY: kept.SERVER_KEY, ADMIN_KEY: kept.ADMIN_KEY })) {
      wrangler(['secret', 'put', name], value);
      console.log('secret: ' + name);
    }
    console.log('Admin page: ' + WORKER_URL + '/admin (any user name, password ADMIN_KEY in ' + KEEP + ')');
  },

  // Adds the voice_* tables to the donation-goal database (CREATE ... IF NOT EXISTS; nothing else touched).
  schema() { console.log(wrangler(['d1', 'execute', 'read-aloud-donations', '--remote', '--file', 'schema.sql', '--yes'])); },

  deploy() { console.log(wrangler(['deploy'])); },

  // The voice server is this PC's WSL (systemd tts-api). It needs the Worker URL and the shared key;
  // AZURE_SPEECH_KEY/REGION are already in tts.env.
  'voice-server'() {
    if (!kept.SERVER_KEY) throw new Error('Run the "secrets" step first.');
    const script = [
      'set -e', 'f=/home/ubuntu/tts.env',
      "sed -i '/^VOICE_CREDITS_URL=/d;/^VOICE_CREDITS_SERVER_KEY=/d' $f",
      `echo 'VOICE_CREDITS_URL=${WORKER_URL}' >> $f`,
      `echo 'VOICE_CREDITS_SERVER_KEY=${kept.SERVER_KEY}' >> $f`,
      'sudo -n systemctl restart tts-api && echo restarted tts-api',
    ].join('\n');
    console.log(run('wsl.exe', ['-d', 'Ubuntu', '--', 'bash', '-s'], { input: script, shell: false }));
  },

  // Live smoke test: the voice server offers premium voices, the Worker answers, and a real live
  // Checkout Session opens under Managed Payments (then expired unpaid).
  async check() {
    const voices = await (await fetch(VOICE_URL + '/api/premium/voices')).json();
    console.log(`voice server: available=${voices.available}, ${Object.keys(voices.voices || {}).length} voices`);
    if (!voices.available) throw new Error('Voice server does not offer premium voices yet (is the server code on main and restarted?)');
    const order = await (await fetch(WORKER_URL + '/order?session_id=cs_live_check')).json();
    if (order.ready !== false) throw new Error('Worker /order answered oddly: ' + JSON.stringify(order));
    const r = await fetch(WORKER_URL + '/checkout', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://read-aloud.com' },
      body: JSON.stringify({ pack: '55k' }) });
    const c = await r.json();
    if (!c.url) throw new Error('Checkout did not open: ' + JSON.stringify(c) + ' (Managed Payments approved? MAIL binding?)');
    await stripe('POST', `checkout/sessions/${c.session}/expire`);
    console.log('checkout: live session opened and expired. Ready to merge launch/premium-voices into main.');
  },
};

for (const name of wanted.length ? wanted : Object.keys(steps)) {
  if (!steps[name]) throw new Error('Unknown step ' + name);
  console.log(`\n== ${name}`);
  await steps[name]();
}
