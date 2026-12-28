// Premium voice credits: sells character packs through Stripe and keeps the balance of each code.
//   Browser:      POST /checkout, GET /order, POST /balance, POST /forgot, GET /ab, POST /event
//   Stripe:       POST /webhook
//   Voice server: POST /spend before Azure, then POST /commit or /release (Bearer SERVER_KEY)
//   Nick:         GET /admin, POST /admin/move (password ADMIN_KEY)
import { PACKS, lookupKey, STRIPE_VERSION } from './packs.mjs';
import * as ledger from './ledger.mjs';
import * as ab from './ab.mjs';
import { dashboard, weeklyUsage } from './dashboard.mjs';
import { sendPurchase, sendMoved, sendOrders, adminPage, sendReport, sendSaleAlert, sendRefundAlert } from './pages.mjs';

// Morning report to Nick at 7 am Eastern. Cron runs on UTC, so it fires at 11:00 and 12:00 and only the one
// that is 7 am in New York sends (summer and winter). Must match wrangler.toml.
export const DAILY_REPORT_CRON = '0 11,12 * * *';
const REPORT_HOUR = 7;

const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
const fail = (error, status) => json({ ok: false, error }, status);
const enabled = env => env.PREMIUM_ENABLED === 'true';

const hmacKey = (secret, use) => crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
async function sameSecret(given, expected) {
  if (!expected) return false;
  const key = await hmacKey(expected, 'sign');   // compare MACs, so timing says nothing about the secret
  const [a, b] = await Promise.all([given, expected].map(async s =>
    new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(s)))));
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

async function stripe(env, method, path, params) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { method,
    headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'stripe-version': STRIPE_VERSION },
    body: params && new URLSearchParams(params) });
  const data = await r.json();
  if (!r.ok) throw new Error(`Stripe ${path}: ${data.error?.message}`);
  return data;
}

async function checkout(env, body) {
  if (!enabled(env) || (ledger.liveFlag(env) && !env.MAIL)) return fail('off', 503);
  const pack = Object.hasOwn(PACKS, body.pack) && PACKS[body.pack];
  if (!pack) return fail('unknown_pack', 400);
  const code = body.code ? await ledger.findCode(env, body.code) : null;
  if (body.code && !code) return fail('unknown_code', 404);
  try {
    const price = (await stripe(env, 'GET', 'prices?active=true&lookup_keys[]=' + lookupKey(body.pack))).data[0];
    if (price?.unit_amount !== pack.cents || price.currency !== 'usd' || price.type !== 'one_time' ||
        price.tax_behavior !== 'exclusive' || price.product !== 'premium_voice_credits_' + body.pack)
      throw new Error('Price mismatch for ' + body.pack + ': rerun setup_stripe.mjs');
    const page = env.SITE_ORIGIN + '/premium-voices.html';
    const session = await stripe(env, 'POST', 'checkout/sessions', {
      mode: 'payment', 'line_items[0][price]': price.id, 'line_items[0][quantity]': '1',
      // Stripe is the seller of record and handles VAT/sales tax. Never sell without this.
      'managed_payments[enabled]': 'true',
      'metadata[kind]': 'voice_credits', 'metadata[chars]': String(pack.chars), 'metadata[code_id]': String(code?.id ?? ''),
      success_url: page + '?session_id={CHECKOUT_SESSION_ID}', cancel_url: page,
    });
    if (!session.managed_payments?.enabled || session.livemode !== !!ledger.liveFlag(env))
      throw new Error('Checkout mode or Managed Payments mismatch');
    await ledger.countEvent(env, 'checkout').catch(e => console.error('count checkout:', e.message));
    await ab.checkout(env, session.id, body.ab).catch(e => console.error('A/B checkout:', e.message));
    return json({ url: session.url, session: session.id });
  } catch (e) {
    console.error(e.message);
    return fail('checkout_failed', 502);
  }
}

async function stripeEvent(request, env) {
  const payload = await request.text();
  const parts = (request.headers.get('stripe-signature') || '').split(',').map(p => p.trim().split('='));
  const at = parts.find(([k]) => k === 't')?.[1];
  if (!(Math.abs(ledger.now() - Number(at)) <= 300)) return null;
  const key = await hmacKey(env.STRIPE_WEBHOOK_SECRET, 'verify');
  for (const [k, hex] of parts) {
    if (k !== 'v1' || !/^[0-9a-f]{64}$/.test(hex || '')) continue;
    const mac = Uint8Array.from(hex.match(/../g), h => parseInt(h, 16));
    if (await crypto.subtle.verify('HMAC', key, mac, new TextEncoder().encode(`${at}.${payload}`))) return JSON.parse(payload);
  }
  return null;
}

// Nick's instant sale/refund emails. Never fail the webhook over them (Stripe would retry the purchase).
async function alertNick(sendIt, env) {
  if (!env.REPORT_TO || !env.MAIL) return;
  try { await sendIt(); } catch (e) { console.error('alert to Nick failed:', e.message); }
}

