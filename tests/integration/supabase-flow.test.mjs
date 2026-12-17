// Integration test: the real website, using its Supabase backend, against the
// real schema served by a real PostgREST (the API server Supabase runs).
// Only Supabase Auth is faked (tests/integration/fake_supabase.py).
//
// Needs: a local Postgres (PGHOST/PGPORT), the `postgrest` binary (POSTGREST_BIN),
// python3, and Playwright. See tests/README.md.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import pg from 'pg';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const here = new URL('.', import.meta.url);
const SITE = fileURLToPath(new URL('../../', here));
const DB = 'tennis_integration';
const SECRET = 'integration-test-secret-at-least-32-characters-long';
const PGREST_PORT = 3911, SITE_PORT = 8131;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const procs = [];
let admin, db, browser, page;
const errors = [];

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims) {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
const ANON_KEY = jwt({ role: 'anon', iss: 'test', exp: 4102444800 });
const userToken = (email) => jwt({ role: 'authenticated', email, exp: Math.floor(Date.now() / 1000) + 600 });

async function waitFor(url) {
  for (let i = 0; i < 100; i++) {
    try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`timed out waiting for ${url}`);
}

before(async () => {
  admin = new pg.Client({ database: 'postgres', user: 'postgres' });
  await admin.connect();
  await admin.query(`drop database if exists ${DB}`);
  await admin.query(`create database ${DB}`);
  db = new pg.Client({ database: DB, user: 'postgres' });
  await db.connect();
  await db.query(readFileSync(new URL('../db/supabase-stub.sql', here), 'utf8'));
  await db.query(readFileSync(new URL('../../supabase/schema.sql', here), 'utf8')
    .replace(/^create extension if not exists pg_net;$/m, ''));
  await db.query(readFileSync(new URL('../../supabase/example-data.sql', here), 'utf8'));
  await db.query(`insert into vault.store values ('brevo_api_key', 'xkeysib-test')`);

  const host = process.env.PGHOST || '/var/run/postgresql', port = process.env.PGPORT || '5432';
  const env = {
    ...process.env,
    PGRST_DB_URI: `postgres://authenticator@/${DB}?host=${encodeURIComponent(host)}&port=${port}`,
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: SECRET,
    PGRST_SERVER_PORT: String(PGREST_PORT), PGRST_LOG_LEVEL: 'crit'
  };
  procs.push(spawn(process.env.POSTGREST_BIN || 'postgrest', [], { env, stdio: 'inherit' }));
  procs.push(spawn('python3', [fileURLToPath(new URL('fake_supabase.py', here)), SITE, String(SITE_PORT),
    `http://127.0.0.1:${PGREST_PORT}`, SECRET], { stdio: 'inherit' }));
  await waitFor(`http://127.0.0.1:${PGREST_PORT}/`);
  await waitFor(`${BASE}/index.html`);

  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/40[013]/.test(m.text()) && errors.push(m.text()));
  // Point the site at the local stand-in instead of a real project.
  await page.route('**/js/config.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `export const config = { supabaseUrl: '${BASE}', supabaseKey: '${ANON_KEY}', leagueName: 'Test League' };`
  }));
});

after(async () => {
  await browser?.close();
  procs.forEach((p) => p.kill());
  await db?.end();
  await admin?.query(`drop database if exists ${DB}`);
  await admin?.end();
});

async function signIn(email, code = '123456') {
  await page.goto(`${BASE}/`);
  await page.waitForSelector('#email');
  await page.fill('#email', email);
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('#code:visible');
  await page.fill('#code', code);
  await page.click('form:not([hidden]) button[type=submit]');
}
async function signOut() {
  await page.click('.avatar');
  await page.click('.menu-item');
  await page.waitForSelector('#email');
}

test('the live site uses the Supabase backend (no demo banner)', async () => {
  await page.goto(`${BASE}/`);
  await page.waitForSelector('#email');
  assert.equal(await page.$('.demo-accounts'), null);
});

test('a wrong code is rejected with a clear message', async () => {
  await signIn('captain.sutton@example.com', '999999');
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /wrong or has expired/);
});

test('someone not on the members list is signed straight back out', async () => {
  await signIn('stranger@example.com');
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /isn't on the league's members list/);
  assert.equal(await page.$('.topbar'), null);
});

