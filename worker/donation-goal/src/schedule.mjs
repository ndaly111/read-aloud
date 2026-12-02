// Time-rotated donation appeal schedule. Everyone sees the same appeal during a UTC hour,
// so a payment can be credited to the appeal that was live when it was made (Buy Me a
// Coffee payments carry no referrer).
//
// Round 1 (2026-10-21 to 12-02, closed): hours cycle A, B, C and each UTC day starts one
// step later than the day before - 8 hours a day each, balanced on hour of day and weekday
// over 42 days. Kept so the round-1 report still reproduces.
//
// Round 2 (from ROUND2_LAUNCH_UTC): A vs B only. Hours alternate A, B and each UTC day starts
// one step later, so each appeal gets 12 hours a day, each hour of the day flips appeal
// every day, and each weekday+hour pair shows each appeal once every 14 days - an 84-day
// run is exactly balanced on time of day and day of week.
//
// The experiment id is unchanged on purpose: the site's script pins it, and rounds are
// separated by launch time (rotation_events is keyed by UTC hour).
// Shared by the Worker and scripts/donation_rotation_report.mjs - change neither alone.
export const ROTATION_EXPERIMENT_ID = 'support_goal_2026_10t';
export const ROUND2_LAUNCH_UTC = '2026-12-02T15:00:00Z';
const ROUND2_START = Date.parse(ROUND2_LAUNCH_UTC);

// The UTC hour index (hours since the epoch) for a millisecond timestamp.
export const hourIndex = ms => Math.floor(ms / 3600000);

// Appeals in the rotation at a given time.
export const armsAt = ms => (ms >= ROUND2_START ? ['A', 'B'] : ['A', 'B', 'C']);

export function scheduledVariant(ms) {
  const hour = hourIndex(ms);
  const arms = armsAt(ms);
  return arms[(hour % 24 + Math.floor(hour / 24)) % arms.length];
}