async function webhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) return fail('not_configured', 503);
  const event = await stripeEvent(request, env);
  if (!event) return fail('bad_signature', 400);
  if (Number(event.livemode) !== ledger.liveFlag(env)) return fail('wrong_mode', 400);
  const object = event.data.object;
  if (['charge.refunded', 'charge.dispute.created'].includes(event.type) && object.payment_intent) {
    const active = await ledger.activeBatchFor(env, object.payment_intent);
    await ledger.recordRefund(env, object.payment_intent);
    // Alert once: only when this event is what ended the purchase.
    if (active) await alertNick(() => sendRefundAlert(env, active, event.type === 'charge.dispute.created' ? 'dispute' : 'refund'), env);
  } else if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) &&
      object.metadata?.kind === 'voice_credits' && object.payment_status === 'paid') {
    if (ledger.liveFlag(env) && !env.MAIL) return fail('mail_unavailable', 503);
    const order = await ledger.recordPurchase(env, object);
    // Refunds and disputes can precede fulfillment or a retry after a mail failure.
    if (!order.refunded_at && !order.emailed_at) {
      if (env.MAIL) await sendPurchase(env, order);
      else console.warn('No MAIL binding: code for ' + order.order_no + ' was not emailed');
      await ledger.markEmailed(env, order.session_id);
      // Once per order: the buyer's code email went out, so Stripe will not resend this event.
      await alertNick(async () => sendSaleAlert(env, order, await ledger.salesTotals(env)), env);
    }
  }
  return json({ received: true });
}

async function order(env, url) {
  const id = url.searchParams.get('session_id') || '';
  if (!/^cs_[A-Za-z0-9_]{1,200}$/.test(id)) return fail('bad_session', 400);
  const o = await ledger.getOrder(env, id);
  if (!o || o.livemode !== ledger.liveFlag(env)) return json({ ready: false });
  // The link stays in browser history, so it only reveals the code for the first hour.
  const moved = o.origin.startsWith('move:') && o.created_at <= o.code_created;
  if (o.refunded_at) return json({ ready: true, reversed: true, code: null, order_no: o.order_no, chars: 0 });
  const reveal = !moved && ledger.now() - o.created_at < 3600;
  return json({ ready: true, code: reveal ? o.code : null, order_no: o.order_no, chars: o.chars });
}

async function forgot(env, body, ip, ctx) {
  const email = ledger.normalizeEmail(body.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return fail('bad_email', 400);
  const tooMany = async key => env.RL_FORGOT && !(await env.RL_FORGOT.limit({ key })).success;
  if (await tooMany('ip:' + ip)) return fail('slow_down', 429);
  const check = await (await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST',
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET || '', response: String(body.turnstile || ''), remoteip: ip }) })).json();
  if (check.success !== true) return fail('not_verified', 403);
  // Only after the check, or a bot could use up a reader's limit and block their request.
  if (await tooMany('email:' + email)) return fail('slow_down', 429);
  // Looked up after the reply is sent, so neither wording nor timing shows whether the email is known.
  ctx.waitUntil((async () => {
    const orders = await ledger.ordersByEmail(env, email);
    if (orders.length && env.MAIL) await sendOrders(env, email, orders);
  })().catch(e => console.error('forgot:', e.message)));
  return json({ ok: true });
}

async function server(env, path, body) {
  if (path === '/spend' && !enabled(env)) return fail('off', 503);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(body.ref || '')) return fail('bad_ref', 400);
  if (path === '/spend' && !(Number.isInteger(body.chars) && body.chars > 0 && body.chars <= 100000)) return fail('bad_chars', 400);
  const code = await ledger.findCode(env, body.code);
  if (!code) return fail('unknown_code', 404);
  if (path === '/release' || path === '/commit') {
    if (typeof body.token !== 'string') return fail('bad_token', 400);
    if (path === '/commit') return await ledger.commit(env, code.id, body.ref, body.token)
      ? json({ ok: true }) : fail('hold_gone', 409);
    await ledger.release(env, code.id, body.ref, body.token);
    return json({ ok: true });
  }
  const result = await ledger.spend(env, code.id, body.ref, body.chars);
  if (result.pending) return fail('pending', 503);
  return result.ok ? json(result) : json({ ok: false, error: 'not_enough', remaining: result.remaining,
    ...(result.can_replay && { can_replay: true }) }, 402);
}

