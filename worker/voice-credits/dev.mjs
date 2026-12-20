// Runs the buying page and the Worker on this computer against Stripe TEST mode. Nothing is deployed.
//   node worker/voice-credits/dev.mjs [path to the test key file]
// Page:  http://localhost:4000/premium-voices.html   (pay with card 4242 4242 4242 4242)
// Admin: http://localhost:8787/admin                 (any name, password "dev")
// Stripe cannot reach localhost, so this reads the account's recent test events and delivers them.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { execSync, spawn } from 'node:child_process';

const here = import.meta.dirname, site = path.join(here, '../..');
const keyFile = process.argv[2] || 'C:/Users/ndaly/.secrets/stripe_readaloud_test.env';
const key = (fs.readFileSync(keyFile, 'utf8').match(/^STRIPE_SECRET_KEY=["']?([^"'\r\n]+)/m) || [])[1] || '';
if (!/^(sk|rk)_test_/.test(key)) throw new Error('dev.mjs only runs with a Stripe test key');
const SECRET = 'whsec_local';

// Isolate the token-based ledger from the pre-24h local schema. Leave old test orders intact.
const persist = '--persist-to .wrangler/voice-credits-v2';
execSync('npx wrangler d1 execute read-aloud-donations --local ' + persist + ' --file schema.sql', { cwd: here, stdio: 'inherit' });
const vars = { SITE_ORIGIN: 'http://localhost:4000', STRIPE_WEBHOOK_SECRET: SECRET, SERVER_KEY: 'dev', ADMIN_KEY: 'dev',
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA' };   // Cloudflare's always-pass test secret
spawn('npx wrangler dev --port 8787 ' + persist + ' --env-file "' + keyFile + '" ' +
  Object.entries(vars).map(([k, v]) => `--var ${k}:${v}`).join(' '), { cwd: here, stdio: ['ignore', 'inherit', 'inherit'], shell: true });

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg' };
http.createServer((req, res) => {
  const file = path.join(site, path.normalize(new URL(req.url, 'http://x').pathname));
  const type = types[path.extname(file)];
  if (!type || !file.startsWith(site) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(file));
}).listen(4000, '127.0.0.1');

const done = new Set(), since = Math.floor(Date.now() / 1000) - 60;
const wanted = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'charge.refunded', 'charge.dispute.created'];
setInterval(async () => {
  try {
    const query = new URLSearchParams({ limit: '50', 'created[gte]': String(since) });
    wanted.forEach(t => query.append('types[]', t));
    const list = await (await fetch('https://api.stripe.com/v1/events?' + query, { headers: { authorization: 'Bearer ' + key } })).json();
    for (const event of (list.data || []).reverse()) {
      if (done.has(event.id)) continue;
      const body = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
      const r = await fetch('http://localhost:8787/webhook', { method: 'POST', body, headers: { 'stripe-signature': `t=${t},v1=${v1}` } });
      console.log('event', event.type, '->', r.status);
      if (r.ok) done.add(event.id);
    }
  } catch (e) { console.log('waiting:', e.message); }
}, 3000);
