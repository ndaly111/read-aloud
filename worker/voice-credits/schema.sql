-- Premium voice credits. Lives in the donation-goal Worker's D1 database; every table is voice_*.
-- voice_batches.email is the only personal data: kept to send receipts and recover lost codes.
-- Local:  npx wrangler d1 execute read-aloud-donations --local --file schema.sql
CREATE TABLE IF NOT EXISTS voice_codes (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL UNIQUE,   -- Stripe session that created it, or 'move:<uuid>'
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);

-- One row per purchase. livemode keeps Stripe test purchases from ever buying real audio.
CREATE TABLE IF NOT EXISTS voice_batches (
  session_id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  code_id INTEGER NOT NULL REFERENCES voice_codes (id),
  email TEXT NOT NULL,
  livemode INTEGER NOT NULL CHECK (livemode IN (0, 1)),
  payment_intent TEXT,
  chars INTEGER NOT NULL CHECK (chars > 0),
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  subtotal_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  refunded_at INTEGER,
  emailed_at INTEGER
);
CREATE INDEX IF NOT EXISTS voice_batches_code ON voice_batches (code_id);
CREATE INDEX IF NOT EXISTS voice_batches_email ON voice_batches (email);
CREATE INDEX IF NOT EXISTS voice_batches_payment ON voice_batches (payment_intent);

-- What each reading took from each batch. ref is the voice server's hash of voice + text, so the
-- same reading is charged once per REREAD_FREE_SECONDS (ledger.mjs). token names one charge: only its
-- holder can undo it. Deleting a row gives the characters back.
CREATE TABLE IF NOT EXISTS voice_spends (
  code_id INTEGER NOT NULL,
  ref TEXT NOT NULL,
  token TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES voice_batches (session_id),
  chars INTEGER NOT NULL CHECK (chars > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (token, batch_id)
);
CREATE INDEX IF NOT EXISTS voice_spends_ref ON voice_spends (code_id, ref, created_at);
CREATE INDEX IF NOT EXISTS voice_spends_time ON voice_spends (created_at);
-- A spend is provisional until the voice server confirms usable audio.
-- One hold covers every batch in the same charge.
CREATE TABLE IF NOT EXISTS voice_holds (
  token TEXT PRIMARY KEY,
  deadline INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS voice_holds_deadline ON voice_holds (deadline);
CREATE TRIGGER IF NOT EXISTS voice_spend_take AFTER INSERT ON voice_spends BEGIN
  UPDATE voice_batches SET remaining = remaining - NEW.chars WHERE session_id = NEW.batch_id;
END;
CREATE TRIGGER IF NOT EXISTS voice_spend_give AFTER DELETE ON voice_spends BEGIN
  UPDATE voice_batches SET remaining = remaining + OLD.chars WHERE session_id = OLD.batch_id;
END;

-- Refunds by payment, so a refund that arrives before its purchase still counts.
CREATE TABLE IF NOT EXISTS voice_refunds (
  payment_intent TEXT PRIMARY KEY,
  refunded_at INTEGER NOT NULL
);

-- Happy/frowny ratings of premium voices (12/20). One row per voice per rater; `who` is a salted
-- one-way hash of IP + voice (never the IP itself), so a reader can change their vote but not stack votes.
CREATE TABLE IF NOT EXISTS voice_ratings (
  voice TEXT NOT NULL,
  who TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score IN (-1, 1)),
  source TEXT NOT NULL,
  country TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (voice, who)
);

-- Buying-page funnel (12/20): hourly totals only, no identifiers. view = every page load,
-- visitor = first load per browser per day, checkout = Stripe checkout opened (counted server-side).
CREATE TABLE IF NOT EXISTS page_events (
  hour INTEGER NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, event)
);

-- A/B tests (12/22, src/ab.mjs): totals per version, no identifiers. ab_orders ties a Stripe checkout to the
-- versions its buyer saw.
CREATE TABLE IF NOT EXISTS ab_state (
  test TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,       -- reached its planned size without a winner; still running
  winner TEXT,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS ab_counts (
  test TEXT NOT NULL,
  variant TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (test, variant, event)
);
CREATE TABLE IF NOT EXISTS ab_orders (
  session_id TEXT NOT NULL,
  test TEXT NOT NULL,
  variant TEXT NOT NULL,
  PRIMARY KEY (session_id, test)
);
