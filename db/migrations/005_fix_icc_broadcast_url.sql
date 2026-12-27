-- Replace broken ICC tournaments URL (HTTP 404) with official ICC.tv streaming hub
-- in both upgraded production databases and existing dev/test schemas.

UPDATE match_broadcasts
SET official_url = 'https://www.icc-cricket.com/ICC-tv',
    verified_at = now()
WHERE official_url = 'https://www.icc-cricket.com/tournaments'
   OR (id = 'bc-icc-upcoming-showcase' AND official_url <> 'https://www.icc-cricket.com/ICC-tv');
