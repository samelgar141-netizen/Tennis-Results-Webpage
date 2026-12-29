import { config } from './config.js';
import { createAppsScriptApi } from './api/appsscript.js';
import { createDemoApi } from './api/demo.js';
import { h, icon, formatDate, todayIso, initials, toast, busy } from './dom.js';
import { validateScore, isValidSet, POINTS, UNFINISHED_POINTS, matchPoints } from './scoring.js';
import { computeStandings } from './standings.js';

const api = config.appsScriptUrl ? createAppsScriptApi(config) : createDemoApi();
const root = document.getElementById('app');

const state = {
  profile: null,
  league: null,
  teams: [],
  results: [],
  season: null,
  division: null,
  showUnconfirmed: false,
  signInNotice: null
};

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

const teamName = (id) => state.teams.find((t) => t.id === id)?.name ?? id;
// The team that logged a result (the winner, or the team ahead or, at one set
// all in an unfinished match, the home team) and the team that confirms it.
const loggerOf = (r) => r.winnerTeamId || r.homeTeamId;
const confirmerOf = (r) => (loggerOf(r) === r.homeTeamId ? r.awayTeamId : r.homeTeamId);
const isCaptain = () => !!state.profile?.teamId && ['captain', 'admin'].includes(state.profile.role);
const needsMyConfirmation = () =>
  isCaptain() ? state.results.filter((r) => r.status === 'pending' && confirmerOf(r) === state.profile.teamId) : [];
const isAdmin = () => state.profile?.role === 'admin';
const involvesMyTeam = (r) => !!state.profile?.teamId && [r.homeTeamId, r.awayTeamId].includes(state.profile.teamId);
// Disputes an admin can resolve (not ones involving their own team).
const disputesToResolve = () => isAdmin() && state.season === state.league?.currentSeason
  ? state.results.filter((r) => r.status === 'disputed' && !involvesMyTeam(r)) : [];

let memberLoad = null;
function loadMember() {
  memberLoad ??= (async () => {
    const profile = await api.getProfile();
    if (!profile) {
      await api.signOut();
      state.signInNotice = "You're signed in, but that email isn't on the league's members list. Ask the league organiser to add you.";
      return false;
    }
    state.profile = profile;
    const [league, teams] = await Promise.all([api.getLeague(), api.listTeams()]);
    state.league = league;
    state.teams = teams;
    state.season = league.currentSeason;
    state.division = profile.division || divisions()[0] || null;
    await refreshResults();
    return true;
  })().finally(() => { memberLoad = null; });
  return memberLoad;
}

async function refreshResults() {
  state.results = await api.listResults(state.season);
}

// Divisions are stored in the Sheet as e.g. "Division 1" and shown as "League 1".
const leagueLabel = (d) => String(d || '').replace(/\bdivision\b/gi, (m) => (m[0] === 'D' ? 'League' : 'league'));

function divisions() {
  return [...new Set(state.teams.map((t) => t.division))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

function resetState() {
  Object.assign(state, { profile: null, league: null, teams: [], results: [], season: null, division: null });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

const ROUTES = { '#/results': renderResults, '#/log': renderLog, '#/confirm': renderConfirmations, '#/disputes': renderDisputes };

function route() {
  if (!state.profile) return renderSignIn();
  const view = ROUTES[location.hash] ? location.hash : '#/results';
  renderShell(view, ROUTES[view]);
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

function renderSignIn() {
  document.title = `Sign in · ${config.leagueName}`;
  let email = '';
  const notice = state.signInNotice;
  state.signInNotice = null;

  const message = h('p', { class: 'form-message', role: 'alert', hidden: !notice }, notice || '');
  const showError = (text) => { message.textContent = text; message.hidden = !text; };

  const emailInput = h('input', { id: 'email', type: 'email', required: true, autocomplete: 'email', placeholder: 'you@example.com' });
  const codeInput = h('input', {
    id: 'code', type: 'text', required: true, inputmode: 'numeric', autocomplete: 'one-time-code',
    pattern: '[0-9]{6,10}', maxlength: '10', placeholder: '••••••', class: 'code-input'
  });

  const emailForm = h('form', { class: 'stack', novalidate: false },
    h('label', { class: 'field' }, h('span', {}, 'Email address'), emailInput),
    h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, icon('mail'), 'Email me a sign-in code'));

  const sentTo = h('strong');
  const codeForm = h('form', { class: 'stack', hidden: true },
    h('p', { class: 'muted' }, 'We sent a sign-in code to ', sentTo, '. It can take a minute to arrive, so check your junk folder too.'),
    h('label', { class: 'field' }, h('span', {}, 'Sign-in code'), codeInput),
    h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, icon('lock'), 'Sign in'),
    h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => {
      codeForm.hidden = true; emailForm.hidden = false; showError(''); emailInput.focus();
    } }, icon('arrowLeft'), 'Use a different email'));

  emailForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    busy(ev.submitter, async () => {
      showError('');
      try {
        email = emailInput.value.trim().toLowerCase();
        const res = await api.sendCode(email);
        sentTo.textContent = email;
        emailForm.hidden = true; codeForm.hidden = false;
        codeInput.value = '';
        codeInput.focus();
        if (res?.demoCode) toast(`Demo mode: your code is ${res.demoCode}`);
      } catch (e) { showError(e.message); }
    });
  });

  codeForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    busy(ev.submitter, async () => {
      showError('');
      try {
        await api.verifyCode(email, codeInput.value);
        if (await loadMember()) go('#/results');
        else renderSignIn();
      } catch (e) { showError(e.message); }
    });
  });

  const demo = api.isDemo ? h('div', { class: 'demo-accounts' },
    h('p', {}, h('strong', {}, 'Demo mode.'), ' No real emails are sent. Pick an account to try:'),
    h('div', { class: 'chip-row' }, api.demoAccounts().map((a) =>
      h('button', { type: 'button', class: 'chip', title: a.email, onclick: () => { emailInput.value = a.email; emailInput.focus(); } }, a.label)))) : null;

  root.replaceChildren(h('div', { class: 'signin' },
    h('section', { class: 'signin-hero' },
      courtArt(),
      h('div', { class: 'signin-hero-inner' },
        h('div', { class: 'signin-brand' },
          h('img', { class: 'signin-logo', src: 'img/logo.png', alt: 'Sutton Coldfield Padel', width: '300', height: '207' }),
          h('span', { class: 'brand-name' }, config.leagueName)),
        h('h1', {}, 'Every result, ', h('span', { class: 'accent' }, 'confirmed'), '.'),
        h('p', {}, 'Winning captains log the score, losing captains confirm it, and the league table updates itself.'),
        h('ul', { class: 'hero-points' },
          h('li', {}, icon('trophy'), 'Live tables for every league'),
          h('li', {}, icon('checkCircle'), 'Both captains agree every score'),
          h('li', {}, icon('lock'), 'Private to league members')))),
    h('section', { class: 'signin-panel' },
      h('div', { class: 'signin-card' },
        h('h2', {}, 'Sign in'),
        h('p', { class: 'muted' }, "Members only. We'll email you a one-time code, so there's no password to remember."),
        message, emailForm, codeForm, demo))));
  emailInput.focus();
}

