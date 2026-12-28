// Voice credits Worker against real SQLite and signed Stripe-shaped events. No network.
//   node scripts/test_voice_credits.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/voice-credits/src/index.mjs';
import { PACKS } from '../worker/voice-credits/src/packs.mjs';
import { pick } from '../worker/voice-credits/src/ab.mjs';
import { donationHistory, appealResults, ROUND_DAYS, weeklyUsage } from '../worker/voice-credits/src/dashboard.mjs';
import { ROUND2_LAUNCH_UTC, scheduledVariant } from '../worker/donation-goal/src/schedule.mjs';

const read = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const ORIGIN = 'https://read-aloud.com';
const DAY = 86400;
const nowS = () => Math.floor(Date.now() / 1000);

function setup(overrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(read('worker/voice-credits/schema.sql'));
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: db.prepare(sql).run(...args) }),
    exec: () => ({ results: db.prepare(sql).all(...args) }),
  });
  const DB = { prepare: sql => statement(sql), async batch(list) {
    db.exec('BEGIN');
    try { const out = list.map(s => s.exec()); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  } };
  const mail = [];
  const env = { DB, MAIL: { send: async m => { mail.push(m); } }, SITE_ORIGIN: ORIGIN, PREMIUM_ENABLED: 'true',
    FROM_ADDRESS: 'credits@read-aloud.com', REPLY_TO: 'admin@read-aloud.com',
    STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', TURNSTILE_SECRET: 't',
    SERVER_KEY: 'server-key', ADMIN_KEY: 'admin-key', ...overrides };
  const waits = [];
  const call = async (path, { method = 'POST', body, headers = {} } = {}) => {
    const r = await worker.fetch(new Request('https://w.test' + path, { method,
      headers: { Origin: ORIGIN, 'CF-Connecting-IP': '192.0.2.1', 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }),
    env, { waitUntil: p => waits.push(p) });
    await Promise.all(waits.splice(0));
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: r.status, data, text, headers: r.headers };
  };
  const webhook = (event, { secret = env.STRIPE_WEBHOOK_SECRET, at = nowS() } = {}) => {
    const body = JSON.stringify(event);
    const sig = createHmac('sha256', secret).update(`${at}.${body}`).digest('hex');
    return call('/webhook', { body, headers: { 'stripe-signature': `t=${at},v1=${'0'.repeat(64)},v1=${sig}` } });
  };
  const bought = (id, { pack = '55k', email = 'Reader@Example.com', codeId = '', paid = 'paid', live = false,
    type = 'checkout.session.completed' } = {}) => ({ type, livemode: live, data: { object: {
    id: 'cs_test_' + id, object: 'checkout.session', livemode: live, payment_status: paid, payment_intent: 'pi_' + id,
    amount_subtotal: PACKS[pack].cents, amount_total: PACKS[pack].cents + 20, currency: 'usd',
    customer_details: { email }, metadata: { kind: 'voice_credits', chars: String(PACKS[pack].chars), code_id: String(codeId) } } } });
  const refund = id => ({ type: 'charge.refunded', livemode: false, data: { object: { payment_intent: 'pi_' + id } } });
  const server = (path, body, key = 'server-key') => call(path, { body, headers: { authorization: 'Bearer ' + key } });
  const reserve = (code, chars, ref) => server('/spend', { code, chars, ref: ref.padEnd(16, '0') });
  const commit = (code, ref, token) => server('/commit', { code, ref: ref.padEnd(16, '0'), token });
  const spend = async (code, chars, ref) => {
    const r = await reserve(code, chars, ref);
    if (r.data.charged) assert.equal((await commit(code, ref, r.data.token)).status, 200);
    return r;
  };
  const release = (code, ref, token) => server('/release', { code, ref: ref.padEnd(16, '0'), token });
  const dispute = id => ({ type: 'charge.dispute.created', livemode: false, data: { object: { payment_intent: 'pi_' + id } } });
  const codeOf = async id => (await call('/order?session_id=cs_test_' + id, { method: 'GET' })).data.code;
  const balance = async code => (await call('/balance', { body: { code } })).data;
  return { db, env, mail, call, webhook, bought, refund, dispute, server, spend, reserve, commit, release, codeOf, balance };
}
// Replaces global fetch for one test; returns the calls made.
function stubFetch(t, reply) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return Response.json(reply(String(url), init)); };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}

test('a purchase makes one code and one batch, however often Stripe repeats it', async () => {
  const s = setup();
  assert.equal((await s.webhook(s.bought('a'))).status, 200);
  assert.equal((await s.webhook(s.bought('a'))).status, 200);
  assert.equal((await s.webhook(s.bought('a', { type: 'checkout.session.async_payment_succeeded' }))).status, 200);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM voice_codes').get().n, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM voice_batches').get().n, 1);
  assert.equal(s.mail.length, 1);
  assert.equal(s.mail[0].to, 'reader@example.com');
  const code = await s.codeOf('a');
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.ok(s.mail[0].text.includes(code));
  const b = await s.balance(code.toLowerCase().replaceAll('-', ' '));
  assert.equal(b.chars, 55000);
  assert.ok(b.next_expiry - nowS() > 99 * 365 * DAY);   // credits never expire (100-year date)
});

