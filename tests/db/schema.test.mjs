// Security and behaviour tests for supabase/schema.sql against a local Postgres.
//
//   PGHOST=/var/run/postgresql PGPORT=5432 node --test tests/db/
//
// Each test acts as a particular signed-in user by setting the same role and
// token claims Supabase sets for real requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const here = new URL('.', import.meta.url);
const DB = 'tennis_test';
const admin = new pg.Client({ database: 'postgres', user: 'postgres' });
let db;

const LEAGUE = 'league@example.test';
const members = {
  sutton: 'a@sutton.test', oakfield: 'b@oakfield.test', oakfield2: 'b2@oakfield.test',
  hillview: 'c@hillview.test', riverside: 'r@riverside.test', viewer: 'viewer@x.test', admin: 'admin@x.test'
};

async function as(email, sql, params = []) {
  await db.query('begin');
  try {
    if (email === 'anon') await db.query('set local role anon');
    else {
      await db.query('set local role authenticated');
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ email, role: 'authenticated' })]);
    }
    const res = await db.query(sql, params);
    await db.query('commit');
    return res;
  } catch (e) {
    await db.query('rollback');
    throw e;
  }
}
const sent = async () => (await db.query('select * from net.sent order by id')).rows;
const clearSent = () => db.query('delete from net.sent; delete from public.email_log');
const submit = (email, opp, venue, date, sets) =>
  as(email, 'select public.submit_result($1, $2, $3, $4::jsonb) as id', [opp, venue, date, JSON.stringify(sets)]);
const respond = (email, id, decision, reason) =>
  as(email, 'select public.respond_to_result($1, $2, $3) as status', [id, decision, reason]);
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

before(async () => {
  await admin.connect();
  await admin.query(`drop database if exists ${DB}`);
  await admin.query(`create database ${DB}`);
  db = new pg.Client({ database: DB, user: 'postgres' });
  await db.connect();
  await db.query(readFileSync(new URL('supabase-stub.sql', here), 'utf8'));
  const schema = readFileSync(new URL('../../supabase/schema.sql', here), 'utf8')
    .replace(/^create extension if not exists pg_net;$/m, '-- (pg_net is stubbed in tests)');
  await db.query(schema);
  await db.query(schema); // must be safe to run twice
  await db.query(`
    update public.league_settings set league_name = 'Test League', current_season = '2026',
      site_url = 'https://league.example/', league_emails = '{${LEAGUE}}',
      sender_email = 'sender@example.test', sender_name = 'Test League';
    insert into vault.store values ('brevo_api_key', 'xkeysib-test');
    insert into public.teams (id, name, division) values
      ('sutton', 'Sutton TC', 'Division 1'), ('oakfield', 'Oakfield <b>TC</b>', 'Division 1'),
      ('hillview', 'Hillview', 'Division 1'), ('riverside', 'Riverside', 'Division 2');
    insert into public.members (email, role, team_id) values
      ('  A@Sutton.test ', 'captain', 'sutton'), ('b@oakfield.test', 'captain', 'oakfield'),
      ('b2@oakfield.test', 'captain', 'oakfield'), ('c@hillview.test', 'captain', 'hillview'),
      ('r@riverside.test', 'captain', 'riverside'), ('viewer@x.test', 'viewer', null),
      ('admin@x.test', 'admin', null);
  `);
});

after(async () => { await db?.end(); await admin.query(`drop database if exists ${DB}`); await admin.end(); });

test('member emails are normalised to lower case', async () => {
  const { rows } = await db.query(`select email from public.members where team_id = 'sutton'`);
  assert.equal(rows[0].email, members.sutton);
});

test('signed-out visitors can read nothing and call nothing', async () => {
  await assert.rejects(as('anon', 'select * from public.teams'), /permission denied/);
  await assert.rejects(as('anon', 'select id from public.results'), /permission denied/);
  await assert.rejects(as('anon', 'select public.my_profile()'), /permission denied/);
  await assert.rejects(submit('anon', 'oakfield', 'home', daysAgo(1), [[6, 1], [6, 1]]), /permission denied/);
});

test('a signed-in stranger (not on the members list) sees nothing', async () => {
  const who = 'stranger@evil.test';
  assert.equal((await as(who, 'select * from public.teams')).rowCount, 0);
  assert.equal((await as(who, 'select id from public.results')).rowCount, 0);
  assert.equal((await as(who, 'select * from public.members')).rowCount, 0);
  assert.equal((await as(who, 'select public.my_profile() p')).rows[0].p, null);
  await assert.rejects(as(who, 'select public.get_league()'), /not on the league members list/);
  await assert.rejects(submit(who, 'oakfield', 'home', daysAgo(1), [[6, 1], [6, 1]]), /not on the league members list/);
});