function courtArt() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'court-art');
  svg.setAttribute('viewBox', '0 0 400 600');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  svg.setAttribute('aria-hidden', 'true');
  const lines = [
    ['rect', { x: 60, y: 60, width: 280, height: 480 }], ['rect', { x: 95, y: 60, width: 210, height: 480 }],
    ['line', { x1: 40, y1: 300, x2: 360, y2: 300, class: 'net' }], ['line', { x1: 95, y1: 180, x2: 305, y2: 180 }],
    ['line', { x1: 95, y1: 420, x2: 305, y2: 420 }], ['line', { x1: 200, y1: 180, x2: 200, y2: 420 }],
    ['line', { x1: 200, y1: 60, x2: 200, y2: 70 }], ['line', { x1: 200, y1: 530, x2: 200, y2: 540 }]
  ];
  for (const [tag, attrs] of lines) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

// The club's racket badge (img/logo-mark.png); the full logo is on the sign-in page.
function crest() {
  return h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, h('img', { src: 'img/logo-mark.png', alt: '', width: '46', height: '46' }));
}

// Every page: a full-width title band, then the page itself.
function pageHero({ eyebrow, title, lede, actions }) {
  return h('section', { class: 'hero' },
    h('div', { class: 'container hero-inner' },
      h('div', { class: 'hero-text' },
        eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null,
        h('h1', {}, title),
        lede ? h('p', { class: 'lede' }, lede) : null),
      actions ? h('div', { class: 'page-actions' }, actions) : null));
}

function setPage(main, hero, ...body) {
  main.replaceChildren(...[hero, h('div', { class: 'container page-body' }, ...body.filter(Boolean))].filter(Boolean));
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------

function renderShell(view, renderView) {
  const p = state.profile;
  const leagueName = state.league?.name || config.leagueName;
  const pending = needsMyConfirmation().length;
  const link = (hash, label, ic, badge) => h('a', {
    href: hash, class: 'nav-link', 'aria-current': view === hash ? 'page' : null
  }, icon(ic), h('span', {}, label), badge ? h('span', { class: 'badge-count', 'aria-label': `${badge} waiting` }, badge) : null);

  const menu = h('div', { class: 'user-menu', hidden: true },
    h('div', { class: 'user-menu-head' },
      h('strong', {}, p.fullName || p.email),
      h('span', { class: 'muted' }, p.email),
      h('span', { class: 'role-pill' }, p.teamName ? `${p.role === 'admin' ? 'League admin' : 'Captain'} · ${p.teamName}` : p.role === 'admin' ? 'League admin' : 'League member')),
    h('button', { class: 'menu-item', type: 'button', onclick: () => api.signOut() }, icon('logout'), 'Sign out'));
  const avatar = h('button', {
    class: 'avatar', type: 'button', 'aria-label': 'Account menu', 'aria-expanded': 'false',
    onclick: (ev) => {
      ev.stopPropagation();
      menu.hidden = !menu.hidden;
      avatar.setAttribute('aria-expanded', String(!menu.hidden));
    }
  }, initials(p.fullName || p.email));

  const main = h('main', { id: 'main', tabindex: '-1' });
  root.replaceChildren(...[
    api.isDemo ? demoBanner() : null,
    h('header', { class: 'topbar' },
      h('div', { class: 'container topbar-inner' },
        h('a', { href: '#/results', class: 'brand' }, crest(),
          h('span', { class: 'brand-text' },
            h('span', { class: 'brand-name' }, leagueName),
            h('span', { class: 'brand-sub' }, `Season ${state.league?.currentSeason ?? state.season} · Members' area`))),
        h('div', { class: 'user' }, avatar, menu))),
    h('div', { class: 'navbar' },
      h('div', { class: 'container navbar-inner' },
        h('nav', { class: 'nav', 'aria-label': 'Main' },
          link('#/results', 'Results', 'trophy'),
          isCaptain() ? link('#/log', 'Log a win', 'plus') : null,
          isCaptain() ? link('#/confirm', 'Confirmations', 'inbox', pending) : null,
          isAdmin() ? link('#/disputes', 'Disputes', 'flag', disputesToResolve().length) : null))),
    main,
    h('footer', { class: 'footer' },
      h('div', { class: 'container footer-inner' },
        h('span', { class: 'footer-brand' }, crest(), leagueName),
        h('span', {}, `Season ${state.season} · Results agreed by both captains`)))
  ].filter(Boolean));
  document.title = `${leagueName} results`;
  renderView(main);
}

function demoBanner() {
  const count = api.demoInbox().length;
  return h('div', { class: 'demo-banner' },
    h('span', {}, h('strong', {}, 'Demo mode'), ' — sample data, stored only in this browser.'),
    h('span', { class: 'demo-actions' },
      h('button', { type: 'button', class: 'link-btn', onclick: showDemoInbox }, `Demo inbox (${count})`),
      h('button', { type: 'button', class: 'link-btn', onclick: () => { api.resetDemo(); location.hash = ''; location.reload(); } }, 'Reset demo')));
}

function showDemoInbox() {
  const dialog = h('dialog', { class: 'dialog' },
    h('div', { class: 'dialog-head' }, h('h2', {}, 'Demo inbox'),
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => dialog.close() }, 'Close')),
    h('p', { class: 'muted' }, 'With a real backend these would be sent as emails.'),
    h('ul', { class: 'inbox' }, api.demoInbox().map((m) => h('li', {},
      h('div', { class: 'muted small' }, `To ${m.to} · ${new Date(m.at).toLocaleString('en-GB')}`),
      h('strong', {}, m.subject), h('p', {}, m.body)))));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// Results page
