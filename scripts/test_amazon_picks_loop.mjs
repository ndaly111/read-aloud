// Tests for the Amazon picks Worker's review-loop parts, run against an in-memory database
// (Node's built-in SQLite standing in for D1). No network, no Cloudflare account needed.
// Usage (from the repo root):  node scripts/test_amazon_picks_loop.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import worker from '../worker/amazon-picks/src/index.js';
import { CATALOG, scheduledPicks, eventsLive, buildCatalog, PER_HOUR } from '../worker/amazon-picks/src/catalog.js';

// ---- a D1 look-alike over node:sqlite ----
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../worker/amazon-picks/schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    _go: () => (/^\s*select/i.test(sql) ? { results: db.prepare(sql).all(...args) } : (db.prepare(sql).run(...args), { results: [] }))
  });
  return { prepare: sql => stmt(sql), batch: async list => list.map(s => s._go()), raw: db };
}
const env = { DB: fakeD1(), PICKS_ENABLED: 'true', PARTNER_TAG: 'read-aloud-20', TRACKING_TAGS: '', SHOW_COUNTRIES: '',
  DASH_KEY: 'dash-key', LOOP_KEY: 'loop-key' };
const ctx = { waitUntil: p => p };
const call = async (path, init = {}) => worker.fetch(new Request('https://w.test' + path, init), env, ctx);
const apply = async (ops, dry) => {
  const res = await call('/loop/apply' + (dry ? '?dry=1' : ''), { method: 'POST',
    headers: { 'x-loop-key': 'loop-key', 'content-type': 'application/json' }, body: JSON.stringify({ ops, note: 'test' }) });
  return { status: res.status, ...(await res.json()) };
};
// The Worker caches the merged catalog for a minute; an apply clears it, so make a harmless
// apply the way a test "forgets" the cache when it has written to the database directly.
const forget = () => apply([{ op: 'setting', key: 'auto_rotate', value: 'off' }]);
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('ok   ' + name); };

// ---- the schedule ----
const T = Date.parse('2026-11-20T15:00:00Z'); // Audible pinned, Black Friday + gift guide live
const active = CATALOG.filter(p => ['audible', 'sleep-headband', 'neck-light', 'book-stand', 'magnifier'].includes(p.id));
await test('with no product slot, the schedule is what it was before the loop', () => {
  for (let h = 0; h < 48; h++) {
    const ids = scheduledPicks(T + h * 3600000, active).map(p => p.id);
    assert.deepEqual(ids, ['audible', 'black-friday', 'gift-guide']);
  }
});
await test('one product slot: Audible every hour, the dated cards take turns, a product always shows', () => {
  const seen = {};
  for (let h = 0; h < 48; h++) {
    const ids = scheduledPicks(T + h * 3600000, active, { productSlots: 1 }).map(p => p.id);
    assert.equal(ids.length, PER_HOUR);
    assert.equal(ids[0], 'audible');
    assert.ok(['black-friday', 'gift-guide'].includes(ids[1]), ids.join());
    assert.ok(['sleep-headband', 'neck-light', 'book-stand', 'magnifier'].includes(ids[2]), ids.join());
    for (const id of ids) seen[id] = (seen[id] || 0) + 1;
  }
  assert.equal(seen['black-friday'], 24);
  assert.equal(seen['gift-guide'], 24);
  // about a quarter each (the daily shift at midnight UTC moves one hour between picks)
  for (const id of ['sleep-headband', 'neck-light', 'book-stand', 'magnifier']) assert.ok(seen[id] >= 10 && seen[id] <= 14, id + ' ' + seen[id]);
});
await test('two product slots leave only Audible featured', () => {
  const ids = scheduledPicks(T, active, { productSlots: 2 }).map(p => p.id);
  assert.equal(ids[0], 'audible');
  assert.ok(!ids.includes('black-friday') && !ids.includes('gift-guide'), ids.join());
});
await test('outside every event window a product slot changes nothing', () => {
  const quiet = Date.parse('2027-02-01T12:00:00Z'); // Audible no longer pinned, no events
  assert.equal(eventsLive(quiet).length, 0);
  assert.deepEqual(scheduledPicks(quiet, active, { productSlots: 1 }), scheduledPicks(quiet, active));
});
await test('overrides merge over the catalog and add new picks', () => {
  const c = buildCatalog({
    'neck-light': { title: 'New title', dropPhotos: [1] },
    'audible': { addVariants: [{ id: 'N', title: 't', hook: 'h', button: 'See it on Amazon' }] },
    'page-holder': { added: true, kind: 'asin', asin: 'B000000001', title: 'Hold the page', hook: 'Thumb page holder.', photos: 1 }
  });
  assert.equal(c.byId.get('neck-light').title, 'New title');
  assert.equal(c.byId.get('neck-light').asin, 'B07WNRN9WQ');
  assert.ok(c.byId.get('audible').test.variants.some(v => v.id === 'N'));
  assert.ok(c.poolById.has('page-holder') && !c.poolById.has('black-friday'));
  assert.equal(buildCatalog().catalog.length, CATALOG.length);
});

