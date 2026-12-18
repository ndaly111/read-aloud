# Premium voice credits — agreed plan (2026-12-18)

## What readers get
Prepaid hours on Microsoft's paid (Azure) voices that were pulled from the free tier:
Sonia, Libby, Ryan, Thomas (UK), Denise, Henri (FR), Katja, Conrad (DE), Elsa (IT).
Standard neural only — no HD voices, and never a voice that is free on the site today.
An hour is an hour on any of them (billed internally per character, ~54,000 chars per hour).

## Packs (tax added at checkout; seller of record handles VAT/sales tax)
- $2.50 = 1 hour
- $5 = 3 hours
- $10 = 7 hours
- $20 = 15 hours
- $50 = 40 hours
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