// ---------------------------------------------------------------------------

function renderResults(main) {
  const divs = divisions();
  if (!divs.includes(state.division)) state.division = divs[0] || null;
  const inDivision = state.results.filter((r) => r.division === state.division);
  const visible = inDivision.filter((r) => state.showUnconfirmed ? true : r.status === 'confirmed');
  const standings = computeStandings(inDivision, state.teams.filter((t) => t.division === state.division));
  const unconfirmedCount = inDivision.filter((r) => r.status !== 'confirmed').length;

  const seasonSelect = h('select', {
    'aria-label': 'Season', class: 'select',
    onchange: async (ev) => {
      state.season = ev.target.value;
      await refreshResults();
      route();
    }
  }, state.league.seasons.map((s) => h('option', { value: s, selected: s === state.season }, `Season ${s}`)));

  setPage(main,
    pageHero({
      eyebrow: `Season ${state.season}`,
      title: 'League Results',
      lede: leagueLabel(state.division),
      actions: [divs.length > 1 ? h('select', {
        id: 'division', 'aria-label': 'League', class: 'select',
        onchange: (ev) => { state.division = ev.target.value; route(); }
      }, divs.map((d) => h('option', { value: d, selected: d === state.division }, leagueLabel(d)))) : null,
      seasonSelect, isCaptain() ? h('a', { href: '#/log', class: 'btn btn-primary' }, icon('plus'), 'Log a win') : null]
    }),
    needsMyConfirmation().length ? h('a', { href: '#/confirm', class: 'callout callout-warn' }, icon('inbox'),
      h('span', {}, h('strong', {}, `${needsMyConfirmation().length} result${needsMyConfirmation().length > 1 ? 's' : ''} waiting for your confirmation.`), ' Review now →')) : null,
    disputesToResolve().length ? h('a', { href: '#/disputes', class: 'callout callout-warn' }, icon('flag'),
      h('span', {}, h('strong', {}, `${disputesToResolve().length} disputed result${disputesToResolve().length > 1 ? 's' : ''} to resolve.`), ' Review now →')) : null,
    h('div', { class: 'results-grid' },
      h('div', { class: 'results-main' },
      h('section', { class: 'card', 'aria-labelledby': 'table-title' },
        h('div', { class: 'card-head' }, h('h2', { id: 'table-title' }, state.division ? `${leagueLabel(state.division)} table` : 'League table')),
        standingsTable(standings),
        h('p', { class: 'points-key' }, h('strong', {}, 'Points: '),
          `${POINTS.won20} for a 2–0 win, ${POINTS.won21} for a 2–1 win, ${POINTS.lost21} for a 1–2 loss, ${POINTS.lost20} for a 0–2 loss. `,
          `Unfinished (U): ${UNFINISHED_POINTS.level} each at one set all; ${UNFINISHED_POINTS.ahead} to the team a set up, ${UNFINISHED_POINTS.behind} to the other. `,
          'Ties are split on set difference, then game difference. A championship tiebreak counts as one set and one game.')),
      h('section', { class: 'card', 'aria-labelledby': 'grid-title' },
        h('div', { class: 'card-head' }, h('h2', { id: 'grid-title' }, 'Results grid')),
        resultsMatrix(state.teams.filter((t) => t.division === state.division), inDivision))),
      h('section', { class: 'card', 'aria-labelledby': 'matches-title' },
        h('div', { class: 'card-head' },
          h('h2', { id: 'matches-title' }, 'Matches'),
          h('label', { class: 'switch' },
            h('input', { type: 'checkbox', checked: state.showUnconfirmed, onchange: (ev) => { state.showUnconfirmed = ev.target.checked; route(); } }),
            h('span', {}, `Show unconfirmed${unconfirmedCount ? ` (${unconfirmedCount})` : ''}`))),
        visible.length
          ? h('div', { class: 'match-list' }, visible.map((r) => matchCard(r)))
          : emptyState('calendar', 'No confirmed results yet', isCaptain() ? 'When your team wins, log the result and it appears here once the other captain confirms it.' : 'Results appear here once both captains have agreed them.'))));
}

