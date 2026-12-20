// Creates (or repairs) the five Stripe products and their prices. Safe to rerun.
//   node worker/voice-credits/setup_stripe.mjs C:/Users/ndaly/.secrets/stripe_readaloud_test.env
// Refuses a live key unless --live is also given.
import fs from 'node:fs';
import { PACKS, CHARS_PER_HOUR, lookupKey, STRIPE_VERSION } from './src/packs.mjs';

// Software as a service, personal use. On Stripe's Managed Payments list; confirm before go-live.
const TAX_CODE = 'txcd_10103000';

const [file, flag] = process.argv.slice(2);
const key = (fs.readFileSync(file, 'utf8').match(/^STRIPE_SECRET_KEY=["']?([^"'\r\n]+)/m) || [])[1] || '';
if (!/^(sk|rk)_test_/.test(key) && flag !== '--live') throw new Error('Not a test key. Add --live to set up the live account.');

async function stripe(method, path, params) {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method, headers: { authorization: 'Bearer ' + key, 'stripe-version': STRIPE_VERSION },
    body: params && new URLSearchParams(params),
  });
  const data = await r.json();
  if (!r.ok && r.status !== 404) throw new Error(`${method} ${path}: ${data.error?.message}`);
  return r.ok ? data : null;
}

// One product per pack: Managed Payments allows no custom text on the payment page, so the product
// name is the only place the buyer (and the receipt) can see how many characters they get.
for (const [id, pack] of Object.entries(PACKS)) {
  const productId = 'premium_voice_credits_' + id;
  const hours = pack.chars / CHARS_PER_HOUR;
  const product = { name: `Premium voice credits: ${pack.chars.toLocaleString('en-US')} characters`, tax_code: TAX_CODE,
    description: `About ${hours} ${hours === 1 ? 'hour' : 'hours'} at 1x with Premium voices on Read-Aloud.com. Advanced Premium uses 1.5 times the credits. Credits never expire.` };
  if (await stripe('GET', 'products/' + productId)) await stripe('POST', 'products/' + productId, product);
  else await stripe('POST', 'products', { id: productId, ...product });

  const found = (await stripe('GET', 'prices?active=true&lookup_keys[]=' + lookupKey(id))).data[0];
  if (found && found.unit_amount === pack.cents && found.product === productId &&
      found.currency === 'usd' && found.tax_behavior === 'exclusive' && found.type === 'one_time') {
    console.log(id, 'already correct', found.id);
    continue;
  }
  const price = await stripe('POST', 'prices', {
    product: productId, currency: 'usd', unit_amount: pack.cents, tax_behavior: 'exclusive',
    'metadata[chars]': pack.chars, lookup_key: lookupKey(id), transfer_lookup_key: 'true',
  });
  if (found) await stripe('POST', 'prices/' + found.id, { active: 'false' });
  console.log(id, 'created', price.id);
}
