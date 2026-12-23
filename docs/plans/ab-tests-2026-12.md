# Homepage note and buying page A/B tests (approved by Nick 12/22/2026)

Goal: find the homepage message and buying page that sell the most premium listening time.

**Homepage note** (A full note, B short note, C one line). Judged on visitors who reach the buying page.
Planned size 4,000 visitors per version, about a week.
**Buying page** (A original, B "7 hours for $10", promises, $10 selected). Judged on visitors who open checkout.
Planned size 3,000 visitors per version, about four weeks. Prices are the same on both.

Each browser keeps its version and is counted once. Readers who already have a code are not added to the
buying-page test. Purchases are credited to the versions the buyer saw.

**Winner rule**, checked once a day before the 7 am report (`src/ab.mjs`):
- Never in the first 7 days, never with fewer than 15 goals.
- Before the planned size: must lead every other version by 3.29 standard errors.
- On the day the planned size is reached: 1.96 (two versions) or 2.39 (three versions).
- No winner then: all versions keep running, and 2.81 decides it on any later day.
- A version behind on sales dollars per visitor by more than ordinary luck (1.28 standard errors) cannot win.
- The winner is shown to everyone automatically and the morning email says so.

Simulated: a buying page that doubles checkouts is found 97% of the time by day 60 (median day 27). Two equal
pages get a "winner" 6% of the time in 60 days, which costs nothing because they are equal.

Approaches considered: four versions at once (too slow at ~230 visitors a day), one small change at a time
(a month each), two very different pages (chosen).

**Next test:** price per hour ("$1.43 an hour") shown or not, on the winning buying page.

**By hand:** look at a version with `?ab=B`. Undo a winner:
`UPDATE ab_state SET winner = NULL, decided_at = NULL WHERE test = 'buy'` in D1 `read-aloud-donations`.
