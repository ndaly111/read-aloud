# Monthly support goal test — operating record

**FINAL STATUS (December 2, 2026): The 42-day experiment ended automatically at 11:47 UTC. Donation-conversion result: INCONCLUSIVE. Recommend retaining/restoring existing appeal A. Final review is recorded below; earlier statuses are historical.**

**Status: RESTARTED October 16, 2026 as a TIME-ROTATED test - see "Time-rotated restart" at the end; it supersedes the random-assignment design and decision rules above.** Earlier status: LIVE, verified October 14, 2026. The first enabled Worker deployed October 12 at 18:12:55.173 UTC. The October 8 launch setting is inaccurate; see the scheduled review below.

Historical October 8 setup note: Every external
dependency has been removed: the Worker counts exposures and clicks itself, and the two
goal arms run in target-only mode without a reconciled ledger. Donation-level attribution
is impossible at Buy Me a Coffee and is NOT claimed. The experiment starts the moment the
Worker is deployed - see "Launch record". Kill switch: set EXPERIMENT_ENABLED = "false" in
worker/donation-goal/wrangler.toml and redeploy; everyone immediately sees appeal A.
Experiment: support_goal_2026_10. Owner: Read-Aloud operator.
Source: donation-experiment.js, donation-experiment.css, worker/donation-goal/,
index.html. This file is the permanent experiment record; do not rely on chat context.

## Design
- A: existing support-strip wording and existing Buy Me a Coffee link.
- B: same position, verified USD month-to-date progress toward a $50 goal.
- C: same position, verified USD month-to-date progress toward a $100 goal.
- Equal 1/3 random assignment across A/B/C. It persists for a tab session; only consenting
  visitors also retain the assignment in localStorage across visits.
- Fail closed: if the goal API is unavailable, malformed or stale, EVERYONE sees the
  original appeal, no enrollment or experiment tracking occurs.
- Two display modes for B/C. With a reconciled ledger month the strip shows real
  month-to-date progress toward the target. Without one it states the target only
  ("Monthly goal: $50 - October 2026") and shows NO raised figure and no progress bar.
  A missing ledger therefore delays the progress meter, not the experiment. No amount
  is ever guessed, and `totals_verified` in the API response says which mode is live.
- Enrollment also requires an explicit launch timestamp, experiment enable
  switch and verified attribution switch. It ends automatically at day 42.
- A verified winner can be rolled out at any formal review. The winner switch
  stops random assignment and takes priority over previously saved variants;
  it continues beyond the experiment's 42-day limit. Rollout view/click events
  use separate names so they cannot contaminate experimental results.
- Goal requests time out after four seconds. Responses must be current within
  five minutes and refer to the current UTC month. A new month requires a
  fresh ledger reconciliation before the progress display resumes.
- Accepting analytics consent retains the current assignment; rejecting or
  resetting it removes the saved assignment, including changes in another tab.
- No change to the text-to-speech tool, prices, donations flow or advertising.
- Hypothesis: goal-based appeals improve completed donation conversion; compare
  each goal with the control and compare $50 with $100. Both goal variants use
  the same verified account-wide total, month, wording, button and placement.
  Freeze both targets throughout the test; these are fundraising targets,
  not claims that monthly expenses equal $50 or $100.

## Mandatory pre-launch tasks
- [ ] Owner launches with the two commands in "Launch record" and reviews the deployed
      copy under "Draft release wording" below. The Latest updates entry has NOT been
      published; any copy change needs a homepage deploy.
- [x] Owner selected two fundraising targets, $50 and $100, on October 7, 2026.
      Do not claim either is an exact expense amount or invent separate balances.
- [x] Wording/privacy checked. The control strip's "No ads, no tracking" claim was FALSE
      (AdSense and GA4 both run on the homepage) and was removed on October 8, 2026; the
      control now reads "Free for everyone - there's just a server bill...". privacy.html
      documents the experiment, the own-server counters and the two goal display modes.
- [x] Create Cloudflare D1 database, initialize schema and deploy disabled Worker.
- [ ] Connect signed BMC webhook and verify deliveries; see below. NOT a launch blocker
      any more - it only switches B/C from target-only to a progress meter.
- [ ] Reconcile this month's successful USD one-time gifts and refunds to
      a known cutoff before showing a progress meter. Audit after each refund.
- [x] RESOLVED as impossible, October 8, 2026. Every field in BMC's published webhook
      schema was enumerated from
      https://cdn.buymeacoffee.com/assets/integrations/bmc-webhooks-openapi.json:
      DonationData carries id, object, transaction_id, status, refunded, amount,
      coffee_count, coffee_price, currency, total_amount_charged, application_fee,
      support_type, message, created_at, refunded_at plus supporter fields. There is NO
      referrer, source, campaign or UTM field, so a payment cannot be joined to a variant.
      Donation-level results are therefore reported as NA, permanently, unless BMC adds
      such a field. A click is intent, not revenue - see Metrics.
- [x] Replaced by the experiment's own counters, October 8, 2026. GA4 event-scoped custom
      dimensions are not retroactive and need console access, and ad blockers drop gtag
      outright, so GA4 could not be the measurement of record. The page now also POSTs
      each exposure/click to the Worker's /event endpoint, which keeps one aggregate row
      per day/variant/event in D1. The gtag events still fire; register the two custom
      dimensions in GA4 any time for a second, partial read.
- [x] Automated QA green on October 8, 2026: scripts/test_donation_goal.js and
      scripts/e2e_donation_experiment.js (control/$50/$100, target-only mode, winner
      rollout, random allocation, blocked storage, consent changes, 320/375/768px,
      stale/malformed payloads, 4s timeout, own-counter beacons), plus the existing
      reader lifecycle, speech segment, playback diagnostics and feedback suites.
      A real donation and refund still need to be observed once the webhook is connected.
- [ ] Record the LIVE launch timestamp under "Launch record" and populate the ledger
      table at each formal look.

## Verified live-goal setup
1. D1 `read-aloud-donations` is provisioned and bound in wrangler.toml:
   `730bedf9-04b2-499c-a792-f80a965ec6d4`. Reuse it; do not create a second ledger.
2. Schema has been initialized remotely with `schema.sql`. The initial empty
   database is not a verified opening balance; no donation data has been imported.
3. Run: npx wrangler secret put BMC_WEBHOOK_SECRET. Do not commit secret.
4. Deploy: npx wrangler deploy. Verify the Worker URL; the client expects
   https://read-aloud-donation-goal.ndaly111.workers.dev/goal.
5. Buy Me a Coffee -> Integrations -> Webhooks: register Worker /webhook,
   subscribe donation.created and donation.refunded; test event must not count.
6. Import this month's individual paid one-time USD payment facts into D1
   (id, original created_at Unix seconds, amount_cents, refunded 0/1).
   Include refunded payments; compare the sum of unrefunded payments with
   the dashboard. Do not store names, emails, messages or raw webhook bodies.
   Use the BMC payment data.id as the primary key, not the webhook event ID.
   Importing a verified opening ledger uses the same rows as future webhooks;
   a late refund therefore reduces the total and a retry adds nothing.
   Do not use a lump-sum baseline: it cannot handle individual late refunds.
7. Keep GOAL_B_USD=50 and GOAL_C_USD=100 fixed. Set GOAL_VERIFIED_MONTH to the
   reconciled UTC YYYY-MM and GOAL_DATA_VERIFIED to true. Redeploy and verify
   GET /goal returns ready:true and an accurate total. The experiment remains
   inactive until all other launch tasks are complete.
8. Verify the next real donation/retry/refund matches the dashboard.
   Donations in non-USD currencies and recurring subscription activity are
   NOT yet included in the goal API. Reconcile those externally and label
   the claim accurately. The database stores no supporter names/emails.
