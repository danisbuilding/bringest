-- Vibringdos — Friendsgiving potluck schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS hosts (
  id         TEXT PRIMARY KEY,
  host_key   TEXT NOT NULL UNIQUE,
  email      TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  slug        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  when_text   TEXT,
  location    TEXT,
  description TEXT,
  archived    INTEGER NOT NULL DEFAULT 0,
  -- Last write to this gathering or anything in it. Drives the three-year
  -- retention sweep. NULL on rows predating the column; the sweep falls back to
  -- created_at, so a backfill is not required for correctness.
  updated_at  TEXT,
  -- Optional floating local start, "YYYY-MM-DDTHH:MM", no zone. Only used to
  -- build a calendar file; when_text remains what guests read.
  starts_at   TEXT,
  -- Colour theme key; NULL = forest. See THEMES in index.html.
  theme       TEXT,
  -- Public path of the header image, e.g. /img/<event id>/<token>.jpg.
  -- NULL = no image, and the guest page top looks as it did before.
  -- The R2 key is this string without the leading slash.
  header_image TEXT,
  -- 1 = the host asked for guests to say whether their dish is hot or cold.
  -- Off by default. Added Dec 2026 with:
  --   ALTER TABLE events ADD COLUMN ask_temp INTEGER NOT NULL DEFAULT 0;
  ask_temp    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_host ON events(host_id);

CREATE TABLE IF NOT EXISTS items (
  id          TEXT PRIMARY KEY,
  event_id    TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  qty_needed  INTEGER NOT NULL DEFAULT 1,
  host_note   TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_event ON items(event_id, sort_order);

CREATE TABLE IF NOT EXISTS claims (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  guest_name  TEXT NOT NULL,
  qty_claimed INTEGER NOT NULL DEFAULT 1,
  guest_note  TEXT,
  dish_name    TEXT,        -- what the chef is actually bringing
  serve_temp   TEXT,        -- 'hot' | 'cold'
  serves       INTEGER,     -- how many people it feeds
  -- HOST-ONLY. Never appears in the public guest payload: it is excluded from
  -- the SELECT, not merely left unrendered by the client.
  note_to_host TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claims_item ON claims(item_id);

-- Per-IP write throttle counters. Rows are disposable; old buckets are swept
-- periodically by the API.
CREATE TABLE IF NOT EXISTS write_rate (
  id     TEXT PRIMARY KEY,  -- "<minute bucket>:<ip>"
  bucket INTEGER NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rate_bucket ON write_rate(bucket);

-- ---------------------------------------------------------------------------
-- Operator analytics, read by gossip.bringest.com. No titles, names, notes,
-- keys, page paths or IP addresses are stored in any of these.

-- Small key/value store. Holds the secret salt for visitor hashing.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- One row per visitor per day per kind of page. vid is a truncated SHA-256 of
-- salt + IP + user agent; the salt never changes, so a returning visitor keeps
-- the same vid and is counted once across any range.
CREATE TABLE IF NOT EXISTS visitor_days (
  day  TEXT NOT NULL,          -- YYYY-MM-DD, UTC
  vid  TEXT NOT NULL,
  kind TEXT NOT NULL,          -- home | host | guest | legal | other
  country TEXT,                -- ISO 3166 code from Cloudflare's IP lookup, e.g. MX
  region TEXT,                 -- e.g. Ciudad de México
  city TEXT,                   -- e.g. Mexico City; never finer than a city
  PRIMARY KEY (day, vid, kind)
) WITHOUT ROWID;

-- Page views per day, kind of page and referring domain ('' = direct).
CREATE TABLE IF NOT EXISTS page_views (
  day  TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref  TEXT NOT NULL DEFAULT '',
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, ref)
) WITHOUT ROWID;

-- Core Web Vitals as daily histograms: b is the value divided by the metric's
-- step (LCP 100ms, INP 8ms, CLS 0.01). p75 is computed from these.
CREATE TABLE IF NOT EXISTS vitals (
  day    TEXT NOT NULL,
  metric TEXT NOT NULL,        -- lcp | inp | cls
  b      INTEGER NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric, b)
) WITHOUT ROWID;

-- API requests per day and how many ended in a 5xx.
CREATE TABLE IF NOT EXISTS api_daily (
  day    TEXT PRIMARY KEY,
  total  INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0
);

-- What happened, when. Survives the deletion of what it describes.
CREATE TABLE IF NOT EXISTS activity_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL,      -- host_started | event_created | event_deleted | items_added | photo_added | signup | signup_removed
  host_id  TEXT,
  event_id TEXT,
  detail   TEXT                -- theme, a count; never user text
);
CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_log(at);

-- Hosts left out of every dashboard figure: the owner's own tests and demos.
CREATE TABLE IF NOT EXISTS excluded_hosts (
  host_id TEXT PRIMARY KEY,
  note    TEXT
);

-- Calls from AI agents through bringest.com/mcp (JBond), per day, tool and
-- outcome. Counts and time only: never arguments, results, keys or addresses.
CREATE TABLE IF NOT EXISTS agent_calls (
  day  TEXT NOT NULL,          -- YYYY-MM-DD, UTC
  tool TEXT NOT NULL,          -- create_event | add_items | remove_item | get_event | list_events
  ok   INTEGER NOT NULL,       -- 1 = succeeded, 0 = returned an error
  n    INTEGER NOT NULL DEFAULT 0,
  ms   INTEGER NOT NULL DEFAULT 0,  -- summed handler time
  PRIMARY KEY (day, tool, ok)
) WITHOUT ROWID;
