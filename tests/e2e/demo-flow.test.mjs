// End-to-end test of the website in demo mode (no backend needed).
//   python3 -m http.server 8123 &   then   node --test tests/e2e/
// Set PLAYWRIGHT to the playwright module path if it isn't installed locally.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const BASE = process.env.BASE_URL || 'http://localhost:8123/';
const SHOTS = process.env.SCREENSHOTS;
let browser, page;
const errors = [];

async function signIn(email) {
  await page.goto(BASE);
  await page.waitForSelector('#email');
  await page.fill('#email', email);
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('#code:visible');
  const code = await page.evaluate((e) => JSON.parse(localStorage.getItem('tennis-demo-v5')).codes[e], email);
  await page.fill('#code', code);
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('.topbar');
}
async function signOut() {
  await page.click('.avatar');
  await page.click('.menu-item');
  await page.waitForSelector('#email');
}
const shot = (name, opts = {}) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true, ...opts });
const typeScore = async (sets) => {
  for (let set = 0; set < sets.length; set++) for (let side = 0; side < 2; side++) {
    await page.fill(`input[data-side="${side}"][data-set="${set}"]`, String(sets[set][side]));
  }
};

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // Always run in demo mode, whatever the live site's js/config.js says.
  await page.route('**/js/config.js', (route) => route.fulfill({
    contentType: 'text/javascript', body: "export const config = { appsScriptUrl: '', leagueName: 'Tennis League' };"
  }));
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(BASE);
  await page.evaluate(() => localStorage.clear());
});
after(() => browser?.close());

test('non-members cannot sign in', async () => {
  await page.goto(BASE);
  await page.fill('#email', 'stranger@example.com');
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /isn't on the league's members list/);
});

test('a wrong code is rejected', async () => {
  await page.fill('#email', 'captain@sutton.demo');
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('#code:visible');
  await page.fill('#code', '000000');
  await page.click('form:not([hidden]) button[type=submit]');
  await page.waitForSelector('.form-message:not([hidden])');
  assert.match(await page.textContent('.form-message'), /wrong or has expired/);
});

// Results grid: Team IDs on both axes, a blank diagonal, each cell from the row
// team's point of view. Each match's points across the two mirrored cells add
// up to 6 (5+1 or 4+2), or for an unfinished match 4 (one set all) or 3.
async function checkGrid() {
  const ids = await page.$$eval('.results-matrix thead th', (th) => th.slice(1).map((x) => x.textContent));
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(await page.$$eval('.results-matrix .rm-self', (c) => c.length), ids.length);
  const cells = await page.$$eval('.results-matrix tbody tr', (rows) => rows.map((tr) => [...tr.querySelectorAll('td')].map((td) =>
    [...td.querySelectorAll('.rm-game')].map((g) => ({ pts: Number(g.querySelector('.rm-pts').textContent), unf: !!g.querySelector('.rm-unf') })))));
  let games = 0;
  for (let i = 0; i < ids.length; i++) for (let j = 0; j < ids.length; j++) {
    if (i === j) continue;
    const [a, b] = [cells[i][j], cells[j][i]];
    assert.equal(a.length, b.length, `${ids[i]} v ${ids[j]} shown in both cells`);
    a.forEach((g, k) => {
      const expected = !g.unf ? 6 : g.pts === b[k].pts ? 4 : 3;
      assert.equal(g.unf, b[k].unf);
      assert.equal(g.pts + b[k].pts, expected, `points in ${ids[i]} v ${ids[j]}`);
      games++;
    });
  }
  assert.ok(games > 0);
}

