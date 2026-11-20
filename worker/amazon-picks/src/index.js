// Cloudflare Worker for the homepage "Worth a look" Amazon picks strip.
//   GET  /picks   - the picks scheduled for this UTC hour, with API-fetched title/image/price
//                   when Amazon has let us have them.
//   POST /event   - aggregate view/click counters per hour and pick. No identifiers.
//   GET  /status  - operator view: last catalog refresh, active/bench pool, last rotation.
//   cron 6-hourly - refreshes product facts from the Amazon Creators API.
//   cron weekly   - rotatePool(): benches active picks nobody clicks, promotes bench picks
//                   (off while the review loop manages the pool: setting auto_rotate = off).
//   GET  /loop/pack  - everything the weekly review loop reads (private key).
//   POST /loop/apply - the loop's changes: pool, words, photos, new picks, settings (private key).
// Stores product facts and counts only. Nothing about visitors is ever recorded.
import { POOL, ACTIVE_SIZE, hourIndex, scheduledPicks, pickUrl, tagFor, trackingTag, wordingFor, variantFor, photoFor, livePhotos, buttonArm, headingFor, isEvent, buildCatalog, BUTTON_TEST } from './catalog.js';
import { renderDash } from './dash.js';

const ORIGINS = new Set(['https://read-aloud.com', 'https://www.read-aloud.com']);
const TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const GET_ITEMS_URL = 'https://creatorsapi.amazon/catalog/v1/getItems';
const MARKETPLACE = 'www.amazon.com';
// Amazon allows a displayed price only when it was fetched within the last 24 hours.
const PRICE_MAX_AGE_S = 24 * 3600;
const DISCLOSURE = 'As an Amazon Associate I earn from qualifying purchases.';
// Our own licensed stock photo per pick (Pexels license, self-hosted in the site's /picks/ folder),
// shown until Amazon's product photo is available through the API. Never an Amazon image.
const SITE_PHOTO = 'https://read-aloud.com/picks/';
const ROTATE_CRON = '7 6 * * 1';

// Weekly pool rotation - the readable rules:
//   - A pick is judged on the last 7 days only, and only if it was seen at least MIN_VIEWS
//     times in that week (otherwise it is not judged and stays).
//   - The ROTATE_N judged picks with the lowest click-through rate are benched, but only if
//     their rate is under RETIRE_BELOW x the median of the judged picks - when everything
//     performs alike, nothing is swapped.
//   - Benched picks go to the back of the bench and can return later. keep:true picks are
//     never benched. The bench picks that have waited longest are promoted.
const ROTATE_N = 3;
const MIN_VIEWS = 200;
const RETIRE_BELOW = 0.6;

const json = (body, status, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
});
function publicHeaders(request) {
  const origin = request.headers.get('Origin');
  return ORIGINS.has(origin) ? { 'access-control-allow-origin': origin, 'vary': 'Origin' } : {};
}
// Audience tally (11/18): how many strip loads, card views and clicks came from each country
// and kind of device, per UTC day. Counts only: the country is Cloudflare's two-letter code for
// the request and the device is one of five words; nothing else about the request is kept.
// (An iPad that asks for desktop pages calls itself a Mac and is counted as a computer.)
function deviceClass(ua) {
  ua = String(ua || '');
  if (/bot|crawl|spider|headless|python|curl|wget|lighthouse/i.test(ua)) return 'bot';
  if (/iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))) return 'tablet';
  if (/iPhone|Mobile/.test(ua)) return 'phone';
  if (/CrOS/.test(ua)) return 'chromebook';
  if (/Windows|Macintosh|Linux/.test(ua)) return 'computer';
  return 'other';
}
function tallyAudience(request, env, ctx, event) {
  if (!env.DB) return;
  const device = deviceClass(request.headers.get('user-agent'));
  if (device === 'bot') return;
  const c = request.cf && request.cf.country;
  const country = typeof c === 'string' && /^[A-Z]{2}$/.test(c) ? c : 'ZZ';
  // Never delays or breaks the response: runs after it, and a failed count is dropped.
  const done = env.DB.prepare(
    'INSERT INTO pick_audience (day, country, device, event, count) VALUES (?, ?, ?, ?, 1) ' +
    'ON CONFLICT(day, country, device, event) DO UPDATE SET count = pick_audience.count + 1'
  ).bind(Math.floor(Date.now() / 86400000), country, device, event).run().catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(done);
}
// Where the strip is shown. Every card leads to Amazon's US store, whose offers (the Audible
// deal above all) only work for people in the United States, so since 11/18 the strip is
// shown there only: SHOW_COUNTRIES in wrangler.toml lists the country codes (blank = everyone).
// A request whose country Cloudflare cannot tell is shown the strip.
function shownHere(request, env) {
  const list = String(env.SHOW_COUNTRIES || '').split(/[\s,]+/).filter(Boolean);
  if (!list.length) return true;
  const c = request.cf && request.cf.country;
  return !c || list.includes(c);
}
// The catalog as it stands right now: the list in catalog.js with the review loop's rows from
// pick_overrides merged in, plus the loop's settings. Read from D1 at most once a minute per
// Worker instance. If the two tables do not exist yet, this is simply the plain catalog.
//   st.catalog / st.pool (no dated event cards) / st.byId / st.poolById / st.settings / st.overrides
//   st.productSlots - slots per hour kept for product cards (setting product_slots, 0-2).
const STATE_TTL_MS = 60000;
let stateCache = null;
async function loadState(env, fresh) {
  if (!fresh && stateCache && Date.now() - stateCache.at < STATE_TTL_MS) return stateCache;
  const overrides = {}, settings = {};
  if (env.DB) {
    try {
      const [o, s] = await env.DB.batch([
        env.DB.prepare('SELECT id, json FROM pick_overrides'),
        env.DB.prepare('SELECT key, value FROM pick_settings')]);
      for (const r of o.results || []) { try { overrides[r.id] = JSON.parse(r.json); } catch (_) {} }
      for (const r of s.results || []) settings[r.key] = r.value;
    } catch (_) {}
  }
  stateCache = { at: Date.now(), overrides, settings, ...buildCatalog(overrides),
    productSlots: Math.min(2, Math.max(0, Math.floor(Number(settings.product_slots)) || 0)) };
  return stateCache;
}
const sched = (ms, active, st) => scheduledPicks(ms, active, { catalog: st.catalog, productSlots: st.productSlots });