test('members can read teams and their own profile, but not private tables', async () => {
  const v = members.viewer;
  assert.equal((await as(v, 'select * from public.teams')).rowCount, 4);
  const p = (await as(v, 'select public.my_profile() p')).rows[0].p;
  assert.deepEqual([p.email, p.role, p.teamId], [v, 'viewer', null]);
  assert.equal((await as(v, 'select * from public.members')).rowCount, 1, 'only own row');
  await assert.rejects(as(v, 'select * from public.league_settings'), /permission denied/);
  await assert.rejects(as(v, 'select * from public.email_log'), /permission denied/);
  await assert.rejects(as(v, 'select submitted_by from public.results'), /permission denied/);
  const league = (await as(v, 'select public.get_league() l')).rows[0].l;
  assert.deepEqual(league, { name: 'Test League', currentSeason: '2026', seasons: ['2026'] });
});

test('admins can see the whole members list', async () => {
  assert.equal((await as(members.admin, 'select * from public.members')).rowCount, 7);
});

test('nobody can write tables directly, not even captains', async () => {
  const a = members.sutton;
  await assert.rejects(as(a, `insert into public.results (season, division, match_date, home_team_id, away_team_id,
    winner_team_id, sets, submitted_by) values ('2026','Division 1', now(), 'sutton','oakfield','sutton','[[6,0],[6,0]]','x')`),
  /permission denied/);
  await assert.rejects(as(a, `update public.teams set name = 'hacked'`), /permission denied/);
  await assert.rejects(as(a, `insert into public.members (email, role) values ('friend@x.test', 'admin')`), /permission denied/);
  await assert.rejects(as(a, `select public._send_email('x', null, '{a@b.c}', 'spam', 'spam')`), /permission denied/);
});

test('only captains can log results', async () => {
  await assert.rejects(submit(members.viewer, 'oakfield', 'home', daysAgo(1), [[6, 1], [6, 1]]), /Only team captains/);
});

test('the losing captain cannot log the result', async () => {
  await assert.rejects(submit(members.oakfield, 'sutton', 'away', daysAgo(2), [[6, 1], [6, 1]]),
    /win for Sutton TC\. The winning captain logs the result/);
});

test('bad input is rejected on the server', async () => {
  const a = members.sutton;
  await assert.rejects(submit(a, 'riverside', 'home', daysAgo(1), [[6, 1], [6, 1]]), /different division/);
  await assert.rejects(submit(a, 'sutton', 'home', daysAgo(1), [[6, 1], [6, 1]]), /own team/);
  await assert.rejects(submit(a, 'nobody', 'home', daysAgo(1), [[6, 1], [6, 1]]), /valid opponent/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(-5), [[6, 1], [6, 1]]), /date the match was played/);
  await assert.rejects(submit(a, 'oakfield', 'sideways', daysAgo(1), [[6, 1], [6, 1]]), /home or away/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), [[6, 5], [6, 1]]), /Set 1 score 6-5 isn't valid/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), [[6, 4], [3, 6]]), /championship tiebreak/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), [[6, 4], [3, 6], [10, 9]]), /first to 10/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), [[6, 4], [6, 3], [10, 8]]), /straight-sets/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), [['6', 'x'], [6, 3]]), /whole numbers/);
  await assert.rejects(submit(a, 'oakfield', 'home', daysAgo(1), { evil: true }), /sets 1 and 2/);
});

let firstId;
test('the winning captain logs a result and the losing captains are emailed', async () => {
  await clearSent();
  firstId = (await submit(members.sutton, 'oakfield', 'home', daysAgo(3), [[6, 4], [3, 6], [10, 8]])).rows[0].id;
  const r = (await as(members.viewer, 'select * from public.results where id = $1', [firstId]).catch(() => null))
    ?? null;
  assert.equal(r, null, 'select * is refused because of the private column');
  const row = (await as(members.viewer, `select status, winner_team_id, sets, season, division from public.results where id = $1`, [firstId])).rows[0];
  assert.deepEqual(row, { status: 'pending', winner_team_id: 'sutton', sets: [[6, 4], [3, 6], [10, 8]], season: '2026', division: 'Division 1' });

  const mails = await sent();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(mails[0].headers['api-key'], 'xkeysib-test');
  assert.deepEqual(mails[0].body.to.map((t) => t.email).sort(), [members.oakfield, members.oakfield2].sort());
  assert.match(mails[0].body.subject, /Please confirm: Sutton TC beat Oakfield <b>TC<\/b>/);
  assert.match(mails[0].body.htmlContent, /Oakfield &lt;b&gt;TC&lt;\/b&gt;/, 'team names are HTML-escaped');
  assert.doesNotMatch(mails[0].body.htmlContent, /<b>TC/);
  assert.match(mails[0].body.htmlContent, /6-4, 3-6, \[10-8\]/);
  assert.match(mails[0].body.htmlContent, /href="https:\/\/league.example\/"/);
});

test('the same match cannot be logged twice', async () => {
  await assert.rejects(submit(members.sutton, 'oakfield', 'away', daysAgo(3), [[1, 6], [1, 6]]), /already been logged/);
});