function standingsTable(rows) {
  if (!rows.length) return emptyState('trophy', 'No teams yet', 'Teams appear here once the league adds them.');
  const mine = state.profile.teamId;
  const signed = (n) => (n > 0 ? `+${n}` : String(n));
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'standings' },
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col', class: 'num' }, '#'), h('th', { scope: 'col' }, 'Team'),
        h('th', { scope: 'col', class: 'num', title: 'Played' }, 'P'), h('th', { scope: 'col', class: 'num hide-sm', title: 'Won' }, 'W'),
        h('th', { scope: 'col', class: 'num hide-sm', title: 'Lost' }, 'L'),
        h('th', { scope: 'col', class: 'num', title: 'Set difference' }, '±S'),
        h('th', { scope: 'col', class: 'num', title: 'Game difference' }, '±G'), h('th', { scope: 'col', class: 'num pts', title: 'Points' }, 'Pts'),
        h('th', { scope: 'col', class: 'hide-sm' }, 'Form'))),
      h('tbody', {}, rows.map((r) => h('tr', { class: r.teamId === mine ? 'is-mine' : null },
        h('td', { class: 'num pos' }, r.position),
        h('th', { scope: 'row', class: 'team' }, r.name),
        h('td', { class: 'num' }, r.played), h('td', { class: 'num hide-sm' }, r.won), h('td', { class: 'num hide-sm' }, r.lost),
        h('td', { class: 'num', title: `Sets won–lost: ${r.setsFor}–${r.setsAgainst}` }, signed(r.setDiff)),
        h('td', { class: 'num', title: `Games won–lost: ${r.gamesFor}–${r.gamesAgainst}` }, signed(r.gameDiff)),
        h('td', { class: 'num pts' }, r.points),
        h('td', { class: 'hide-sm' }, h('span', { class: 'form' }, r.form.map((f) => h('span', { class: `form-dot form-${f}`, title: { W: 'Won', L: 'Lost', U: 'Unfinished' }[f] }, f)))))))));
}

// The championship tiebreak is scored 1-0: typing 1 (or 0) in one team's TB
// box fills in the other team's box.
function linkTiebreak(inputs) {
  const [a, b] = [inputs[0][2], inputs[1][2]];
  for (const [box, other] of [[a, b], [b, a]]) {
    box.addEventListener('input', () => {
      if (box.value === '1' || box.value === '0') other.value = box.value === '1' ? '0' : '1';
    });
  }
}

// Every team against every other: each cell is the row team's points and its
// score in that match (confirmed results only).
function resultsMatrix(teams, results) {
  if (teams.length < 2) return emptyState('calendar', 'No grid yet', 'The grid fills in as results are confirmed.');
  const sorted = [...teams].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  const confirmed = results.filter((r) => r.status === 'confirmed').sort((a, b) => a.matchDate.localeCompare(b.matchDate));
  const cell = (row, col) => {
    const games = confirmed.filter((r) => (r.homeTeamId === row.id && r.awayTeamId === col.id) || (r.homeTeamId === col.id && r.awayTeamId === row.id));
    if (!games.length) return h('td', { class: 'rm-cell rm-empty' }, h('span', { class: 'sr-only' }, 'Not played'));
    return h('td', { class: 'rm-cell' }, games.map((r) => {
      const sets = r.sets.map(([hm, aw]) => (r.homeTeamId === row.id ? [hm, aw] : [aw, hm]));
      const won = sets.filter(([x, y]) => x > y).length, lost = sets.length - won;
      const unfinished = !!r.unfinished;
      const pts = matchPoints(won, lost, { unfinished }), theirs = matchPoints(lost, won, { unfinished });
      return h('div', { class: `rm-game ${pts > theirs ? 'rm-won' : pts < theirs ? 'rm-lost' : 'rm-level'}`, title: formatDate(r.matchDate) + (unfinished ? ' · unfinished' : '') },
        h('span', { class: 'rm-pts' }, pts),
        h('span', { class: 'rm-score' }, sets.map(([x, y]) => `${x}–${y}`).join(', ')),
        unfinished ? h('span', { class: 'rm-unf' }, 'Unfinished') : null);
    }));
  };
  return [h('div', { class: 'table-wrap rm-wrap' },
    h('table', { class: 'results-matrix' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col', class: 'rm-corner' }, 'Team'),
        sorted.map((t) => h('th', { scope: 'col', title: t.name }, t.id)))),
      h('tbody', {}, sorted.map((row) => h('tr', { class: row.id === state.profile.teamId ? 'is-mine' : null },
        h('th', { scope: 'row', class: 'rm-team' }, h('span', { class: 'rm-id' }, row.id), h('span', { class: 'rm-name' }, row.name)),
        sorted.map((col) => (col.id === row.id ? h('td', { class: 'rm-self', 'aria-label': 'Same team' }) : cell(row, col)))))))),
    h('p', { class: 'points-key rm-key' }, 'Each row shows that team\u2019s points and score against the team in the column.')];
}

const STATUS_LABEL = { pending: 'Awaiting confirmation', confirmed: 'Confirmed', disputed: 'Disputed' };

