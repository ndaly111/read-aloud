# Premium voice credits — agreed plan (2026-12-18)

## Deployment audit, December 20, 2026

**The direct purchase page is live. The public voice menu is still in preview.**
At audit time, main and the mini PC ran `fba5461`. The separate launch branch was at
`a55e0c0`. The live Stripe session was expired and unpaid. There were no production orders,
spends or outstanding holds. The historical implementation notes below describe earlier states.

| Area | Evidence |
| --- | --- |
| Stripe | Charges and payouts enabled. Five active USD prices, quantities, exclusive tax settings and non-expiring product descriptions matched. All four webhook event types were enabled on the expected endpoint. |
| Managed Payments | Enabled on the live session. Stripe shows eligibility and says status becomes active after the first transaction. Eligible refunds are automatic without an approval email. Confirm that preference and the product tax category before promotion. |
| Cloudflare | Live Worker, five secret bindings, rate limits and one-minute cleanup schedule present. Remote D1 passed quick_check with the expected composite spend key and debit and reversal triggers. |
| Email | Sending enabled, support reply routing enabled. A test reached an external inbox outside the verified recipient list and passed SPF, DKIM and DMARC. The billing API did not grant access to the subscription name. |
| Reader and server | All 19 deployed samples and five related site files matched main. Azure and Edge catalog check passed. TTS reached the ledger and rejected the invalid test code. The local pause was clear. |
| Open checks | Verify Azure S0, the budget alert and the rotation of exposed Key 1. Confirm a genuine customer's purchase, webhook, email, recovery, playback, balance and refund handling. The expired live checkout did not test fulfillment. |

Two prior Stripe test purchase/refund pairs were replayed in memory with mail captured locally.
The follow-up fixes suppress an incorrect ready email after an earlier reversal, explain reversed
orders on the return page and let a code holder reach paid voices before the announcement.
They are local changes. The public site and Worker need separate deployments.

Before the layout change, local verification passed 19 Worker tests and 41 browser checks. A temporary build combining the
launch changes with these fixes passed 42 checks, including the announcement link.
When combining the branches, keep the latest reader changes and use a fresh script version
after `20261220b` for paid-voices.js. Update the announcement date if launch moves.

## What readers get
Prepaid characters on Microsoft's paid Azure voices. The launch catalog was narrowed to 19 voices on 12/19.
- 14 standard voices: Sonia, Libby, Ryan, Thomas (UK), Davis, Jane, Jason, Nancy, Sara (US), Denise, Henri (FR),
  Elsa (IT), Katja, Conrad (DE). Rate 1.
- 5 HD "deluxe" voices (Dragon HD, GA, word timings confirmed 12/19): Sonia HD, Ryan HD, Davis HD, Jane HD, Ava HD.
  Advanced Premium uses 1.5 times the credits, rounded up per section.
- List lives in api/build_premium_catalog.py (STANDARD/HD); it checks each id is GA on Azure and standard ids are
  not free on Edge, and writes api/premium_voices.json. Easy to add voices if readers ask.
Never a voice that is free on the site today (HD Ava is sold as a distinct HD tier).
Pack estimates use 55,000 characters per hour at 1x with Premium voices.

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
- Each purchase is its own batch. Spend the oldest first. Credits never expire under the 12/19 decision.
- New prices apply to new packs only.
- Terms allow cancelling unused hours with a refund (voice retired, big Microsoft price change).
- Replaying identical sections with the same code and voice is free for 24 hours from the original charge.
  After that the ledger charges again even if the server still has a copy.

## Codes, not accounts
- Stripe Managed Payments sends a paid Checkout event. The Worker credits the order and emails the code.
  The return page can retrieve the original code for up to one hour.
- Code saved in the browser; paste once on another device. Top-ups while a code is saved add to it.
- "Forgot your code?": reader types email; page always says "If that email has credits, we've sent your code."
  The email lists all orders newest first with amount paid, credits bought and remaining, code and refund status.
  It includes the total usable balance and purchase link. Turnstile and rate limits protect recovery.
