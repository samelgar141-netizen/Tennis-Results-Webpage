// Integration test: the real website in a real browser, using its Google Apps
// Script backend. Requests to the web app URL run the real apps-script/Code.gs
// (through tests/server/gas-fake.mjs), answered the way Google answers them:
// a 302 from script.google.com to script.googleusercontent.com, which serves
// the JSON. Both hostnames are pointed at a local HTTPS server, so the
// browser's real CORS, redirect and Content Security Policy rules all apply.
// Needs openssl (for a throwaway certificate) and Playwright.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGas, seedLeague, codeFrom } from '../server/gas-fake.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const SITE = fileURLToPath(new URL('../../', import.meta.url));
const EXEC = 'https://script.google.com/macros/s/TEST-DEPLOYMENT/exec';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
let site, google, certDir, base, browser, page, gas;
const errors = [];
const requests = [];

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

before(async () => {
  site = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join(SITE, path.endsWith('/') ? `${path}index.html` : path));
      res.writeHead(200, { 'Content-Type': TYPES[extname(path) || '.html'] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  base = `http://127.0.0.1:${await listen(site)}/`;

  gas = createGas();
  seedLeague(gas);

  // Stand-in for Google's two web app hosts.
  certDir = mkdtempSync(join(tmpdir(), 'gas-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=script.google.com',
    '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem')], { stdio: 'ignore' });
  const outputs = new Map();
  google = createHttpsServer({ key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) }, (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    if (url.hostname === 'script.google.com') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push({ method: req.method, path: url.pathname, contentType: req.headers['content-type'], body });
        if (req.method !== 'POST' || url.pathname !== new URL(EXEC).pathname) return res.writeHead(404).end();
        const key = String(outputs.size + 1);
        outputs.set(key, gas.context.doPost({ postData: { contents: body } }).content);
        res.writeHead(302, { location: `https://script.googleusercontent.com/macros/echo?user_content_key=${key}`, 'access-control-allow-origin': '*' }).end();
      });
      return;
    }
    const out = outputs.get(url.searchParams.get('user_content_key'));
    res.writeHead(out ? 200 : 404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(out || '');
  });
  const gport = await listen(google);

  // The browser must talk to the stand-in directly, not through any proxy.
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
  browser = await chromium.launch({ args: [
    '--no-proxy-server', '--ignore-certificate-errors',
    `--host-resolver-rules=MAP script.google.com 127.0.0.1:${gport}, MAP script.googleusercontent.com 127.0.0.1:${gport}`
  ] });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.route('**/js/config.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `export const config = { appsScriptUrl: '${EXEC}', leagueName: 'Test League' };`
  }));
});

after(async () => {
  await browser?.close();
  site?.close();
  google?.close();
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

async function signIn(email, { code } = {}) {
  await page.goto(base);
  await page.waitForSelector('#email');
  await page.fill('#email', email);
  const before = gas.sent.length;
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('#code:visible, .form-message:not([hidden])');
  if (!(await page.isVisible('#code'))) return;
  const real = codeFrom(gas.sent[before]);
  await page.fill('#code', code ? code(real) : real);
  await page.click('form:not([hidden]) button[type=submit]');
}
async function signOut() {
  await page.click('.avatar');
  await page.click('.menu-item');
  await page.waitForSelector('#email');
}

test('the live site uses the Apps Script backend (no demo banner)', async () => {
  await page.goto(base);
  await page.waitForSelector('#email');
  assert.equal(await page.$('.demo-accounts'), null);
});

test('someone not on the members list is told so, and gets no email', async () => {
  await signIn('stranger@example.com');
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /isn't on the league's members list/);
  assert.equal(gas.sent.length, 0);
});

test('a wrong code is rejected with a clear message', async () => {
  await signIn('captain.sutton@example.com', { code: (real) => (real === '000000' ? '111111' : '000000') });
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /wrong or has expired/);
});