// The active picks, in a stable order. Catalog entries the pool table has never seen are
// added to it: on the very first run the first ACTIVE_SIZE become active; after that every
// new pick joins the bench and waits to be promoted.
async function activePicks(env, st) {
  if (!env.DB) return POOL.slice(0, ACTIVE_SIZE);
  st = st || await loadState(env);
  const read = async () => (await env.DB.prepare('SELECT id, status, since FROM pick_pool').all()).results || [];
  let rows = await read();
  const known = new Set(rows.map(r => r.id));
  const missing = st.pool.filter(p => !known.has(p.id));
  if (missing.length) {
    const seeding = rows.length === 0;
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch(missing.map((p, i) => env.DB.prepare(
      'INSERT OR IGNORE INTO pick_pool (id, status, since) VALUES (?, ?, ?)'
    ).bind(p.id, seeding && i < ACTIVE_SIZE ? 'active' : 'bench', now + i)));
    rows = await read();
  }
  const active = rows.filter(r => r.status === 'active' && st.poolById.has(r.id))
    .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1)).map(r => st.poolById.get(r.id));
  return active.length ? active : st.pool.slice(0, ACTIVE_SIZE);
}

async function currentPicks(env, request, ctx) {
  // private: the answer depends on the visitor's country, so only their own browser keeps it.
  const headers = { ...publicHeaders(request), 'cache-control': 'private, max-age=300' };
  if (env.PICKS_ENABLED !== 'true' || !env.PARTNER_TAG) return json({ ready: false }, 200, headers);
  tallyAudience(request, env, ctx, 'load');
  // ready:false leaves the page's strip hidden, exactly as when the strip is switched off.
  if (!shownHere(request, env)) return json({ ready: false }, 200, headers);
  const now = Date.now();
  const st = await loadState(env);
  const picks = sched(now, await activePicks(env, st), st);
  const facts = new Map();
  if (env.DB) {
    const asins = picks.filter(p => p.kind === 'asin').map(p => p.asin);
    if (asins.length) {
      const rows = await env.DB.prepare(
        'SELECT asin, title, image, price, url, updated_at FROM pick_items WHERE asin IN (' +
        asins.map(() => '?').join(',') + ')').bind(...asins).all();
      for (const row of rows.results || []) facts.set(row.asin, row);
    }
  }
  const nowS = Math.floor(now / 1000);
  const hour = hourIndex(now);
  const retired = await retiredVariants(env);
  const items = picks.map((pick, i) => {
    const fact = pick.kind === 'asin' ? facts.get(pick.asin) : null;
    const fresh = fact && nowS - fact.updated_at <= PRICE_MAX_AGE_S;
    // Which of the pick's stock photos this hour shows (1-based); photos take turns hour by hour.
    const testing = variantFor(pick, now, retired) && pick.test.testPhoto;
    const photo = fact && fact.image ? 0 : testing || photoFor(pick, hour, i);
    return {
      id: pick.id,
      ...wordingFor(pick, now, retired),
      // true = a link to our own page (same tab, not marked sponsored).
      ...(pick.kind === 'page' ? { internal: true } : {}),
      // Our own link, carrying the pick's tracking ID when Nick has created it.
      url: pickUrl(pick, tagFor(pick, env)),
      image: (fact && fact.image) || SITE_PHOTO + pick.id + '-' + photo + '.jpg',
      photo,
      // 'product' = Amazon's own product shot (shown whole on white); 'stock' = our scene photo.
      image_kind: fact && fact.image ? 'product' : 'stock',
      // Stale prices are withheld rather than shown wrong.
      price: fresh && fact.price ? fact.price : null,
      price_as_of: fresh && fact.price ? new Date(fact.updated_at * 1000).toISOString() : null
    };
  });
  return json({
    ready: true, hour: hourIndex(now), disclosure: DISCLOSURE, items, as_of: new Date(now).toISOString(),
    // Dated heading (gift framing 11/19-12/20); null = keep the page's own "Worth a look."
    heading: (h => (h ? { lead: h.lead, em: h.em } : null))(headingFor(now))
  }, 200, headers);
}