test('bad signatures, old signatures and unpaid or unrelated sessions create nothing', async () => {
  const s = setup();
  assert.equal((await s.webhook(s.bought('a'), { secret: 'wrong' })).status, 400);
  assert.equal((await s.webhook(s.bought('a'), { at: nowS() - 900 })).status, 400);
  assert.equal((await s.call('/webhook', { body: s.bought('a') })).status, 400);
  assert.equal((await s.webhook(s.bought('a', { paid: 'unpaid' }))).status, 200);
  const other = s.bought('b'); other.data.object.metadata = {};
  assert.equal((await s.webhook(other)).status, 200);
  assert.equal((await s.webhook(s.bought('c', { live: true }))).status, 400);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM voice_batches').get().n, 0);
  assert.equal((await setup({ STRIPE_WEBHOOK_SECRET: '' }).webhook(s.bought('a'), { secret: 'x' })).status, 503);
});

test('a delayed payment is credited when it clears', async () => {
  const s = setup();
  await s.webhook(s.bought('a', { paid: 'unpaid' }));
  assert.deepEqual((await s.call('/order?session_id=cs_test_a', { method: 'GET' })).data, { ready: false });
  await s.webhook(s.bought('a', { type: 'checkout.session.async_payment_succeeded' }));
  assert.ok(await s.codeOf('a'));
});

test('a failed email makes Stripe retry, without a second batch', async () => {
  const s = setup();
  const send = s.env.MAIL.send;
  s.env.MAIL.send = async () => { throw new Error('mail down'); };
  assert.equal((await s.webhook(s.bought('a'))).status, 500);
  s.env.MAIL.send = send;
  assert.equal((await s.webhook(s.bought('a'))).status, 200);
  assert.equal(s.mail.length, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM voice_batches').get().n, 1);
});

test('top-ups share the code; oldest batch is spent first; a reading is charged once', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  s.db.exec(`UPDATE voice_batches SET created_at = created_at - ${30 * DAY}, expires_at = expires_at - ${30 * DAY}`);
  const id = s.db.prepare('SELECT id FROM voice_codes').get().id;
  const code = await (async () => s.db.prepare('SELECT code FROM voice_codes').get().code)();
  await s.webhook(s.bought('b', { pack: '165k', codeId: id }));
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM voice_codes').get().n, 1);
  assert.equal((await s.balance(code)).chars, 220000);
  const left = k => s.db.prepare('SELECT remaining FROM voice_batches WHERE session_id = ?').get('cs_test_' + k).remaining;

  const one = (await s.spend(code, 50000, 'one')).data;
  assert.deepEqual([one.ok, one.charged, one.remaining], [true, true, 170000]);
  assert.deepEqual([left('a'), left('b')], [5000, 165000]);
  assert.deepEqual((await s.spend(code, 50000, 'one')).data, { ok: true, charged: false, remaining: 170000 });   // re-read
  const two = (await s.reserve(code, 20000, 'two')).data;   // spans both batches
  assert.equal(two.remaining, 150000);
  assert.deepEqual([left('a'), left('b')], [0, 150000]);
  const big = (await s.reserve(code, 100000, 'big')).data;
  const poor = await s.spend(code, 50001, 'three');
  assert.equal(poor.status, 402);
  assert.deepEqual(poor.data, { ok: false, error: 'not_enough', remaining: 50000 });
  await s.release(code, 'big', big.token);
  assert.equal((await s.release(code, 'two')).status, 400);              // a free re-read has no token,
  await s.release(code, 'two', one.token);                               // so it cannot undo the charge
  assert.deepEqual([left('a'), left('b')], [0, 150000]);
  assert.equal((await s.release(code, 'two', two.token)).status, 200);   // Azure failed: give it back
  assert.equal((await s.release(code, 'two', two.token)).status, 200);   // twice changes nothing
  assert.deepEqual([left('a'), left('b')], [5000, 165000]);
});

test('a lost spend or release response cannot permanently charge for missing audio', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a');
  const { token } = (await s.reserve(code, 55000, 'first')).data;
  assert.equal((await s.balance(code)).chars, 0);
  assert.equal((await s.reserve(code, 55000, 'first')).status, 503);
  await worker.scheduled({}, s.env);
  assert.equal((await s.balance(code)).chars, 0);
  s.db.exec('UPDATE voice_holds SET deadline = 0');
  assert.equal((await s.commit(code, 'first', token)).status, 409);
  await worker.scheduled({}, s.env);
  await worker.scheduled({}, s.env);
  assert.equal((await s.balance(code)).chars, 55000);
  const final = (await s.spend(code, 55000, 'first')).data;
  assert.equal((await s.commit(code, 'first', final.token)).status, 200);
  await s.release(code, 'first', final.token);
  assert.equal((await s.balance(code)).chars, 0);
  assert.equal((await s.balance(code)).can_replay, true);
  assert.equal((await s.spend(code, 55000, 'first')).data.charged, false);
});

test('a re-read is free for a day, then charged again (the server no longer has the audio)', async () => {
  const s = setup();
  await s.webhook(s.bought('a', { pack: '165k' }));
  const code = await s.codeOf('a');
  assert.equal((await s.spend(code, 1000, 'day')).data.charged, true);
  s.db.exec('UPDATE voice_spends SET created_at = created_at - 23 * 3600');
  assert.deepEqual((await s.spend(code, 1000, 'day')).data, { ok: true, charged: false, remaining: 164000 });
  s.db.exec('UPDATE voice_spends SET created_at = created_at - 3600');
  const again = (await s.reserve(code, 1000, 'day')).data;   // same ref, same batch, second charge
  assert.deepEqual([again.ok, again.charged, again.remaining], [true, true, 163000]);
  assert.equal((await s.spend(code, 1000, 'day')).status, 503);
  await s.release(code, 'day', again.token);              // undoing the new charge leaves the old one
  assert.equal((await s.balance(code)).chars, 164000);
});

