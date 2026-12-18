-- Only non-personal transaction facts. Run remotely with wrangler d1 execute.
CREATE TABLE IF NOT EXISTS donations (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded IN (0, 1))
);
CREATE INDEX IF NOT EXISTS donations_month ON donations (created_at, refunded);

-- Aggregate experiment counters only: no identifiers, no per-visitor rows.
CREATE TABLE IF NOT EXISTS experiment_events (
  day TEXT NOT NULL,
  variant TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, variant, event)
);

-- Click timestamps for time-proximity donation matching: time + variant only, no identifiers.
CREATE TABLE IF NOT EXISTS click_times (
  ts INTEGER NOT NULL,
  variant TEXT NOT NULL
);

-- Time-rotated design (from Oct 16): aggregate counts per UTC hour index (hours since the
-- epoch) / variant / event. No identifiers. experiment_events above is the retired
-- per-visitor random design.
CREATE TABLE IF NOT EXISTS rotation_events (
  hour INTEGER NOT NULL,
  variant TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, variant, event)
);

-- Sonia paywall interest banner (12/18): per UTC day/item/event counts, no identifiers.
CREATE TABLE IF NOT EXISTS interest_counts (
  day TEXT NOT NULL,
  item TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, item, event)
);

-- One vote per network address: salted SHA-256 of the IP (salt in interest_salt), country code.
CREATE TABLE IF NOT EXISTS interest_votes (
  item TEXT NOT NULL,
  voter TEXT NOT NULL,
  country TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (item, voter)
);
CREATE TABLE IF NOT EXISTS interest_salt (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  salt TEXT NOT NULL
);
