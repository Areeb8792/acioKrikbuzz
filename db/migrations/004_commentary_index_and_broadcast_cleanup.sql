-- Fast cache lookup across equivalent deliveries independent of innings/phase
-- and clean up unlinked synthetic upcoming broadcast showcase countdown.

CREATE INDEX IF NOT EXISTS idx_balls_fact_lookup
  ON balls (batter, bowler, runs, bat_runs, extras, extras_type, wicket, is_free_hit);

CREATE INDEX IF NOT EXISTS idx_ball_commentary_ai_match_seq
  ON ball_commentary (match_id, seq)
  WHERE source = 'ai';

UPDATE match_broadcasts
SET status = 'unavailable',
    scheduled_start = NULL,
    title = 'ICC Official Match Centre (Awaiting verified scheduled fixture)',
    match_title = 'ICC Global Events · Official Portal'
WHERE id = 'bc-icc-upcoming-showcase'
  AND external_match_id = 'ext-icc-global-upcoming';