test('a captain signs in and sees the league from the database', async () => {
  await signIn('captain.sutton@example.com');
  await page.waitForSelector('.standings');
  assert.match(await page.textContent('.brand-name'), /Sutton & District Tennis League/);
  const teams = await page.$$eval('.standings .team', (t) => t.map((x) => x.textContent));
  assert.deepEqual(teams.sort(), ['Hillview Racquets', 'Oakfield LTC', 'Sutton Tennis Club']);
});

test('logging a win stores it as pending and emails the losing captain', async () => {
  await page.click('.nav-link:has-text("Log a win")');
  await page.selectOption('#opponent', 'oakfield');
  await page.click('.seg[data-venue="away"]');
  const scores = [[4, 6], [6, 3], [7, 10]]; // home (Oakfield) first; Sutton win the tiebreak
  for (let set = 0; set < 3; set++) for (let side = 0; side < 2; side++) {
    await page.fill(`input[data-side="${side}"][data-set="${set}"]`, String(scores[set][side]));
  }
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.success');
  const { rows } = await db.query(`select status, home_team_id, away_team_id, winner_team_id, sets, submitted_by from public.results`);
  assert.deepEqual(rows, [{ status: 'pending', home_team_id: 'oakfield', away_team_id: 'sutton', winner_team_id: 'sutton',
    sets: [[4, 6], [6, 3], [7, 10]], submitted_by: 'captain.sutton@example.com' }]);
  const mail = (await db.query(`select body from net.sent`)).rows;
  assert.deepEqual(mail.map((m) => m.body.to[0].email), ['captain.oakfield@example.com']);
});

test('the browser cannot write or read private columns directly', async () => {
  const token = userToken('captain.sutton@example.com');
  const headers = { apikey: ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const insert = await fetch(`${BASE}/rest/v1/results`, { method: 'POST', headers, body: JSON.stringify({
    season: '2027', division: 'Division 1', match_date: '2026-01-01', home_team_id: 'sutton', away_team_id: 'hillview',
    winner_team_id: 'sutton', sets: [[6, 0], [6, 0]], submitted_by: 'x', status: 'confirmed' }) });
  assert.ok([401, 403].includes(insert.status), `insert gave ${insert.status}`);
  const patch = await fetch(`${BASE}/rest/v1/results?status=eq.pending`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'confirmed' }) });
  assert.ok([401, 403].includes(patch.status), `update gave ${patch.status}`);
  const emails = await fetch(`${BASE}/rest/v1/results?select=submitted_by`, { headers });
  assert.ok([401, 403].includes(emails.status), `reading emails gave ${emails.status}`);
  const anon = await fetch(`${BASE}/rest/v1/teams?select=*`, { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } });
  assert.ok([401, 403].includes(anon.status), `signed-out read gave ${anon.status}`);
  const stranger = await fetch(`${BASE}/rest/v1/teams?select=*`, { headers: { ...headers, Authorization: `Bearer ${userToken('stranger@example.com')}` } });
  assert.deepEqual(await stranger.json(), [], 'non-members see no rows');
  const forged = await fetch(`${BASE}/rest/v1/teams?select=*`, { headers: { ...headers, Authorization: `Bearer ${token.slice(0, -4)}AAAA` } });
  assert.equal(forged.status, 401, 'a tampered login token is refused');
});

test('the losing captain confirms and the league is emailed', async () => {
  await signOut();
  await signIn('captain.oakfield@example.com');
  await page.waitForSelector('.nav-link .badge-count');
  await page.click('.nav-link:has-text("Confirmations")');
  await page.click('.match-actions button:has-text("Confirm result")');
  await page.waitForSelector('.toast-info.show');
  const { rows } = await db.query(`select status, responded_by from public.results`);
  assert.deepEqual(rows, [{ status: 'confirmed', responded_by: 'captain.oakfield@example.com' }]);
  const to = (await db.query(`select body from net.sent order by id`)).rows.map((m) => m.body.to[0].email);
  assert.deepEqual(to, ['captain.oakfield@example.com', 'league-secretary@example.com', 'captain.sutton@example.com']);
});

test('the confirmed result shows in the table and match list', async () => {
  await page.click('.nav-link:has-text("Results")');
  await page.waitForSelector('.match.status-confirmed');
  const sutton = await page.$eval('.standings tbody tr:first-child', (r) => [r.querySelector('.team').textContent, r.cells[3].textContent]);
  assert.deepEqual(sutton, ['Sutton Tennis Club', '1']);
  assert.deepEqual(errors, []);
});