function matchCard(r, { actions = null } = {}) {
  const tb = r.sets.length === 3;
  const row = (teamId, side) => {
    const won = r.winnerTeamId === teamId;
    return h('div', { class: `sb-row${won ? ' is-winner' : ''}` },
      h('span', { class: 'sb-team' }, won ? icon('ball', 'sb-ball') : h('span', { class: 'sb-ball-space' }),
        h('span', { class: 'sb-name' }, teamName(teamId)),
        teamId === state.profile.teamId ? h('span', { class: 'you' }, 'You') : null),
      [0, 1, 2].map((i) => {
        const s = r.sets[i];
        if (!s) return h('span', { class: 'sb-score sb-empty' }, '');
        const mine = side === 'home' ? s[0] : s[1], theirs = side === 'home' ? s[1] : s[0];
        return h('span', { class: `sb-score${mine > theirs ? ' sb-set-won' : ''}${i === 2 ? ' sb-tb' : ''}` }, mine);
      }));
  };
  return h('article', { class: `match status-${r.status}${r.unfinished ? ' is-unfinished' : ''}` },
    h('div', { class: 'match-meta' },
      h('span', {}, formatDate(r.matchDate)),
      r.unfinished ? h('span', { class: 'pill pill-unfinished' }, r.sets.length === 2 ? 'Unfinished · one set all' : 'Unfinished') : null,
      r.status !== 'confirmed' ? h('span', { class: `pill pill-${r.status}` }, STATUS_LABEL[r.status]) : null),
    h('div', { class: 'scoreboard', role: 'group', 'aria-label': `${teamName(r.homeTeamId)} v ${teamName(r.awayTeamId)}` },
      h('div', { class: 'sb-row sb-head', 'aria-hidden': 'true' }, h('span', { class: 'sb-team' }, ''), h('span', { class: 'sb-score' }, '1'),
        h('span', { class: 'sb-score' }, '2'), h('span', { class: 'sb-score' }, tb ? 'TB' : '')),
      row(r.homeTeamId, 'home'), row(r.awayTeamId, 'away')),
    r.status === 'disputed' && r.disputeReason ? h('p', { class: 'dispute-reason' }, icon('flag'), h('span', {}, r.disputeReason)) : null,
    actions);
}

function emptyState(ic, title, text) {
  return h('div', { class: 'empty' }, h('span', { class: 'empty-icon' }, icon(ic)), h('h3', {}, title), h('p', {}, text));
}

// ---------------------------------------------------------------------------
// Log a win
// ---------------------------------------------------------------------------