const EVENT_NAMES = new Set(['view', 'click']);
async function recordEvent(request, env, ctx) {
  const headers = publicHeaders(request);
  if (!headers['access-control-allow-origin']) return new Response('Forbidden', { status: 403 });
  if (!env.DB) return new Response('Not configured', { status: 503 });
  if (Number(request.headers.get('content-length')) > 256) return new Response('Too large', { status: 413 });
  let body;
  try { body = await request.json(); }
  catch (_) { return new Response('Invalid JSON', { status: 400 }); }
  const photo = body && Number.isInteger(body.photo) && body.photo >= 0 && body.photo <= 20 ? body.photo : 0;
  if (!body || typeof body !== 'object' || typeof body.pick !== 'string' || !EVENT_NAMES.has(body.event)) {
    return new Response('Invalid event', { status: 400, headers });
  }
  const now = Date.now();
  const st = await loadState(env);
  const byId = st.byId;
  // Gift guide page (11/13): its own counters, kept out of the per-pick tables so the strip's
  // click rates, weekly rotation and wording tests are untouched. Rows in pick_surface_events:
  //   'gifts'        view = guide opened, click = any Amazon link on it
  //   'gifts:<id>'   click = that product's link (id must be in the catalog, or 'other')
  //   'gifts-link'   click = the homepage line that points to the guide
  if (body.surface === 'gifts' || body.surface === 'gifts-link') {
    if (body.surface === 'gifts') tallyAudience(request, env, ctx, 'gifts_' + body.event);
    const rows = [body.surface];
    if (body.surface === 'gifts' && body.event === 'click') rows.push('gifts:' + (byId.has(body.pick) ? body.pick : 'other'));
    for (const s of rows) {
      await env.DB.prepare(
        'INSERT INTO pick_surface_events (hour, surface, event, count) VALUES (?, ?, ?, 1) ' +
        'ON CONFLICT(hour, surface, event) DO UPDATE SET count = pick_surface_events.count + 1'
      ).bind(hourIndex(now), s, body.event).run();
    }
    return new Response(null, { status: 204, headers });
  }
  // Only a pick on screen this hour or last hour (a page opened before the hour turned) counts.
  const active = await activePicks(env, st);
  const allowed = new Set([...sched(now, active, st), ...sched(now - 3600000, active, st)].map(p => p.id));
  if (!allowed.has(body.pick)) return new Response(null, { status: 204, headers });
  // Cards that lead to Amazon count as view/click; the card for our own gift guide separately.
  tallyAudience(request, env, ctx, ((byId.get(body.pick) || {}).kind === 'page' ? 'page_' : '') + body.event);
  await env.DB.prepare(
    'INSERT INTO pick_events (hour, pick, event, count) VALUES (?, ?, ?, 1) ' +
    'ON CONFLICT(hour, pick, event) DO UPDATE SET count = pick_events.count + 1'
  ).bind(hourIndex(now), body.pick, body.event).run();
  // Wording test: count again by version, only for the version live now or last hour.
  const pick = byId.get(body.pick);
  const retired = pick && pick.test ? await retiredVariants(env) : new Set();
  // Product-card button test arms ('btn:...') are counted in the same table, per pick.
  if (pick && typeof body.variant === 'string' &&
      [variantFor(pick, now, retired), variantFor(pick, now - 3600000, retired),
       buttonArm(pick, now), buttonArm(pick, now - 3600000)].some(v => v && v.id === body.variant)) {
    await env.DB.prepare(
      'INSERT INTO pick_variant_events (hour, pick, variant, event, count) VALUES (?, ?, ?, ?, 1) ' +
      'ON CONFLICT(hour, pick, variant, event) DO UPDATE SET count = pick_variant_events.count + 1'
    ).bind(hourIndex(now), body.pick, body.variant, body.event).run();
  }
  // Page type (homepage vs guide pages), counted separately to see where the strip gets seen.
  const surface = body.surface === 'guide' ? 'guide' : 'home';
  await env.DB.prepare(
    'INSERT INTO pick_surface_events (hour, surface, event, count) VALUES (?, ?, ?, 1) ' +
    'ON CONFLICT(hour, surface, event) DO UPDATE SET count = pick_surface_events.count + 1'
  ).bind(hourIndex(now), surface, body.event).run();
  if (photo > 0) {
    // Same count again, keyed by which stock photo was on the card, so photos can be compared.
    await env.DB.prepare(
      'INSERT INTO pick_photo_events (hour, pick, photo, event, count) VALUES (?, ?, ?, ?, 1) ' +
      'ON CONFLICT(hour, pick, photo, event) DO UPDATE SET count = pick_photo_events.count + 1'
    ).bind(hourIndex(now), body.pick, photo, body.event).run();
  }
  return new Response(null, { status: 204, headers });
}

// ---- wording-test pruning -----------------------------------------------------------------
// Readable rules (Nick 11/07: phase out the versions that do worse, keep the ones that do better):
//   - A version is judged only once it has VARIANT_MIN_VIEWS views.
//   - It is retired when its click rate is under VARIANT_RETIRE_BELOW x the leader's rate,
//     and the leader itself has at least VARIANT_LEADER_CLICKS clicks.
//   - At most one retirement per pick per day; the last VARIANT_FLOOR versions always stay.
// 400 since 11/11 (was 1,000): the $20 Audible bounty ends 12/15 and at ~85 views a day per
// version the old bar would never bite in time.
const VARIANT_MIN_VIEWS = 400;
const VARIANT_RETIRE_BELOW = 0.5;
const VARIANT_LEADER_CLICKS = 8;
const VARIANT_FLOOR = 2;

async function retiredVariants(env) {
  if (!env.DB) return new Set();
  try {
    const rows = (await env.DB.prepare('SELECT pick, variant FROM pick_variant_status').all()).results || [];
    return new Set(rows.map(r => r.pick + ':' + r.variant));
  } catch (_) { return new Set(); }
}

async function pruneVariants(env) {
  if (!env.DB) return;
  const now = Date.now(), nowS = Math.floor(now / 1000);
  const retired = await retiredVariants(env);
  const st = await loadState(env, true);
  for (const p of st.catalog.filter(x => x.test && now < Date.parse(x.test.until))) {
    const live = p.test.variants.filter(v => !retired.has(p.id + ':' + v.id));
    if (live.length <= VARIANT_FLOOR) continue;
    const recent = await env.DB.prepare(
      "SELECT 1 FROM pick_rotations WHERE status = 'variant_retired' AND detail LIKE ? AND ran_at > ? LIMIT 1"
    ).bind('%"pick":"' + p.id + '"%', nowS - 86400).first();
    if (recent) continue;
    const rows = (await env.DB.prepare(
      'SELECT variant, event, SUM(count) AS n FROM pick_variant_events WHERE pick = ? GROUP BY variant, event'
    ).bind(p.id).all()).results || [];
    const st = {};
    for (const r of rows) {
      st[r.variant] ||= { views: 0, clicks: 0 };
      st[r.variant][r.event === 'click' ? 'clicks' : 'views'] += Number(r.n);
    }
    const judged = live.map(v => ({ id: v.id, ...(st[v.id] || { views: 0, clicks: 0 }) }))
      .filter(s => s.views >= VARIANT_MIN_VIEWS).map(s => ({ ...s, rate: s.clicks / s.views }))
      .sort((a, b) => b.rate - a.rate);
    const leader = judged[0];
    if (!leader || leader.clicks < VARIANT_LEADER_CLICKS) continue;
    const worst = judged[judged.length - 1];
    if (worst.id === leader.id || worst.rate >= leader.rate * VARIANT_RETIRE_BELOW) continue;
    await env.DB.prepare('INSERT OR IGNORE INTO pick_variant_status (pick, variant, retired_at) VALUES (?, ?, ?)')
      .bind(p.id, worst.id, nowS).run();
    await env.DB.prepare('INSERT INTO pick_rotations (ran_at, status, detail) VALUES (?, ?, ?)').bind(nowS, 'variant_retired',
      JSON.stringify({ pick: p.id, retired: worst, leader, remaining: live.length - 1 })).run();
  }
}