test('spending needs the server key, a known code, sane input and the kill switch off', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a'), ref = 'r'.repeat(16);
  assert.equal((await s.server('/spend', { code, chars: 1, ref }, 'nope')).status, 401);
  assert.equal((await s.call('/spend', { body: { code, chars: 1, ref } })).status, 401);
  assert.equal((await s.server('/release', { code, ref }, 'nope')).status, 401);
  assert.equal((await s.server('/spend', { code: '0000-0000-0000-0000', chars: 1, ref })).status, 404);
  for (const chars of [0, -5, 1.5, '5', null, 1e9]) assert.equal((await s.server('/spend', { code, chars, ref })).status, 400);
  assert.equal((await s.server('/spend', { code, chars: 5, ref: 'short' })).status, 400);
  assert.equal((await s.server('/spend', 'null')).status, 400);
  s.env.PREMIUM_ENABLED = 'false';
  assert.equal((await s.spend(code, 5, 'x')).status, 503);
  assert.equal((await s.call('/checkout', { body: { pack: '55k' } })).status, 503);
  assert.equal((await s.balance(code)).chars, 55000);
  s.env.PREMIUM_ENABLED = 'true'; s.env.SERVER_KEY = '';
  assert.equal((await s.server('/spend', { code, chars: 1, ref }, '')).status, 401);
});

test('refunds remove what is left, in either order of arrival', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a');
  const x = (await s.spend(code, 1000, 'x')).data;
  assert.equal((await s.webhook(s.refund('a'))).status, 200);
  assert.equal((await s.balance(code)).chars, 0);
  assert.equal((await s.spend(code, 10, 'y')).status, 402);
  assert.equal((await s.spend(code, 1000, 'x')).status, 402, 'a refunded reading is no longer paid for');
  await s.release(code, 'x', x.token);
  assert.equal((await s.balance(code)).chars, 0);
  await s.webhook(s.refund('b'));
  await s.webhook(s.bought('b'));
  assert.equal(await s.codeOf('b'), null);
  const reversed = s.db.prepare("SELECT code FROM voice_codes WHERE origin = 'cs_test_b'").get().code;
  assert.equal((await s.balance(reversed)).chars, 0);
});

test('a reversal before checkout or an email retry never promises usable credits', async () => {
  for (const type of ['refund', 'dispute']) {
    const s = setup();
    await s.webhook(s.bought('original'));
    const code = await s.codeOf('original');
    const topUp = s.bought('extra', { codeId: s.db.prepare('SELECT id FROM voice_codes').get().id });
    const send = s.env.MAIL.send;
    if (type === 'dispute') {
      s.env.MAIL.send = async () => { throw new Error('simulated delivery failure'); };
      assert.equal((await s.webhook(topUp)).status, 500);
      s.env.MAIL.send = send;
    }
    await s.webhook(s[type]('extra'));
    assert.equal((await s.webhook(topUp)).status, 200);
    assert.equal((await s.webhook(topUp)).status, 200);
    assert.equal(s.mail.length, 1, 'only the original purchase sent email');
    const result = (await s.call('/order?session_id=cs_test_extra', { method: 'GET' })).data;
    assert.equal(result.reversed, true);
    assert.equal(result.code, null);
    assert.equal(result.chars, 0);
    assert.equal((await s.balance(code)).chars, 55000);
  }
});

test('a chargeback removes the credits like a refund', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a');
  assert.equal((await s.webhook(s.dispute('a'))).status, 200);
  assert.equal(await s.codeOf('a'), null);
  assert.equal((await s.balance(code)).chars, 0);
});

test('emails show the price in the currency the reader paid', async () => {
  const s = setup();
  for (const [id, amount, currency, shown] of [['a', 234, 'eur', '€2.34'], ['b', 390, 'jpy', '¥390']]) {
    const event = s.bought(id);
    event.data.object.presentment_details = { presentment_amount: amount, presentment_currency: currency };
    await s.webhook(event);
    assert.ok(s.mail.at(-1).text.includes('Paid: ' + shown), shown);
  }
});

test('expired credits and test-mode credits cannot be spent', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a');
  await s.spend(code, 10, 'x');
  s.env.STRIPE_SECRET_KEY = 'sk_live_x';
  assert.equal((await s.balance(code)).chars, 0);
  assert.equal((await s.spend(code, 10, 'x')).status, 402, 'paid for in test mode only');
  s.env.STRIPE_SECRET_KEY = 'sk_test_x';
  s.db.exec(`UPDATE voice_batches SET expires_at = ${nowS() - 1}`);
  assert.equal((await s.spend(code, 1, 'y')).status, 402);
});

test('the order page stops showing the code after an hour', async () => {
  const s = setup();
  await s.webhook(s.bought('a'));
  s.db.exec('UPDATE voice_batches SET created_at = created_at - 3700');
  const r = await s.call('/order?session_id=cs_test_a', { method: 'GET' });
  assert.equal(r.data.ready, true);
  assert.equal(r.data.code, null);
  assert.ok(!r.text.includes(s.db.prepare('SELECT code FROM voice_codes').get().code));
  assert.equal((await s.call("/order?session_id=x'", { method: 'GET' })).status, 400);
});