function renderLog(main) {
  if (!isCaptain()) {
    setPage(main, pageHero({ title: 'Log a win' }), emptyState('lock', 'Captains only', 'Only team captains can log results.'));
    return;
  }
  const p = state.profile;
  const opponents = state.teams.filter((t) => t.active !== false && t.division === p.division && t.id !== p.teamId);
  // The team logging the win is always recorded as the home team.
  const form = { opponentId: '', date: todayIso(), unfinished: false };

  const opponent = h('select', { id: 'opponent', class: 'select', required: true },
    h('option', { value: '' }, 'Choose your opponent…'),
    opponents.map((t) => h('option', { value: t.id }, t.name)));
  const date = h('input', { id: 'match-date', type: 'date', class: 'input', required: true, value: form.date, max: todayIso() });
  // Scoreboard input: your team, then the opponent; columns set 1, set 2, tiebreak.
  const inputs = [0, 1].map((side) => [0, 1, 2].map((set) => h('input', {
    type: 'number', inputmode: 'numeric', min: '0', max: set === 2 ? '1' : '7', class: 'score-input',
    'aria-label': `${set === 2 ? 'Championship tiebreak' : `Set ${set + 1}`}, ${side === 0 ? 'your team' : 'opponent'}`,
    disabled: set === 2, dataset: { side: String(side), set: String(set) }
  })));
  const nameCells = [h('span', { class: 'sb-name' }), h('span', { class: 'sb-name' })];
  const tbHead = h('span', { class: 'sb-score sb-tb-head is-off', title: 'Championship tiebreak: only at one set all. 1 for the winner, 0 for the loser.' }, 'TB');
  linkTiebreak(inputs);
  const scoreGrid = h('div', { class: 'scoreboard scoreboard-input' },
    h('div', { class: 'sb-row sb-head' }, h('span', { class: 'sb-team' }), h('span', { class: 'sb-score' }, 'Set 1'), h('span', { class: 'sb-score' }, 'Set 2'), tbHead),
    [0, 1].map((side) => h('div', { class: 'sb-row' }, h('span', { class: 'sb-team' }, nameCells[side]), inputs[side])));

  // Unfinished match (e.g. stopped by rain or time): only completed sets, no tiebreak.
  const unfinishedBox = h('input', { id: 'unfinished', type: 'checkbox' });
  const FINISHED_HINT = 'Best of two sets. At one set all, a championship tiebreak decides the match: enter it as 1–0 to the team that won it, not the points.';
  const UNFINISHED_HINT = `Enter only the sets that were completed, and leave out the set that wasn't finished. One set all: ${UNFINISHED_POINTS.level} points each. One set up: ${UNFINISHED_POINTS.ahead} points to the team ahead, ${UNFINISHED_POINTS.behind} to the team behind, and the team ahead logs it.`;
  const hint = h('p', { class: 'hint' }, FINISHED_HINT);
  const summary = h('div', { class: 'verdict', role: 'status', 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn btn-primary btn-lg', type: 'submit', disabled: true }, icon('check'), 'Send for confirmation');

  const sides = () => ({ home: p.teamId, away: form.opponentId });
  const val = (side, set) => inputs[side][set].value;

  function readSets() {
    const sets = [];
    for (let i = 0; i < 3; i++) {
      const a = val(0, i), b = val(1, i);
      if (a === '' && b === '') continue;
      if (a === '' || b === '') return { incomplete: true };
      sets.push([Number(a), Number(b)]);
    }
    return { sets };
  }

  function update() {
    form.opponentId = opponent.value;
    form.date = date.value;
    form.unfinished = unfinishedBox.checked;
    hint.textContent = form.unfinished ? UNFINISHED_HINT : FINISHED_HINT;
    const { home, away } = sides();
    nameCells[0].textContent = home ? teamName(home) : 'Opponent';
    nameCells[1].textContent = away ? teamName(away) : 'Opponent';

    // The championship tiebreak only opens at one set all.
    const setWinner = (i) => {
      const a = val(0, i), b = val(1, i);
      if (a === '' || b === '' || !isValidSet(Number(a), Number(b))) return null;
      return Number(a) > Number(b) ? 'home' : 'away';
    };
    const w1 = setWinner(0), w2 = setWinner(1);
    const tbOpen = !form.unfinished && !!w1 && !!w2 && w1 !== w2;
    inputs.forEach((row) => { row[2].disabled = !tbOpen; if (!tbOpen) row[2].value = ''; });
    tbHead.classList.toggle('is-off', !tbOpen);

    let kind = 'idle', text = 'Enter the score, your team first.', ok = false;
    const { sets, incomplete } = readSets();
    if (!form.opponentId) text = 'Choose your opponent to start.';
    else if (form.unfinished) {
      if (!incomplete && sets.length >= 1) {
        try {
          const { winner } = validateScore(sets, { unfinished: true });
          const aheadId = winner === 'home' ? home : winner === 'away' ? away : null;
          if (!aheadId) {
            kind = 'win'; ok = true;
            text = `Unfinished at one set all: ${UNFINISHED_POINTS.level} points each. ${teamName(form.opponentId)}'s captain will be asked to confirm.`;
          } else if (aheadId === p.teamId) {
            kind = 'win'; ok = true;
            text = `Unfinished with ${teamName(aheadId)} a set up: ${UNFINISHED_POINTS.ahead} points to ${teamName(aheadId)}, ${UNFINISHED_POINTS.behind} to ${teamName(form.opponentId)}. Their captain will be asked to confirm.`;
          } else {
            kind = 'warn';
            text = `${teamName(aheadId)} were a set up, so their captain logs it, and you'll be asked to confirm it.`;
          }
        } catch (e) { kind = 'error'; text = e.message; }
      } else text = 'Enter the completed sets, your team first.';
    } else if (!incomplete && sets.length >= 2 && (!tbOpen || sets.length === 3)) {
      try {
        const { winner } = validateScore(sets);
        const winnerId = winner === 'home' ? home : away;
        if (winnerId === p.teamId) {
          kind = 'win'; ok = true;
          text = `Win for ${teamName(winnerId)}. ${teamName(form.opponentId)}'s captain will be asked to confirm.`;
        } else {
          kind = 'warn';
          text = `That's a win for ${teamName(winnerId)}. The winning captain logs the result, and you'll be asked to confirm it.`;
        }
      } catch (e) { kind = 'error'; text = e.message; }
    } else if (tbOpen && sets && sets.length === 2) text = 'One set all: enter 1 in the TB box for the team that won the championship tiebreak.';
    summary.className = `verdict verdict-${kind}`;
    summary.replaceChildren(icon(kind === 'win' ? 'checkCircle' : kind === 'idle' ? 'ball' : 'alert'), h('span', {}, text));
    submit.disabled = !(ok && form.date);
  }

  const formEl = h('form', { class: 'card log-card', novalidate: true },
    h('div', { class: 'log-grid' },
      h('label', { class: 'field' }, h('span', {}, 'Opponent'), opponent),
      h('label', { class: 'field' }, h('span', {}, 'Match date'), date)),
    h('div', { class: 'field' },
      h('div', { class: 'score-head' }, h('span', { class: 'field-label' }, 'Score'),
        h('label', { class: 'switch' }, unfinishedBox, h('span', {}, 'Unfinished match'))),
      scoreGrid, hint),
    summary,
    h('div', { class: 'form-foot' }, submit));
  formEl.addEventListener('input', update);
  formEl.addEventListener('change', update);
  formEl.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (submit.disabled) return;
    busy(submit, async () => {
      try {
        await api.submitResult({ opponentId: form.opponentId, venue: 'home', matchDate: form.date, sets: readSets().sets, unfinished: form.unfinished });
        await refreshResults();
        const oppName = teamName(form.opponentId);
        setPage(main, pageHero({ eyebrow: `${p.teamName} · ${leagueLabel(p.division)}`, title: 'Result logged' }), h('section', { class: 'card success' },
          h('span', { class: 'success-icon' }, icon('checkCircle')),
          h('h2', {}, 'Sent for confirmation'),
          h('p', {}, `We've emailed ${oppName}'s captain. The result goes into the table as soon as they confirm it.`),
          h('div', { class: 'success-actions' },
            h('a', { href: '#/confirm', class: 'btn btn-secondary' }, 'Track it'),
            h('button', { type: 'button', class: 'btn btn-primary', onclick: () => route() }, icon('plus'), 'Log another'))));
      } catch (e) { toast(e.message, 'error'); }
    });
  });

  setPage(main,
    pageHero({
      eyebrow: `${p.teamName} · ${leagueLabel(p.division)}`,
      title: 'Log a win',
      lede: "The winning captain logs the score. The losing captain is emailed to confirm it before it counts. Match not finished? Turn on 'Unfinished match'."
    }),
    formEl);
  update();
}

// ---------------------------------------------------------------------------
// Confirmations
// ---------------------------------------------------------------------------