// ---- weekly pool rotation ---------------------------------------------------------------
async function weekStats(env, sinceHour) {
  const rows = (await env.DB.prepare(
    'SELECT pick, event, SUM(count) AS n FROM pick_events WHERE hour >= ? GROUP BY pick, event'
  ).bind(sinceHour).all()).results || [];
  const stats = {};
  for (const r of rows) {
    stats[r.pick] ||= { views: 0, clicks: 0 };
    stats[r.pick][r.event === 'click' ? 'clicks' : 'views'] += Number(r.n);
  }
  return stats;
}

async function rotatePool(env) {
  if (!env.DB) return;
  const nowS = Math.floor(Date.now() / 1000);
  const log = (status, detail) => env.DB.prepare(
    'INSERT INTO pick_rotations (ran_at, status, detail) VALUES (?, ?, ?)'
  ).bind(nowS, status, detail || null).run();
  const st = await loadState(env, true);
  const poolById = st.poolById;
  // The review loop decides the pool itself; this mechanical rule stays off while it does.
  if (st.settings.auto_rotate === 'off') { await log('skipped', 'the review loop manages the pool (auto_rotate off)'); return; }
  const active = await activePicks(env, st);
  const stats = await weekStats(env, hourIndex(Date.now()) - 7 * 24);
  const judged = active.filter(p => !p.keep)
    .map(p => ({ id: p.id, ...(stats[p.id] || { views: 0, clicks: 0 }) }))
    .filter(s => s.views >= MIN_VIEWS)
    .map(s => ({ ...s, ctr: s.clicks / s.views }))
    .sort((a, b) => a.ctr - b.ctr);
  if (!judged.length) { await log('skipped', 'no active pick reached ' + MIN_VIEWS + ' views this week'); return; }
  const median = judged[Math.floor(judged.length / 2)].ctr;
  const retire = judged.filter(s => s.ctr < median * RETIRE_BELOW).slice(0, ROTATE_N);
  const bench = ((await env.DB.prepare(
    "SELECT id FROM pick_pool WHERE status = 'bench' ORDER BY since ASC, id ASC"
  ).all()).results || []).map(r => r.id).filter(id => poolById.has(id));
  const swaps = Math.min(retire.length, bench.length);
  if (!swaps) {
    await log('no_change', JSON.stringify({ judged: judged.length, median_ctr: median, below_bar: retire.length, bench: bench.length }));
    return;
  }
  const stmts = [];
  for (let i = 0; i < swaps; i++) {
    stmts.push(env.DB.prepare("UPDATE pick_pool SET status = 'bench', since = ? WHERE id = ?").bind(nowS + i, retire[i].id));
    stmts.push(env.DB.prepare("UPDATE pick_pool SET status = 'active', since = ? WHERE id = ?").bind(nowS + i, bench[i]));
  }
  await env.DB.batch(stmts);
  await log('rotated', JSON.stringify({
    median_ctr: median,
    retired: retire.slice(0, swaps).map(s => ({ id: s.id, views: s.views, clicks: s.clicks })),
    promoted: bench.slice(0, swaps)
  }));
}

// ---- Amazon Creators API refresh --------------------------------------------------------
async function accessToken(env) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials', scope: 'creatorsapi::default',
      client_id: env.CREATORS_ID, client_secret: env.CREATORS_SECRET
    })
  });
  if (!res.ok) throw new Error('token ' + res.status);
  const data = await res.json();
  if (!data.access_token) throw new Error('token missing');
  return data.access_token;
}

// The API returns lowerCamelCase keys; older samples show PascalCase. Accept either.
const get = (obj, ...keys) => {
  let cur = obj;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[key] ?? cur[key.charAt(0).toUpperCase() + key.slice(1)];
  }
  return cur;
};

function parseItem(item) {
  const listings = get(item, 'offersV2', 'listings');
  const listing = Array.isArray(listings) ? listings[0] : null;
  const price = get(listing, 'price', 'money', 'displayAmount') || get(listing, 'price', 'displayAmount') || null;
  return {
    asin: get(item, 'asin'),
    title: get(item, 'itemInfo', 'title', 'displayValue') || null,
    image: get(item, 'images', 'primary', 'medium', 'url') || get(item, 'images', 'primary', 'large', 'url') || null,
    price: typeof price === 'string' ? price : null,
    url: get(item, 'detailPageURL') || null
  };
}

