-- Allow match-specific moderated chat across both simulated matches and curated external/broadcast rooms
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_match_id_fkey;

CREATE TABLE IF NOT EXISTS match_broadcasts (
  id TEXT PRIMARY KEY,
  external_match_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('youtube', 'official_board', 'external_link')),
  source_name TEXT NOT NULL,
  channel_handle TEXT,
  video_id TEXT,
  embed_url TEXT,
  official_url TEXT NOT NULL,
  title TEXT NOT NULL,
  match_title TEXT NOT NULL,
  competition TEXT,
  teams_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('live', 'scheduled', 'completed', 'unavailable', 'restricted')),
  kind TEXT NOT NULL CHECK (kind IN ('live_stream', 'highlights', 'replay')) DEFAULT 'live_stream',
  is_embeddable BOOLEAN NOT NULL DEFAULT true,
  scheduled_start TIMESTAMPTZ,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_featured BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_broadcasts_status_start
  ON match_broadcasts (status, kind, scheduled_start ASC);

CREATE TABLE IF NOT EXISTS fan_preferences (
  id UUID PRIMARY KEY,
  user_id UUID UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT UNIQUE,
  favourite_teams_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  notify_match_start BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed verified official broadcaster directory entries cleanly (zero scraped/unofficial links)
INSERT INTO match_broadcasts (
  id, external_match_id, provider, source_name, channel_handle, video_id, embed_url, official_url,
  title, match_title, competition, teams_json, status, kind, is_embeddable, scheduled_start, is_featured
) VALUES
  (
    'bc-icc-upcoming-showcase',
    'ext-icc-global-upcoming',
    'external_link',
    'ICC Official Match Centre',
    '@ICC',
    NULL,
    NULL,
    'https://www.icc-cricket.com/tournaments',
    'ICC Official Live Broadcast Portal (Admin-curated stream pending toss)',
    'International Fixture · ICC Portal',
    'ICC Global Events',
    '["India","Australia"]'::jsonb,
    'scheduled',
    'live_stream',
    false,
    now() + interval '3 hours',
    true
  ),
  (
    'bc-bcci-rights-restricted',
    'ext-bcci-bilateral-rights',
    'external_link',
    'BCCI Official Portal',
    '@BCCI',
    NULL,
    NULL,
    'https://www.bcci.tv/videos',
    'BCCI Domestic & Bilateral Match Hub (Rights-managed external broadcast)',
    'India Bilateral Series · Official Broadcaster',
    'BCCI International & Domestic',
    '["India","England"]'::jsonb,
    'restricted',
    'live_stream',
    false,
    NULL,
    false
  ),
  (
    'bc-ca-highlights-hub',
    'ext-ca-highlights',
    'external_link',
    'Cricket Australia Official',
    '@cricketcomau',
    NULL,
    NULL,
    'https://www.cricket.com.au/videos',
    'Cricket Australia Official Match Highlights & Replay Archive',
    'Australian Summer & BBL · Official Highlights',
    'Cricket Australia / BBL',
    '["Australia","India"]'::jsonb,
    'completed',
    'highlights',
    false,
    NULL,
    false
  ),
  (
    'bc-ecb-highlights-hub',
    'ext-ecb-highlights',
    'external_link',
    'ECB Official Video Hub',
    '@ECB_cricket',
    NULL,
    NULL,
    'https://www.ecb.co.uk/video',
    'England & Wales Cricket Board Official Replay Library',
    'England Home Series · Official Highlights',
    'ECB International',
    '["England","Australia"]'::jsonb,
    'completed',
    'replay',
    false,
    NULL,
    false
  )
ON CONFLICT (id) DO NOTHING;
