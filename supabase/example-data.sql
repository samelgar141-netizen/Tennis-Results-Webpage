-- =============================================================================
-- Your league's teams, members and settings.
-- Edit the values below, then run this in Supabase: SQL Editor → New query → Run.
-- Afterwards you can manage everything in Table Editor instead.
-- =============================================================================

-- League settings (one row).
update public.league_settings set
  league_name    = 'Sutton & District Tennis League',
  current_season = '2027',
  site_url       = 'https://samelgar141-netizen.github.io/Tennis-Results-Webpage/',
  league_emails  = array['league-secretary@example.com'],  -- who hears about confirmed and disputed results
  sender_email   = 'your-verified-sender@example.com',     -- the sender you verified in Brevo
  sender_name    = 'Sutton & District Tennis League';

-- Teams. The id is a short permanent code (lower case, digits, hyphens). Don't change ids once results exist;
-- renaming a team (the name column) is fine at any time.
insert into public.teams (id, name, division) values
  ('sutton',   'Sutton Tennis Club', 'Division 1'),
  ('oakfield', 'Oakfield LTC',       'Division 1'),
  ('hillview', 'Hillview Racquets',  'Division 1')
on conflict (id) do update set name = excluded.name, division = excluded.division;

-- Members: the ONLY emails that can sign in.
--   role 'captain' (needs a team_id) can log wins and confirm results for that team
--   role 'viewer'  can see results only
--   role 'admin'   can see the full members list; give them a team_id too if they also captain
insert into public.members (email, full_name, role, team_id) values
  ('captain.sutton@example.com',   'Sam Example',   'captain', 'sutton'),
  ('captain.oakfield@example.com', 'Olly Example',  'captain', 'oakfield'),
  ('captain.hillview@example.com', 'Hana Example',  'captain', 'hillview'),
  ('secretary@example.com',        'League Admin',  'admin',   null)
on conflict (email) do update set full_name = excluded.full_name, role = excluded.role, team_id = excluded.team_id;