test('checkout uses Managed Payments, the right price and the saved code', async t => {
  const s = setup();
  await s.webhook(s.bought('a'));
  const code = await s.codeOf('a');
  let amount = 500;
  let managed = true;
  const calls = stubFetch(t, url => url.includes('/prices?') ? { data: [{ id: 'price_1', unit_amount: amount,
    currency: 'usd', type: 'one_time', tax_behavior: 'exclusive', product: 'premium_voice_credits_165k' }] }
    : { id: 'cs_test_new', url: 'https://checkout.stripe.com/c/1', livemode: false, managed_payments: { enabled: managed } });
  const r = await s.call('/checkout', { body: { pack: '165k', code } });
  assert.deepEqual(r.data, { url: 'https://checkout.stripe.com/c/1', session: 'cs_test_new' });
  assert.equal(s.db.prepare("SELECT SUM(count) AS n FROM page_events WHERE event = 'checkout'").get().n, 1, 'opened checkout is counted');
  const form = new URLSearchParams(calls[1].init.body);
  assert.equal(form.get('managed_payments[enabled]'), 'true');
  assert.equal(form.get('line_items[0][price]'), 'price_1');
  assert.equal(form.get('metadata[chars]'), '165000');
  assert.equal(form.get('metadata[code_id]'), '1');
  assert.ok(!calls[1].init.body.toString().includes(code), 'the code itself never goes to Stripe');
  assert.equal(form.get('success_url'), ORIGIN + '/premium-voices.html?session_id={CHECKOUT_SESSION_ID}');
  assert.equal((await s.call('/checkout', { body: { pack: 'nope' } })).status, 400);
  assert.equal((await s.call('/checkout', { body: { pack: 'constructor' } })).status, 400);
  assert.equal((await s.call('/checkout', { body: { pack: '55k', code: 'wrong' } })).status, 404);
  assert.equal((await s.call('/checkout', { body: { pack: '55k' }, headers: { Origin: 'https://evil.example' } })).status, 403);
  managed = false;
  assert.equal((await s.call('/checkout', { body: { pack: '165k' } })).status, 502);
  managed = true;
  amount = 499;   // Stripe and packs.mjs disagree: refuse to sell
  assert.equal((await s.call('/checkout', { body: { pack: '165k' } })).status, 502);
  s.env.STRIPE_SECRET_KEY = 'sk_live_x'; delete s.env.MAIL;
  assert.equal((await s.call('/checkout', { body: { pack: '165k' } })).status, 503);
});

test('forgot-code gives one answer to everyone and lists every order', async t => {
  const s = setup();
  let human = true;
  stubFetch(t, () => ({ success: human }));
  await s.webhook(s.bought('a'));
  await s.webhook(s.bought('b', { pack: '165k' }));
  await s.webhook(s.refund('b'));
  await s.webhook(s.bought('c', { pack: '385k' }));
  s.db.exec(`UPDATE voice_batches SET expires_at = ${nowS() - DAY}, created_at = 5 WHERE session_id = 'cs_test_a'`);
  s.mail.length = 0;
  const ask = email => s.call('/forgot', { body: { email, turnstile: 'tok' } });
  const known = await ask(' READER@example.com '), unknown = await ask('nobody@example.com');
  assert.equal(known.status, 200);
  assert.equal(known.text, unknown.text);
  assert.equal(s.mail.length, 1);
  const text = s.mail[0].text;
  assert.equal(text.match(/Order RA-/g).length, 3);
  assert.ok(text.trimStart().length && text.indexOf('Expired on') > text.indexOf('Refunded'), 'newest first');
  assert.match(text, /You can use: 385,000 characters, about 7 hours at 1x speed/);
  assert.ok(text.includes(ORIGIN + '/premium-voices.html'));
  human = false;
  assert.equal((await ask('reader@example.com')).status, 403);
  assert.equal((await ask('not-an-email')).status, 400);
  const keys = [];   // a bot that fails the check must not use up the reader's own limit
  s.env.RL_FORGOT = { limit: async ({ key }) => { keys.push(key); return { success: true }; } };
  await ask('reader@example.com');
  assert.ok(!keys.some(k => k.startsWith('email:')));
  s.env.RL_FORGOT = { limit: async () => ({ success: false }) };
  assert.equal((await ask('reader@example.com')).status, 429);
  assert.equal(s.mail.length, 1);
});