test('results page shows the table and only confirmed matches', async () => {
  await signIn('captain@sutton.demo');
  await page.waitForSelector('.standings');
  const rows = await page.$$eval('.standings tbody tr', (trs) => trs.map((tr) => tr.querySelector('.team').textContent));
  assert.equal(rows.length, 4);
  const head = await page.$$eval('.standings thead th', (th) => th.map((x) => x.textContent));
  assert.deepEqual(head.slice(2), ['P', 'W', 'L', '±S', '±G', 'Pts', 'Form']);
  const fits = await page.$eval('.table-wrap', (w) => w.scrollWidth <= w.clientWidth);
  assert.ok(fits, 'the whole table fits without scrolling sideways');
  const pts = await page.$$eval('.standings tbody .pts', (td) => td.map((x) => Number(x.textContent)));
  assert.deepEqual(pts, [...pts].sort((a, b) => b - a), 'ranked by points');
  assert.match(await page.textContent('.points-key'), /5 for a 2–0 win, 4 for a 2–1 win, 2 for a 1–2 loss, 1 for a 0–2 loss/);
  await checkGrid();
  assert.equal(await page.$$eval('.match.status-pending', (m) => m.length), 0, 'pending hidden by default');
  await page.click('.switch');
  assert.ok(await page.$('.match.status-pending'), 'pending shown with the toggle');
  assert.ok(await page.$('.match.status-disputed .dispute-reason'));
  await page.selectOption('#division', 'Division 2');
  assert.equal((await page.textContent('.hero .lede')).trim(), 'League 2', 'the hero shows the selected league');
  assert.deepEqual(await page.$$eval('#division option', (o) => o.map((x) => x.textContent)), ['League 1', 'League 2'], 'divisions are shown as leagues');
  assert.equal(await page.textContent('#table-title'), 'League 2 table');
  assert.equal(/division/i.test(await page.textContent('main')), false, 'no "division" anywhere on the page');
  assert.equal(await page.$$eval('.standings tbody tr', (t) => t.length), 3);
  // Division 2 has two unfinished matches: in the grid, the form guide and the match list.
  await checkGrid();
  assert.equal(await page.$$eval('.results-matrix .rm-unf', (c) => c.length), 4, 'two unfinished matches, each in two cells');
  assert.ok(await page.$('.standings .form-U'));
  assert.equal(await page.$$eval('.match .pill-unfinished', (p) => p.length), 2);
  assert.equal(await page.textContent('.match.is-unfinished .pill-unfinished'), 'Unfinished · one set all');
  await shot('results');
});

test('the losing captain cannot log the result', async () => {
  await page.click('.nav-link:has-text("Log a win")');
  await page.selectOption('#opponent', 'hillview');
  await typeScore([[3, 6], [4, 6]]);
  assert.match(await page.textContent('.verdict'), /win for Hillview Racquets\. The winning captain logs/);
  assert.equal(await page.isDisabled('.log-card button[type=submit]'), true);
});

