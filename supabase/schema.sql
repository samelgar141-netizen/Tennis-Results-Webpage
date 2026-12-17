-- =============================================================================
-- Tennis League Results — Supabase database
--
-- Paste this whole file into Supabase: SQL Editor → New query → Run.
-- It is safe to run again after changes (it only creates what is missing and
-- replaces functions/policies).
--
-- Security model
--   * Only emails in public.members can sign in (auth hook) and every table is
--     protected by Row Level Security, so a non-member who somehow signs in
--     still sees nothing.
--   * The browser can READ via RLS but can never write tables directly. All
--     writes go through the functions below, which check who is calling and
--     validate the score on the server.
--   * Emails are sent from inside the database (pg_net → Brevo API); the API
--     key lives encrypted in Supabase Vault, never in the website.
-- =============================================================================

create extension if not exists pg_net;

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

-- One row of league-wide settings.
create table if not exists public.league_settings (
  id             boolean primary key default true check (id),
  league_name    text    not null default 'Tennis League',
  current_season text    not null default to_char(current_date, 'YYYY'),
  site_url       text    not null default '',
  league_emails  text[]  not null default '{}',   -- told about confirmed / disputed results
  sender_email   text    not null default '',     -- verified sender in Brevo
  sender_name    text    not null default 'Tennis League'
);
insert into public.league_settings default values on conflict do nothing;

create table if not exists public.teams (
  id       text primary key check (id ~ '^[a-z0-9-]{1,40}$'),
  name     text not null unique,
  division text not null default 'Division 1',
  active   boolean not null default true
);

-- The allowlist: only these emails can sign in.
create table if not exists public.members (
  email     text primary key check (email = lower(email) and email like '%_@_%'),
  full_name text,
  role      text not null default 'viewer' check (role in ('admin', 'captain', 'viewer')),
  team_id   text references public.teams (id) on update cascade,
  constraint captain_needs_team check (role <> 'captain' or team_id is not null)
);

create table if not exists public.results (
  id             uuid primary key default gen_random_uuid(),
  season         text not null,
  division       text not null,
  match_date     date not null,
  home_team_id   text not null references public.teams (id) on update cascade,
  away_team_id   text not null references public.teams (id) on update cascade,
  winner_team_id text not null references public.teams (id) on update cascade,
  sets           jsonb not null,               -- [[home, away], [home, away], [home, away]?]
  status         text not null default 'pending'
                   check (status in ('pending', 'confirmed', 'disputed', 'void')),
  submitted_by   text not null,
  submitted_at   timestamptz not null default now(),
  responded_by   text,
  responded_at   timestamptz,
  dispute_reason text,
  constraint different_teams check (home_team_id <> away_team_id),
  constraint winner_played check (winner_team_id in (home_team_id, away_team_id))
);

-- A fixture can only have one live result (a disputed or void one can be re-entered).
create unique index if not exists results_one_live_per_fixture on public.results (
  season, least(home_team_id, away_team_id), greatest(home_team_id, away_team_id), match_date
) where status in ('pending', 'confirmed');
create index if not exists results_by_season on public.results (season, match_date desc);

-- Record of every email the database tried to send (admin-only).
create table if not exists public.email_log (
  id         bigserial primary key,
  created_at timestamptz not null default now(),
  result_id  uuid,
  kind       text not null,
  recipients text[] not null default '{}',
  subject    text,
  request_id bigint,        -- pg_net request id; see net._http_response for Brevo's reply
  note       text
);

-- Tidy emails typed into the dashboard ("  Jo@Example.com " -> "jo@example.com").
create or replace function public._normalise_member_email() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.email := lower(trim(new.email));
  return new;
end $$;
drop trigger if exists normalise_member_email on public.members;
create trigger normalise_member_email before insert or update on public.members
  for each row execute function public._normalise_member_email();

-- -----------------------------------------------------------------------------
-- Who is calling?
-- -----------------------------------------------------------------------------

-- The members row for the signed-in user (null if they are not on the list).
-- The email comes from Supabase's signed login token, so it can't be faked.
create or replace function public.current_member() returns public.members
language sql stable security definer set search_path = '' as $$
  select m.* from public.members m
  where m.email = lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members m
    where m.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  )
$$;