test('admin can read the summary and move a lost order to a new code', async () => {
  const s = setup();
  const auth = { authorization: 'Basic ' + btoa('nick:admin-key') };
  await s.webhook(s.bought('a', { email: '"<b>x"@example.com' }));
  const old = await s.codeOf('a');
  await s.spend(old, 5000, 'x');
  const denied = await s.call('/admin', { method: 'GET' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /^Basic/);
  const page = await s.call('/admin', { method: 'GET', headers: auth });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('$2.50') && page.text.includes('50,000') && page.text.includes('TEST MODE'));
  assert.ok(!page.text.includes('<b>x'), 'emails are escaped');
  const order = s.db.prepare('SELECT order_no FROM voice_batches').get().order_no;
  const move = (body, headers = auth) => s.call('/admin/move', { body, headers });
  assert.equal((await move({ order, email: 'new@example.com' }, {})).status, 401);
  assert.equal((await move({ order, email: 'new@example.com' }, { ...auth, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await move({ order: 'RA-NOPE', email: 'new@example.com' })).status, 404);
  s.mail.length = 0;
  const moved = await move({ order: order.toLowerCase(), email: 'New@example.com' });
  assert.equal(moved.status, 200);
  assert.equal(await s.codeOf('a'), null, 'old checkout link cannot reveal a replacement code');
  assert.equal((await s.call('/balance', { body: { code: old } })).status, 404);
  assert.equal((await s.spend(old, 1, 'z')).status, 404);
  assert.equal(s.mail[0].to, 'new@example.com');
  assert.ok(!s.mail[0].text.includes('Thank you') && s.mail[0].text.includes('50,000 characters'), 'says what is left');
  const fresh = s.mail[0].text.match(/[0-9A-Z]{4}(-[0-9A-Z]{4}){3}/)[0];
  assert.notEqual(fresh, old);
  assert.equal((await s.balance(fresh)).chars, 50000);
  assert.deepEqual((await s.spend(fresh, 5000, 'x')).data, { ok: true, charged: false, remaining: 50000 });   // old reading stays paid
});

test('voice ratings: one changeable vote per voice per visitor, hashed, shown to admin', async () => {
  const s = setup();
  const vote = (voice, score, ip = '192.0.2.1', extra = {}) =>
    s.call('/rating', { body: { voice, score, source: 'reading', ...extra }, headers: { 'CF-Connecting-IP': ip } });
  assert.equal((await vote('hi-IN-AartiNeural', 1)).status, 200);
  assert.equal((await vote('hi-IN-AartiNeural', -1)).status, 200);             // same visitor changes their mind
  assert.equal((await vote('hi-IN-AartiNeural', -1, '192.0.2.9')).status, 200);
  assert.equal((await vote('en-GB-Sonia:DragonHDLatestNeural', 1, '192.0.2.9', { source: 'sample' })).status, 200);
  assert.equal((await vote('../etc', 1)).status, 400);
  assert.equal((await vote('hi-IN-AartiNeural', 5)).status, 400);
  assert.equal((await s.call('/rating', { body: { voice: 'hi-IN-AartiNeural', score: 1 }, headers: { Origin: 'https://evil.example' } })).status, 403);
  const rows = s.db.prepare('SELECT voice, who, score, source FROM voice_ratings ORDER BY voice, score').all();
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter(r => r.voice === 'hi-IN-AartiNeural').map(r => r.score), [-1, -1]);
  assert.ok(rows.every(r => /^[0-9a-f]{64}$/.test(r.who) && !r.who.includes('192')), 'only a hash is stored');
  assert.equal(rows.find(r => r.voice.startsWith('en-GB')).source, 'sample');
  const page = await s.call('/admin', { method: 'GET', headers: { authorization: 'Basic ' + btoa('nick:admin-key') } });
  assert.ok(page.text.includes('Voice ratings') && page.text.includes('Aarti<br><small>Hindi') &&
    page.text.includes('Sonia Advanced<br><small>English (UK)'));
  assert.match(page.text, /Weekly character usage is unavailable/);
});

test('morning report emails Nick purchases, characters, outstanding cost and ratings', async () => {
  const s = setup({ REPORT_TO: 'nick@example.com' });
  await s.webhook(s.bought('a'));
  await s.spend(await s.codeOf('a'), 5000, 'x');
  await s.call('/rating', { body: { voice: 'hi-IN-AartiNeural', score: 1, source: 'reading' } });
  await s.call('/rating', { body: { voice: 'ja-JP-Nanami:DragonHDLatestNeural', score: -1, source: 'unheard' } });
  await s.call('/event', { body: { event: 'view' } });
  await s.call('/event', { body: { event: 'view' } });
  await s.call('/event', { body: { event: 'visitor' } });
  assert.equal((await s.call('/event', { body: { event: 'hack' } })).status, 400);
  s.mail.length = 0;
  await worker.scheduled({ cron: '* * * * *' }, s.env);
  assert.equal(s.mail.length, 0, 'the minute job sends nothing');
  const cron = '0 11,12 * * *';
  await worker.scheduled({ cron, scheduledTime: Date.UTC(2026, 11, 23, 11) }, s.env);
  assert.equal(s.mail.length, 0, '6 am Eastern in winter: not yet');
  await worker.scheduled({ cron, scheduledTime: Date.UTC(2027, 6, 1, 12) }, s.env);
  assert.equal(s.mail.length, 0, '8 am Eastern in summer: already sent');
  await worker.scheduled({ cron, scheduledTime: Date.UTC(2027, 6, 1, 11) }, s.env);
  assert.equal(s.mail.length, 1, '7 am Eastern in summer');
  await worker.scheduled({ cron, scheduledTime: Date.UTC(2026, 11, 23, 12) }, s.env);
  assert.equal(s.mail.length, 2, '7 am Eastern in winter');
  s.mail.length = 0;
  assert.equal((await s.call('/admin/report', { body: {}, headers: { authorization: 'Basic ' + btoa('nick:admin-key') } })).status, 200);
  assert.equal(s.mail.length, 1);
  const m = s.mail[0];
  assert.equal(m.to, 'nick@example.com');
  for (const want of ['1 purchase, $2.50', 'Sold: 55,000', 'Used: 5,000', 'Outstanding: 50,000', 'about $0.80',
    'Aarti · Hindi | 1 | 0 | —', 'Nanami Advanced · Japanese | 0 | 1 | —', 'All time: 2.',
    'Last 24 hours: 1 visitor (2 page views), 0 opened checkout, 1 bought: 100% of visitors'])
    assert.ok(m.text.includes(want), `report should include "${want}"
${m.text}`);
  assert.match(m.html, /<table.*Character share.*Nanami Advanced/s);
  const toml = fs.readFileSync(new URL('../worker/voice-credits/wrangler.toml', import.meta.url), 'utf8');
  assert.ok(toml.includes('"0 11,12 * * *"'), 'the report cron is scheduled');
  const auth = { authorization: 'Basic ' + btoa('nick:admin-key') };
  assert.equal((await s.call('/admin/report', { body: {}, headers: auth })).status, 200);
  assert.equal(s.mail.length, 2, 'admin can send one now');
});

test('morning report: usage for yesterday, the week, the month and month by month, on Eastern days', async () => {
  const s = setup({ REPORT_TO: 'nick@example.com' });
  await s.webhook(s.bought('a'));
  await s.webhook(s.bought('b', { pack: '385k' }));
  const at = (y, m, d, h) => Date.UTC(y, m, d, h) / 1000;
  const moveSale = (id, when) => s.db.prepare('UPDATE voice_batches SET created_at = ? WHERE payment_intent = ?').run(when, 'pi_' + id);
  moveSale('a', at(2026, 11, 20, 17));
  moveSale('b', at(2027, 2, 9, 17));
  const batch = s.db.prepare("SELECT session_id, code_id FROM voice_batches WHERE payment_intent = 'pi_a'").get();
  const spend = (chars, when) => s.db.prepare('INSERT INTO voice_spends (code_id, ref, token, batch_id, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(batch.code_id, 'r' + when, 't' + when, batch.session_id, chars, when);
  spend(1000, at(2026, 11, 21, 12));
  spend(200, at(2027, 2, 1, 4));      // 11 pm Eastern on Feb 28: February
  spend(30, at(2027, 2, 2, 12));      // March, an earlier week
  spend(4, at(2027, 2, 14, 3));       // Sat Mar 13, 10 pm Eastern: this week
  spend(500, at(2027, 2, 14, 5));     // Sun Mar 14 midnight, the day the clocks change
  spend(7000, at(2027, 2, 15, 4));    // Mon Mar 15 midnight Eastern: today, not counted yet
  s.mail.length = 0;
  await worker.scheduled({ cron: '0 11,12 * * *', scheduledTime: at(2027, 2, 15, 11) * 1000 }, s.env);
  assert.equal(s.mail.length, 1);
  const { text } = s.mail[0];
  for (const want of ['Yesterday (Sun, Mar 14): 500 characters', 'This week (Mar 8 to Mar 14): 504 characters',
    'This month (Mar 1 to Mar 14): 534 characters', '- March 2027 so far: 534 characters', '- February 2027: 200 characters',
    '- January 2027: 0 characters', '- December 2026: 1,000 characters'])
    assert.ok(text.includes(want), `report should include "${want}"\n${text}`);
  assert.match(text, /March 2027 so far: .*1 purchase, \$10\.00/);
  assert.match(text, /December 2026: .*1 purchase, \$2\.50/);
  assert.ok(!text.includes('November 2026'), 'starts at the first sale');
});

test('Nick gets one alert per sale and one per refund, never repeated', async () => {
  const s = setup({ REPORT_TO: 'nick@example.com' });
  const toNick = () => s.mail.filter(m => m.to === 'nick@example.com');
  await s.webhook(s.bought('a', { pack: '385k' }));
  await s.webhook(s.bought('a', { pack: '385k' }));            // Stripe repeats the event
  assert.equal(toNick().length, 1);
  assert.match(toNick()[0].subject, /^New sale: \$10\.00 \(385,000 characters\)$/);
  assert.ok(toNick()[0].text.includes('r***@example.com') && toNick()[0].text.includes('1 purchase, $10.00'), toNick()[0].text);
  assert.ok(!toNick()[0].text.includes('Reader@Example.com'), 'buyer address is masked');
  await s.webhook(s.refund('a'));
  await s.webhook(s.refund('a'));
  assert.equal(toNick().length, 2);
  assert.match(toNick()[1].subject, /^Refund: order RA-/);
  const quiet = setup();                                          // no REPORT_TO: no alerts, purchase still works
  await quiet.webhook(quiet.bought('b'));
  assert.equal(quiet.mail.length, 1);
});

test('browser calls are limited to the site', async () => {
  const s = setup();
  const pre = await s.call('/balance', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  const evil = await s.call('/balance', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  assert.equal((await s.call('/nothing', { method: 'GET' })).status, 404);
});

const arm = (variant, visitors, goals, cents = 0, orders = cents ? 1 : 0) =>
  ({ variant, visitors, goals, orders, cents, squares: orders ? cents * cents / orders : 0 });
const buyTest = (days, a, b, more = {}) => ({ test: 'buy', planned: 3000, days, winner: null, ended_at: null, arms: [a, b], ...more });

test('A/B winner rule', () => {
  const clear = [arm('A', 3000, 24), arm('B', 3000, 48)];
  assert.equal(pick(buyTest(27, ...clear)), 'B', 'clear at the planned size');
  assert.equal(pick(buyTest(6, ...clear)), null, 'never in the first week');
  assert.equal(pick(buyTest(20, arm('A', 2000, 16), arm('B', 2000, 32))), null, 'a normal lead is not enough early');
  assert.equal(pick(buyTest(20, arm('A', 2000, 16), arm('B', 2000, 50))), 'B', 'an overwhelming lead is');
  const close = [arm('A', 3000, 24), arm('B', 3000, 40)];
  assert.equal(pick(buyTest(27, ...close)), 'B');
  assert.equal(pick(buyTest(28, ...close, { ended_at: 1 })), null, 'after the planned size it takes a bigger lead');
  assert.equal(pick(buyTest(27, arm('A', 3000, 1), arm('B', 3000, 12))), null, 'too few checkouts');
  assert.equal(pick(buyTest(27, arm('A', 3000, 24, 10000, 10), arm('B', 3000, 48, 2000, 2))), null, 'behind on sales dollars');
  assert.equal(pick(buyTest(27, arm('A', 3000, 24, 250), arm('B', 3000, 48))), 'B', 'one small sale does not block it');
  const three = (a, b, c) => pick({ test: 'home', planned: 4000, days: 7, winner: null, ended_at: null, arms: [a, b, c] });
  assert.equal(three(arm('A', 4000, 200), arm('B', 4000, 300), arm('C', 4000, 210)), 'B');
  assert.equal(three(arm('A', 4000, 200), arm('B', 4000, 300), arm('C', 4000, 290)), null, 'must beat every version');
});

test('A/B tests: counts, purchases per version, automatic winner and the email', async t => {
  const s = setup({ REPORT_TO: 'nick@example.com' });
  const event = body => s.call('/event', { body });
  assert.deepEqual((await s.call('/ab', { method: 'GET' })).data, { home: null, buy: null });
  assert.equal((await event({ test: 'home', variant: 'C', event: 'visitor' })).status, 200);
  assert.equal((await event({ test: 'home', variant: 'C', event: 'goal' })).status, 200);
  assert.equal((await event({ test: 'buy', variant: 'B', event: 'visitor' })).status, 200);
  for (const bad of [{ test: 'buy', variant: 'C', event: 'visitor' }, { test: 'x', variant: 'A', event: 'visitor' },
    { test: 'toString', variant: 'A', event: 'visitor' }, { test: 'buy', variant: 'B', event: 'goal' }])
    assert.equal((await event(bad)).status, 400);

  stubFetch(t, url => url.includes('/prices') ? { data: [{ id: 'price_1', unit_amount: 1000, currency: 'usd', type: 'one_time',
    tax_behavior: 'exclusive', product: 'premium_voice_credits_385k' }] }
    : { id: 'cs_test_a', url: 'https://pay.test', livemode: false, managed_payments: { enabled: true } });
  for (const first of [true, false])
    assert.equal((await s.call('/checkout', { body: { pack: '385k', ab: { home: 'C', buy: 'B', first } } })).status, 200);
  assert.equal((await s.call('/checkout', { body: { pack: '385k', ab: 'junk' } })).status, 200);
  await s.webhook(s.bought('a', { pack: '385k' }));

  const seven = Date.UTC(2027, 0, 20, 12);
  s.db.prepare('UPDATE ab_state SET started_at = ?').run(seven / 1000 - 30 * DAY);
  const morning = async at => { s.mail.length = 0; await worker.scheduled({ cron: '0 11,12 * * *', scheduledTime: at }, s.env); return s.mail[0].text; };
  let text = await morning(seven);
  assert.ok(text.includes('B, 7 hours for $10 and the promises: 1 visitors, 1 opened checkout (100%)') && text.includes('1 bought, $10.00'), text);
  assert.ok(text.includes('C, one line: 1 visitors, 1 visited the buying page (100%), 1 bought, $10.00'), text);
  assert.ok(text.includes('Day 30: still running'), text);

  const put = s.db.prepare('INSERT OR REPLACE INTO ab_counts VALUES (?, ?, ?, ?)');
  put.run('buy', 'A', 'visitor', 3000); put.run('buy', 'A', 'goal', 30);
  put.run('buy', 'B', 'visitor', 3000); put.run('buy', 'B', 'goal', 33);
  text = await morning(seven + DAY * 1000);
  assert.ok(text.includes('no clear winner, so all versions keep running'), text);
  assert.equal((await s.call('/ab', { method: 'GET' })).data.buy, null);
  put.run('buy', 'B', 'goal', 70);
  text = await morning(seven + 2 * DAY * 1000);
  assert.ok(text.includes('WINNER: B, 7 hours for $10 and the promises. Everyone has seen it since January 22, 2027'), text);
  assert.deepEqual((await s.call('/ab', { method: 'GET' })).data, { home: null, buy: 'B' });
  const admin = await s.call('/admin', { method: 'GET', headers: { authorization: 'Basic ' + btoa('nick:admin-key') } });
  assert.match(admin.text, /Homepage note.*one line.*100\.00%.*\$10\.00/s);
  assert.match(admin.text, /Winner · B.*2\.33%.*\$10\.00/s);
  await event({ test: 'buy', variant: 'A', event: 'visitor' });
  assert.equal(s.db.prepare("SELECT count FROM ab_counts WHERE test = 'buy' AND variant = 'A' AND event = 'visitor'").get().count, 3000, 'counting stops');

  s.db.exec('DROP TABLE ab_counts');
  assert.ok((await morning(seven + 3 * DAY * 1000)).includes('PURCHASES'), 'a test problem never costs Nick the email');
});

const adminGet = s => s.call('/admin', { method: 'GET', headers: { authorization: 'Basic ' + btoa('nick:admin-key') } });

test('dashboard: scoped usage, unrated voices, cached-data failures, private order history and HTML report', async t => {
  const s = setup({ STRIPE_SECRET_KEY: 'sk_live_fake', REPORT_TO: 'nick@example.com' });
  s.db.exec(read('worker/donation-goal/schema.sql'));
  await s.call('/rating', { body: { voice: 'en-GB-SoniaNeural', score: -1 } });
  await s.call('/rating', { body: { voice: 'hi-IN-AartiNeural', score: 1 } });
  const to = nowS();
  const usage = { from: to - 7 * DAY, to, chars: { 'en-GB-RyanNeural': 75, 'en-GB-SoniaNeural': 25 } };
  const calls = stubFetch(t, () => usage);
  assert.equal((await s.call('/admin', { method: 'GET' })).status, 401);
  assert.equal(calls.length, 0);
  const page = await adminGet(s);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  const token = createHmac('sha256', s.env.SERVER_KEY).update('read-aloud/weekly-voice-usage/v1').digest('hex');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + token);
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(page.headers.get('X-Voice-Usage'), 'ok');
  assert.ok(!page.text.includes(token) && !page.text.includes('server-key'));
  assert.match(page.text, /Ryan<br>.*75\.0%.*Sonia<br>.*25\.0%.*Aarti<br>.*0\.0%/s);
  assert.match(page.text, /No donations recorded yet/);
  await worker.scheduled({ cron: '0 11,12 * * *', scheduledTime: Date.UTC(2026, 11, 23, 12) }, s.env);
  assert.ok(s.mail[0].text.includes('Ryan · English (UK) | 0 | 0 | 75.0%'));
  assert.match(s.mail[0].html, /<table.*75\.0%.*25\.0%/s);
  usage.chars = {};
  assert.match((await adminGet(s)).text, /No shares to calculate/);
  usage.chars = { 'en-GB-SoniaNeural': -1 };
  assert.equal(await weeklyUsage(s.env), null);
  globalThis.fetch = async () => Response.redirect('https://other.invalid/', 302);
  const redirected = await adminGet(s);
  assert.equal(redirected.headers.get('X-Voice-Usage'), 'HTTP 302');
  assert.match(redirected.text, /Weekly character usage is unavailable/);
  globalThis.fetch = async () => { throw new Error('offline'); };
  s.db.exec('DROP TABLE donations; DROP TABLE ab_counts');
  const partial = await adminGet(s);
  assert.equal(partial.status, 200);
  for (const item of ['Recent purchases', 'Donation history is unavailable', 'Page test results are unavailable',
    'Weekly character usage is unavailable', 'Sonia<br>']) assert.ok(partial.text.includes(item), item);
});

test('dashboard: all gifts by UTC month, gaps, reversals and round boundaries', async t => {
  const s = setup({ STRIPE_SECRET_KEY: 'sk_live_fake' });
  s.db.exec(read('worker/donation-goal/schema.sql'));
  const config = read('worker/donation-goal/wrangler.toml');
  assert.ok(config.includes('EXPERIMENT_DAYS = "' + ROUND_DAYS + '"') &&
    config.includes('EXPERIMENT_LAUNCH_UTC = "' + ROUND2_LAUNCH_UTC + '"'));
  const start = Date.parse(ROUND2_LAUNCH_UTC) / 1000, end = start + ROUND_DAYS * DAY;
  const put = s.db.prepare('INSERT INTO donations VALUES (?, ?, ?, ?)');
  put.run('private-gift-1', Date.parse('2026-10-31T23:59:59Z') / 1000, 400, 0);
  put.run('private-gift-2', start - 1, 100, 0);
  put.run('private-gift-3', start, 350, 0);
  put.run('private-gift-4', start + 3, 200, 1);
  put.run('private-gift-5', end, 250, 0);
  const h = await donationHistory(s.env, end);
  assert.deepEqual(h.total, { count: 4, cents: 1100, refunds: 1 });
  assert.deepEqual(h.months.map(m => [m.key, m.cents]), [
    ['2027-02', 250], ['2027-01', 0], ['2026-12', 450], ['2026-11', 0], ['2026-10', 400]]);
  assert.equal(h.gifts[0].created_at, end);
  const version = scheduledVariant(start * 1000);
  const event = s.db.prepare('INSERT INTO rotation_events VALUES (?, ?, ?, ?)');
  event.run(start / 3600 - 1, version, 'view', 200);
  event.run(start / 3600, version, 'view', 100);
  event.run(start / 3600, version, 'click', 5);
  event.run(end / 3600, version, 'view', 300);
  const a = await appealResults(s.env, h.gifts, end + 10);
  assert.deepEqual(a.arms.find(r => r.variant === version), { variant: version, views: 100, clicks: 5, count: 1, cents: 350 });
  assert.equal(a.arms.find(r => r.variant !== version).count, 0);
  stubFetch(t, () => ({}));
  t.mock.method(Date, 'now', () => end * 1000);
  const page = await adminGet(s);
  assert.match(page.text, /Donation appeal.*5\.00%.*\$3\.50.*10\.000/s);
  assert.match(page.text, /\$11\.00.*4 gifts.*December 2026.*\$4\.50.*Donation history.*Refunded/s);
  assert.ok(!page.text.includes('private-gift-'));
});

test('the buying page lists exactly the packs that are sold', () => {
  const html = read('premium-voices.html');
  const shown = [...html.matchAll(/data-pack="([^"]+)" data-cents="(\d+)" data-chars="(\d+)"/g)];
  assert.deepEqual(Object.fromEntries(shown.map(m => [m[1], { cents: +m[2], chars: +m[3] }])), PACKS);
  for (const { cents, chars } of Object.values(PACKS)) {
    assert.ok(html.includes('$' + (cents / 100).toFixed(2)) && html.includes(chars.toLocaleString('en-US')));
  }
});