function renderConfirmations(main) {
  if (!isCaptain()) {
    setPage(main, pageHero({ title: 'Confirmations' }), emptyState('lock', 'Captains only', 'Confirmations are handled by team captains.'));
    return;
  }
  // Confirmations are always about the current season.
  if (state.season !== state.league.currentSeason) {
    state.season = state.league.currentSeason;
    main.replaceChildren(h('div', { class: 'loading' }, h('span', { class: 'spinner' }), 'Loading…'));
    refreshResults().then(route, (e) => toast(e.message, 'error'));
    return;
  }
  const mine = state.profile.teamId;
  const toConfirm = needsMyConfirmation();
  const waiting = state.results.filter((r) => r.status === 'pending' && loggerOf(r) === mine);
  const disputed = state.results.filter((r) => r.status === 'disputed' && [r.homeTeamId, r.awayTeamId].includes(mine));

  const section = (title, sub, items, render, emptyText) => h('section', { class: 'confirm-section' },
    h('div', { class: 'section-head' }, h('h2', {}, title, h('span', { class: 'count' }, items.length)), h('p', { class: 'muted' }, sub)),
    items.length ? h('div', { class: 'match-list' }, items.map(render)) : h('p', { class: 'muted empty-line' }, emptyText));

  setPage(main,
    pageHero({
      eyebrow: state.profile.teamName,
      title: 'Confirmations',
      lede: 'Results only count once both captains agree them.'
    }),
    section('Needs your confirmation', 'Results other captains have logged as a win against you.', toConfirm, confirmCard, 'Nothing to confirm right now.'),
    section('Waiting for the other captain', 'Wins you logged that the losing captain hasn\'t confirmed yet.', waiting, (r) => matchCard(r), 'No results waiting.'),
    section('Disputed', 'A league admin will look into these and email both captains with the outcome.', disputed, (r) => matchCard(r), 'No disputes.'));
}

// ---------------------------------------------------------------------------
// Disputes (league admins)
// ---------------------------------------------------------------------------

function renderDisputes(main) {
  if (!isAdmin()) {
    setPage(main, pageHero({ title: 'Disputes' }), emptyState('lock', 'League admins only', 'Disputed results are resolved by the league admins.'));
    return;
  }
  // Disputes are always about the current season.
  if (state.season !== state.league.currentSeason) {
    state.season = state.league.currentSeason;
    main.replaceChildren(h('div', { class: 'loading' }, h('span', { class: 'spinner' }), 'Loading…'));
    refreshResults().then(route, (e) => toast(e.message, 'error'));
    return;
  }
  const open = disputesToResolve();
  const mine = state.results.filter((r) => r.status === 'disputed' && involvesMyTeam(r));
  setPage(main,
    pageHero({
      eyebrow: 'League admin',
      title: 'Disputes',
      lede: 'Check the reason and speak to both captains. Then confirm the result as logged, correct the score, or void it so the match can be logged again. Both captains and the league are emailed the outcome.'
    }),
    h('section', { class: 'confirm-section' },
      h('div', { class: 'section-head' }, h('h2', {}, 'To resolve', h('span', { class: 'count' }, open.length)),
        h('p', { class: 'muted' }, `Disputed results in season ${state.season}.`)),
      open.length ? h('div', { class: 'match-list' }, open.map(disputeCard))
        : h('p', { class: 'muted empty-line' }, 'No disputes to resolve. Nice.')),
    mine.length ? h('section', { class: 'confirm-section' },
      h('div', { class: 'section-head' }, h('h2', {}, 'Involving your team', h('span', { class: 'count' }, mine.length)),
        h('p', { class: 'muted' }, "You can't resolve these yourself. Another league admin needs to, or the organiser can in the spreadsheet.")),
      h('div', { class: 'match-list' }, mine.map((r) => matchCard(r)))) : null);
}

function disputeCard(r) {
  let mode = null;
  const note = h('textarea', { class: 'input', rows: '2', maxlength: '1000', placeholder: 'Optional: a short explanation for both captains' });

  // Score editor for "correct the score", home team first, prefilled with what was logged.
  const inputs = [0, 1].map((side) => [0, 1, 2].map((set) => h('input', {
    type: 'number', inputmode: 'numeric', min: '0', max: set === 2 ? '1' : '7', class: 'score-input',
    'aria-label': `${set === 2 ? 'Championship tiebreak' : `Set ${set + 1}`}, ${side === 0 ? 'home' : 'away'} team`,
    value: r.sets[set] ? String(r.sets[set][side]) : '', dataset: { side: String(side), set: String(set) },
    disabled: set === 2 && !!r.unfinished
  })));
  linkTiebreak(inputs);
  const verdict = h('div', { class: 'verdict', role: 'status', 'aria-live': 'polite' });
  const editor = h('div', { class: 'field resolve-score' },
    h('span', { class: 'field-label' }, r.unfinished ? 'Correct score (home team first, completed sets only)' : 'Correct score (home team first)'),
    h('div', { class: 'scoreboard scoreboard-input' },
      h('div', { class: 'sb-row sb-head' }, h('span', { class: 'sb-team' }), h('span', { class: 'sb-score' }, 'Set 1'),
        h('span', { class: 'sb-score' }, 'Set 2'), h('span', { class: 'sb-score' }, 'TB')),
      [r.homeTeamId, r.awayTeamId].map((id, side) => h('div', { class: 'sb-row' },
        h('span', { class: 'sb-team' }, h('span', { class: 'sb-name' }, teamName(id))), inputs[side]))),
    verdict);

  const readSets = () => {
    const sets = [];
    for (let i = 0; i < 3; i++) {
      const a = inputs[0][i].value, b = inputs[1][i].value;
      if (a === '' && b === '') continue;
      if (a === '' || b === '') return null;
      sets.push([Number(a), Number(b)]);
    }
    return sets;
  };
  const apply = h('button', { type: 'button', class: 'btn btn-primary' });
  const title = h('p', { class: 'resolve-title' });
  const checkScore = () => {
    if (mode !== 'correct') return;
    const sets = readSets();
    let kind = 'error', text = 'Fill in both scores for each set.';
    if (sets) {
      try {
        const { winner } = validateScore(sets, { unfinished: !!r.unfinished });
        const same = JSON.stringify(sets) === JSON.stringify(r.sets);
        const who = winner ? teamName(winner === 'home' ? r.homeTeamId : r.awayTeamId) : null;
        kind = same ? 'warn' : 'win';
        text = same ? 'This is the score as logged. Use "Confirm as logged" instead, or change the score.'
          : !r.unfinished ? `Win for ${who}.`
          : who ? `Unfinished with ${who} a set up.` : 'Unfinished at one set all.';
      } catch (e) { text = e.message; }
    }
    verdict.className = `verdict verdict-${kind}`;
    verdict.replaceChildren(icon(kind === 'win' ? 'checkCircle' : 'alert'), h('span', {}, text));
    apply.disabled = kind !== 'win';
  };
  inputs.flat().forEach((i) => i.addEventListener('input', checkScore));

  const MODES = {
    confirm: { title: 'Confirm the result exactly as it was logged.', button: 'Confirm result', icon: 'check', cls: 'btn-primary' },
    correct: { title: 'Enter the correct score. The result is then confirmed with that score.', button: 'Confirm corrected score', icon: 'check', cls: 'btn-primary' },
    void: { title: "Void the result. It won't count, and the winning captain can log the match again.", button: 'Void result', icon: 'flag', cls: 'btn-danger' }
  };
  const panel = h('div', { class: 'dispute-box resolve-panel', hidden: true },
    title, editor,
    h('label', { class: 'field' }, h('span', {}, 'Note to the captains'), note),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { panel.hidden = true; buttons.hidden = false; mode = null; } }, 'Cancel'),
      apply));
  const open = (m) => {
    mode = m;
    const cfg = MODES[m];
    title.textContent = cfg.title;
    apply.className = `btn ${cfg.cls}`;
    apply.replaceChildren(icon(cfg.icon), cfg.button);
    apply.disabled = false;
    editor.hidden = m !== 'correct';
    buttons.hidden = true;
    panel.hidden = false;
    checkScore();
  };
  const buttons = h('div', { class: 'actions' },
    h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => open('void') }, 'Void'),
    h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => open('correct') }, 'Correct score'),
    h('button', { type: 'button', class: 'btn btn-primary', onclick: () => open('confirm') }, icon('check'), 'Confirm as logged'));

  apply.addEventListener('click', () => busy(apply, async () => {
    try {
      const status = await api.resolveDispute(r.id, mode, { sets: mode === 'correct' ? readSets() : undefined, note: note.value });
      await refreshResults();
      toast(status === 'void' ? 'Result voided. Both captains have been emailed.' : 'Dispute resolved. Both captains have been emailed.');
      route();
    } catch (e) { toast(e.message, 'error'); }
  }));
  return matchCard(r, { actions: h('div', { class: 'match-actions' }, buttons, panel) });
}

