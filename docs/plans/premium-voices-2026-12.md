# Premium voice credits — agreed plan (2026-12-18)

## What readers get
Prepaid hours on Microsoft's paid (Azure) voices that were pulled from the free tier:
Sonia, Libby, Ryan, Thomas (UK), Denise, Henri (FR), Katja, Conrad (DE), Elsa (IT).
Standard neural only — no HD voices, and never a voice that is free on the site today.
An hour is an hour on any of them (billed internally per character, ~54,000 chars per hour).

## Packs (tax added at checkout; seller of record handles VAT/sales tax)
SOLD IN CHARACTERS (Nick 12/18), hours shown only as a 1x-speed estimate:
- $2.50 = 55,000 characters (about 1 hour at 1x speed)
- $5 = 165,000 characters (about 3 hours at 1x)
- $10 = 385,000 characters (about 7 hours at 1x)
- $20 = 825,000 characters (about 15 hours at 1x)
- $50 = 2,200,000 characters (about 40 hours at 1x)
Balance shows characters left + "about X hours at 1x — about Y at your current speed".
No balance cap (Nick declined a cap; monitor instead).

## Rules
- Each purchase is its own batch with a 12-month expiry; oldest batch is spent first.
- New prices apply to new packs only.
- Terms allow cancelling unused hours with a refund (voice retired, big Microsoft price change).
- Re-reads/rewinds/loops replay cached audio — no second charge.

## Codes, not accounts
- Purchase -> Lemon Squeezy webhook -> Worker creates a code, emails it, page shows it once with Copy.
- Code saved in the browser; paste once on another device. Top-ups while a code is saved add to it.
- "Forgot your code?": reader types email; page always says "If that email has credits, we've sent your code."
  The email lists EVERY order, newest first: date, amount paid, hours bought, hours remaining (0 if expired/used),
  expiry date ("Expired on ..."), code, Refunded flag; total usable hours + buy link at the bottom.
  Turnstile + rate limit. Emails stored only for this; privacy page updated.
- Lost inbox: contact form + order number -> admin command moves remaining hours to a new code, kills the old one.

## Plumbing
- Ledger in D1 (donation-goal Worker's database): codes, batches, usage.
- Voice server checks balance before each premium request, calls Azure, deducts characters actually read.
  Out of hours mid-reading -> fall back to a free voice + "buy more" link.
- Balance shown next to the voice menu; orange a month before the earliest batch expires.
- Refund webhook removes that batch's remaining hours.
- Admin summary page: sales, hours sold/used/owed, est. Microsoft bill this month, expiring soon.
- Azure budget alert; kill switch turns premium voices off instantly.

## Cost basis
Azure standard neural ~$15-16 per 1M chars (~$0.86 per listening hour). Lemon Squeezy ~5% + $0.50 per sale.
Margins: 40% / 33% / 30% / 28% / 25% from smallest to largest pack.
Sonia alone did ~181M chars (~3,350 hours) in the 30 days before Microsoft pulled her.

## Customer-experience additions (12/18)
- Free sample clip per premium voice: pre-generate ~20s once, host as static audio (pennies, no free tier needed).
- Speed: hours are measured at normal speed; at 1.5x they last ~40 min. Say "about X hours at normal speed (~9,000 words/hour)".
- Before Start: show "this text uses about N minutes"; warn at 10 minutes left, before a chapter cuts off.
- Never charge for failed audio; if Azure fails, fall back to a free voice with a notice.
- Downloads/exports with a premium voice use hours once; re-downloading the same text is free (cache).
- "Forget this code on this device" button for shared/library computers.
- Receipts with tax details (students/accommodation reimbursement); PayPal at checkout (many students lack cards).
- Codes work for anyone, so parents/teachers can buy for someone else (checkout email != reader).
- 14-day refund of unused hours, stated plainly.
- Premium voices get a small "premium" tag in the menu; free voices stay first-class.
- Launch: swap the poll banner for "Sonia is back" + Latest-updates entry.

## Positioning (12/18)
Sell the whole premium library, not just Sonia: "Sonia is back — and she brought friends."
Catalog = every Azure standard-neural voice NOT free on the site today (build step: diff Azure voice list vs Edge list),
each with a sample clip; check whether Azure speaking styles (e.g. cheerful) are worth exposing as a perk.

## Payments = Stripe (12/18, replaces Lemon Squeezy)
- Nick created a Stripe account (US, "Read-Aloud.com"). TEST keys live in C:/Users/ndaly/.secrets/stripe_readaloud_test.env
  (never commit; live keys go into wrangler secrets only).
- Use Stripe Checkout with **Managed Payments** (Stripe as merchant of record: VAT/GST/sales tax in 80+ countries) -
  works with Checkout/Payment Links; per-transaction opt-in. Fee ~3.5% on top of standard 2.9% + 30c (confirm on
  Stripe pricing page). Verify Managed Payments eligibility on the account before go-live; without it, Nick would owe
  EU/UK VAT registration - do NOT launch on plain Payments.
- One Product "Premium voice credits", five Prices (the character packs above); metadata chars=<n>.
- Webhooks to the Worker: checkout.session.completed (create batch + code + email), charge.refunded (remove batch).
- Stripe MCP / plugin not usable from the remote session (needs interactive login); build against the REST API.
- Azure sign-up blocked by Microsoft fraud check 12/19; support ticket filed. Build payments + ledger first, Azure last.

## Built 12/18, test mode only, nothing deployed (branch voice-credits)
- worker/voice-credits (checkout, webhook, codes, ledger, emails, admin page), premium-voices.html/.js (noindex),
  scripts/test_voice_credits.mjs. Run locally: `node worker/voice-credits/dev.mjs`.
- Managed Payments confirmed working on the test account, for every checkout. What it changes against the plan above:
  - No PayPal. Cards, Apple Pay, Google Pay, Link, Cash App.
  - Checkout says "Sold through Link"; Stripe emails its own receipt, we email the code.
  - Stripe can refund buyers itself, up to 60 days after purchase, whatever our 14-day rule says.
    Any refund, even a partial one, or a chargeback removes what is left of that purchase.
    Review the refund settings at dashboard.stripe.com/settings/managed-payments before launch.
  - No custom text at checkout, so there are five products (one per pack) instead of one product with five prices.
- Voice server contract: POST /spend {code, chars, ref} before calling Azure, POST /release {code, ref, token} if Azure fails,
  both with `Authorization: Bearer SERVER_KEY`. ref = hash of voice + text; the same ref is charged once. token comes back
  from /spend only when that call charged (charged: true); without one there is nothing to release. Run one synthesis per
  ref at a time.
  402 = not enough credits (fall back to a free voice); 503 = switched off.
- Before go-live: Stripe account verified and Managed Payments approved; tax code txcd_10103000 (SaaS, personal use)
  confirmed with Stripe; Cloudflare Workers Paid + read-aloud.com as an email sending domain (needed to email buyers);
  schema.sql run remotely; live keys and secrets set; setup_stripe.mjs --live; webhook endpoint added in Stripe;
  privacy and terms pages updated.
- Still to build once Azure works: voice server spending, voice-menu balance and warnings, samples, free-voice fallback.
- Test-mode run 12/18 (real Stripe Checkout, card 4242, $5 pack): checkout -> webhook 200 -> code shown and saved,
  balance 165,000 chars; refund via API -> charge.refunded 200 -> balance 0. Checkout under Managed Payments asks for a
  full billing address (tax: 6% shown for PA) and offers Link "save my info" (asks a phone unless unticked) - Stripe's
  form, not ours.