- Lost inbox: contact form + order number -> admin command moves remaining hours to a new code, kills the old one.

## Plumbing
- Ledger in D1 (donation-goal Worker's database): codes, batches, usage.
- The server reserves credits before synthesis and confirms them once the audio is ready. Failed calls release the hold.
  Out of hours mid-reading -> fall back to a free voice + "buy more" link.
- Balance appears near the voice menu. Orange indicates low or insufficient credit.
- Refund webhook removes that batch's remaining hours.
- Admin summary page: sales, hours sold/used/owed, est. Microsoft bill this month, expiring soon.
- Set an Azure budget alert. Redeploying the Worker with PREMIUM_ENABLED=false stops new sales and spends.
- The local leak check pauses synthesis if successful Azure output exceeds counted charges × 1.10 + 20,000
  credit units per UTC day. It cannot detect use of the Azure key outside this server.

## Cost basis
Azure standard neural ~$15-16 per 1M chars (~$0.86 per listening hour). Lemon Squeezy ~5% + $0.50 per sale.
Margins with Stripe Managed Payments (~6.4% + 30c) at $16/1M chars, before tax (12/19):
~46% / 35% / 29% / 26% / 23% from smallest to largest pack. (Old 40/33/30/28/25 used Lemon Squeezy fees.)
Sonia alone did ~181M chars (~3,350 hours) in the 30 days before Microsoft pulled her.

## Customer-experience additions (12/18)
- Free sample clip per premium voice: pre-generate ~20s once, host as static audio (pennies, no free tier needed).
- Speed: hours are measured at normal speed; at 1.5x they last ~40 min. Say "about X hours at normal speed (~9,000 words/hour)".
- Before Start: show "this text uses about N minutes"; warn at 10 minutes left, before a chapter cuts off.
- Never charge for failed audio; if Azure fails, fall back to a free voice with a notice.
- Downloads/exports with a premium voice use hours once; re-downloading the same text is free (cache).
- "Forget this code on this device" button for shared/library computers.
- Stripe sends receipts. Managed Payments determines the available payment methods.
- Codes work for anyone, so parents/teachers can buy for someone else (checkout email != reader).
- 14-day refund of unused hours, stated plainly.
- Premium voices get a small "premium" tag in the menu; free voices stay first-class.
- Launch: swap the poll banner for "Sonia is back" + Latest-updates entry.

## Positioning (12/18)
Sell the whole premium library, not just Sonia: "Sonia is back — and she brought friends."
The curated list above supersedes the original full catalog proposal. Each voice has a sample.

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
- Azure account WORKS (12/19, Speech resource "Read-Aloud", East US). Start on Free F0 (500k chars/month) for
  building and sample clips; switch to Standard S0 at launch.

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
- Voice server contract after audit. POST /spend {code, chars, ref} before calling Azure.
  For a new hold, POST /commit {code, ref, token} after audio is cached or POST /release with the same fields on failure.
  All three routes require `Authorization: Bearer SERVER_KEY`. A free replay returns no token.
  The Worker's minute cron releases unconfirmed holds after five minutes. Deploy the updated schema, Worker and
  voice server together. An older server cannot confirm these holds.
  402 = not enough credits (fall back to a free voice); 503 = switched off.
- Before go-live: Stripe account verified and Managed Payments approved; tax code txcd_10103000 (SaaS, personal use)
  confirmed with Stripe; Cloudflare Workers Paid + read-aloud.com as an email sending domain (needed to email buyers);
  schema.sql run remotely; live keys and secrets set; setup_stripe.mjs --live; webhook endpoint added in Stripe;
  privacy and terms pages updated.
- Voice-server rules from the 12/19 review:
  - Premium audio cache on DISK, kept at least 24 hours (match REREAD_FREE_SECONDS), premium only, with a size cap.
    The current memory cache (100 entries / 64MB, shared with all free traffic, lost on restart) is not enough.
  - Premium voices only on the mini PC. Render has its own cache and can't share the one-synthesis-per-ref lock;
    when the mini PC is down, premium readers get a free voice with a notice.
  - Premium voices need their own ids (e.g. a premium flag), so RETIRED_VOICES (Sonia -> Hollie etc.) never
    swaps a paid request onto the free voice.
  - Leak check above.
- Launch list DECIDED 12/19: 14 standard + 5 HD (see top).
- Billing: readers are charged what Azure bills - CJK ideographs (and kana/Hangul/full-width, conservatively)
  count 2 per character (premium_engine.billable_chars). Hours estimates for those languages are about half.
- Ledger change 12/19: voice_spends key is now (token, batch_id) so a ref can be charged again after 24h. Not deployed,
  so schema.sql is fine as is. dev.mjs uses .wrangler/voice-credits-v2 to preserve the old local database.
- Test-mode run 12/18 (real Stripe Checkout, card 4242, $5 pack): checkout -> webhook 200 -> code shown and saved,
  balance 165,000 chars; refund via API -> charge.refunded 200 -> balance 0. Checkout under Managed Payments asks for a
  full billing address (tax: 6% shown for PA) and offers Link "save my info" (asks a phone unless unticked) - Stripe's
  form, not ours.

## Built 12/19, voice server side (branch voice-credits, not deployed)
- api/premium_engine.py + /api/tts/timed: voice "premium:<azure id>" + credit_code. Flow: /spend (weighted count, ref =
  hash of voice+text) -> disk cache (PREMIUM_CACHE_DIR, 26h, 2GB cap) -> Azure Speech SDK (24kHz 48kbps MP3, word
  boundaries, same JSON as Edge, engine "premium"). Ready audio -> /commit. Failure -> /release.
  After 30 seconds the server returns 504 and continues the same synthesis up to a 120-second limit.
  The cache is swept every 15 minutes and after every 50 writes.
- Errors are JSON {error}: 402 no_code/not_enough (buy more), 404 unknown_code, 502 failed, 503 unavailable_here
  (Render) / premium_off / premium_paused, 504 slow. Client: any of these -> free voice + notice.
- Leak check: premium_usage.db in the cache dir, chars sent to Azure vs charged per UTC day; Azure > charged x1.1 +
  20k -> premium pauses on this server. GET /admin/premium (usage), POST /admin/premium/resume (x-admin-token).
- GET /api/premium/voices (list + available). /api/engines has a premium block.
- tts.env needs: AZURE_SPEECH_KEY, AZURE_SPEECH_REGION=eastus, VOICE_CREDITS_URL (Worker URL), VOICE_CREDITS_SERVER_KEY
  (= Worker SERVER_KEY). SDK via api/requirements-premium.txt (updater installs it on the mini PC; Render never).
- Tests: api/selftest_premium.py (fakes; run in the WSL venv), --live does one real Sonia synthesis + writes a sample.
- LIVE CHECK PASSED 12/19: real Sonia via Nick's Azure key (Nick listened, approved vs Hollie). AZURE_SPEECH_KEY +
  REGION are in /home/ubuntu/tts.env. SDK 1.53.2 is installed in the production .venv.
  Key 1 was pasted in chat. Rotate it before enabling paid usage.
- DECIDED 12/19 (Nick: "get the rest done"):
  - HD_RATE = 1.5. Azure retail price list (eastus): "Neural HD Text to Speech" $22/1M vs S1 neural $15/1M = 1.47.
    Server and client round the charge up (ceil).
  - CREDITS NEVER EXPIRE. Ledger keeps
    expires_at with a 100-year date; emails, pages and balance lines no longer mention expiry.
  - privacy.html + terms.html updated (paid voices, purchase data, Azure/Stripe/Cloudflare, ~1-day audio cache,
    refunds, fallback, CJK x2, HD x1.5).
- SAMPLE CLIPS DONE 12/19: api/make_premium_samples.py (run in WSL: source tts.env, prod venv python) made a
  14-20s clip per voice (19 clips, ~1.9MB, ~6.4k chars billed) in audio/samples/ + samples.js (id -> file).
  The reader has a "Hear <voice>" button at the start of the balance line. After adding voices,
  rerun the sample script (it skips existing clips), then run `node scripts/make_voice_waveforms.mjs`
  with ffmpeg on PATH. Update the version strings for samples.js and waveforms.js.
- On 12/20 the local buying page gained one sample player, a tier selector that updates listening
  estimates, one checkout button for all five packs, and code access at the top. Include
  premium-voices.css and audio/samples/waveforms.js when publishing. All 19 Worker tests and
  58 browser checks passed locally with simulated checkout and email recovery. Playback started
  for all 19 full-length clips in Edge.

## Built 12/19, reader side (branch voice-credits, not deployed)
- paid-voices.js (loaded before readaloud.js): reads GET /api/premium/voices from the primary only, adds a
  "Paid voices (listening time)" group per language (values paid:<azure id>; HD ids keep their colon), and a
  balance line under the voice menu (#paidLine): characters left, hours at 1x and at the current speed, what
  this text uses, HD "1.5 characters per character", orange when low (<=10 min) or short for this text.
  Code = localStorage ra_voice_code, shared with premium-voices.html (code entry,
  forget and buying stay on that page; the line links there). Balance from Worker /balance, then kept fresh
  from X-Credits-Remaining.
- HIDDEN UNTIL LAUNCH: LAUNCHED=false in paid-voices.js. Preview in one browser with /?paidvoices=1
  (remembered; /?paidvoices=0 clears). Launch = flip LAUNCHED + bump versions.
- readaloud.js: Start requires a code. At zero balance, eligible replays still work. Paid segments go to the primary
  only (45s timeout; 504 and 429 retried once - the retry is free). Any other failure (402, 404, 502, 503,
  network) -> the rest of the reading uses a same-locale, same-gender free voice (Sonia -> Hollie) with a
  notice; a new Start tries the paid voice again. Paid readings prefetch only the next segment (each fetch is
  charged). Paid MP3s are saved at normal speed (no rate-baked paid endpoint).
- Voice tier names (Nick 12/19): Standard = free Edge voices, Basic = device/browser voices, Premium = paid
  standard Azure voices, Advanced Premium = paid HD voices (menu shows e.g. "Sonia Advanced (UK)"). Menu order:
  Standard (free), Premium, Advanced Premium, Basic. Old "Latest updates" entries keep their wording.
- Browser tests run with `py -3.12 scripts/e2e_paid_voices.py` using Playwright and Edge. All service calls are simulated.

## Go-live (prepared 12/19)
- Nick's three account steps: Stripe live verified + Managed Payments approved (live key into
  C:/Users/ndaly/.secrets/stripe_readaloud_live.env, plus TURNSTILE_SECRET from the Cloudflare Turnstile widget);
  Cloudflare Workers Paid + read-aloud.com as an Email Service sending domain; Azure Speech F0 -> S0 + budget alert.
- Then: merge voice-credits into main (paid voices still hidden) -> node worker/voice-credits/go_live.mjs <live env>
  (stripe, webhook, secrets, schema, deploy, voice-server, check) -> merge launch/premium-voices into main
  (LAUNCHED=true, "Sonia is back" note, Latest-updates entry; fix the entry's date to launch day).
- Before enabling S0, switch tts.env to a fresh alternate key, verify it, and regenerate exposed Azure Key 1.
  Follow [Microsoft's key rotation guidance](https://learn.microsoft.com/azure/ai-services/rotate-keys).
- The prepared launch branch includes the first audit, new reader script versions, a sitemap entry and
  removal of the purchase page's prelaunch noindex tag. Incorporate the follow-up fixes above as well.
- The go-live check opens and expires an unpaid session. Verify real webhook delivery, purchase and recovery
  emails to an external inbox, playback, and a refund before announcing availability.