function confirmCard(r) {
  const reason = h('textarea', { class: 'input', rows: '3', maxlength: '1000', placeholder: "What's wrong with this result? (e.g. the correct score)" });
  const disputeBox = h('div', { class: 'dispute-box', hidden: true },
    h('label', { class: 'field' }, h('span', {}, 'Reason for dispute'), reason),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { disputeBox.hidden = true; buttons.hidden = false; } }, 'Cancel'),
      h('button', { type: 'button', class: 'btn btn-danger', onclick: (ev) => respond(ev.currentTarget, 'dispute', reason.value) }, icon('flag'), 'Send dispute')));
  const buttons = h('div', { class: 'actions' },
    h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { buttons.hidden = true; disputeBox.hidden = false; reason.focus(); } }, icon('flag'), 'Dispute'),
    h('button', { type: 'button', class: 'btn btn-primary', onclick: (ev) => respond(ev.currentTarget, 'confirm') }, icon('check'), 'Confirm result'));

  async function respond(button, decision, why) {
    await busy(button, async () => {
      try {
        const status = await api.respond(r.id, decision, why);
        await refreshResults();
        toast(status === 'confirmed' ? 'Result confirmed. The league table is updated.' : 'Dispute sent to the league.');
        route();
      } catch (e) { toast(e.message, 'error'); }
    });
  }
  return matchCard(r, { actions: h('div', { class: 'match-actions' }, buttons, disputeBox) });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function boot() {
  root.replaceChildren(h('div', { class: 'loading' }, h('span', { class: 'spinner' }), 'Loading…'));
  // Handle sign-in changes after the current call has finished.
  api.onAuthChange((event) => setTimeout(async () => {
    if (event === 'SIGNED_OUT') {
      // Only redraw if the app was showing; otherwise keep any message on the sign-in page.
      const wasSignedIn = !!state.profile;
      resetState();
      if (wasSignedIn) { history.replaceState(null, '', location.pathname); renderSignIn(); }
    }
    // Signed in some other way than the form below (e.g. another tab).
    if (event === 'SIGNED_IN' && !state.profile && !memberLoad) {
      try { if (await loadMember()) go('#/results'); else renderSignIn(); } catch (e) { toast(e.message, 'error'); }
    }
  }, 0));
  // Close the account menu when clicking elsewhere.
  document.addEventListener('click', (ev) => {
    const menu = document.querySelector('.user-menu');
    if (menu && !menu.hidden && !menu.contains(ev.target)) {
      menu.hidden = true;
      document.querySelector('.avatar')?.setAttribute('aria-expanded', 'false');
    }
  });
  window.addEventListener('hashchange', () => { route(); document.getElementById('main')?.focus({ preventScroll: true }); });
  // Pick up new results when someone comes back to the tab.
  document.addEventListener('visibilitychange', async () => {
    const typing = document.querySelector('form.log-card, .dispute-box:not([hidden])');
    if (document.visibilityState === 'visible' && state.profile && !typing) {
      try { await refreshResults(); route(); } catch { /* keep showing what we have */ }
    }
  });
  try {
    if (await api.getUser()) await loadMember();
  } catch (e) {
    state.signInNotice = e.message;
  }
  route();
}

boot();
