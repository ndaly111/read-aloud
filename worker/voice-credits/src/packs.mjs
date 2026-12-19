// The five packs, shared by the Worker, setup_stripe.mjs and the tests. Prices exclude tax.
// 55,000 characters is about one hour of listening at 1x speed.
export const CHARS_PER_HOUR = 55000;
export const PACKS = {
  '55k': { cents: 250, chars: 55000 },
  '165k': { cents: 500, chars: 165000 },
  '385k': { cents: 1000, chars: 385000 },
  '825k': { cents: 2000, chars: 825000 },
  '2200k': { cents: 5000, chars: 2200000 },
};
// Stripe finds the price by this key, so no price IDs are configured for test or live.
// Changing a pack's price: edit it here, rerun setup_stripe.mjs (it moves the key to a new price).
export const lookupKey = pack => 'voice_credits_' + pack;
export const STRIPE_VERSION = '2026-12-16.endive';