// ---- the Worker ----
await test('/picks works on a fresh database and seeds the pool', async () => {
  const res = await call('/picks');
  const body = await res.json();
  assert.equal(body.ready, true);
  assert.equal(body.items.length, 3);
  assert.ok(body.items.every(i => i.url && i.title));
  const n = env.DB.raw.prepare("SELECT COUNT(*) AS n FROM pick_pool WHERE status = 'active'").get().n;
  assert.equal(n, 12);
});
await test('/picks still works when the loop tables are missing', async () => {
  const bare = fakeD1();
  bare.raw.exec('DROP TABLE pick_overrides; DROP TABLE pick_settings;');
  const res = await worker.fetch(new Request('https://w.test/picks'), { ...env, DB: bare }, ctx);
  assert.equal((await res.json()).ready, true);
  await forget(); // do not leave the bare state cached for the next test
});
await test('loop routes are hidden without the key; the dashboard key reads but cannot write', async () => {
  assert.equal((await call('/loop/pack')).status, 404);
  assert.equal((await call('/loop/pack?k=wrong')).status, 404);
  assert.equal((await call('/loop/pack?k=dash-key')).status, 200);
  assert.equal((await call('/loop/apply?k=dash-key', { method: 'POST', body: '{}' })).status, 404);
});
await test('apply refuses prices, ratings, bad listings, benching Audible and unknown settings', async () => {
  const bad = [
    [{ op: 'override', id: 'neck-light', set: { title: 'Only $9 today' } }],
    [{ op: 'override', id: 'neck-light', set: { hook: 'Rated five stars by readers' } }],
    [{ op: 'override', id: 'neck-light', set: { hook: 'Save 40% on a neck light' } }],
    [{ op: 'override', id: 'neck-light', set: { asin: 'short' } }],
    [{ op: 'override', id: 'neck-light', set: { url: 'https://example.com' } }],
    [{ op: 'bench', id: 'audible' }],
    [{ op: 'activate', id: 'black-friday' }],
    [{ op: 'activate', id: 'nope' }],
    [{ op: 'add_pick', id: 'neck-light', pick: { kind: 'asin', asin: 'B000000001', title: 'A title', hook: 'A hook here.' } }],
    [{ op: 'add_pick', id: 'new-thing', pick: { kind: 'search', query: 'x', title: 'A title', hook: 'A hook here.' } }],
    [{ op: 'add_variant', id: 'audible', variant: { id: 'N', title: 'A book, read to you', hook: 'Ends Dec 28.', button: 'Get the deal' } }],
    [{ op: 'add_variant', id: 'audible', variant: { id: 'A', title: 'A book, read to you', hook: 'Ends Dec 28.', button: 'See it on Amazon' } }],
    [{ op: 'retire_variant', id: 'audible', variant: 'ZZ' }],
    [{ op: 'setting', key: 'product_slots', value: 3 }],
    [{ op: 'setting', key: 'PARTNER_TAG', value: 'x' }],
    [{ op: 'explode' }]
  ];
  for (const ops of bad) {
    const out = await apply(ops);
    assert.equal(out.ok, false, JSON.stringify(ops));
    assert.equal(out.status, 400);
  }
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM pick_overrides').get().n, 0);
});
await test('one bad change stops the whole batch', async () => {
  const out = await apply([{ op: 'bench', id: 'neck-light' }, { op: 'bench', id: 'audible' }]);
  assert.equal(out.ok, false);
  assert.equal(env.DB.raw.prepare("SELECT status FROM pick_pool WHERE id = 'neck-light'").get().status, 'active');
});
await test('a dry run checks without writing', async () => {
  const out = await apply([{ op: 'bench', id: 'neck-light' }], true);
  assert.deepEqual([out.ok, out.dry], [true, true]);
  assert.equal(env.DB.raw.prepare("SELECT status FROM pick_pool WHERE id = 'neck-light'").get().status, 'active');
});
await test('apply changes the pool, words, versions, settings, and adds a pick; /picks follows', async () => {
  const keepActive = ['audible', 'sleep-headband', 'neck-light'];
  const activeNow = env.DB.raw.prepare("SELECT id FROM pick_pool WHERE status = 'active'").all().map(r => r.id);
  const out = await apply([
    ...activeNow.filter(id => !keepActive.includes(id)).map(id => ({ op: 'bench', id })),
    { op: 'activate', id: 'sleep-headband' },
    { op: 'add_pick', id: 'page-holder', pick: { kind: 'asin', asin: 'B000000001', title: 'Hold the page with one thumb', hook: 'Wooden thumb page holder.' } },
    { op: 'activate', id: 'page-holder' },
    { op: 'override', id: 'neck-light', set: { title: 'Read in bed, lights off', dropPhotos: [2, 3] } },
    { op: 'add_variant', id: 'audible', variant: { id: 'N', title: 'A book, read to you tonight', hook: 'Audible deal ends Dec 28.', button: 'Start listening on Amazon' } },
    { op: 'retire_variant', id: 'audible', variant: 'I' },
    { op: 'setting', key: 'product_slots', value: 1 },
    { op: 'setting', key: 'auto_rotate', value: 'off' },
    { op: 'setting', key: 'loop_last', value: JSON.stringify({ when: 'Nov 22', tier: 'Deep', summary: 's', changes: ['c'], for_nick: 'n' }) }
  ]);
  assert.equal(out.ok, true, JSON.stringify(out));
  const act = env.DB.raw.prepare("SELECT id FROM pick_pool WHERE status = 'active' ORDER BY id").all().map(r => r.id);
  assert.deepEqual(act, ['audible', 'neck-light', 'page-holder', 'sleep-headband']);
  const log = env.DB.raw.prepare("SELECT detail FROM pick_rotations WHERE status = 'loop_apply'").all();
  assert.ok(log.some(r => r.detail.includes('page-holder')));
  assert.ok(log.every(r => !r.detail.includes('loop_last')));
  // the strip now carries a product every hour, and can show the new pick with its own link
  const seen = new Set();
  const real = Date.now;
  try {
    for (let h = 0; h < 6; h++) {
      Date.now = () => T + h * 3600000;
      await forget();
      const body = await (await call('/picks')).json();
      assert.equal(body.items[0].id, 'audible');
      const product = body.items[2];
      seen.add(product.id);
      if (product.id === 'page-holder') {
        assert.equal(product.url, 'https://www.amazon.com/dp/B000000001?tag=read-aloud-20');
        assert.equal(product.image, 'https://read-aloud.com/picks/page-holder-1.jpg');
      }
      if (product.id === 'neck-light') assert.equal(product.title, 'Read in bed, lights off');
    }
  } finally { Date.now = real; }
  assert.deepEqual([...seen].sort(), ['neck-light', 'page-holder', 'sleep-headband']);
});
await test('a click on a loop-added pick is counted', async () => {
  const real = Date.now;
  try {
    for (let h = 0; h < 3; h++) {
      Date.now = () => T + h * 3600000;
      await call('/event', { method: 'POST', headers: { Origin: 'https://read-aloud.com', 'content-type': 'application/json' },
        body: JSON.stringify({ pick: 'page-holder', event: 'click', photo: 1 }) });
    }
  } finally { Date.now = real; }
  const n = env.DB.raw.prepare("SELECT SUM(count) AS n FROM pick_events WHERE pick = 'page-holder' AND event = 'click'").get().n;
  // counted in the hour it was on the page and the hour after (a page opened before the hour
  // turned), never in an hour when it had not been shown
  assert.ok(n === 1 || n === 2, 'counted ' + n);
});
await test('the pack lists the merged catalog, pool status, counts and the change log', async () => {
  const pack = await (await call('/loop/pack?k=loop-key&days=3000')).json();
  const by = Object.fromEntries(pack.catalog.map(p => [p.id, p]));
  assert.equal(by['page-holder'].status, 'active');
  assert.equal(by['page-holder'].added_by_loop, true);
  assert.equal(by['neck-light'].title, 'Read in bed, lights off');
  assert.deepEqual(by['neck-light'].photos, [1]);
  assert.equal(by['audible'].test.variants.find(v => v.id === 'I').retired, true);
  assert.ok(by['audible'].test.variants.some(v => v.id === 'N'));
  assert.equal(pack.settings.product_slots, '1');
  assert.equal(pack.settings.loop_last, undefined);
  assert.ok(pack.daily.some(r => r.pick === 'page-holder' && r.event === 'click'));
  assert.ok(pack.rotations.some(r => r.status === 'loop_apply'));
});
await test('the dashboard shows the loop\'s last run; the weekly rotation stands down', async () => {
  const html = await (await call('/dash?k=dash-key')).text();
  assert.ok(html.includes('Review loop') && html.includes('For Nick'), 'loop section missing');
  await worker.scheduled({ cron: '7 6 * * 1' }, env, { waitUntil: p => p });
  await new Promise(r => setTimeout(r, 50));
  const last = env.DB.raw.prepare('SELECT status, detail FROM pick_rotations ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(last.status, 'skipped');
  assert.ok(last.detail.includes('review loop'));
});
console.log('\n' + passed + ' tests passed');