-- -----------------------------------------------------------------------------
-- Row Level Security: members can read; nobody writes directly
-- -----------------------------------------------------------------------------

alter table public.league_settings enable row level security;
alter table public.teams           enable row level security;
alter table public.members         enable row level security;
alter table public.results         enable row level security;
alter table public.email_log       enable row level security;

revoke all on public.league_settings, public.teams, public.members, public.results, public.email_log
  from anon, authenticated;

grant select on public.teams to authenticated;
drop policy if exists "Members can read teams" on public.teams;
create policy "Members can read teams" on public.teams
  for select to authenticated using (public.is_member());

-- Members may see their own row; admins see everyone.
grant select on public.members to authenticated;
drop policy if exists "Read own membership, admins read all" on public.members;
create policy "Read own membership, admins read all" on public.members
  for select to authenticated
  using (email = lower(coalesce(auth.jwt() ->> 'email', '')) or (public.current_member()).role = 'admin');

-- Results are readable by members, but not who submitted them (emails stay private).
grant select (id, season, division, match_date, home_team_id, away_team_id, winner_team_id, sets,
              status, submitted_at, responded_at, dispute_reason)
  on public.results to authenticated;
drop policy if exists "Members can read results" on public.results;
create policy "Members can read results" on public.results
  for select to authenticated using (public.is_member());

-- league_settings and email_log: no policies, so only the dashboard can see them.

-- -----------------------------------------------------------------------------
-- Score rules: two sets, then a championship tiebreak at one set all
-- (first to 10, 2 clear). Returns 'home' or 'away'; raises a readable error.
-- Mirrors js/scoring.js in the website.
-- -----------------------------------------------------------------------------

create or replace function public.score_winner(p_sets jsonb) returns text
language plpgsql immutable set search_path = '' as $$
declare
  n int; i int; h int; a int; hi int; lo int; home_sets int := 0;
begin
  if p_sets is null or jsonb_typeof(p_sets) <> 'array'
     or jsonb_array_length(p_sets) not between 2 and 3 then
    raise exception 'Please enter scores for sets 1 and 2.';
  end if;
  n := jsonb_array_length(p_sets);
  for i in 0 .. n - 1 loop
    if jsonb_typeof(p_sets -> i) <> 'array' or jsonb_array_length(p_sets -> i) <> 2
       or coalesce(p_sets -> i ->> 0, '') !~ '^\d{1,2}$'
       or coalesce(p_sets -> i ->> 1, '') !~ '^\d{1,2}$' then
      raise exception 'Scores must be whole numbers.';
    end if;
  end loop;

  for i in 0 .. 1 loop
    h := (p_sets -> i ->> 0)::int; a := (p_sets -> i ->> 1)::int;
    hi := greatest(h, a); lo := least(h, a);
    if not ((hi = 6 and lo <= 4) or (hi = 7 and lo in (5, 6))) then
      raise exception 'Set % score %-% isn''t valid (e.g. 6-4, 7-5 or 7-6).', i + 1, h, a;
    end if;
    if h > a then home_sets := home_sets + 1; end if;
  end loop;

  if home_sets <> 1 then
    if n = 3 then raise exception 'No championship tiebreak is played after a straight-sets win.'; end if;
    return case when home_sets = 2 then 'home' else 'away' end;
  end if;

  if n <> 3 then raise exception 'At one set all, please enter the championship tiebreak score.'; end if;
  h := (p_sets -> 2 ->> 0)::int; a := (p_sets -> 2 ->> 1)::int;
  hi := greatest(h, a); lo := least(h, a);
  if hi < 10 or hi - lo < 2 or (hi > 10 and hi - lo <> 2) then
    raise exception 'Championship tiebreak %-% isn''t valid: first to 10, 2 points clear (e.g. 10-8, 12-10).', h, a;
  end if;
  return case when h > a then 'home' else 'away' end;
end $$;

create or replace function public.score_text(p_sets jsonb) returns text
language sql immutable set search_path = '' as $$
  select string_agg(
    case when ord = 3 then '[' || (s ->> 0) || '-' || (s ->> 1) || ']' else (s ->> 0) || '-' || (s ->> 1) end,
    ', ' order by ord)
  from jsonb_array_elements(p_sets) with ordinality as t(s, ord)
$$;