9. After completed-payment attribution is independently verified, set
   ATTRIBUTION_VERIFIED=true, EXPERIMENT_ENABLED=true and
   EXPERIMENT_LAUNCH_UTC to the actual launch timestamp, e.g. an ISO UTC value
   ending in Z. Redeploy and verify experiment_active:true. Record launch below.
   UTM parameters, link clicks and donation timestamps alone are not proof of
   payment-to-variant attribution. No such attribution is invented by this code.
10. On each new UTC month, import/reconcile the new opening ledger and set
   GOAL_VERIFIED_MONTH accordingly. Until then the existing appeal appears.
   Refunds remain attached to their original payment month, including late ones.
   Kill switches: EXPERIMENT_ENABLED=false stops allocation; GOAL_DATA_VERIFIED=false
   hides uncertain totals. Both require redeployment.

### Applying an early winner
After recording a valid decision from the review command and reviewing revenue
and guardrails, set `SUPPORT_ROLLOUT_VARIANT` to the selected `A`, `B` or `C`
and `EXPERIMENT_ENABLED=false` in `worker/donation-goal/wrangler.toml`, then
redeploy the Worker. Confirm `/goal` returns `experiment_active:false` and
the chosen `rollout_variant`, and check all visitors see that appeal regardless
of a previously saved assignment. This does not require a homepage deployment
or waiting until day 42. Keep the current-month ledger verified for B/C;
stale/unverified totals still fall back to the original appeal.

Monitor `donation_support_view` and `donation_support_click` for 14 days after
rollout; those events carry the same experiment/variant dimensions but must not
be included in the A/B/C test's exposure/click counts. The winner switch is an
operator action after a verified review; the site does not invent a winner or
fetch private analytics automatically. Leave it blank during the trial. To
restore the original appeal immediately, disable the experiment and set it to A.