async function refreshCatalog(env) {
  const now = Math.floor(Date.now() / 1000);
  const note = (status, detail) => env.DB.prepare(
    'INSERT INTO pick_refresh (id, ran_at, status, detail) VALUES (1, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET ran_at = excluded.ran_at, status = excluded.status, detail = excluded.detail'
  ).bind(now, status, detail || null).run();
  if (!env.DB || !env.CREATORS_ID || !env.CREATORS_SECRET || !env.PARTNER_TAG) {
    if (env.DB) await note('not_configured');
    return;
  }
  const asins = (await activePicks(env)).filter(p => p.kind === 'asin').map(p => p.asin);
  if (!asins.length) { await note('nothing_to_fetch'); return; }
  let token;
  try { token = await accessToken(env); }
  catch (err) { await note('token_failed', String(err.message)); return; }
  let updated = 0;
  for (let i = 0; i < asins.length; i += 10) {
    const batch = asins.slice(i, i + 10);
    const res = await fetch(GET_ITEMS_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-marketplace': MARKETPLACE },
      body: JSON.stringify({
        itemIds: batch, partnerTag: env.PARTNER_TAG, partnerType: 'Associates', marketplace: MARKETPLACE,
        resources: ['images.primary.medium', 'images.primary.large', 'itemInfo.title',
          'offersV2.listings.price', 'offersV2.listings.availability']
      })
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // 403 AssociateNotEligible: the account is under Amazon's sales bar for catalog data.
      // The strip keeps running on our own words; this just records why there are no photos.
      await note(res.status === 403 ? 'not_eligible' : 'http_' + res.status, text);
      return;
    }
    const data = await res.json();
    const items = get(data, 'itemsResult', 'items') || [];
    for (const raw of items) {
      const item = parseItem(raw);
      if (!item.asin) continue;
      await env.DB.prepare(
        'INSERT INTO pick_items (asin, title, image, price, url, updated_at) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(asin) DO UPDATE SET title = excluded.title, image = excluded.image, ' +
        'price = excluded.price, url = excluded.url, updated_at = excluded.updated_at'
      ).bind(item.asin, item.title, item.image, item.price, item.url, now).run();
      updated++;
    }
  }
  await note('ok', 'updated ' + updated + ' of ' + asins.length);
}

async function status(env) {
  if (!env.DB) return json({ refresh: null }, 503);
  const refresh = await env.DB.prepare('SELECT ran_at, status, detail FROM pick_refresh WHERE id = 1').first();
  const st = await loadState(env);
  const poolById = st.poolById;
  const active = await activePicks(env, st);
  const bench = ((await env.DB.prepare("SELECT id FROM pick_pool WHERE status = 'bench' ORDER BY since ASC, id ASC").all()).results || [])
    .map(r => r.id).filter(id => poolById.has(id));
  const stats = await weekStats(env, hourIndex(Date.now()) - 7 * 24);
  const rotation = await env.DB.prepare('SELECT ran_at, status, detail FROM pick_rotations ORDER BY ran_at DESC LIMIT 1').first();
  return json({
    refresh: refresh || null,
    rules: { active_size: ACTIVE_SIZE, rotate_n: ROTATE_N, min_views: MIN_VIEWS, retire_below_median: RETIRE_BELOW, cron: ROTATE_CRON,
      auto_rotate: st.settings.auto_rotate || 'on', product_slots: st.productSlots },
    active: active.map(p => ({ id: p.id, keep: !!p.keep, tag: tagFor(p, env), own_tag: tagFor(p, env) === trackingTag(p), week: stats[p.id] || { views: 0, clicks: 0 } })),
    bench,
    last_rotation: rotation || null
  }, 200, { 'cache-control': 'no-store' });
}