test('invalid scores are explained and the tiebreak opens only at one set all', async () => {
  await page.reload(); await page.waitForSelector('#opponent');
  await page.selectOption('#opponent', 'hillview');
  await typeScore([[6, 5], [6, 2]]);
  assert.match(await page.textContent('.verdict'), /Set 1 score 6-5 isn't valid/);
  assert.equal(await page.isDisabled('input[data-set="2"][data-side="0"]'), true);
  await typeScore([[6, 4], [3, 6]]);
  assert.equal(await page.isDisabled('input[data-set="2"][data-side="0"]'), false);
  assert.match(await page.textContent('.verdict'), /enter 1 in the TB box/);
  await page.fill('input[data-set="2"][data-side="0"]', '10');
  await page.fill('input[data-set="2"][data-side="1"]', '9');
  assert.match(await page.textContent('.verdict'), /enter 1 for the team that won it/);
  await page.fill('input[data-set="2"][data-side="0"]', '1');
  assert.equal(await page.inputValue('input[data-set="2"][data-side="1"]'), '0', 'the other TB box fills in');
  assert.match(await page.textContent('.verdict'), /Win for Sutton/);
});

test('the winning captain logs a win and the loser is emailed', async () => {
  assert.match(await page.textContent('.verdict'), /Win for Sutton Tennis Club/);
  await shot('log');
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.success');
  assert.match(await page.textContent('.success'), /emailed Hillview Racquets's captain/);
  const inbox = await page.evaluate(() => JSON.parse(localStorage.getItem('tennis-demo-v5')).inbox);
  assert.equal(inbox[0].to, 'captain@hillview.demo');
  assert.match(inbox[0].subject, /Please confirm: Sutton Tennis Club beat Hillview Racquets/);
});

test('logging the same match twice is refused', async () => {
  await page.click('.success button');
  await page.selectOption('#opponent', 'hillview');
  await typeScore([[6, 1], [6, 1]]);
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.toast-error.show');
  assert.match(await page.textContent('.toast'), /already been logged/);
});

test('an unfinished match: only completed sets, 2 points to the team a set up and 1 to the other', async () => {
  await page.reload(); await page.waitForSelector('#opponent');
  await page.selectOption('#opponent', 'parkside');
  await page.check('#unfinished');
  assert.match(await page.textContent('.log-card .hint'), /Enter only the sets that were completed/);
  await typeScore([[4, 6]]);
  assert.match(await page.textContent('.verdict'), /Parkside TC were a set up, so their captain logs it/);
  assert.equal(await page.isDisabled('.log-card button[type=submit]'), true);
  await typeScore([[6, 4], [6, 2]]);
  assert.match(await page.textContent('.verdict'), /turn off 'Unfinished match'/);
  await typeScore([[6, 4], [3, 6]]);
  assert.equal(await page.isDisabled('input[data-set="2"][data-side="0"]'), true, 'no tiebreak in an unfinished match');
  assert.match(await page.textContent('.verdict'), /Unfinished at one set all: 2 points each/);
  await page.fill('input[data-set="1"][data-side="0"]', '');
  await page.fill('input[data-set="1"][data-side="1"]', '');
  assert.match(await page.textContent('.verdict'), /Unfinished with Sutton Tennis Club a set up: 2 points to Sutton Tennis Club, 1 to Parkside TC/);
  await shot('log-unfinished');
  await page.click('.log-card button[type=submit]');
  await page.waitForSelector('.success');
  const inbox = await page.evaluate(() => JSON.parse(localStorage.getItem('tennis-demo-v5')).inbox);
  assert.equal(inbox[0].to, 'captain@parkside.demo');
  assert.match(inbox[0].subject, /Please confirm: Sutton Tennis Club v Parkside TC \(unfinished\)/);
});

test('the winner sees it waiting; the loser confirms it and the league is told', async () => {
  await page.click('.nav-link:has-text("Confirmations")');
  const waiting = await page.textContent('.confirm-section:nth-of-type(2)');
  assert.match(waiting, /Hillview Racquets/);
  await signOut();

  await signIn('captain@hillview.demo');
  assert.equal(await page.textContent('.nav-link .badge-count'), '1');
  await page.click('.callout');
  await page.waitForSelector('.match-actions');
  await shot('confirm');
  await page.click('.match-actions button:has-text("Dispute")');
  await page.click('.match-actions button:has-text("Send dispute")');
  await page.waitForSelector('.toast-error.show');
  assert.match(await page.textContent('.toast'), /what is wrong/);
  await page.click('.match-actions button:has-text("Cancel")');
  await page.click('.match-actions button:has-text("Confirm result")');
  await page.waitForSelector('.toast-info.show');
  assert.equal(await page.$('.nav-link .badge-count'), null);
  const inbox = await page.evaluate(() => JSON.parse(localStorage.getItem('tennis-demo-v5')).inbox);
  assert.equal(inbox[0].to, 'captain@sutton.demo', 'only the player who logged it is emailed');
  assert.match(inbox[0].subject, /confirmed/);
  await page.click('.nav-link:has-text("Results")');
  await page.waitForSelector('.standings');
  const hillview = await page.$eval('.standings tbody', (tb) => [...tb.rows].find((r) => r.textContent.includes('Hillview')).cells[2].textContent);
  assert.equal(hillview, '5', 'Hillview have now played 5 (the confirmed result counts)');
});

test('viewers can see results but not log or confirm', async () => {
  await signOut();
  await signIn('viewer@league.demo');
  assert.equal(await page.$('.nav-link:has-text("Log a win")'), null);
  await page.goto(BASE + '#/log');
  await page.waitForSelector('.empty');
  assert.match(await page.textContent('.empty'), /Captains only/);
});

test('a league admin resolves a dispute by correcting the score', async () => {
  assert.equal(await page.$('.nav-link:has-text("Disputes")'), null, 'viewers have no Disputes page');
  await page.goto(BASE + '#/disputes');
  await page.waitForSelector('.empty');
  assert.match(await page.textContent('.empty'), /League admins only/);
  await signOut();

  await signIn('admin@league.demo');
  assert.equal(await page.textContent('.nav-link:has-text("Disputes") .badge-count'), '1');
  assert.match(await page.textContent('.callout'), /1 disputed result to resolve/);
  await page.click('.nav-link:has-text("Disputes")');
  await page.waitForSelector('.match.status-disputed');
  assert.match(await page.textContent('.dispute-reason'), /second set was 6-2/);

  await page.click('.match-actions button:has-text("Correct score")');
  // Prefilled with the logged score (Hillview home, 6-3 3-6 1-0); change it to an Oakfield win.
  assert.equal(await page.inputValue('.resolve-panel input[data-side="0"][data-set="2"]'), '1');
  await page.fill('.resolve-panel input[data-side="0"][data-set="1"]', '2');
  await page.fill('.resolve-panel input[data-side="1"][data-set="1"]', '6');
  assert.match(await page.textContent('.resolve-panel .verdict'), /Win for Hillview/);
  await page.fill('.resolve-panel input[data-side="1"][data-set="2"]', '1'); // fills Hillview's box with 0
  assert.equal(await page.inputValue('.resolve-panel input[data-side="0"][data-set="2"]'), '0');
  assert.match(await page.textContent('.resolve-panel .verdict'), /Win for Oakfield/);
  await page.fill('.resolve-panel textarea', 'Agreed with both captains');
  await shot('resolve-dispute');
  await page.click('.resolve-panel button:has-text("Confirm corrected score")');
  await page.waitForSelector('.toast-info.show');
  assert.match(await page.textContent('.empty-line'), /No disputes to resolve/);
  assert.equal(await page.$('.nav-link .badge-count'), null);

  const inbox = await page.evaluate(() => JSON.parse(localStorage.getItem('tennis-demo-v5')).inbox);
  const sent = inbox.filter((m) => /score corrected/.test(m.subject));
  assert.deepEqual(sent.map((m) => m.to), ['captain@hillview.demo'], 'the player who logged it (the seeded dispute has no recorded disputer)');
  await page.click('.nav-link:has-text("Results")');
  await page.waitForSelector('.standings');
  const match = await page.$$eval('.match', (ms) => ms.find((m) => /Hillview/.test(m.textContent) && /Oakfield/.test(m.textContent) && m.querySelectorAll('.sb-tb').length)?.querySelector('.is-winner')?.textContent);
  assert.match(match, /Oakfield/);
});

test('mobile layout and no page errors', async () => {
  await signOut();
  await signIn('captain@sutton.demo');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE + '#/results');
  await page.waitForSelector('.standings');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `page scrolls sideways by ${overflow}px`);
  assert.ok(await page.$eval('.table-wrap', (w) => w.scrollWidth <= w.clientWidth), 'table (with Pts) fits on a phone');
  assert.ok(await page.isVisible('.standings thead .pts'));
  await shot('mobile-results');
  await page.goto(BASE + '#/log');
  await page.waitForSelector('#opponent');
  await shot('mobile-log');
  await signOut();
  await signIn('admin@league.demo');
  await page.goto(BASE + '#/disputes');
  await page.waitForSelector('.confirm-section');
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow2 <= 0, `disputes page scrolls sideways by ${overflow2}px`);
  assert.deepEqual(errors, []);
});