-- -----------------------------------------------------------------------------
-- Email (Brevo transactional API, called asynchronously via pg_net)
-- -----------------------------------------------------------------------------

create or replace function public._esc(t text) returns text
language sql immutable set search_path = '' as $$
  select replace(replace(replace(replace(coalesce(t, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;')
$$;

create or replace function public._email_html(p_heading text, p_intro text, p_result public.results, p_footer text)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
  s public.league_settings; home text; away text; winner text;
begin
  select * into s from public.league_settings;
  select name into home from public.teams where id = p_result.home_team_id;
  select name into away from public.teams where id = p_result.away_team_id;
  select name into winner from public.teams where id = p_result.winner_team_id;
  return
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16241d">'
    || '<div style="background:#0f3d2e;color:#fff;padding:18px 24px;border-radius:12px 12px 0 0">'
    || '<div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#d9f24a">' || public._esc(s.league_name) || '</div>'
    || '<div style="font-size:22px;font-weight:bold;margin-top:4px">' || public._esc(p_heading) || '</div></div>'
    || '<div style="border:1px solid #dfe7e2;border-top:none;padding:20px 24px;border-radius:0 0 12px 12px">'
    || '<p style="margin:0 0 16px">' || public._esc(p_intro) || '</p>'
    || '<table style="border-collapse:collapse;width:100%;font-size:15px">'
    || '<tr><td style="padding:6px 0;color:#5d6b63">Date</td><td style="padding:6px 0">' || to_char(p_result.match_date, 'FMDay FMDD FMMonth YYYY') || '</td></tr>'
    || '<tr><td style="padding:6px 0;color:#5d6b63">Home</td><td style="padding:6px 0">' || public._esc(home) || '</td></tr>'
    || '<tr><td style="padding:6px 0;color:#5d6b63">Away</td><td style="padding:6px 0">' || public._esc(away) || '</td></tr>'
    || '<tr><td style="padding:6px 0;color:#5d6b63">Score</td><td style="padding:6px 0;font-weight:bold">' || public._esc(public.score_text(p_result.sets)) || ' <span style="font-weight:normal;color:#5d6b63">(home first)</span></td></tr>'
    || '<tr><td style="padding:6px 0;color:#5d6b63">Winner</td><td style="padding:6px 0;font-weight:bold">' || public._esc(winner) || '</td></tr>'
    || case when p_result.dispute_reason is not null
         then '<tr><td style="padding:6px 0;color:#5d6b63;vertical-align:top">Reason</td><td style="padding:6px 0">' || public._esc(p_result.dispute_reason) || '</td></tr>'
         else '' end
    || '</table>'
    || case when s.site_url <> ''
         then '<p style="margin:22px 0 6px"><a href="' || public._esc(s.site_url) || '" style="background:#0f3d2e;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;display:inline-block;font-weight:bold">Open the league site</a></p>'
         else '' end
    || '<p style="margin:16px 0 0;color:#5d6b63;font-size:13px">' || public._esc(p_footer) || '</p>'
    || '</div></div>';
end $$;

create or replace function public._send_email(p_kind text, p_result_id uuid, p_to text[], p_subject text, p_html text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  s public.league_settings; api_key text; req bigint; recipients text[];
begin
  select * into s from public.league_settings;
  recipients := array(select distinct lower(trim(x)) from unnest(p_to) x where coalesce(trim(x), '') <> '');
  begin
    select decrypted_secret into api_key from vault.decrypted_secrets where name = 'brevo_api_key' limit 1;
  exception when others then api_key := null;
  end;
  if api_key is null or s.sender_email = '' or cardinality(recipients) = 0 then
    insert into public.email_log (result_id, kind, recipients, subject, note)
    values (p_result_id, p_kind, recipients, p_subject,
            case when cardinality(recipients) = 0 then 'not sent: no recipients'
                 else 'not sent: email is not set up (brevo_api_key / sender_email)' end);
    return;
  end if;

  select net.http_post(
    url     := 'https://api.brevo.com/v3/smtp/email',
    headers := jsonb_build_object('api-key', api_key, 'content-type', 'application/json', 'accept', 'application/json'),
    body    := jsonb_build_object(
                 'sender', jsonb_build_object('email', s.sender_email, 'name', s.sender_name),
                 'to', (select jsonb_agg(jsonb_build_object('email', r)) from unnest(recipients) r),
                 'subject', p_subject,
                 'htmlContent', p_html)
  ) into req;
  insert into public.email_log (result_id, kind, recipients, subject, request_id, note)
  values (p_result_id, p_kind, recipients, p_subject, req, 'queued');
exception when others then
  -- Never let an email problem stop a result being saved.
  insert into public.email_log (result_id, kind, recipients, subject, note)
  values (p_result_id, p_kind, coalesce(recipients, '{}'), p_subject, 'error: ' || sqlerrm);
end $$;

-- -----------------------------------------------------------------------------
-- What the website calls
-- -----------------------------------------------------------------------------

-- The signed-in user's profile, or null if they are not on the members list.
create or replace function public.my_profile() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'email', m.email, 'fullName', m.full_name, 'role', m.role,
    'teamId', m.team_id, 'teamName', t.name, 'division', t.division)
  from public.members m left join public.teams t on t.id = m.team_id
  where m.email = lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function public.get_league() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s public.league_settings;
begin
  if not public.is_member() then raise exception 'You are not on the league members list.'; end if;
  select * into s from public.league_settings;
  return jsonb_build_object(
    'name', s.league_name,
    'currentSeason', s.current_season,
    'seasons', (select coalesce(jsonb_agg(x order by x desc), '[]'::jsonb)
                from (select distinct season x from public.results union select s.current_season) q));
end $$;

-- Winning captain logs a result. The winner is worked out from the score here.
create or replace function public.submit_result(p_opponent_id text, p_venue text, p_match_date date, p_sets jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  me public.members; mine public.teams; opp public.teams; s public.league_settings;
  r public.results; home text; away text; side text; winner text;
begin
  me := public.current_member();
  if me.email is null then raise exception 'You are not on the league members list.'; end if;
  if me.team_id is null or me.role not in ('captain', 'admin') then
    raise exception 'Only team captains can log results.';
  end if;
  if p_venue not in ('home', 'away') then raise exception 'Please choose home or away.'; end if;

  select * into mine from public.teams where id = me.team_id;
  select * into opp from public.teams where id = p_opponent_id and active;
  if opp.id is null then raise exception 'Please choose a valid opponent.'; end if;
  if opp.id = mine.id then raise exception 'You can''t play against your own team.'; end if;
  if opp.division <> mine.division then raise exception '% is in a different division.', opp.name; end if;
  if p_match_date is null or p_match_date > current_date + 1 or p_match_date < current_date - 366 then
    raise exception 'Please enter the date the match was played.';
  end if;

  if p_venue = 'home' then home := mine.id; away := opp.id; else home := opp.id; away := mine.id; end if;
  side := public.score_winner(p_sets);
  winner := case when side = 'home' then home else away end;
  if winner <> mine.id then
    raise exception 'That score is a win for %. The winning captain logs the result, and you''ll be asked to confirm it.', opp.name;
  end if;

  -- Stop a misbehaving account flooding opponents with confirmation emails.
  if (select count(*) from public.results
      where winner_team_id = mine.id and submitted_at > now() - interval '24 hours') >= 10 then
    raise exception 'Your team has logged 10 results in the last 24 hours. Please contact the league if you need to log more.';
  end if;

  select * into s from public.league_settings;
  begin
    insert into public.results (season, division, match_date, home_team_id, away_team_id, winner_team_id, sets, submitted_by)
    values (s.current_season, mine.division, p_match_date, home, away, winner,
            (select jsonb_agg(jsonb_build_array((x ->> 0)::int, (x ->> 1)::int)) from jsonb_array_elements(p_sets) x),
            me.email)
    returning * into r;
  exception when unique_violation then
    raise exception 'A result for % v % on that date has already been logged.',
      (select name from public.teams where id = home), (select name from public.teams where id = away);
  end;

  perform public._send_email('confirm_request', r.id,
    array(select email from public.members where team_id = opp.id and role in ('captain', 'admin')),
    'Please confirm: ' || mine.name || ' beat ' || opp.name,
    public._email_html('Please confirm this result',
      mine.name || ' have logged a win against your team. Please sign in to the league site to confirm it, or dispute it if something is wrong.',
      r, 'The result is not added to the league table until you confirm it.'));
  return r.id;
end $$;

-- Losing captain confirms or disputes.
create or replace function public.respond_to_result(p_result_id uuid, p_decision text, p_reason text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  me public.members; r public.results; loser text; s public.league_settings; winner_name text; loser_name text;
begin
  me := public.current_member();
  if me.email is null then raise exception 'You are not on the league members list.'; end if;
  if p_decision not in ('confirm', 'dispute') then raise exception 'Please choose confirm or dispute.'; end if;
  if p_decision = 'dispute' and coalesce(trim(p_reason), '') = '' then
    raise exception 'Please say what is wrong with the result.';
  end if;

  select * into r from public.results where id = p_result_id for update;
  if r.id is null then raise exception 'Result not found.'; end if;
  loser := case when r.winner_team_id = r.home_team_id then r.away_team_id else r.home_team_id end;
  if me.team_id is distinct from loser or me.role not in ('captain', 'admin') then
    raise exception 'Only the losing team''s captain can confirm this result.';
  end if;
  if r.status <> 'pending' then raise exception 'This result has already been %.', r.status; end if;

  update public.results set
    status = case when p_decision = 'confirm' then 'confirmed' else 'disputed' end,
    responded_by = me.email,
    responded_at = now(),
    dispute_reason = case when p_decision = 'dispute' then left(trim(p_reason), 1000) end
  where id = r.id
  returning * into r;

  select * into s from public.league_settings;
  select name into winner_name from public.teams where id = r.winner_team_id;
  select name into loser_name from public.teams where id = loser;

  perform public._send_email('result_' || r.status, r.id, s.league_emails,
    'Result ' || r.status || ': ' || winner_name || ' beat ' || loser_name,
    public._email_html(case when r.status = 'confirmed' then 'Result confirmed' else 'Result disputed' end,
      case when r.status = 'confirmed'
        then loser_name || ' have confirmed this result. It now counts in the league table.'
        else loser_name || ' have disputed this result. It will not count until the league resolves it.' end,
      r, 'Sent to the league contact address.'));
  perform public._send_email('result_' || r.status || '_winner', r.id,
    array(select email from public.members where team_id = r.winner_team_id and role in ('captain', 'admin')),
    'Your result was ' || r.status || ': ' || winner_name || ' v ' || loser_name,
    public._email_html(case when r.status = 'confirmed' then 'Your result is confirmed' else 'Your result was disputed' end,
      case when r.status = 'confirmed'
        then loser_name || ' confirmed your result. It now counts in the league table.'
        else loser_name || ' disputed your result. The league has been told and will be in touch.' end,
      r, 'You logged this result.'));
  return r.status;
end $$;

-- -----------------------------------------------------------------------------
-- Auth hook: refuse sign-ups from emails that aren't on the members list,
-- so no login code is ever emailed to a stranger.
-- Turn on in Authentication → Hooks → "Before User Created" → this function.
-- -----------------------------------------------------------------------------

create or replace function public.hook_before_user_created(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if exists (select 1 from public.members where email = lower(trim(event -> 'user' ->> 'email'))) then
    return '{}'::jsonb;
  end if;
  return jsonb_build_object('error', jsonb_build_object(
    'http_code', 403, 'message', 'This email is not on the league members list.'));
end $$;

-- -----------------------------------------------------------------------------
-- Function permissions (Postgres lets everyone run functions by default)
-- -----------------------------------------------------------------------------

revoke execute on function
  public._normalise_member_email(), public.current_member(), public.is_member(),
  public.score_winner(jsonb), public.score_text(jsonb), public._esc(text),
  public._email_html(text, text, public.results, text),
  public._send_email(text, uuid, text[], text, text),
  public.my_profile(), public.get_league(),
  public.submit_result(text, text, date, jsonb), public.respond_to_result(uuid, text, text),
  public.hook_before_user_created(jsonb)
from public, anon, authenticated;

grant execute on function public.my_profile()                                  to authenticated;
grant execute on function public.get_league()                                  to authenticated;
grant execute on function public.submit_result(text, text, date, jsonb)        to authenticated;
grant execute on function public.respond_to_result(uuid, text, text)           to authenticated;
-- Used inside the RLS policies above.
grant execute on function public.is_member()                                   to authenticated;
grant execute on function public.current_member()                              to authenticated;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;
