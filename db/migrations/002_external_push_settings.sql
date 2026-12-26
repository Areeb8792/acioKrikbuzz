CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_matches (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  series TEXT,
  match_type TEXT NOT NULL DEFAULT 'T20',
  status_state TEXT NOT NULL CHECK (status_state IN ('live', 'scheduled', 'completed', 'delayed', 'stale')),
  status_text TEXT NOT NULL,
  venue TEXT,
  start_time TIMESTAMPTZ,
  teams_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  score_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_updated_at TIMESTAMPTZ,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_external_matches_status
  ON external_matches (status_state, fetched_at DESC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  match_id TEXT NOT NULL DEFAULT 'demo',
  notify_wickets BOOLEAN NOT NULL DEFAULT true,
  notify_innings BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_subs_match
  ON push_subscriptions (match_id, notify_wickets);

CREATE TABLE IF NOT EXISTS push_dispatch_log (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq, event_type)
);