test('a captain signs in and sees the league from the spreadsheet', async () => {
  gas.cache.clear(); // skip the one-code-a-minute limit
  await signIn('captain.sutton@example.com');
  await page.waitForSelector('.standings');
  assert.match(await page.textContent('.brand-name'), /Sutton & District Tennis League/);
  const teams = await page.$$eval('.standings .team', (t) => t.map((x) => x.textContent));
  assert.deepEqual(teams.sort(), ['Hillview Racquets', 'Oakfield LTC', 'Old Club', 'Sutton Tennis Club']);
  const r = requests.at(-1);
  assert.equal(r.method, 'POST');
  assert.equal(r.contentType, 'text/plain;charset=utf-8', 'a simple request, so no CORS preflight');
});

test('logging a win saves it as pending and emails the losing captains', async () => {
  await page.click('.nav-link:has-text("Log a win")');
  await page.selectOption('#opponent', 'oakfield');
  assert.equal(await page.$('.seg'), null, 'no home/away choice');
  const scores = [[6, 4], [3, 6], [1, 0]]; // your team (Sutton) first; Sutton win the tiebreak
  for (let set = 0; set < 3; set++) for (let side = 0; side < 2; side++) {
    await page.fill(`input[data-side="${side}"][data-set="${set}"]`, String(scores[set][side]));
  }
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.success');
  const [row] = gas.sheet('Results').objects();
  assert.equal(row.Status, 'pending');
  assert.equal(row['Score (home first)'], '6-4, 3-6, 1-0');
  assert.equal(row['Home team'], 'sutton', 'the team logging the win is the home team');
  assert.equal(row.Winner, 'sutton');
  assert.equal(gas.sent.at(-1).to, 'captain.oakfield@example.com,vice.oakfield@example.com');
});

test('the losing captain confirms and the player who logged it is emailed', async () => {
  await signOut();
  assert.equal(await page.evaluate(() => localStorage.getItem('tennis-session')), null);
  await signIn('captain.oakfield@example.com');
  await page.waitForSelector('.nav-link .badge-count');
  await page.click('.nav-link:has-text("Confirmations")');
  await page.click('.match-actions button:has-text("Confirm result")');
  await page.waitForSelector('.toast-info.show');
  assert.equal(gas.sheet('Results').objects()[0].Status, 'confirmed');
  assert.equal(gas.sent.at(-1).to, 'captain.sutton@example.com');
  assert.match(gas.sent.at(-1).subject, /Your result was confirmed/);
});

test('the confirmed result shows in the table and match list', async () => {
  await page.click('.nav-link:has-text("Results")');
  await page.waitForSelector('.match.status-confirmed');
  const top = await page.$eval('.standings tbody tr:first-child', (r) => [r.querySelector('.team').textContent, r.cells[3].textContent]);
  assert.deepEqual(top, ['Sutton Tennis Club', '1']);
});

test('an unfinished match at one set all is saved with no winner, flagged Unfinished', async () => {
  await page.click('.nav-link:has-text("Log a win")');
  await page.selectOption('#opponent', 'hillview');
  await page.check('#unfinished');
  const scores = [[6, 4], [3, 6]];
  for (let set = 0; set < 2; set++) for (let side = 0; side < 2; side++) {
    await page.fill(`input[data-side="${side}"][data-set="${set}"]`, String(scores[set][side]));
  }
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.success');
  const row = gas.sheet('Results').objects().at(-1);
  assert.deepEqual([row['Home team'], row['Away team'], row.Winner, row['Score (home first)'], row.Unfinished, row.Status],
    ['oakfield', 'hillview', '', '6-4, 3-6', 'yes', 'pending']);
  assert.match(gas.sent.at(-1).subject, /Please confirm: Oakfield LTC v Hillview Racquets \(unfinished\)/);
});

test('being removed from the Members tab signs you out on the next request', async () => {
  gas.sheet('Members').rows.splice(2, 1); // captain.oakfield
  await page.reload();
  await page.waitForSelector('#email');
  assert.equal(await page.evaluate(() => localStorage.getItem('tennis-session')), null);
  assert.deepEqual(errors, []);
});