// Dashboard auto-refresh (Nick 11/02): once an hour on the half hour, 5:30 AM to 8:30 PM
// Eastern; nothing overnight. Returns seconds until the next refresh and its label.
function nextDashRefresh(nowMs) {
  const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(nowMs)).reduce((o, p) => (o[p.type] = p.value, o), {});
  const minutesNow = Number(et.hour) % 24 * 60 + Number(et.minute);
  const first = 5 * 60 + 30, last = 20 * 60 + 30;
  let target;
  if (minutesNow < first) target = first;
  else if (minutesNow >= last) target = first + 24 * 60;
  else target = (Math.floor((minutesNow - 30) / 60) + 1) * 60 + 30;
  const seconds = Math.max(60, (target - minutesNow) * 60 - Number(et.second));
  const h = Math.floor(target / 60) % 24, m = target % 60;
  const label = ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM') + ' ET' + (target >= 24 * 60 ? ' tomorrow' : '');
  return { seconds, label };
}
// ---- live dashboard (private link: /dash?k=DASH_KEY) ------------------------------------
// All dashboard times are Eastern; Intl handles the EST/EDT switch.
const etTime = (ms, opts) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', ...opts });
const etStamp = ms => etTime(ms, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';

async function sums(env, sql, ...args) {
  return (await env.DB.prepare(sql).bind(...args).all()).results || [];
}
async function dashData(env) {
  const now = Date.now();
  const retired = await retiredVariants(env);
  const hour = hourIndex(now);
  const st = await loadState(env, true);
  const poolById = st.poolById;
  const active = await activePicks(env, st);
  const picks = sched(now, active, st);
  const agg = rowsIn => {
    const out = {};
    for (const r of rowsIn) {
      out[r.key] ||= { views: 0, clicks: 0 };
      out[r.key][r.event === 'click' ? 'clicks' : 'views'] += Number(r.n);
    }
    return out;
  };
  const week = agg(await sums(env, 'SELECT pick AS key, event, SUM(count) AS n FROM pick_events WHERE hour >= ? GROUP BY pick, event', hour - 168));
  const day = agg(await sums(env, 'SELECT pick AS key, event, SUM(count) AS n FROM pick_events WHERE hour >= ? GROUP BY pick, event', hour - 24));
  const photos = agg(await sums(env, "SELECT pick || ' #' || photo AS key, event, SUM(count) AS n FROM pick_photo_events WHERE hour >= ? GROUP BY pick, photo, event", hour - 168));
  const hourly = agg(await sums(env, 'SELECT hour AS key, event, SUM(count) AS n FROM pick_events WHERE hour >= ? GROUP BY hour, event', hour - 24));
  const total = m => Object.values(m).reduce((a, r) => ({ views: a.views + r.views, clicks: a.clicks + r.clicks }), { views: 0, clicks: 0 });
  const bench = ((await env.DB.prepare("SELECT id FROM pick_pool WHERE status = 'bench' ORDER BY since ASC, id ASC").all()).results || [])
    .map(r => r.id).filter(id => poolById.has(id));
  const refresh = await env.DB.prepare('SELECT ran_at, status, detail FROM pick_refresh WHERE id = 1').first();
  const rotation = await env.DB.prepare('SELECT ran_at, status, detail FROM pick_rotations ORDER BY ran_at DESC LIMIT 1').first();
  const rate = r => (r.views ? r.clicks / r.views : 0);
  return {
    as_of: etStamp(now),
    hour,
    refresh_in: nextDashRefresh(now),
    hour_label: etTime(hour * 3600000, { hour: 'numeric', minute: '2-digit' }) + ' ET',
    tag: env.PARTNER_TAG,
    totals: { today: total(day), week: total(week) },
    now: picks.map((p, i) => {
      const photo = (variantFor(p, now, retired) && p.test.testPhoto) || photoFor(p, hour, i);
      return { id: p.id, ...wordingFor(p, now, retired), url: pickUrl(p, tagFor(p, env)), photo, image: SITE_PHOTO + p.id + '-' + photo + '.jpg' };
    }),
    test: await (async () => {
      const p = st.catalog.find(x => x.test && variantFor(x, now, retired));
      if (!p) return null;
      const got = agg(await sums(env, 'SELECT variant AS key, event, SUM(count) AS n FROM pick_variant_events WHERE pick = ? GROUP BY variant, event', p.id));
      const live = variantFor(p, now, retired).id;
      const tag = v => (v.id === live ? ' (live now)' : retired.has(p.id + ':' + v.id) ? ' (retired)' : '');
      return { pick: p.id, live, rows: p.test.variants.map(v => ({ key: v.id + tag(v) + ' · ' + v.title, ...(got[v.id] || { views: 0, clicks: 0 }) })) };
    })(),
    buttonTest: await (async () => {
      if (now < Date.parse(BUTTON_TEST.from)) return { starts: etStamp(Date.parse(BUTTON_TEST.from)), rows: [] };
      const got = agg(await sums(env, "SELECT variant AS key, event, SUM(count) AS n FROM pick_variant_events WHERE variant LIKE 'btn:%' GROUP BY variant, event"));
      return { starts: null, rows: BUTTON_TEST.arms.map(a => ({ key: a.button, ...(got[a.id] || { views: 0, clicks: 0 }) })) };
    })(),
    active: active.map(p => ({ id: p.id, keep: !!p.keep, ...(week[p.id] || { views: 0, clicks: 0 }) }))
      .sort((a, b) => rate(b) - rate(a) || b.views - a.views),
    photos: Object.entries(photos).map(([key, c]) => ({ key, ...c })).sort((a, b) => a.key.localeCompare(b.key)),
    hourly: Object.entries(hourly).sort((a, b) => Number(b[0]) - Number(a[0]))
      .map(([h, c]) => ({ label: etTime(Number(h) * 3600000, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), ...c })),
    bench,
    // The review loop's last run, written by the loop itself (setting loop_last, JSON).
    loop: (() => { try { return st.settings.loop_last ? JSON.parse(st.settings.loop_last) : null; } catch (_) { return null; } })(),
    refresh: refresh ? { ...refresh, when: etStamp(refresh.ran_at * 1000) } : null,
    rotation: rotation ? { ...rotation, when: etStamp(rotation.ran_at * 1000) } : null
  };
}
// ---- review loop (11/19) -------------------------------------------------------------------
// A weekly review on Nick's PC reads GET /loop/pack, decides what to change, and sends the
// changes to POST /loop/apply. Both need a private key (Worker secret LOOP_KEY; the pack also
// opens with DASH_KEY). Aggregate counts only, as everywhere else in this Worker.
// The loop's own checks live with the loop; the checks here are the ones that must hold no
// matter who calls: our own words only (no prices, ratings or review claims), buttons on
// Amazon cards name Amazon, Audible is never benched, ids and listings are well-formed.
const BAD_WORDS = /\$|\d\s*%|★|best.?sell|#\s*1\b|\bstars?\b|\brated\b|\bratings?\b|\breviews?\b/i;
const wordsOk = (s, max) => typeof s === 'string' && s.trim().length >= 3 && s.length <= max && !BAD_WORDS.test(s);
const ASIN = /^[A-Z0-9]{10}$/;
const LOOP_SETTINGS = {
  product_slots: v => ['0', '1', '2'].includes(v),
  auto_rotate: v => v === 'on' || v === 'off',
  loop_last: v => v.length <= 8000
};

async function packData(env, days) {
  const st = await loadState(env, true);
  const now = Date.now(), hour = hourIndex(now), since = hour - days * 24;
  const q = (sql, ...args) => sums(env, sql, ...args);
  const active = await activePicks(env, st);
  const pool = new Map((await q('SELECT id, status, since FROM pick_pool')).map(r => [r.id, r]));
  const retired = await retiredVariants(env);
  return {
    as_of: new Date(now).toISOString(), hour, day: Math.floor(hour / 24), days,
    tag: env.PARTNER_TAG, show_countries: env.SHOW_COUNTRIES || '',
    settings: Object.fromEntries(Object.entries(st.settings).filter(([k]) => k !== 'loop_last')),
    overrides: st.overrides,
    on_now: sched(now, active, st).map(p => p.id),
    catalog: st.catalog.map(p => {
      const row = pool.get(p.id);
      const live = isEvent(p) && now >= Date.parse(p.showFrom) && now < Date.parse(p.showUntil);
      return {
        id: p.id, kind: p.kind, asin: p.asin, query: p.query, url: p.url, title: p.title, hook: p.hook,
        photos: livePhotos(p), keep: !!p.keep, featuredUntil: p.featuredUntil, showFrom: p.showFrom, showUntil: p.showUntil,
        status: isEvent(p) ? (live ? 'event_live' : 'event_off') : (row ? row.status : 'bench'),
        since: row ? row.since : null, added_by_loop: !!(st.overrides[p.id] && st.overrides[p.id].added),
        test: p.test ? { id: p.test.id, until: p.test.until,
          variants: p.test.variants.map(v => ({ ...v, retired: retired.has(p.id + ':' + v.id) })) } : undefined
      };
    }),
    // All counts are per UTC day (day = hour index / 24).
    daily: await q('SELECT hour / 24 AS day, pick, event, SUM(count) AS n FROM pick_events WHERE hour >= ? GROUP BY hour / 24, pick, event', since),
    variants: await q('SELECT hour / 24 AS day, pick, variant, event, SUM(count) AS n FROM pick_variant_events WHERE hour >= ? GROUP BY hour / 24, pick, variant, event', since),
    variants_all: await q('SELECT pick, variant, event, SUM(count) AS n FROM pick_variant_events GROUP BY pick, variant, event'),
    photos: await q('SELECT pick, photo, event, SUM(count) AS n FROM pick_photo_events WHERE hour >= ? GROUP BY pick, photo, event', since),
    surfaces: await q('SELECT hour / 24 AS day, surface, event, SUM(count) AS n FROM pick_surface_events WHERE hour >= ? GROUP BY hour / 24, surface, event', since),
    audience_us: await q("SELECT day, device, event, SUM(count) AS n FROM pick_audience WHERE day >= ? AND country = 'US' GROUP BY day, device, event", Math.floor(since / 24)),
    audience_countries: await q('SELECT country, event, SUM(count) AS n FROM pick_audience WHERE day >= ? GROUP BY country, event ORDER BY n DESC LIMIT 80', Math.floor(since / 24)),
    rotations: await q('SELECT ran_at, status, detail FROM pick_rotations ORDER BY ran_at DESC LIMIT 40'),
    refresh: await env.DB.prepare('SELECT ran_at, status, detail FROM pick_refresh WHERE id = 1').first()
  };
}

async function applyOps(env, body, dry) {
  const st = await loadState(env, true);
  const nowS = Math.floor(Date.now() / 1000);
  const ops = body && Array.isArray(body.ops) ? body.ops : null;
  if (!ops || !ops.length || ops.length > 40) return { ok: false, errors: ['ops must be a list of 1 to 40 changes'] };
  const overrides = JSON.parse(JSON.stringify(st.overrides));
  const touched = new Set(), stmts = [], errors = [];
  const poolIds = new Set(st.pool.map(p => p.id));
  const kindOf = id => (overrides[id] && overrides[id].kind) || (st.byId.get(id) || {}).kind;
  const setPool = (id, status, i) => stmts.push(env.DB.prepare(
    'INSERT INTO pick_pool (id, status, since) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, since = excluded.since'
  ).bind(id, status, nowS + i));
  ops.forEach((op, i) => {
    const fail = msg => errors.push('change ' + (i + 1) + ' (' + (op && op.op) + ' ' + (op && (op.id || op.key) || '') + '): ' + msg);
    if (!op || typeof op !== 'object') return fail('not an object');
    const id = op.id;
    if (op.op === 'activate' || op.op === 'bench') {
      if (!poolIds.has(id)) return fail('no such pick in the pool');
      if (op.op === 'bench' && (st.byId.get(id) || {}).keep) return fail('this pick is never benched');
      return setPool(id, op.op === 'activate' ? 'active' : 'bench', i);
    }
    if (op.op === 'override') {
      if (!poolIds.has(id)) return fail('no such pick in the pool');
      const set = op.set || {}, cur = overrides[id] || {};
      for (const [k, v] of Object.entries(set)) {
        if (k === 'title') { if (!wordsOk(v, 60)) return fail('title must be 3-60 characters of our own words, no prices or ratings'); }
        else if (k === 'hook') { if (!wordsOk(v, 90)) return fail('hook must be 3-90 characters of our own words, no prices or ratings'); }
        else if (k === 'asin') { if (!ASIN.test(v)) return fail('asin must be 10 letters or digits'); }
        else if (k === 'kind') { if (v !== 'asin' || !['asin', 'search'].includes(kindOf(id))) return fail('kind can only change from search to asin'); }
        else if (k === 'photos') { if (!Number.isInteger(v) || v < 1 || v > 9) return fail('photos must be 1-9'); }
        else if (k === 'dropPhotos') { if (!Array.isArray(v) || v.some(x => !Number.isInteger(x) || x < 1 || x > 9)) return fail('dropPhotos must be a list of photo numbers'); }
        else return fail('field ' + k + ' cannot be changed');
        cur[k] = v;
      }
      if ((cur.kind || kindOf(id)) === 'asin' && !(cur.asin || (st.byId.get(id) || {}).asin)) return fail('an asin pick needs an asin');
      overrides[id] = cur; touched.add(id); return;
    }
    if (op.op === 'add_pick') {
      const p = op.pick || {};
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{2,23}$/.test(id)) return fail('id must be 3-24 lowercase letters, digits or hyphens');
      if (st.byId.has(id) || overrides[id]) return fail('a pick with this id already exists');
      if (p.kind !== 'asin' || !ASIN.test(p.asin || '')) return fail('a new pick must be one Amazon listing (kind asin with a 10-character asin)');
      if (!wordsOk(p.title, 60) || !wordsOk(p.hook, 90)) return fail('title (3-60) and hook (3-90) must be our own words, no prices or ratings');
      const photos = p.photos === undefined ? 1 : p.photos;
      if (!Number.isInteger(photos) || photos < 1 || photos > 9) return fail('photos must be 1-9');
      overrides[id] = { added: true, kind: 'asin', asin: p.asin, title: p.title, hook: p.hook, photos };
      touched.add(id); poolIds.add(id);
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pick_pool (id, status, since) VALUES (?, ?, ?)').bind(id, 'bench', nowS + i));
      return;
    }
    if (op.op === 'add_variant' || op.op === 'retire_variant') {
      const pick = st.byId.get(id);
      if (!pick || !pick.test) return fail('this pick has no wording test');
      const have = [...pick.test.variants, ...((overrides[id] || {}).addVariants || [])];
      if (op.op === 'retire_variant') {
        if (!have.some(v => v.id === op.variant)) return fail('no such version');
        stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pick_variant_status (pick, variant, retired_at) VALUES (?, ?, ?)').bind(id, op.variant, nowS));
        return;
      }
      const v = op.variant || {};
      if (typeof v.id !== 'string' || !/^[A-Z][A-Z0-9]{0,3}$/.test(v.id) || have.some(x => x.id === v.id)) return fail('version id must be new, 1-4 capitals or digits');
      if (!wordsOk(v.title, 60) || !wordsOk(v.hook, 90)) return fail('title (3-60) and hook (3-90) must be our own words, no prices or ratings');
      if (typeof v.button !== 'string' || v.button.length < 3 || v.button.length > 40 || BAD_WORDS.test(v.button)) return fail('button must be 3-40 characters');
      if (pick.kind !== 'page' && !/Amazon/.test(v.button)) return fail('the button on an Amazon card must name Amazon');
      const cur = overrides[id] || {};
      cur.addVariants = [...(cur.addVariants || []), { id: v.id, title: v.title, hook: v.hook, button: v.button }];
      overrides[id] = cur; touched.add(id); return;
    }
    if (op.op === 'setting') {
      const check = LOOP_SETTINGS[op.key], value = String(op.value);
      if (!check || !check(value)) return fail('not a setting the loop may change, or not an allowed value');
      stmts.push(env.DB.prepare(
        'INSERT INTO pick_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
      ).bind(op.key, value, nowS));
      return;
    }
    fail('unknown change');
  });
  if (errors.length) return { ok: false, errors };
  if (dry) return { ok: true, dry: true, changes: ops.length };
  for (const id of touched) stmts.push(env.DB.prepare(
    'INSERT INTO pick_overrides (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at'
  ).bind(id, JSON.stringify(overrides[id]), nowS));
  // One line in the same log the weekly rotation writes to (settings-only calls are not logged).
  const logged = ops.filter(o => o.op !== 'setting' || o.key !== 'loop_last');
  if (logged.length) stmts.push(env.DB.prepare('INSERT INTO pick_rotations (ran_at, status, detail) VALUES (?, ?, ?)')
    .bind(nowS, 'loop_apply', JSON.stringify({ note: String(body.note || '').slice(0, 300), changes: logged }).slice(0, 6000)));
  await env.DB.batch(stmts);
  stateCache = null;
  return { ok: true, changes: ops.length };
}