test('only a captain of the losing team can respond', async () => {
  await assert.rejects(respond(members.sutton, firstId, 'confirm'), /losing team's captain/);
  await assert.rejects(respond(members.hillview, firstId, 'confirm'), /losing team's captain/);
  await assert.rejects(respond(members.viewer, firstId, 'confirm'), /losing team's captain/);
  await assert.rejects(respond(members.admin, firstId, 'confirm'), /losing team's captain/);
  await assert.rejects(respond(members.oakfield, firstId, 'dispute', '  '), /what is wrong/);
  await assert.rejects(respond(members.oakfield, firstId, 'maybe'), /confirm or dispute/);
  await assert.rejects(as(members.oakfield, `update public.results set status = 'confirmed'`), /permission denied/);
});

test('confirming emails the league and the winning captain, and is final', async () => {
  await clearSent();
  assert.equal((await respond(members.oakfield2, firstId, 'confirm')).rows[0].status, 'confirmed');
  const mails = await sent();
  assert.deepEqual(mails.map((m) => m.body.to.map((t) => t.email)), [[LEAGUE], [members.sutton]]);
  assert.match(mails[0].body.subject, /^Result confirmed: Sutton TC beat Oakfield/);
  await assert.rejects(respond(members.oakfield, firstId, 'dispute', 'late change'), /already been confirmed/);
});

test('a disputed result emails the league and can be re-entered', async () => {
  await clearSent();
  const id = (await submit(members.hillview, 'sutton', 'away', daysAgo(5), [[6, 7], [5, 7]])).rows[0].id;
  assert.equal((await respond(members.sutton, id, 'dispute', 'It was 6-7 in the first set')).rows[0].status, 'disputed');
  const mails = await sent();
  assert.equal(mails.length, 3);
  assert.match(mails[1].body.htmlContent, /It was 6-7 in the first set/);
  const again = await submit(members.hillview, 'sutton', 'away', daysAgo(5), [[6, 7], [4, 6]]);
  assert.ok(again.rows[0].id);
});

test('a result is still saved when email is not set up, and the problem is logged', async () => {
  await db.query(`delete from vault.store`);
  await clearSent();
  const id = (await submit(members.hillview, 'oakfield', 'home', daysAgo(6), [[6, 0], [6, 0]])).rows[0].id;
  assert.ok(id);
  assert.equal((await sent()).length, 0);
  const log = (await db.query(`select note from public.email_log`)).rows;
  assert.match(log[0].note, /email is not set up/);
  await db.query(`insert into vault.store values ('brevo_api_key', 'xkeysib-test')`);
});

test('a team cannot flood opponents with more than 10 results a day', async () => {
  await db.query(`insert into public.results (season, division, match_date, home_team_id, away_team_id, winner_team_id, sets, submitted_by, status)
    select '2026', 'Division 1', current_date - g, 'hillview', 'sutton', 'hillview', '[[6,0],[6,0]]', 'c@hillview.test', 'void'
    from generate_series(20, 29) g`);
  await assert.rejects(submit(members.hillview, 'sutton', 'home', daysAgo(40), [[6, 0], [6, 0]]), /10 results in the last 24 hours/);
  await db.query(`delete from public.results where status = 'void'`);
});

test('sign-up hook only lets members create an account', async () => {
  const call = async (email) => {
    await db.query('begin; set local role supabase_auth_admin');
    try {
      return (await db.query('select public.hook_before_user_created($1::jsonb) r', [JSON.stringify({ user: { email } })])).rows[0].r;
    } finally { await db.query('rollback'); }
  };
  assert.deepEqual(await call(members.sutton), {});
  assert.deepEqual(await call('B@Oakfield.test'), {});
  assert.deepEqual(await call('stranger@evil.test'),
    { error: { http_code: 403, message: 'This email is not on the league members list.' } });
  await assert.rejects(as(members.viewer, `select public.hook_before_user_created('{}')`), /permission denied/);
});

test('server score rules match the website rules', async () => {
  const vm = await import('node:vm');
  const ctx = { window: {} };
  vm.runInNewContext(readFileSync(new URL('../../js/scoring.js', here), 'utf8')
    .replace(/^export /gm, ''), ctx);
  const cases = [
    [[6, 4], [6, 3]], [[4, 6], [5, 7]], [[7, 6], [7, 5]], [[6, 4], [3, 6], [10, 8]], [[6, 4], [3, 6], [8, 10]],
    [[6, 4], [3, 6], [12, 10]], [[6, 4], [3, 6], [10, 0]], [[6, 5], [6, 3]], [[8, 6], [6, 3]], [[6, 6], [6, 3]],
    [[6, 4]], [[6, 4], [3, 6]], [[6, 4], [3, 6], [10, 9]], [[6, 4], [3, 6], [13, 10]], [[6, 4], [3, 6], [9, 7]],
    [[6, 4], [6, 3], [10, 8]], [[6, 4], [3, 6], [10, 10]], [[7, 7], [6, 0]], [[7, 4], [6, 0]]
  ];
  for (const sets of cases) {
    let server, client;
    try { server = (await db.query('select public.score_winner($1::jsonb) w', [JSON.stringify(sets)])).rows[0].w; } catch { server = null; }
    try { client = vm.runInNewContext(`validateScore(${JSON.stringify(sets)}).winner`, ctx); } catch { client = null; }
    assert.equal(client, server, `score ${JSON.stringify(sets)}: website says ${client}, server says ${server}`);
  }
});