async function admin(request, env, path) {
  let password = '';
  try { password = atob((request.headers.get('authorization') || '').replace(/^Basic /, '')).split(':').slice(1).join(':'); } catch (_) {}
  if (!await sameSecret(password, env.ADMIN_KEY)) {
    return new Response('Password needed', { status: 401, headers: { 'www-authenticate': 'Basic realm="Voice credits"' } });
  }
  if (path === '/admin' && request.method === 'GET') {
    const data = await dashboard(env);
    return new Response(adminPage(env, data), { headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'X-Voice-Usage': data.usage ? 'ok' : (data.status.source || 'disabled')
    } });
  }
  // Send the morning report now (testing). JSON-only like /admin/move.
  if (path === '/admin/report' && request.method === 'POST') {
    if (!(request.headers.get('content-type') || '').startsWith('application/json')) return fail('json_only', 415);
    if (!env.REPORT_TO || !env.MAIL) return fail('not_configured', 503);
    await sendReport(env, { ...await ledger.report(env), tests: await ab.results(env), weekly: await weeklyUsage(env) });
    return json({ ok: true, sent_to: env.REPORT_TO.replace(/^(.).*@/, '$1***@') });
  }
  if (path !== '/admin/move' || request.method !== 'POST') return fail('not_found', 404);
  // Browsers resend the password on their own; requiring JSON keeps other sites from posting here.
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return fail('json_only', 415);
  const body = await request.json();
  if (!/^[^\s@]+@[^\s@]+$/.test(ledger.normalizeEmail(body.email))) return fail('bad_email', 400);
  const moved = await ledger.moveOrder(env, body.order, body.email);
  if (!moved) return fail('unknown_order', 404);
  if (env.MAIL) await sendMoved(env, moved);
  return json({ ok: true, order: moved.order_no, code: moved.code });
}

// Happy/frowny vote on a premium voice. Stores a salted hash of IP + voice, never the IP.
const VOICE_ID = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]{2,30}(:DragonHD[A-Za-z]{0,20})?Neural$/;
async function rating(env, body, ip, request) {
  const voice = String(body.voice || '');
  if (!VOICE_ID.test(voice)) return fail('bad_voice', 400);
  if (body.score !== 1 && body.score !== -1) return fail('bad_score', 400);
  const source = ['reading', 'sample', 'unheard'].includes(body.source) ? body.source : 'unheard';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.SERVER_KEY}|${ip}|${voice}`));
  const who = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  await ledger.rate(env, voice, who, body.score, source, request.cf?.country || null);
  return json({ ok: true });
}

async function browser(request, env, ctx, url, cors) {
  const ip = request.headers.get('CF-Connecting-IP') || 'none';
  if (url.pathname === '/order' && request.method === 'GET') return order(env, url);
  if (url.pathname === '/ab' && request.method === 'GET') return json(await ab.winners(env));
  if (request.method !== 'POST') return fail('post_only', 405);
  if (!cors['access-control-allow-origin']) return fail('wrong_site', 403);
  if (env.RL_BROWSE && !(await env.RL_BROWSE.limit({ key: ip })).success) return fail('slow_down', 429);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return fail('bad_json', 400);
  if (url.pathname === '/checkout') return checkout(env, body);
  if (url.pathname === '/forgot') return forgot(env, body, ip, ctx);
  if (url.pathname === '/rating') return rating(env, body, ip, request);
  if (url.pathname === '/event') {
    if (body.test) return await ab.count(env, body) ? json({ ok: true }) : fail('bad_event', 400);
    if (!['view', 'visitor'].includes(body.event)) return fail('bad_event', 400);
    await ledger.countEvent(env, body.event);
    return json({ ok: true });
  }
  const code = await ledger.findCode(env, body.code);
  return code ? json({ ok: true, ...await ledger.balance(env, code.id) }) : fail('unknown_code', 404);
}

async function route(request, env, ctx, url, cors) {
  const path = url.pathname;
  if (['/checkout', '/order', '/balance', '/forgot', '/rating', '/event', '/ab'].includes(path)) return browser(request, env, ctx, url, cors);
  if (path === '/webhook' && request.method === 'POST') return webhook(request, env);
  if (path === '/admin' || path === '/admin/move' || path === '/admin/report') return admin(request, env, path);
  if (['/spend', '/commit', '/release'].includes(path) && request.method === 'POST') {
    if (!await sameSecret((request.headers.get('authorization') || '').replace(/^Bearer /, ''), env.SERVER_KEY)) return fail('bad_key', 401);
    const body = await request.json().catch(() => null);
    return body && typeof body === 'object' ? server(env, path, body) : fail('bad_json', 400);
  }
  return fail('not_found', 404);
}

export default {
  async scheduled(event, env) {
    if (event.cron === DAILY_REPORT_CRON) {
      const at = Math.floor(event.scheduledTime / 1000);
      if (ledger.eastern(at).hour !== REPORT_HOUR) return;
      // Winners switch even if the email cannot be sent, and a problem here must not cost Nick the email.
      let tests = [];
      try { await ab.decide(env, at); tests = await ab.results(env, at); } catch (e) { console.error('A/B tests:', e.message); }
      if (env.REPORT_TO && env.MAIL) await sendReport(env, { ...await ledger.report(env, at), tests, weekly: await weeklyUsage(env) });
      else console.warn('Morning report skipped: REPORT_TO or MAIL is not set');
      return;
    }
    await ledger.expireHolds(env);
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = [env.SITE_ORIGIN, env.SITE_ORIGIN.replace('://', '://www.')].includes(origin);
    const cors = allowed ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors,
        'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
    }
    let response;
    try { response = await route(request, env, ctx, url, cors); }
    catch (e) {
      console.error(url.pathname, e.message);
      response = fail('server_error', 500);
    }
    for (const [k, v] of Object.entries(cors)) response.headers.set(k, v);
    return response;
  },
};