async function loopRoute(request, env, url) {
  const write = url.pathname === '/loop/apply';
  const key = request.headers.get('x-loop-key') || url.searchParams.get('k') || '';
  const allowed = key && ((env.LOOP_KEY && key === env.LOOP_KEY) || (!write && env.DASH_KEY && key === env.DASH_KEY));
  if (!allowed) return new Response('Not found', { status: 404 });
  if (!env.DB) return new Response('Not configured', { status: 503 });
  const noStore = { 'cache-control': 'no-store' };
  try {
    if (!write) {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const days = Math.min(120, Math.max(1, Number(url.searchParams.get('days')) || 28));
      return json(await packData(env, days), 200, noStore);
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, errors: ['invalid JSON'] }, 400, noStore); }
    const out = await applyOps(env, body, url.searchParams.get('dry') === '1');
    return json(out, out.ok ? 200 : 400, noStore);
  } catch (err) { return json({ ok: false, errors: [String(err.message)] }, 503, noStore); }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/picks') {
      if (request.method === 'OPTIONS') return new Response(null, {
        status: 204, headers: { ...publicHeaders(request), 'access-control-allow-methods': 'GET, OPTIONS' }
      });
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      try { return await currentPicks(env, request, ctx); }
      catch (_) { return json({ ready: false }, 503, publicHeaders(request)); }
    }
    if (url.pathname === '/event') {
      if (request.method === 'OPTIONS') return new Response(null, {
        status: 204, headers: { ...publicHeaders(request), 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type' }
      });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // A counter failure must never affect the page.
      try { return await recordEvent(request, env, ctx); }
      catch (_) { return new Response(null, { status: 204, headers: publicHeaders(request) }); }
    }
    if (url.pathname === '/status' && request.method === 'GET') {
      // Operator check. No secrets, no visitor data.
      try { return await status(env); }
      catch (err) { return json({ error: String(err.message) }, 503); }
    }
    if (url.pathname === '/loop/pack' || url.pathname === '/loop/apply') return loopRoute(request, env, url);
    if (url.pathname === '/dash' || url.pathname === '/dash.json') {
      // Private operator page: the key is a Worker secret, never in the repo.
      if (!env.DASH_KEY || url.searchParams.get('k') !== env.DASH_KEY) return new Response('Not found', { status: 404 });
      if (!env.DB) return new Response('Not configured', { status: 503 });
      try {
        const data = await dashData(env);
        if (url.pathname === '/dash.json') return json(data, 200, { 'cache-control': 'no-store' });
        return new Response(renderDash(data), { status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
      } catch (err) { return new Response('Dashboard error: ' + err.message, { status: 503 }); }
    }    return new Response('Not found', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(event.cron === ROTATE_CRON ? rotatePool(env)
      : Promise.all([refreshCatalog(env), pruneVariants(env).catch(() => {})]));
  }
};
