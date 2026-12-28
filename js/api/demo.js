// Demo backend: same interface as api/appsscript.js, but everything lives in
// this browser (localStorage) and "emails" go to a demo inbox. It mirrors the
// rules in apps-script/Code.gs so the site can be tried without a server.
import { validateScore } from '../scoring.js';

const KEY = 'tennis-demo-v5'; // bump when the sample data changes
const SESSION_KEY = 'tennis-demo-session';
const year = String(new Date().getFullYear());
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

function seed() {
  const teams = [
    ['sutton', 'Sutton Tennis Club', 'Division 1'], ['oakfield', 'Oakfield LTC', 'Division 1'],
    ['hillview', 'Hillview Racquets', 'Division 1'], ['parkside', 'Parkside TC', 'Division 1'],
    ['riverside', 'Riverside LTC', 'Division 2'], ['elmwood', 'Elmwood Park', 'Division 2'],
    ['kingsway', 'Kingsway Tennis', 'Division 2']
  ].map(([id, name, division]) => ({ id, name, division, active: true }));
  const members = [
    ...teams.map((t) => ({ email: `captain@${t.id}.demo`, fullName: `${t.name.split(' ')[0]} Captain`, role: 'captain', teamId: t.id })),
    { email: 'admin@league.demo', fullName: 'League Secretary', role: 'admin', teamId: null },
    { email: 'viewer@league.demo', fullName: 'League Member', role: 'viewer', teamId: null }
  ];
  let n = 0;
  const r = (days, home, away, sets, status = 'confirmed', extra = {}) => {
    const unfinished = !!extra.unfinished;
    const { winner } = validateScore(sets, { unfinished });
    const winnerId = winner === 'home' ? home : winner === 'away' ? away : '';
    return {
      id: `seed-${++n}`, season: year, division: teams.find((t) => t.id === home).division, matchDate: daysAgo(days),
      homeTeamId: home, awayTeamId: away, winnerTeamId: winnerId, sets, status, unfinished,
      submittedBy: `captain@${winnerId || home}.demo`, submittedAt: new Date(Date.now() - days * 864e5).toISOString(),
      respondedAt: status === 'pending' ? null : new Date(Date.now() - (days - 1) * 864e5).toISOString(), disputeReason: null, ...extra
    };
  };
  const results = [
    r(40, 'sutton', 'oakfield', [[6, 3], [6, 4]]),
    r(38, 'hillview', 'parkside', [[4, 6], [6, 3], [1, 0]]),
    r(33, 'oakfield', 'hillview', [[7, 5], [6, 2]]),
    r(31, 'parkside', 'sutton', [[3, 6], [7, 6], [0, 1]]),
    r(26, 'sutton', 'hillview', [[6, 1], [6, 2]]),
    r(24, 'parkside', 'oakfield', [[6, 4], [4, 6], [1, 0]]),
    r(19, 'hillview', 'sutton', [[7, 6], [6, 4]]),
    r(12, 'oakfield', 'parkside', [[2, 6], [6, 4], [1, 0]]),
    r(4, 'oakfield', 'sutton', [[6, 4], [7, 5]], 'pending'),
    r(9, 'hillview', 'oakfield', [[6, 3], [3, 6], [1, 0]], 'disputed', { disputeReason: 'The second set was 6-2 to us, not 3-6.' }),
    r(35, 'riverside', 'elmwood', [[6, 2], [6, 4]]),
    r(28, 'kingsway', 'riverside', [[6, 7], [6, 3], [1, 0]]),
    r(21, 'elmwood', 'kingsway', [[6, 0], [6, 3]]),
    r(14, 'riverside', 'kingsway', [[4, 6], [6, 4], [1, 0]]),
    r(7, 'kingsway', 'elmwood', [[6, 4]], 'confirmed', { unfinished: true }),
    r(3, 'elmwood', 'riverside', [[6, 4], [3, 6]], 'confirmed', { unfinished: true })
  ];
  return { teams, members, results, codes: {}, inbox: [] };
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* fall through */ }
  const db = seed();
  save(db);
  return db;
}
function save(db) { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* demo only */ } }
const wait = () => new Promise((r) => setTimeout(r, 250));
const norm = (e) => String(e || '').trim().toLowerCase();
const fail = (m) => { throw new Error(m); };
const strip = ({ submittedBy, respondedBy, resolvedBy, resolutionNote, ...rest }) => rest;