Webhook contract: [official BMC specification](https://cdn.buymeacoffee.com/assets/integrations/bmc-webhooks-openapi.json).
Amounts are original gross USD gifts less full refunds, **before platform and
processing fees**; they are not net payouts. Memberships, non-USD gifts and partial
refunds without a documented amount cannot be inferred. Reconcile such cases
and disable the verified display if the supported aggregate becomes inaccurate.
Unknown/invalid payment facts receive 400, conflicting amounts/timestamps 409,
invalid signatures 401, oversize payloads 413 and temporary database failures 503.
BMC automatically disables delivery after repeated failures; inspect its delivery
history regularly. A dashboard test cannot change the public total.

## Metrics and decision rules
**Primary outcome (the one that decides this test): support-link click rate**, measured
as /event `click` counts divided by /event `view` counts, per variant. Numerator and
denominator come from the same event stream under equal 1/3 random allocation, so the
comparison is like-for-like. Repeat visits make these events non-independent, which makes
the Fisher p-value anti-conservative; the Bonferroni threshold plus a required 20% minimum
lift and a 30-click-per-arm floor stand in for that. A click is measured intent to support,
NOT revenue - before any rollout, check that the account's monthly total did not fall.

Secondary outcome, available ONLY if BMC ever exposes a completed-payment -> variant join:
unique completed donors per unique exposed user. Count a donor once in each arm; multiple
payments are not independent conversions. Report net USD per 1,000 unique exposed users
separately for A, B and C. A Fisher test of donor conversion does not establish
statistical significance for revenue. A verified donation winner outranks the click result.
Buy Me a Coffee documents a GA4 integration for page traffic, but its setup guide
does not promise completed-payment events or variant attribution. Connecting GA4
alone does not resolve that requirement: validate an actual completed-payment join.
Reference: [official GA4 setup guide](https://help.buymeacoffee.com/en/articles/3446099-how-do-i-add-google-analytics-to-buy-me-a-coffee).
Guardrails: playback starts/failures, consent errors, mobile usability,
reader feedback, and repeat visits.

GA4 events: donation_experiment_view; donation_experiment_click.
Properties: experiment_id; variant_id.
GA modeled/cookieless data may not be accurate unique users. Restrict the primary
analysis to verified comparable unique users (for example, consenting users with
validated cross-domain attribution). Do not divide donation counts by impression
events, clicks, modeled users or unrelated site traffic. Compare
consistent denominators and exclude tests; never send pasted text,
filenames or donor personal details.

**Attribution blocker, now closed as impossible:** The BMC webhook total is the aggregate
of ALL eligible account donations, regardless of site variant or outside source, and the
published webhook schema has no referrer/source/campaign/UTM field (every field enumerated
in the pre-launch checklist above). No payment can be joined to a variant. The donation
result is therefore permanently NA for this test, and the decision runs on click rate.
Do not re-litigate this without a new BMC field or a different payment processor.

Fixed formal looks after launch: day 7, 14, 28, and 42. Check basic
health on day 1 and review payment reconciliation every 2–3 days.
Start dates FROM ACTUAL DEPLOYMENT, not PR creation.

An active Codex thread follow-up, `review-read-aloud-donation-experiment`,
is scheduled for Wednesdays at 9 a.m. America/New_York for six runs.
It checks launch prerequisites while inactive and reports available verified
results after launch. The calendar schedule does not replace formal looks
measured from actual launch. Extend/reschedule it if deployment is delayed;
do not treat the end of six calendar reminders as six weeks of experiment data.

Stop immediately for false published totals, privacy issues,
misleading claims, consent regressions or playback failures.
For an early CLICK-RATE winner on a formal look (the live decision rule), require all of:
- At least 30 click events IN EACH arm.
- The candidate beats BOTH other variants by at least 20% in click rate.
- Two-sided Fisher exact p < 0.05/12 (approximately 0.004167) for BOTH candidate
  comparisons, with no material guardrail regressions.
- Both weekday/weekend traffic represented.
- The account's month-to-date donation total has not fallen versus the prior period.
  This is a sanity check on the click metric, not an attributed measurement.

For an early DONATION winner on a formal look (only if BMC attribution ever exists):
- Verified per-variant completed payment attribution and comparable
  unique exposure denominators.
- At least 15 unique completed donors IN EACH arm.
- The candidate beats BOTH other variants by at least 20% in donation conversion.
- Two-sided Fisher exact test p < 0.05/12 (approximately 0.004167) for BOTH
  candidate comparisons: four planned looks times three pairwise comparisons,
  with Bonferroni adjustment and no material guardrail regressions.
- Both weekday/weekend traffic represented.

If criteria are unmet: continue to next scheduled checkpoint; don't
stop on a partial look or an exciting graph. At 42 days declare inconclusive
if underpowered or attribution unavailable; default to the existing
less intrusive version and design the next smaller test. If a winner
is genuinely verified, roll it out, remove experiment allocation, preserve
accurate goal tracking, and monitor 14 more days.

## Ledger
Only real verified amounts go here; NA means missing attribution
(NOT zero).

| Review | Date | Decision |
|---|---|---|
| Launch | 2026-10-12 18:12:55.173 UTC | First enabled Worker deployment verified from Cloudflare history |
| +1 day | 2026-10-13 18:12:55.173 UTC | No verified QA review recorded here |
| Health check | 2026-10-14 | Live; continue; timing discrepancy recorded below |
| +7 days | 2026-10-19 18:12:55.173 UTC | Formal look 1 pending |
| +14 days | 2026-10-26 18:12:55.173 UTC | Formal look 2 pending |
| +28 days | 2026-11-09 18:12:55.173 UTC | Formal look 3 pending |
| +42 days | 2026-11-23 18:12:55.173 UTC | Final look pending; configured cutoff currently falls earlier |

Copy the following metrics table for each review and date it. Record unique
completed donors for conversion analysis; total payment count is separate.

| Variant | Appeal | Unique exposed | Click events | Unique completed donors | Net USD |
|---|---|---:|---:|---:|---:|
| A | Existing appeal | NA | NA | NA | NA |
| B | $50 goal | NA | NA | NA | NA |
| C | $100 goal | NA | NA | NA | NA |

Record all three comparison p-values and relative lifts (A/B, A/C, B/C) in
the review notes. Beating the control alone is insufficient to choose one
target over the other; similar goal results remain inconclusive.

## Reproducible review command

Save an operator-only JSON file outside the public site with this structure.
Replace timestamps and counts with verified data; null means missing, not zero.
`net_cents` is attributable USD revenue after refunds, using the same fee basis
for both arms. `clicks` counts click events and can exceed exposed users.

```json
{
  "launch_at": "THE EXPERIMENT_LAUNCH_UTC VALUE ACTUALLY DEPLOYED",
  "review_at": "ACTUAL ISO UTC REVIEW TIMESTAMP",
  "attribution_verified": false,
  "unique_counts_verified": false,
  "guardrails_ok": true,
  "weekday_weekend_represented": false,
  "variants": {
    "A": { "exposed": null, "clicks": null, "donors": null, "net_cents": null },
    "B": { "exposed": null, "clicks": null, "donors": null, "net_cents": null },
    "C": { "exposed": null, "clicks": null, "donors": null, "net_cents": null }
  }
}
```

Pull the counts straight from the experiment's own counters (operator machine, Cloudflare
login required). `exposed` is the `view` count and `clicks` is the `click` count per variant:

```powershell
cd C:/Users/ndaly/read-aloud-work/worker/donation-goal
npx wrangler d1 execute read-aloud-donations --remote --command "SELECT variant, event, SUM(count) AS n FROM experiment_events GROUP BY variant, event ORDER BY variant, event"
```

Use `rollout_view`/`rollout_click` rows only for post-rollout monitoring; never mix them
into the A/B/C counts. Leave `donors` and `net_cents` null - BMC cannot attribute payments.

Run `node scripts/review_donation_experiment.js <aggregate-review.json>`.
The command validates counts, calculates two-sided Fisher exact p-values for clicks and
(when supplied) donations, applies all three-comparison/four-look stopping criteria, and
prints a decision and next review timestamp calculated from the actual launch. It refuses
invalid denominators, refuses click counts that exceed exposure counts, reports
`click_rate_winner` only at a formal look under every criterion above, prefers a verified
`donation_conversion_winner` when attribution exists, and returns inconclusive after
day 42 when criteria remain unmet. A guardrail failure stops the experiment immediately.
Only formal day 7/14/28/42 reviews can choose a winner that beats both other variants; other runs
are health checks. Rollout still requires evaluating revenue and usability.

## Validation

Run with Node 24 (Worker tests use built-in SQLite):

```
node scripts/test_donation_goal.js
node scripts/e2e_donation_experiment.js
```

The browser check requires Playwright and installed Chromium/Edge. `EDGE_PATH`
can override the browser binary; `NODE_PATH` can point to bundled packages.
`DONATION_SCREENSHOT_DIR` optionally saves desktop/mobile screenshots outside
the site. All external service requests in these tests are intercepted.
SQL/signature tests cover real SQLite aggregation, duplicate deliveries,
imported-opening-payment refunds, refund-before-create, UTC month boundaries,
activation gates and a known Fisher exact result. Browser checks cover A/B/C,
fractional-dollar totals, blocked storage, consent changes, mobile widths,
stale/malformed data and a request timeout.

Activation checklist:
- Approved targets: B=$50 and C=$100, October 7, 2026. A retains the existing appeal.
- Verified ledger month, sum, reconciliation timestamp: NONE. B/C run in target-only mode.
- Attribution join mechanism: NONE AND IMPOSSIBLE (BMC schema has no source field).
- Measurement of record: Worker /event aggregate counters in D1 `experiment_events`.
  GA4 dimensions optional and unregistered.
- Live deployment date: homepage October 8, 2026; Worker PENDING (see Launch record).

## Draft release wording — approval pending

Appeal: “Help keep Read-Aloud free. Your support helps cover the cost of
running the service.” Button: “Support Read-Aloud.” The display identifies
the verified one-time USD scope and refunds.

Latest updates: “We’re testing a clearer way to support Read-Aloud. Some
visitors may see a monthly contribution goal; the tool remains free.”

The wording has been submitted for owner approval. Do not insert/publish
the Latest updates entry until approved under CLAUDE.md. The existing A
appeal also needs review of its “no tracking” claim before a live launch,
given the current cookieless analytics configuration.

## Live site and payment-flow inspection

October 7, 2026 — Inspected the rendered live homepage at
https://read-aloud.com/ and its existing support link. The slim cream/red
support strip sits below the navigation and above the reading tool. The
current homepage shows the original appeal without monthly progress.
At the time, the coff.ee short link resolved to the creator profile
https://buymeacoffee.com/readaloud, which links back to Read-aloud.com.
All three variants retain this existing payment destination. The $50/$100
figures are monthly fundraising targets; visitors select their own gift amount
on BMC. No checkout or payment was submitted during inspection.

The public support page offers optional monthly gifts and a membership.
These are outside the current one-time-USD meter's scope and require separate
reconciliation before inclusion. Public supporter counts and messages are not
a source of verified current-month dollar totals. The inspected public BMC
session is signed out; the payment ledger, dashboard webhook configuration,
account receipts and completed-donation attribution remain unverified.

December 27, 2026 — The short link returned HTTP 500 after a reader
reported a broken button. All homepage variants and the About page now
link directly to https://buymeacoffee.com/readaloud. The same support
form loaded in a new tab. Click counts during the outage may include
visitors who never reached the form. The outage start time is unknown.

## Backend deployment record

October 7, 2026 — Cloudflare CLI authentication confirmed the same account used
by Read-Aloud's feedback Worker. Created D1 `read-aloud-donations`, initialized
the schema and deployed `read-aloud-donation-goal` with all verification and
experiment enable switches false. Worker version:
`14427830-ca85-4e06-9515-531cf1cf0393`.

Verified live `GET /goal` returns HTTP 200 with `{"ready":false}`, `no-store`
and the expected allowed Read-Aloud origin; OPTIONS returns 204 with GET/OPTIONS.
Remote D1 query confirmed zero payment rows. That means no payment facts have
been imported, not that this month's donations are zero. BMC signing secret,
webhook delivery, opening ledger and completed-payment attribution remain pending.
No homepage deployment or launch timestamp was set. BMC is signed out in both
inspected browser sessions; a login tab was opened for the owner to continue.

## Launch record

Launch timestamp: `EXPERIMENT_LAUNCH_UTC = "2026-10-08T22:45:00Z"` is configured and
PR #51 is merged, so the homepage is deployed. **The experiment is not running until the
Worker is deployed.** Until then every visitor sees appeal A, because the client requires
the new `totals_verified` field that only the new Worker returns.

Remaining step, one command:

```powershell
cd C:/Users/ndaly/read-aloud-work/worker/donation-goal
npx wrangler deploy
```

No separate database migration is needed: the first `/event` write creates the
`experiment_events` counter table if it is missing, then retries. `schema.sql` stays the
canonical definition and the two must be kept identical.

Then confirm
`curl https://read-aloud-donation-goal.ndaly111.workers.dev/goal -H "Origin: https://read-aloud.com"`
returns `"ready":true`, `"experiment_active":true`, `"totals_verified":false` and
`"raised_cents":null`; load the homepage a few times to see all three appeals; and check the
counters move:

```powershell
npx wrangler d1 execute read-aloud-donations --remote --command "SELECT variant, event, SUM(count) AS n FROM experiment_events GROUP BY variant, event"
```

Record the real deploy time here and in the Ledger table if it differs materially from
the configured launch timestamp; formal looks are measured from the deploy.

Optional and independent of launch: install the BMC webhook secret and reconcile an
opening ledger (steps 3-8 of "Verified live-goal setup") to upgrade B/C from
target-only to a live progress meter. The experiment does not wait for it.

## Decision log
2026-10-13 — Added time-proximity donation matching (SECONDARY evidence only; click rate
still decides). The Worker now also writes each support click as (unix ts, variant) to D1
`click_times` — no identifiers. Pre-registered rule, fixed before any matched data exists:
a donation (BMC payment time, entered into `donations.created_at`) is attributed to arm X
only if every click in the 30 minutes before it came from arm X; clicks from two or more arms
in that window = AMBIGUOUS, no click in the window = UNMATCHED. Report matched / ambiguous /
unmatched counts and matched USD per arm; never impute ambiguous or unmatched donations.
Clicks before 2026-10-13 deploy have no timestamps, so earlier donations are UNMATCHED.

2026-10-08 — Removed every blocker that could not be cleared. (1) BMC's published
webhook schema was enumerated field by field: there is no referrer/source/campaign/UTM
field, so the "validate completed-payment attribution" prerequisite was unsatisfiable and
the test would never have launched. Donation results are now permanently NA and the PRIMARY
metric is support-click rate. (2) GA4 event-scoped custom dimensions are not retroactive,
need console access and are dropped by ad blockers, so the Worker now counts its own
aggregate exposures and clicks in D1 `experiment_events` — no console task, no lost
data, no identifiers. (3) B/C no longer need a reconciled ledger to run: without one they
state the target amount only and publish no raised figure, so the webhook/ledger work
upgrades the display later instead of blocking the launch. (4) The control strip's
"No ads, no tracking" claim was false — AdSense and GA4 both run on the homepage — and
was removed; privacy.html documents the counters and both goal display modes. Full unit,
SQLite, signature, browser and existing reader suites pass. Launch remains an owner action
(the two commands above).

2026-10-07 — Owner selected $50 and $100 targets in addition to the original
appeal. Updated allocation to equal thirds, the API and analytics variants,
the ledger and review input to include C, and early-stop correction to twelve
tests (three comparisons across four formal looks). A winner must beat both
other variants; no deployment or fabricated donation totals.

2026-10-07 — staged implementation and conservative stopping rules.
No public fundraiser progress or experiment exposure has been claimed.

2026-10-07 — Hardened the draft with individual-payment opening ledger,
explicit activation/attribution gates, UTC month verification, automatic
six-week cutoff, consent updates, a four-second fetch timeout, a reproducible
review command and passing SQLite/signature/browser checks. Existing reader
lifecycle, speech segments, diagnostics and browser playback checks also passed.
Created six weekly follow-ups in the current Codex thread. Deployment
still requires actual goal, signing secret, D1 ledger, attribution and approved
release wording; mock fixture amounts are never public production values.

2026-10-07 — Basic isolated checks: the client preserved A, rendered B when a
verified goal response was supplied, and left the page unassigned when the
feed was disabled. The Worker returned ready:false while unverified and an
aggregate response with a mock database when verified. These are MOCK checks,
not a live webhook/payment or browser end-to-end test.

## Scheduled review — October 14, 2026

Read-only production checks: PR #51 is MERGED (merged October 9 at 01:24:40 UTC),
not draft. The live /goal endpoint returned HTTP 200, ready:true,
experiment_active:true, totals_verified:true, no rollout variant and an October
aggregate of 1,567 cents. This is account-wide one-time USD support less refunds,
before fees; it does not identify which variant caused any payment.

Cloudflare deployment history and the first enabled version's bindings establish
October 12 at 18:12:55.173 UTC as the actual launch. That version is
eba3e76f-febc-4498-9db4-e9d961ee0e38; EXPERIMENT_ENABLED was true and
EXPERIMENT_LAUNCH_UTC was already set to the earlier October 8 date. The preceding
version was the disabled October 8 deployment. Counter rows first appear on
October 12. Later deployments were October 12 at 23:33:37.495 UTC and October 14
at 01:56:06.597 UTC. The pending-deployment text under Launch record above is
historical and superseded by these production checks.

The following raw counter snapshot was read directly from D1 during this review.
These are event counts, not verified unique visitors or unique clickers; test/bot
exclusion and reader guardrails were not independently verified in this run.

| Variant | Appeal | View events | Click events | Clicks / views | Unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|
| A | Existing appeal | 1,605 | 4 | 0.25% | NA | NA |
| B | $50 goal | 1,755 | 10 | 0.57% | NA | NA |
| C | $100 goal | 1,767 | 21 | 1.19% | NA | NA |

Decision: continue; no early winner. This is a health check before day 7, no arm
has reached the runbook's 30-click minimum, and the observed period has not yet
included a weekend. Per-variant completed-payment attribution and comparable
unique-exposure denominators remain unavailable. Do not infer either from
click timestamps, matched payment windows or the account-wide total.

The review CLI was not used to declare a conversion winner: the scheduled task
requires verified per-variant unique exposures, completed donors and revenue,
which are unavailable. The current CLI/runbook permits click-rate decisions;
the scheduled task still specifies donation-conversion stopping rules. Align
that review scope before a formal decision. Bonferroni correction and a click
floor do not establish independence for repeated view/click events.

Next formal look: October 19 at 2:12:55 p.m. America/New_York (18:12:55 UTC),
then October 26 at the same local time, November 9 and November 23 at 1:12:55 p.m.
(18:12:55 UTC after the daylight-saving transition). Correct the launch setting
to 2026-10-12T18:12:55.173Z and redeploy after checking other active work. Otherwise
the configured cutoff runs November 19 at 22:45 UTC instead of November 23 at
18:12:55.173 UTC. This review recorded the actual schedule but did not alter the
production configuration. No rollout, deployment, secret change or homepage
copy was performed during this review; existing approval requirements remain.

## Time-rotated restart — October 16, 2026
Owner decision (Nick): credit DONATIONS to an appeal, not just clicks. Buy Me a Coffee
payments carry no referrer, so per-visitor random assignment can never say which appeal a
donor saw. The appeal is now set by the clock instead: everyone sees the same appeal for a
whole UTC hour, and a donation is credited to the appeal that was live when it was made.

**Design.** `worker/donation-goal/src/schedule.mjs` (shared by the Worker and the report):
hours cycle A, B, C and each UTC day starts one step later than the day before. Every
appeal gets exactly 8 hours a day; over the 42 days each appeal covers every hour of the day
exactly 14 times and every weekday+hour pair exactly twice. The Worker publishes the current
appeal in `/goal` (`schedule_variant`); the page shows it, stores nothing, and clears the old
per-visitor key. Experiment id `support_goal_2026_10t`. Launch 2026-10-16T21:00:00Z (a slot
boundary), runs 42 days to 2026-11-27T21:00Z. Counts go to D1 `rotation_events`
(UTC hour index / variant / event / count, no identifiers); `/event` drops views/clicks whose
appeal is not the one scheduled this hour or the previous one (stale cached pages).

**Random-design data, archived (Oct 12 18:13Z - Oct 16, `experiment_events`, not pooled):**
views/clicks A 4,263/14 (0.33%), B 4,522/23 (0.51%), C 4,392/34 (0.77%). No donation could be
attributed (5 donations, $51.67; click-time logging began Oct 14 and matched none).

**Pre-registered decision rule (fixed before any rotated data exists).**
- Primary: unique payments per 1,000 views per appeal, payments credited by the UTC hour of
  the BMC payment time (`donations.created_at`; manual non-USD rows use the payment time).
  Refunded payments excluded.
- Test: two-sided exact conditional binomial test of the two arms' payment counts given their
  view split, for each pair. Formal looks on day 21 and day 42 only; Bonferroni alpha
  0.05/6 = 0.0083 per pair.
- Winner: at least 10 payments, at least 20% higher rate than BOTH others, and p < 0.0083
  against BOTH, with no guardrail regression and the month total not down. Otherwise continue;
  at day 42 with no winner the result is inconclusive and the existing appeal (A) stays.
- Reported, not tested: dollars per 1,000 views (one large gift dominates), click rate, and a
  sensitivity credit using the single appeal clicked in the 30 minutes before a payment.
- Known limit: a visitor who opens the page just before the hour turns and pays after it is
  credited to the next appeal; with ~1 payment a day this is rare noise, not bias.
- Power: at ~1 payment/day the test has ~14 payments per arm by day 42 - it detects only a
  large difference (roughly one appeal doubling another).

Report: `node scripts/donation_rotation_report.mjs` (reads live D1, prints the per-appeal table,
pairwise p-values and the decision for the current look).


## Scheduled review - October 21, 2026

Production checks were read-only. PR #51 remains MERGED. At 09:00:59 UTC the live
/goal endpoint returned HTTP 200, ready:true, experiment_active:true,
experiment_id:support_goal_2026_10t, schedule_variant:C, no rollout variant,
launch_at:2026-10-16T21:00:00.000Z and totals_verified:true. The verified October
account-wide total was 6,367 cents (one-time USD gifts less full refunds, before
fees). That total is not attributable revenue for any particular appeal.

The restart is confirmed by the live experiment id/launch setting and D1 rows.
Cloudflare's latest deployment was October 16 at 20:02:39.948 UTC, version
56a58ce8-5b84-4d60-ad09-f102b5a48842, preceding the scheduled 21:00 UTC launch.
The new rotation counters start at hour 497829, the October 16 21:00 UTC slot.
Do not pool the archived random-assignment experiment with this restarted test.
The old October 8 launch-date discrepancy no longer applies to the live setting.

Raw rotation_events snapshot, restricted to the restart through this review:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 4,487 | 20 | 0.45% | NA | NA | NA |
| B | $50 goal | 4,536 | 21 | 0.46% | NA | NA | NA |
| C | $100 goal | 4,350 | 33 | 0.76% | NA | NA | NA |

Separately, the donations ledger contains 2 unrefunded payments totaling 1,200
cents since the restart. These are account-wide payment counts, not unique
completed donors or verified appeal conversions. No timestamps, click windows
or the account total were used to infer payment-to-variant attribution.

Decision: continue; no conversion winner and no rollout. The restart is only
about 4.5 days old. Comparable unique-exposure counts, unique completed donors,
per-variant revenue and independently checked reader guardrails are unavailable.
The review_donation_experiment.js eligibility condition in this scheduled task
is not met, so it was not run. The rotation report was also not run: it assigns
payments by timestamp, which this scheduled task explicitly prohibits treating
as verified attribution. C's higher raw click rate is descriptive only.

Review schedule from the recorded October 16 21:00 UTC restart:

| Checkpoint | UTC | America/New_York |
|---|---|---|
| Day 7 (heartbeat's original schedule) | October 23, 21:00 | October 23, 5 p.m. EDT |
| Day 14 (heartbeat's original schedule) | October 30, 21:00 | October 30, 5 p.m. EDT |
| Day 21 (restart runbook's first formal look) | November 6, 21:00 | November 6, 4 p.m. EST |
| Day 28 (heartbeat's original schedule) | November 13, 21:00 | November 13, 4 p.m. EST |
| Day 42 (both schedules' final look) | November 27, 21:00 | November 27, 4 p.m. EST |

Next check: October 23 health checkpoint; the restarted runbook's first formal
decision is November 6. Align the heartbeat prompt and decision metric with the
restarted design before selecting any winner. The current heartbeat still
specifies equal random assignment and verified donor conversion at four looks;
the current runbook specifies hourly rotation and timestamp-credited payments
at two looks. The scheduled review did not silently change either rule set.
Only this local ledger entry was written; production, automation settings,
secrets, homepage wording and deployment approval requirements were unchanged.

## Restart 2026-10-21 (goals reset to $0)

The 10/16 time-rotated run was stopped at day 4.6. The progress meter summed every October
donation, including $51.67 given 10/12-10/14 before the run began, so appeal B's $50 goal
displayed as already met for the whole run and C opened at ~64% of $100. B could not test a
goal anyone was helping to reach.

Fix: `GOAL_COUNT_FROM_UTC` - the meter counts only donations made at or after that instant (and
still resets each calendar month). It replaces `GOAL_VERIFIED_MONTH`, which would also have
switched the meter off on Nov 1 mid-test. Both `GOAL_COUNT_FROM_UTC` and `EXPERIMENT_LAUNCH_UTC`
= 2026-10-21T11:47:00Z (started immediately; the report counts from the first full hour, 12:00Z, since hour buckets 11:00-11:47 hold the prior run). 42 days to 2026-12-02. Formal looks day 21 (2026-11-11) and day
42 only, same rule as above. Report script reads the new launch automatically.

Archived 10/16 run (2026-10-16T21:00Z to 2026-10-21T11:47Z), not pooled with the restart:

| Arm | Hours | Views | Clicks | Click% | Donations | Raised |
|---|---|---|---|---|---|---|
| A | 37 | 4593 | 22 | 0.48 | 0 | $0.00 |
| B | 36 | 4612 | 21 | 0.46 | 1 | $10.00 |
| C | 37 | 4444 | 33 | 0.74 | 1 | $2.00 |

## Scheduled review - October 28, 2026

Read-only production checks: PR #51 remains MERGED. At 09:04:41 UTC, /goal
returned HTTP 200, ready:true, experiment_active:true, experiment id
support_goal_2026_10t, schedule_variant:A, no rollout variant, launch_at
2026-10-21T11:47:00.000Z and totals_verified:true. The API raised_cents was
6,054. This is the October 21 restart's current-month support meter, not the
entire October total and not attributable revenue for any particular appeal.

The October 21 restart supersedes the October 16 run. Cloudflare history shows
version 19d20379-873e-41c1-92da-172246cfb3e6 deployed October 21 at 11:47:15.641
UTC, within 16 seconds of the recorded 11:47 launch. Local and live launch
settings agree. Do not pool this run with either archived predecessor.

D1 rotation_events snapshot restricted to the first complete restart hour
(October 21, 12:00 UTC, epoch hour 497940) through this review:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 8,282 | 41 | 0.50% | NA | NA | NA |
| B | $50 goal | 8,138 | 50 | 0.61% | NA | NA | NA |
| C | $100 goal | 8,340 | 46 | 0.55% | NA | NA | NA |

The unrefunded payment ledger contains 5 payments totaling 6,054 cents since
October 21 at 11:47 UTC, agreeing with the API's $60.54 meter. There were no
payments in the excluded 11:47-12:00 partial hour. These are payment counts,
not verified unique donors or verified appeal conversions. Payment records
were not assigned to variants by timestamps or click proximity. The BMC
account ledger and refund delivery were not independently reconciled in this
run, and reader guardrails were not independently checked.

Decision: continue; no early conversion winner and no rollout. At the start
of this review the restart was approximately 6.89 days old. Its day-7 point
is later today. B's small raw click-rate lead is descriptive only. The entire
run has just 5 payments, below even the restarted protocol's 10-payment
candidate floor; verified per-variant donor counts and unique exposure
denominators are still unavailable. The required data condition for
scripts/review_donation_experiment.js is not met, so it was not run. The
rotation report was not used to infer attribution because it assigns
payments by timestamp, which the heartbeat instructions prohibit.

Checkpoint dates calculated from the October 21 at 11:47 UTC restart:

| Checkpoint | UTC | America/New_York |
|---|---|---|
| Day 7 (heartbeat schedule) | October 28, 11:47 | October 28, 7:47 a.m. EDT |
| Day 14 (heartbeat schedule) | November 4, 11:47 | November 4, 6:47 a.m. EST |
| Day 21 (restart protocol's first formal look) | November 11, 11:47 | November 11, 6:47 a.m. EST |
| Day 28 (heartbeat schedule) | November 18, 11:47 | November 18, 6:47 a.m. EST |
| Day 42 (both schedules' final look) | December 2, 11:47 | December 2, 6:47 a.m. EST |

Next check: the day-7 checkpoint later today; next weekly heartbeat is due
November 4, before that day's 11:47 UTC checkpoint if its current firing time
continues. The restarted protocol's first formal decision is November 11,
not November 6, and the final decision is December 2, not November 27.
Align the heartbeat's original equal-assignment, four-look, verified-donor
rule with the current hourly-rotation, two-look protocol before selecting a
winner. No rule or payment-attribution assumption was silently changed here.
Only this local ledger entry was written. Production, automation settings,
secrets, homepage wording and deployment requirements were unchanged.

## Scheduled review - November 4, 2026

Production checks were read-only. PR #51 remains MERGED. At 09:02:04 UTC the
live /goal endpoint returned HTTP 200, ready:true, experiment_active:true,
experiment id support_goal_2026_10t, schedule_variant:B, no rollout variant,
launch_at:2026-10-21T11:47:00.000Z and totals_verified:true. November's meter
was 442 cents. The calendar-month reset did not stop the experiment.

D1 rotation_events snapshot from the first full restart hour (October 21,
12:00 UTC) through this review, excluding all archived predecessor runs:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 17,067 | 68 | 0.40% | NA | NA | NA |
| B | $50 goal | 16,810 | 102 | 0.61% | NA | NA | NA |
| C | $100 goal | 17,222 | 101 | 0.59% | NA | NA | NA |

The donations ledger has 6 unrefunded payments totaling 6,496 cents since the
October 21 11:47 UTC restart. November contains 1 unrefunded payment totaling
442 cents, matching the live November meter. Relative to the October 28
snapshot, that is one additional payment and $4.42. These are ledger payment
counts, not unique donor counts or verified appeal conversions. The API's
$4.42 is November-to-date, while $64.96 is the full restarted run's ledger
total; the different periods must not be confused.

Decision: continue; no early conversion winner and no rollout. B and C have
close raw click rates, and B does not lead C by the 20% minimum lift even
under the older click-based rule. The restarted run's 6 payments in total
are below its 10-payment candidate floor and cannot satisfy the heartbeat's
15-unique-donors-per-arm condition. Actual payment-to-variant attribution,
comparable unique exposure counts, per-variant revenue and independently
checked reader guardrails are unavailable. No per-variant payment totals
were inferred from timestamps, click proximity or account-wide donations.
Neither scripts/review_donation_experiment.js nor the timestamp-crediting
rotation report was used to declare a winner.

Review dates from the unchanged October 21 11:47 UTC restart:

| Checkpoint | UTC | America/New_York |
|---|---|---|
| Day 7 (heartbeat schedule) | October 28, 11:47 | October 28, 7:47 a.m. EDT |
| Day 14 (heartbeat schedule) | November 4, 11:47 | November 4, 6:47 a.m. EST |
| Day 21 (restart protocol's first formal look) | November 11, 11:47 | November 11, 6:47 a.m. EST |
| Day 28 (heartbeat schedule) | November 18, 11:47 | November 18, 6:47 a.m. EST |
| Day 42 (both schedules' final look) | December 2, 11:47 | December 2, 6:47 a.m. EST |

This review occurred before today's 11:47 UTC day-14 checkpoint, approximately
13.89 days into the restart, and is a health check. Next planned formal look
under the restarted runbook is November 11 at 6:47 a.m. EST. If the next
heartbeat again fires around 09:00 UTC, it precedes that checkpoint by about
2 hours 47 minutes and must not claim a completed day-21 look prematurely.

The automation file still specifies the original equal visitor allocation,
four-look donation-conversion rule and prohibition on timestamp attribution;
the live protocol is hourly rotation with formal looks at days 21 and 42.
A concise question was presented to the owner to choose whether future reviews
should continue requiring verified attribution or assess clearly labeled
hourly-block estimates. No answer was assumed and no analysis rule changed.
Also confirm the automation's six-occurrence calendar limit covers December 2;
it was created before both restarts and does not guarantee six weeks of
follow-ups measured from the latest restart. No automation settings were edited.

The ledger was updated locally only. No production deployment, rollout,
secret change or homepage wording change was performed. Existing wording
approval and deployment requirements remain in force.

## Scheduled review - November 11, 2026

Production checks were read-only. PR #51 remains MERGED. At 08:57:35 UTC the
live /goal endpoint returned HTTP 200, ready:true, experiment_active:true,
experiment id support_goal_2026_10t, schedule_variant:B, no rollout variant,
launch_at:2026-10-21T11:47:00.000Z and totals_verified:true. November's meter
was 1,442 cents. Local launch, enable and fixed $50/$100 target settings
still agree with the live endpoint.

D1 rotation_events snapshot restricted to the first full restart hour
(October 21, 12:00 UTC) through this review; prior runs are not pooled:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 25,940 | 94 | 0.36% | NA | NA | NA |
| B | $50 goal | 25,679 | 152 | 0.59% | NA | NA | NA |
| C | $100 goal | 26,118 | 154 | 0.59% | NA | NA | NA |

The ledger contains 7 unrefunded payments totaling 7,496 cents since the
October 21 at 11:47 UTC restart. November has 2 unrefunded payments totaling
1,442 cents, matching the live monthly meter. Since the November 4 snapshot,
that is one additional payment and $10.00. The $74.96 restarted-run total
and $14.42 November-to-date meter cover different periods. They are ledger
payment totals, not unique donor counts or verified appeal conversions.

Decision: continue; no early conversion winner, no rollout and no final
inconclusive verdict before day 42. B and C are nearly tied on raw click
rate and do not establish a single winning goal. With 7 payments in the
entire run, no candidate can meet even the restarted protocol's 10-payment
floor, and the heartbeat's 15 unique donors in every arm is also unmet.
Verified per-variant unique exposures, completed donors, attributable
revenue and independently checked reader guardrails remain unavailable.
No payment-to-variant attribution was inferred from timestamps, clicks,
click windows or the account-wide total. The eligibility condition for
scripts/review_donation_experiment.js is unmet, so it was not run. The
rotation report was not used because it credits payments by timestamps,
contrary to the current heartbeat's explicit attribution restriction.

Checkpoint dates from the recorded October 21 at 11:47 UTC restart:

| Checkpoint | UTC | America/New_York |
|---|---|---|
| Day 7 (heartbeat schedule) | October 28, 11:47 | October 28, 7:47 a.m. EDT |
| Day 14 (heartbeat schedule) | November 4, 11:47 | November 4, 6:47 a.m. EST |
| Day 21 (restart protocol's first formal look) | November 11, 11:47 | November 11, 6:47 a.m. EST |
| Day 28 (heartbeat schedule) | November 18, 11:47 | November 18, 6:47 a.m. EST |
| Day 42 (both schedules' final look) | December 2, 11:47 | December 2, 6:47 a.m. EST |

This review started at 08:57 UTC (3:57 a.m. EST), approximately 20.88 days
into the restart, before the formal day-21 checkpoint at 11:47 UTC today.
It is a health check and must not be presented as the completed day-21 look.
The next weekly checkpoint is November 18; the final look remains December 2.
If the final look is inconclusive, recommend returning to existing appeal A
and documenting a smaller follow-up test rather than choosing a winner.

The automation still carries its original equal-visitor, four-look,
verified-donor rules, while the runbook describes hourly rotation and
timestamp-credited payment estimates at days 21 and 42. The November 4
request for an owner choice of review method remains unanswered in this
thread; no alternative standard was assumed. Resolve that discrepancy
before choosing any winner. The automation file remains ACTIVE with its
original six-occurrence weekly limit and October 8 UTC creation time;
verify/extend follow-up coverage through December 2, since it predates the
October 21 restart. Automation settings were not changed in this review.

Only this local ledger entry was written. Production, deployments, secrets,
rollout settings and homepage wording were unchanged. Existing wording
approval and deployment requirements remain in force.

## Scheduled review - November 18, 2026

Production checks were read-only. PR #51 remains MERGED. At 09:04:05 UTC the
live /goal endpoint returned HTTP 200, ready:true, experiment_active:true,
experiment id support_goal_2026_10t, schedule_variant:A, no rollout variant,
launch_at:2026-10-21T11:47:00.000Z and totals_verified:true. November's meter
was 3,356 cents. Fixed goals remain B=$50 and C=$100; no configuration drift
was observed between the local launch settings and the live API.

D1 rotation_events snapshot restricted to the first complete restart hour
(October 21, 12:00 UTC) through this review, excluding prior archived runs:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 38,871 | 134 | 0.34% | NA | NA | NA |
| B | $50 goal | 36,930 | 185 | 0.50% | NA | NA | NA |
| C | $100 goal | 37,572 | 202 | 0.54% | NA | NA | NA |

The ledger contains 9 unrefunded payments totaling 9,410 cents since the
October 21 at 11:47 UTC restart. November contains 4 unrefunded payments
for 3,356 cents, matching the live November meter. Since the November 11
snapshot, the ledger added 2 payments and $19.14. The $94.10 full restarted
run total and $33.56 November-to-date meter refer to different periods.
They are payment totals, not verified unique donor counts or verified
appeal conversions. No payment was attributed to a variant using timestamps,
clicks, click windows or account-wide totals.

Decision: continue; no early conversion winner and no rollout. The entire
restarted run still has fewer than the new protocol's 10-payment candidate
minimum, and cannot satisfy the heartbeat's 15 unique donors in each arm.
C has the highest raw click rate, but its lift over B is below 20%; this is
not a clear overall winner even under the retired click-based criteria.
Per-variant verified unique exposures, completed donors, attributable
revenue and independently checked reader guardrails remain unavailable.
The eligibility condition for scripts/review_donation_experiment.js is not
met, so it was not run. The timestamp-crediting rotation report was not
used to infer conversions, as the current heartbeat explicitly forbids it.

Review dates from the recorded October 21 at 11:47 UTC restart:

| Checkpoint | UTC | America/New_York |
|---|---|---|
| Day 7 (heartbeat schedule) | October 28, 11:47 | October 28, 7:47 a.m. EDT |
| Day 14 (heartbeat schedule) | November 4, 11:47 | November 4, 6:47 a.m. EST |
| Day 21 (restart protocol's first formal look) | November 11, 11:47 | November 11, 6:47 a.m. EST |
| Day 28 (heartbeat schedule) | November 18, 11:47 | November 18, 6:47 a.m. EST |
| Day 42 (both schedules' final look) | December 2, 11:47 | December 2, 6:47 a.m. EST |

This review started at 09:03 UTC (4:03 a.m. EST), about 27.89 days into the
restart and before today's 11:47 UTC day-28 checkpoint. This snapshot must
not be presented as a completed day-28 formal look. The restarted hourly
protocol's next formal look is day 42, December 2 at 6:47 a.m. EST. A final
review must occur at or after that instant; if still inconclusive, recommend
returning to appeal A and a smaller follow-up test. It is premature to
make a final inconclusive decision or switch appeals during this review.

The automation's original verified-conversion, four-look instruction still
conflicts with the current hourly-rotation, two-look runbook. The owner's
review-method clarification requested November 4 is still absent from this
thread. No alternative attribution standard or analysis rule was assumed.
The automation file remains ACTIVE with the original six-occurrence weekly
limit, created October 8 UTC. This is the sixth observed weekly occurrence
(October 14, 21, 28; November 4, 11, 18); continued coverage on November 25
and December 2 is not assured. Next operational action is to arrange those
remaining checks, with December 2 at or after 11:47 UTC, and resolve the
analysis-method discrepancy before selecting a winner. The scheduled
read-only review did not change the automation's scope or schedule.

Only this local ledger entry was written. Production, deployment settings,
secrets, rollout controls and homepage wording were unchanged. Existing
copy-approval and deployment requirements remain in force.

## Scheduled review - December 2, 2026 (before final cutoff)

This is an early snapshot, NOT the completed day-42 review. The heartbeat fired
at 09:03 UTC, before the December 2 at 11:47 UTC cutoff (6:47 a.m. EST) for the
October 21 at 11:47 UTC restart. Final results must be captured after that cutoff.

Read-only production checks: /goal returned HTTP 200 at 09:03:58 UTC with
ready:true, experiment_active:true, totals_verified:true, experiment id
support_goal_2026_10t, schedule_variant:C, no rollout variant and launch_at
2026-10-21T11:47:00.000Z. The December meter was 1,403 cents. Fixed targets
remain B=$50 and C=$100. The GitHub connector independently confirmed PR #51
is merged (October 9); the local gh CLI's authentication failed, so its error
was not mistaken for a PR state change.

D1 rotation_events snapshot from the first complete restart hour (October 21
at 12:00 UTC) through this early review, without pooling archived earlier runs:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 66,101 | 187 | 0.28% | NA | NA | NA |
| B | $50 goal | 59,144 | 271 | 0.46% | NA | NA | NA |
| C | $100 goal | 59,468 | 308 | 0.52% | NA | NA | NA |

The ledger contains 16 unrefunded payments totaling 15,600 cents since the
October 21 at 11:47 UTC restart. December has 2 unrefunded payments totaling
1,403 cents, matching the API's monthly meter. Since the November 18 snapshot,
the ledger added 7 payments and $61.90. The $156.00 whole-run ledger total
and $14.03 December-to-date meter cover different periods. These are payment
totals, not unique donors or verified appeal conversions. No per-variant
payments or revenue were inferred from timestamps, clicks or the totals.

Decision for this early check: no verified conversion winner; await the actual
cutoff. The data condition for scripts/review_donation_experiment.js remains
unmet: comparable verified unique exposures, per-variant unique completed
donors, attributable revenue and independently checked reader guardrails
are unavailable. Do not replace those with raw click rates or timestamp
crediting. C has the highest raw click rate but its lift over B is below
20%; it is not a clear overall winner under the retired click rule either.

The original four-look dates from the actual restart are October 28,
November 4, November 18 and December 2, all at 11:47 UTC (October 28 at
7:47 a.m. EDT; the November/December dates at 6:47 a.m. EST). The restarted
rotation runbook's extra day-21 look was November 11. The final deadline
is unchanged: December 2 at 11:47 UTC, not this early 09:03 UTC check.

The stale recurring automation was updated through the supported automation
API to make a final follow-up later on December 2 after the cutoff, with
its calendar schedule expiring the same day. The update was confirmed ACTIVE.
Its prompt now identifies the actual hourly-rotation experiment and launch,
separates old runs, preserves the explicit prohibition on timestamp-based
verified attribution, and requests a final snapshot bounded by the real
cutoff. This is a factual/timing correction, not permission to use hourly
payment estimates or to change the stopping standard. No owner reply to
the November 4 methodology question has been assumed. The final follow-up
must delete the automation once the review is complete.

At the final look, if verified attribution is still unavailable, record
INCONCLUSIVE and recommend retaining/restoring appeal A, with a smaller
two-appeal follow-up that has verifiable donation attribution. Verify whether
the endpoint automatically ends enrollment; do not claim that all rendered
pages reverted without observing them. The final-hour counter bucket must
not mix post-cutoff events with experiment events; exclude or explicitly
identify that boundary if the aggregate bucket cannot be split.

The local ledger and the review automation were updated. No production
website deployment, rollout, secret or homepage wording was changed.
Existing copy-approval and deployment requirements remain in force.

## Final look - day 42, December 2, 2026 (after cutoff)

Run at 12:02 UTC, after the December 2 at 11:47 UTC cutoff, with
`node scripts/donation_rotation_report.mjs` (time-rotated restart protocol,
payments credited by the UTC hour of the payment time, counted from
October 21 at 12:00 UTC, earlier runs not pooled).

| Appeal | Hours | Views | Clicks | Click rate | Payments | Raised | Payments / 1k views | $ / 1k views |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| A existing appeal | 336 | 66,275 | 188 | 0.28% | 5 | $55.54 | 0.08 | 0.84 |
| B $50 goal | 335 | 59,249 | 271 | 0.46% | 10 | $89.71 | 0.17 | 1.51 |
| C $100 goal | 336 | 59,629 | 310 | 0.52% | 1 | $10.75 | 0.02 | 0.18 |

Total 16 payments, $156.00, matching the ledger. Pairwise exact tests
(needs p < 0.0083): A vs B 0.1947, A vs C 0.2227, B vs C 0.0062.

Decision under the pre-registered rule: INCONCLUSIVE, the existing appeal (A)
stays. B has 10 payments and a rate more than 20% above both others, and it
beats C at the required level, but it does not beat A (p = 0.19), so it is not
a winner. C is the one settled result: most clicks, fewest payments, and
significantly behind B.

State after cutoff: `/goal` at 12:02:50 UTC returned experiment_active:false,
schedule_variant:null, rollout_variant:null, so the rotation has ended on its
own. The rendered pages were not inspected in this look. No deployment, rollout
or wording change was made. Non-USD payments are only in the ledger if entered
by hand; none were reported for this run.

Proposed follow-up (not started, needs Nick's go): a two-appeal test, A against
B only, same hourly rotation and payment-time crediting. Dropping C puts half
of all hours on each appeal instead of a third.

## Final review - December 2, 2026 (after cutoff)

FINAL CONVERSION RESULT: INCONCLUSIVE. No donation-conversion or revenue winner
has been established. Recommend retaining/restoring the existing appeal A;
do not roll out either fundraising target as a proven monetization winner.

The experiment interval was October 21 at 11:47 UTC through December 2 at
11:47 UTC, exactly 42 days. The final review began after the deadline at
12:01 UTC (7:01 a.m. EST). Original four-look dates, measured from the
actual restart, were October 28, November 4, November 18 and December 2 at
11:47 UTC. The deployed hourly-rotation protocol's additional day-21 look
was November 11. The final conclusion does not change the pre-registered
stopping standard or treat earlier archived runs as part of this interval.

Verified at 12:01:28 UTC: /goal returned HTTP 200, ready:true,
experiment_active:false, schedule_variant:null, rollout_variant:null,
launch_at:2026-10-21T11:47:00.000Z, experiment id support_goal_2026_10t,
fixed goals B=5,000 cents/C=10,000 cents and totals_verified:true.
Enrollment ended automatically without a deployment. The December meter
was 1,403 cents. The GitHub connector confirmed PR #51 is closed and merged,
with its October 9 merge timestamp.

Final raw D1 event snapshot, excluding previous runs and ambiguous boundaries:

| Variant | Appeal | View events | Click events | Clicks / views | Verified unique exposed | Verified unique completed donors | Attributable revenue |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Existing appeal | 66,275 | 188 | 0.28% | NA | NA | NA |
| B | $50 goal | 59,144 | 271 | 0.46% | NA | NA | NA |
| C | $100 goal | 59,629 | 310 | 0.52% | NA | NA | NA |

Event boundary: October 21 at 12:00 UTC inclusive through December 2 at
11:00 UTC exclusive. The first 13 minutes after restart share an hour
bucket with the prior run and are excluded. The final 47 experiment
minutes share the 11:00-12:00 bucket with post-cutoff time; because those
aggregate rows cannot be split, that bucket is also excluded. It currently
contains 105 B view events and no recorded click events. They were not
silently counted as either all experiment traffic or all post-cutoff traffic.
The event table therefore covers complete unambiguous hours, not every
minute of the 42-day interval, and counts events rather than unique users.

Payment facts were separately queried over the exact experiment interval:
created_at >= October 21 at 11:47 UTC AND created_at < December 2 at 11:47 UTC,
refunded=0. The ledger contains 16 unrefunded payments totaling 15,600 cents
($156.00). December contributes 2 payments totaling 1,403 cents ($14.03),
matching the live monthly meter. These values are as-of-review ledger facts,
not verified unique donors, per-appeal conversions or attributable revenue;
late deliveries/refunds may later change the ledger. No payment was assigned
to an appeal using its timestamp, clicks, click proximity or the account total.

Missing decision inputs remain verified comparable per-variant unique
exposures, unique completed donors, attributable revenue and independently
checked reader guardrails. Thus scripts/review_donation_experiment.js was
not eligible to run. The timestamp-crediting rotation report was not used
as a substitute. With only 16 payments across the entire interval, the
original 15-unique-donors-in-every-arm requirement could not be satisfied
in any case. Raw clicks suggest greater support-link engagement for goal
appeals, but C's lift over B is below the original 20% requirement and
these event counts do not establish which appeal improved donations.
No comparison p-values or a statistical winner were fabricated.

Read-only public-source check: the live homepage references
/donation-experiment.js?v=20261021a, and both fetched successfully. Its
published script returns before applying B/C when experiment_active is
false and no rollout variant is set, leaving the original appeal on a
fresh load. This is source-level evidence only: no rendered browser page
was observed, and already-open pages were not inspected. Do not claim
that every visitor's visible page was changed or visually verified.

Next smaller test: compare A against one fixed goal appeal, using checkout
metadata or another independently validated payment-to-variant link before
launch. Freeze the targets, copy, meter baseline, review times and decision
metric in advance; use comparable unique exposure denominators. The goal
appeals' higher click counts can inform that next hypothesis, but are not
proof of increased donations. An hourly-block estimate would require a
separately agreed analysis standard and must remain labeled as an estimate.
No such owner approval was assumed in this review.

The final results were saved locally. No production deployment, secret,
rollout control or homepage wording was changed. Existing approval and
deployment requirements remain in force. This completes the scheduled
experiment review; retire the automation to prevent stale follow-ups.

Automation closure confirmed December 2, 2026: automation_update returned deleteStatus=deleted for review-read-aloud-donation-experiment. Scheduled follow-ups have stopped because the final review is complete.

## Round 2 - A vs B (launch December 2, 2026 at 15:00 UTC)

Nick approved on December 2 ("go") after the round-1 final look. Pre-registered
here before any round-2 data exists.

**Design.** Same hourly rotation and payment-time crediting as round 1, with the
$100 goal (C) dropped. Hours alternate A, B and each UTC day starts one step
later, so each appeal gets 12 hours a day and every weekday+hour pair shows each
appeal once every 14 days. Run: 84 days, 2026-12-02T15:00Z to 2027-02-24T15:00Z
(exactly balanced: 1,008 hours each, every hour of the day 42 times each, every
weekday+hour pair 6 times each). Wording, $50 target and monthly meter are
unchanged from round 1; the meter still counts each calendar month from the
1st (December's opens at $14.03). The experiment id `support_goal_2026_10t` is
reused because the site script pins it; round-2 data is separated by launch
time (`schedule.mjs` keeps the round-1 three-way schedule for earlier hours).
Config: `EXPERIMENT_LAUNCH_UTC` + `EXPERIMENT_DAYS = "84"` in wrangler.toml,
`ROUND2_LAUNCH_UTC` in schedule.mjs (the report refuses to run if they differ).

**Why 84 days.** Simulated on round-1 traffic (about 2,200 banner views per
appeal per day, about 0.2 payments per appeal per day): if B truly doubles A,
the test finds it 35% of the time at 42 days, 47% at 56, 66% at 84. If B is
only 1.5x A, even 84 days finds it about 27% of the time.

**Decision rule.**
- Primary: payments per 1,000 views, two-sided exact conditional binomial test
  (same test as round 1), one pair only.
- Looks: day 42 (2027-01-13 15:00Z), early stop only if p < 0.005; day 84
  (2027-02-24 15:00Z), p < 0.048. A proven winner also needs at least 10
  payments and a rate at least 20% above the other.
- Practical rule at day 84 if nothing is proven: keep the leader if it has at
  least 10 payments and a rate at least 20% above the other; otherwise keep A.
  This is a banner wording choice that can be reversed at no cost, so the
  money-weighted call is to keep the likely better appeal rather than default
  to A; the record must say "not proven" either way.
- Reported, not tested: dollars per 1,000 views, click rate, 30-minute
  click-credit sensitivity.

Report: `node scripts/donation_rotation_report.mjs` (now reads the arm list,
length and looks from the config). Kill switch unchanged:
`EXPERIMENT_ENABLED = "false"` and redeploy; everyone sees A.
