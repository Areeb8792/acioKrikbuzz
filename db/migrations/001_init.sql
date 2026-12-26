CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan', 'admin')) DEFAULT 'fan',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'T20',
  team_a_name TEXT NOT NULL,
  team_a_code TEXT NOT NULL,
  team_b_name TEXT NOT NULL,
  team_b_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('live', 'innings_break', 'completed')),
  current_cycle INTEGER NOT NULL DEFAULT 1,
  current_innings INTEGER NOT NULL DEFAULT 1,
  last_seq INTEGER NOT NULL DEFAULT 0,
  next_due_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  leaderboard_version INTEGER NOT NULL DEFAULT 0,
  last_result TEXT,
  scoreboard_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS innings (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  innings_no INTEGER NOT NULL CHECK (innings_no IN (1, 2)),
  batting_team TEXT NOT NULL,
  batting_code TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  bowling_code TEXT NOT NULL,
  target INTEGER,
  runs INTEGER NOT NULL DEFAULT 0,
  wickets INTEGER NOT NULL DEFAULT 0,
  legal_balls INTEGER NOT NULL DEFAULT 0,
  extras_wide INTEGER NOT NULL DEFAULT 0,
  extras_noball INTEGER NOT NULL DEFAULT 0,
  striker TEXT,
  non_striker TEXT,
  bowler TEXT,
  is_free_hit BOOLEAN NOT NULL DEFAULT FALSE,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  result_text TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, cycle, innings_no)
);

CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  innings_no INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  legal_ball_in_over INTEGER NOT NULL,
  legal BOOLEAN NOT NULL,
  batter TEXT NOT NULL,
  non_striker TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs INTEGER NOT NULL,
  bat_runs INTEGER NOT NULL,
  extras INTEGER NOT NULL,
  extras_type TEXT NOT NULL CHECK (extras_type IN ('none', 'wide', 'noball')),
  wicket BOOLEAN NOT NULL,
  wicket_kind TEXT CHECK (wicket_kind IN ('bowled', 'caught')),
  dismissed_batter TEXT,
  is_free_hit BOOLEAN NOT NULL DEFAULT FALSE,
  score_runs_before INTEGER NOT NULL,
  score_wickets_before INTEGER NOT NULL,
  score_legal_balls_before INTEGER NOT NULL,
  score_runs_after INTEGER NOT NULL,
  score_wickets_after INTEGER NOT NULL,
  score_legal_balls_after INTEGER NOT NULL,
  provisional_commentary TEXT NOT NULL,
  committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_replay
  ON balls (match_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_balls_innings_over
  ON balls (match_id, cycle, innings_no, over_no, attempt_no);

CREATE INDEX IF NOT EXISTS idx_balls_batter
  ON balls (match_id, cycle, innings_no, batter);

CREATE INDEX IF NOT EXISTS idx_balls_bowler
  ON balls (match_id, cycle, innings_no, bowler);

CREATE TABLE IF NOT EXISTS overs (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  innings_no INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  started_at TIMESTAMPTZ,
  legal_count INTEGER NOT NULL DEFAULT 0,
  total_runs INTEGER NOT NULL DEFAULT 0,
  wickets INTEGER NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (match_id, cycle, innings_no, over_no)
);

CREATE TABLE IF NOT EXISTS predictions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  innings_no INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points INTEGER,
  actual_runs INTEGER,
  actual_bucket TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'void')) DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  UNIQUE (user_id, match_id, cycle, innings_no, over_no)
);

CREATE INDEX IF NOT EXISTS idx_predictions_settle
  ON predictions (match_id, cycle, innings_no, over_no, status);

CREATE INDEX IF NOT EXISTS idx_predictions_user
  ON predictions (match_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  client_nonce TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_idempotency
  ON chat_messages (match_id, user_id, client_nonce)
  WHERE client_nonce IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_match_recent
  ON chat_messages (match_id, created_at DESC, id);

CREATE TABLE IF NOT EXISTS ai_jobs (
  id UUID PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  task TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'leased', 'done', 'dead')) DEFAULT 'pending',
  lease_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq, task)
);

CREATE INDEX IF NOT EXISTS idx_ai_jobs_claim
  ON ai_jobs (state, lease_until, created_at);

CREATE TABLE IF NOT EXISTS ball_commentary (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  fact_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai', 'cached_ai', 'provisional')),
  model TEXT,
  prompt_tokens INTEGER,
  output_tokens INTEGER,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_ball_commentary_fact_hash
  ON ball_commentary (fact_hash, source)
  WHERE source = 'ai';

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  innings_no INTEGER NOT NULL,
  highlights_json JSONB NOT NULL,
  model TEXT,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, cycle, innings_no)
);