export function createDemoApi() {
  let listeners = [];
  const sessionEmail = () => { try { return localStorage.getItem(SESSION_KEY); } catch { return null; } };
  const setSession = (email) => {
    try { email ? localStorage.setItem(SESSION_KEY, email) : localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
    listeners.forEach((cb) => cb(email ? 'SIGNED_IN' : 'SIGNED_OUT', email ? { email } : null));
  };
  const me = (db) => db.members.find((m) => m.email === sessionEmail());
  const mail = (db, to, subject, body) => db.inbox.unshift({ to, subject, body, at: new Date().toISOString() });
  const team = (db, id) => db.teams.find((t) => t.id === id);

  return {
    isDemo: true,
    demoAccounts: () => load().members.map((m) => ({ email: m.email, label: m.teamId ? team(load(), m.teamId).name : m.role === 'admin' ? 'League admin' : 'Viewer (no team)' })),
    demoInbox: () => load().inbox,
    resetDemo() { try { localStorage.removeItem(KEY); localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ } },

    async getUser() { const e = sessionEmail(); return e ? { email: e } : null; },
    onAuthChange(cb) { listeners.push(cb); },
    async sendCode(email) {
      await wait();
      const db = load();
      if (!db.members.some((m) => m.email === norm(email))) {
        fail("That email isn't on the league's members list. Ask the league organiser to add you.");
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      db.codes[norm(email)] = code;
      mail(db, norm(email), 'Your sign-in code', `Your sign-in code is ${code}`);
      save(db);
      return { demoCode: code };
    },
    async verifyCode(email, code) {
      await wait();
      const db = load();
      if (!code || db.codes[norm(email)] !== String(code).trim()) {
        fail('That code is wrong or has expired. Check the latest email, or send a new code.');
      }
      delete db.codes[norm(email)];
      save(db);
      setSession(norm(email));
    },
    async signOut() { setSession(null); },

    async getProfile() {
      const db = load(); const m = me(db);
      if (!m) return null;
      const t = m.teamId ? team(db, m.teamId) : null;
      return { email: m.email, fullName: m.fullName, role: m.role, teamId: m.teamId, teamName: t?.name ?? null, division: t?.division ?? null };
    },
    async getLeague() {
      const db = load();
      if (!me(db)) fail('You are not on the league members list.');
      const seasons = [...new Set([year, ...db.results.map((r) => r.season)])].sort().reverse();
      return { name: 'Demo Padel Box League', currentSeason: year, seasons };
    },
    async listTeams() { await wait(); const db = load(); return me(db) ? db.teams : []; },
    async listResults(season) {
      await wait();
      const db = load();
      if (!me(db)) return [];
      return db.results.filter((r) => r.season === season && r.status !== 'void')
        .sort((a, b) => b.matchDate.localeCompare(a.matchDate) || b.submittedAt.localeCompare(a.submittedAt)).map(strip);
    },

    async submitResult({ opponentId, venue = 'home', matchDate, sets, unfinished = false }) {
      await wait();
      const db = load(); const m = me(db);
      if (!m) fail('You are not on the league members list.');
      if (!m.teamId || !['captain', 'admin'].includes(m.role)) fail('Only team captains can log results.');
      if (!['home', 'away'].includes(venue)) fail('Please choose home or away.');
      const mine = team(db, m.teamId), opp = team(db, opponentId);
      if (!opp || !opp.active) fail('Please choose a valid opponent.');
      if (opp.id === mine.id) fail("You can't play against your own team.");
      if (opp.division !== mine.division) fail(`${opp.name} is in a different division.`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate || '') || matchDate > daysAgo(-1) || matchDate < daysAgo(366)) {
        fail('Please enter the date the match was played.');
      }
      const [home, away] = venue === 'home' ? [mine.id, opp.id] : [opp.id, mine.id];
      const { winner } = validateScore(sets, { unfinished });
      const winnerId = winner === 'home' ? home : winner === 'away' ? away : '';
      if (unfinished && winnerId && winnerId !== mine.id) fail(`${opp.name} were a set up, so their captain logs it, and you'll be asked to confirm it.`);
      if (unfinished && !winnerId && home !== mine.id) fail('Please log the match as the home team.');
      if (!unfinished && winnerId !== mine.id) fail(`That score is a win for ${opp.name}. The winning captain logs the result, and you'll be asked to confirm it.`);
      const pair = [home, away].sort().join();
      if (db.results.some((r) => r.season === year && r.matchDate === matchDate && [r.homeTeamId, r.awayTeamId].sort().join() === pair && ['pending', 'confirmed'].includes(r.status))) {
        fail(`A result for ${team(db, home).name} v ${team(db, away).name} on that date has already been logged.`);
      }
      const result = {
        id: `r-${Date.now()}`, season: year, division: mine.division, matchDate, homeTeamId: home, awayTeamId: away,
        winnerTeamId: winnerId, sets, unfinished: !!unfinished, status: 'pending', submittedBy: m.email, submittedAt: new Date().toISOString(),
        respondedAt: null, disputeReason: null
      };
      db.results.push(result);
      db.members.filter((x) => x.teamId === opp.id).forEach((x) => mail(db, x.email,
        unfinished ? `Please confirm: ${mine.name} v ${opp.name} (unfinished)` : `Please confirm: ${mine.name} beat ${opp.name}`,
        `${mine.name} have logged ${unfinished ? 'an unfinished match' : 'a win'} against your team. Sign in to confirm it, or dispute it if something is wrong.`));
      save(db);
      return result.id;
    },

    async respond(resultId, decision, reason) {
      await wait();
      const db = load(); const m = me(db);
      if (!m) fail('You are not on the league members list.');
      if (!['confirm', 'dispute'].includes(decision)) fail('Please choose confirm or dispute.');
      if (decision === 'dispute' && !String(reason || '').trim()) fail('Please say what is wrong with the result.');
      const r = db.results.find((x) => x.id === resultId) || fail('Result not found.');
      const logger = r.winnerTeamId || r.homeTeamId;
      const loser = logger === r.homeTeamId ? r.awayTeamId : r.homeTeamId;
      if (m.teamId !== loser) fail("Only the other team's captain can confirm this result.");
      if (r.status !== 'pending') fail(`This result has already been ${r.status}.`);
      r.status = decision === 'confirm' ? 'confirmed' : 'disputed';
      r.respondedAt = new Date().toISOString();
      r.respondedBy = m.email;
      r.disputeReason = decision === 'dispute' ? String(reason).trim().slice(0, 1000) : null;
      const subject = `Result ${r.status}: ${team(db, logger).name} v ${team(db, loser).name}`;
      // Only the player who logged it is emailed; the league gets a daily summary (not simulated in the demo).
      mail(db, r.submittedBy, subject, `${team(db, loser).name} ${r.status} your result.${r.disputeReason ? ` Reason: ${r.disputeReason}` : ''}`);
      if (r.status === 'disputed') {
        db.members.filter((x) => x.role === 'admin' && ![r.homeTeamId, r.awayTeamId].includes(x.teamId)).forEach((x) =>
          mail(db, x.email, `Dispute to resolve: ${team(db, r.homeTeamId).name} v ${team(db, r.awayTeamId).name}`, `Reason: ${r.disputeReason}`));
      }
      save(db);
      return r.status;
    },

    async resolveDispute(resultId, decision, { sets, note } = {}) {
      await wait();
      const db = load(); const m = me(db);
      if (!m) fail('You are not on the league members list.');
      if (m.role !== 'admin') fail('Only league admins can resolve disputes.');
      if (!['confirm', 'correct', 'void'].includes(decision)) fail('Please choose confirm, correct or void.');
      const r = db.results.find((x) => x.id === resultId) || fail('Result not found.');
      if (r.status !== 'disputed') fail(`This result is no longer disputed (it is ${r.status}).`);
      if (m.teamId && [r.homeTeamId, r.awayTeamId].includes(m.teamId)) fail("You can't resolve a dispute involving your own team. Ask another league admin.");
      if (decision === 'correct') {
        const { winner } = validateScore(sets, { unfinished: !!r.unfinished });
        r.sets = sets;
        r.winnerTeamId = winner === 'home' ? r.homeTeamId : winner === 'away' ? r.awayTeamId : '';
      }
      r.status = decision === 'void' ? 'void' : 'confirmed';
      r.resolvedBy = m.email;
      r.resolutionNote = String(note || '').trim().slice(0, 1000) || null;
      const subject = r.status === 'void'
        ? `Result voided: ${team(db, r.homeTeamId).name} v ${team(db, r.awayTeamId).name}`
        : `Dispute resolved: ${team(db, r.homeTeamId).name} v ${team(db, r.awayTeamId).name}${decision === 'correct' ? ' (score corrected)' : ''}`;
      const body = `${r.status === 'void' ? 'The league voided this result.' : 'The league confirmed this result.'}${r.resolutionNote ? ` Note: ${r.resolutionNote}` : ''}`;
      [...new Set([r.submittedBy, r.respondedBy].filter(Boolean))].forEach((e) => mail(db, e, subject, body));
      save(db);
      return r.status;
    }
  };
}
