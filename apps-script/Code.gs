/** @OnlyCurrentDoc */

/**
 * Tennis league: Google Apps Script backend for the website on GitHub Pages.
 *
 * The Google Sheet this script belongs to is the database:
 *   Settings   league name, current season, site link, league email addresses
 *   Teams      Team ID | Team name | Division | Active
 *   Members    Email | Name | Role (captain / viewer / admin; admins resolve disputes) | Team ID
 *   Results    one row per logged match (written by this script)
 *   Email log  every email this script sends, or why it could not
 *
 * The website talks to this script with JSON POSTs:
 *   { action, token?, ...params }  ->  { ok: true, data } | { ok: false, error, code? }
 *
 * Who may do what is decided here, never in the browser:
 *   - Only emails on the Members tab can get a sign-in code, and the code is
 *     emailed to that address, so having the code proves the email is theirs.
 *   - A signed-in browser holds a token signed with a secret that only this
 *     script knows (Script Properties). Every request re-checks the Members
 *     tab, so removing someone there locks them out straight away.
 *   - Only the winning captain can log a result; only the losing captain can
 *     confirm or dispute it.
 *
 * Deploy: Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.
 * After changing this file: Deploy > Manage deployments > Edit > Version: New version.
 */

var SESSION_DAYS = 30;
var CODE_MINUTES = 10;
var CODE_MAX_ATTEMPTS = 5;
var CODE_RESEND_SECONDS = 60;
var CODES_PER_HOUR = 5;
var RESULTS_PER_DAY = 10;
var EMAILS_KEPT_FOR_RESULTS = 15; // stop sending sign-in codes when Gmail's daily quota gets this low

var TABS = {
  Settings: ['Setting', 'Value', 'Notes'],
  Teams: ['Team ID', 'Team name', 'Division', 'Active'],
  Members: ['Email', 'Name', 'Role', 'Team ID'],
  Results: ['Result ID', 'Season', 'Division', 'Match date', 'Home team', 'Away team', 'Winner',
            'Score (home first)', 'Status', 'Submitted by', 'Submitted at', 'Responded by',
            'Responded at', 'Dispute reason', 'Resolved by', 'Resolved at', 'Resolution note', 'Unfinished'],
  'Email log': ['Time', 'Kind', 'To', 'Subject', 'Result ID', 'Outcome']
};
var STATUSES = ['pending', 'confirmed', 'disputed', 'void'];
// Columns added after the first release: setup() and resolveDispute add them to older sheets.
var LATER_COLUMNS = { Results: ['Resolved by', 'Resolved at', 'Resolution note', 'Unfinished'] };
var ROLES = ['captain', 'viewer', 'admin'];

function UserError(message, code) {
  this.message = message;
  this.code = code || null;
}

function fail_(message, code) { throw new UserError(message, code); }

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function doGet() {
  return json_({ ok: true, data: { service: 'tennis-league', status: 'running' } });
}

function doPost(e) {
  try {
    var body;
    try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
    catch (err) { fail_('Bad request.'); }
    var action = ACTIONS[body.action];
    if (!action || !Object.prototype.hasOwnProperty.call(ACTIONS, body.action)) fail_('Unknown action.');
    var member = action.signedIn ? requireMember_(body.token) : null;
    return json_({ ok: true, data: action.run(body, member) });
  } catch (err) {
    if (err instanceof UserError) return json_({ ok: false, error: err.message, code: err.code });
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'Something went wrong on the league server. Please try again.' });
  }
}

var ACTIONS = {
  sendCode: { run: sendCode_ },
  verifyCode: { run: verifyCode_ },
  getProfile: { run: getProfile_ },
  getLeague: { run: getLeague_, signedIn: true },
  listTeams: { run: listTeams_, signedIn: true },
  listResults: { run: listResults_, signedIn: true },
  submitResult: { run: submitResult_, signedIn: true },
  respond: { run: respond_, signedIn: true },
  resolveDispute: { run: resolveDispute_, signedIn: true }
};

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// Sign in: a 6-digit code emailed to addresses on the Members tab
// ---------------------------------------------------------------------------

function normEmail_(v) { return String(v || '').trim().toLowerCase(); }

function sendCode_(body) {
  var email = normEmail_(body.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) fail_('Please enter a valid email address.');
  var member = findMember_(email);
  if (!member) fail_("That email isn't on the league's members list. Ask the league organiser to add you.", 'not_member');

  var cache = CacheService.getScriptCache();
  var key = hash_(email);
  return withLock_(function () {
    if (cache.get('resend:' + key)) fail_('A code was sent less than a minute ago. Please check your email (and junk folder).');
    var sent = Number(cache.get('hourly:' + key) || 0);
    if (sent >= CODES_PER_HOUR) fail_('Too many codes requested. Please wait an hour and try again.');
    if (MailApp.getRemainingDailyQuota() <= EMAILS_KEPT_FOR_RESULTS) {
      fail_("The league has used today's email allowance. Please try again tomorrow.");
    }

    var code = randomDigits_(6);
    var settings = getSettings_();
    var html = emailShell_(settings, 'Your sign-in code',
      '<p style="margin:0 0 16px">Use this code to sign in to the league site. It expires in ' + CODE_MINUTES + ' minutes.</p>' +
      '<p style="font-size:32px;font-weight:bold;letter-spacing:.3em;margin:0 0 16px">' + code + '</p>',
      "If you didn't ask for this code you can ignore this email.");
    if (!sendEmail_('sign_in_code', [email], code + ' is your ' + settings.leagueName + ' sign-in code', html, '')) {
      fail_("We couldn't send the email. Please try again in a few minutes.");
    }
    cache.put('code:' + key, JSON.stringify({ hash: hash_(email + ':' + code), attempts: 0 }), CODE_MINUTES * 60);
    cache.put('resend:' + key, '1', CODE_RESEND_SECONDS);
    cache.put('hourly:' + key, String(sent + 1), 3600);
    return true;
  });
}

function verifyCode_(body) {
  var email = normEmail_(body.email);
  var code = String(body.code || '').replace(/\s/g, '');
  var cache = CacheService.getScriptCache();
  var key = 'code:' + hash_(email);
  var wrong = 'That code is wrong or has expired. Check the latest email, or send a new code.';
  return withLock_(function () {
    var stored = cache.get(key);
    if (!stored) fail_(wrong);
    stored = JSON.parse(stored);
    if (!/^\d{6}$/.test(code) || !safeEqual_(stored.hash, hash_(email + ':' + code))) {
      stored.attempts += 1;
      if (stored.attempts >= CODE_MAX_ATTEMPTS) cache.remove(key);
      else cache.put(key, JSON.stringify(stored), CODE_MINUTES * 60);
      fail_(stored.attempts >= CODE_MAX_ATTEMPTS ? 'Too many wrong codes. Please send yourself a new code.' : wrong);
    }
    cache.remove(key);
    if (!findMember_(email)) fail_("That email isn't on the league's members list. Ask the league organiser to add you.", 'not_member');
    var expires = Date.now() + SESSION_DAYS * 864e5;
    return { token: makeToken_(email, expires), email: email, expires: expires };
  });
}

// Token: base64url(payload) + "." + base64url(HMAC-SHA256(payload, secret))
function makeToken_(email, expires) {
  var payload = Utilities.base64EncodeWebSafe(JSON.stringify({ e: email, x: expires }), Utilities.Charset.UTF_8).replace(/=+$/, '');
  return payload + '.' + sign_(payload);
}

function sign_(text) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret_())).replace(/=+$/, '');
}

function readToken_(token) {
  var parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !safeEqual_(parts[1], sign_(parts[0]))) return null;
  try {
    var bytes = Utilities.base64DecodeWebSafe(parts[0] + '==='.slice((parts[0].length + 3) % 4));
    var data = JSON.parse(Utilities.newBlob(bytes).getDataAsString('UTF-8'));
    if (typeof data.e !== 'string' || typeof data.x !== 'number' || data.x < Date.now()) return null;
    return normEmail_(data.e);
  } catch (err) {
    return null;
  }
}

function requireMember_(token) {
  var email = readToken_(token);
  if (!email) fail_('Your sign-in has expired. Please sign in again.', 'auth');
  var member = findMember_(email);
  if (!member) fail_("That email isn't on the league's members list. Ask the league organiser to add you.", 'auth');
  return member;
}

function secret_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('SESSION_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('SESSION_SECRET', s);
  }
  return s;
}

function hash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function safeEqual_(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Apps Script has no crypto random API; getUuid() is backed by a secure generator.
function randomDigits_(n) {
  var out = '';
  while (out.length < n) {
    var hex = Utilities.getUuid().replace(/-/g, '');
    hex = hex.slice(0, 12) + hex.slice(13, 16) + hex.slice(17); // skip the UUID's fixed version/variant digits
    for (var i = 0; i + 4 <= hex.length && out.length < n; i += 4) {
      var v = parseInt(hex.slice(i, i + 4), 16);
      if (v < 60000) out += String(v % 10); // drop values that would bias the digits
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the Sheet
// ---------------------------------------------------------------------------

function sheet_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) fail_('The league spreadsheet is missing its "' + name + '" tab. Ask the organiser to run setup.');
  return sh;
}

// Rows as objects keyed by header, so the organiser can add columns of their own.
function readTab_(name) {
  var values = sheet_(name).getDataRange().getValues();
  var headers = values.shift().map(function (h) { return String(h).trim(); });
  return values.map(function (row, i) {
    var obj = { _row: i + 2 };
    headers.forEach(function (h, c) { if (h) obj[h] = row[c]; });
    return obj;
  }).filter(function (o) {
    return Object.keys(o).some(function (k) { return k !== '_row' && String(o[k]).trim() !== ''; });
  });
}

function text_(v) { return String(v === null || v === undefined ? '' : v).trim(); }

function truthy_(v) {
  if (v === true) return true;
  return /^(true|yes|y|1|active)$/i.test(text_(v));
}

function isoDate_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return text_(v);
}

function isoTime_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return v.toISOString();
  return text_(v) || null;
}

function getSettings_() {
  var map = {};
  readTab_('Settings').forEach(function (r) { map[text_(r.Setting).toLowerCase()] = r.Value; });
  var season = text_(map['current season']) || String(new Date().getFullYear());
  return {
    leagueName: text_(map['league name']) || 'Tennis League',
    currentSeason: season,
    siteUrl: text_(map['site link']),
    leagueEmails: text_(map['league emails']).split(/[,;\s]+/).map(normEmail_).filter(Boolean),
    replyTo: normEmail_(map['reply-to email'])
  };
}

function getTeams_() {
  return readTab_('Teams').map(function (r) {
    return { id: text_(r['Team ID']), name: text_(r['Team name']), division: text_(r.Division), active: truthy_(r.Active) };
  }).filter(function (t) { return t.id; });
}

function getMembers_() {
  return readTab_('Members').map(function (r) {
    return { email: normEmail_(r.Email), fullName: text_(r.Name), role: text_(r.Role).toLowerCase() || 'viewer', teamId: text_(r['Team ID']) || null };
  }).filter(function (m) { return m.email; });
}

function findMember_(email) {
  email = normEmail_(email);
  var found = getMembers_().filter(function (m) { return m.email === email; })[0];
  return found || null;
}

function getResults_() {
  return readTab_('Results').map(function (r) {
    var sets = parseScore_(text_(r['Score (home first)']));
    var home = text_(r['Home team']), away = text_(r['Away team']);
    var winner = text_(r.Winner);
    var unfinished = /^(yes|y|true|1)$/i.test(text_(r.Unfinished));
    // If the organiser corrects a score in the Sheet, the winner follows it.
    // An unfinished match at one set all has no winner.
    try {
      if (sets) {
        var outcome = scoreOutcome_(sets, unfinished);
        winner = outcome === 'home' ? home : outcome === 'away' ? away : '';
      }
    } catch (err) { /* keep the stored winner */ }
    return {
      _row: r._row,
      id: text_(r['Result ID']),
      season: text_(r.Season),
      division: text_(r.Division),
      matchDate: isoDate_(r['Match date']),
      homeTeamId: home,
      awayTeamId: away,
      winnerTeamId: winner,
      sets: sets || [],
      unfinished: unfinished,
      status: text_(r.Status).toLowerCase() || 'pending',
      submittedBy: normEmail_(r['Submitted by']),
      submittedAt: isoTime_(r['Submitted at']),
      respondedBy: normEmail_(r['Responded by']),
      respondedAt: isoTime_(r['Responded at']),
      disputeReason: text_(r['Dispute reason']) || null,
      resolvedBy: normEmail_(r['Resolved by']),
      resolvedAt: isoTime_(r['Resolved at']),
      resolutionNote: text_(r['Resolution note']) || null
    };
  }).filter(function (r) { return r.id; });
}

// Only what the website shows: no email addresses.
function publicResult_(r) {
  return {
    id: r.id, season: r.season, division: r.division, matchDate: r.matchDate,
    homeTeamId: r.homeTeamId, awayTeamId: r.awayTeamId, winnerTeamId: r.winnerTeamId,
    sets: r.sets, unfinished: r.unfinished, status: r.status, submittedAt: r.submittedAt, respondedAt: r.respondedAt,
    disputeReason: r.disputeReason
  };
}

// The team that logged a result (the winner; in an unfinished match the team a
// set up, or the home team at one set all) and the team asked to confirm it.
function loggerTeam_(r) { return r.winnerTeamId || r.homeTeamId; }
function confirmerTeam_(r) { return loggerTeam_(r) === r.homeTeamId ? r.awayTeamId : r.homeTeamId; }

// ---------------------------------------------------------------------------
// What the website calls
// ---------------------------------------------------------------------------

function getProfile_(body) {
  var email = readToken_(body.token);
  if (!email) fail_('Your sign-in has expired. Please sign in again.', 'auth');
  var m = findMember_(email);
  if (!m) return null;
  var team = m.teamId ? getTeams_().filter(function (t) { return t.id === m.teamId; })[0] : null;
  return { email: m.email, fullName: m.fullName, role: m.role, teamId: m.teamId,
           teamName: team ? team.name : null, division: team ? team.division : null };
}

function getLeague_() {
  var s = getSettings_();
  var seasons = {};
  seasons[s.currentSeason] = true;
  getResults_().forEach(function (r) { if (r.season) seasons[r.season] = true; });
  return { name: s.leagueName, currentSeason: s.currentSeason, seasons: Object.keys(seasons).sort().reverse() };
}

function listTeams_() {
  return getTeams_().sort(function (a, b) { return a.name.localeCompare(b.name); });
}

function listResults_(body) {
  var season = text_(body.season);
  return getResults_()
    .filter(function (r) { return r.season === season && r.status !== 'void'; })
    .sort(function (a, b) {
      return b.matchDate.localeCompare(a.matchDate) || String(b.submittedAt).localeCompare(String(a.submittedAt));
    })
    .map(publicResult_);
}

function submitResult_(body, me) {
  if (!me.teamId || (me.role !== 'captain' && me.role !== 'admin')) fail_('Only team captains can log results.');
  // The site records the team logging the win as the home team. (Older pages
  // could also send 'away'; that's still accepted.)
  var venue = body.venue || 'home';
  if (venue !== 'home' && venue !== 'away') fail_('Please choose home or away.');
  var unfinished = body.unfinished === true;
  if (unfinished) venue = 'home';

  var teams = getTeams_();
  var byId = function (id) { return teams.filter(function (t) { return t.id === id; })[0]; };
  var mine = byId(me.teamId);
  if (!mine) fail_('Your team (' + me.teamId + ') is not on the Teams tab. Ask the league organiser to fix it.');
  var opp = byId(text_(body.opponentId));
  if (!opp || !opp.active) fail_('Please choose a valid opponent.');
  if (opp.id === mine.id) fail_("You can't play against your own team.");
  if (opp.division !== mine.division) fail_(opp.name + ' is in a different league.');

  var matchDate = text_(body.matchDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate) || matchDate > dayOffset_(1) || matchDate < dayOffset_(-366)) {
    fail_('Please enter the date the match was played.');
  }

  var home = venue === 'home' ? mine.id : opp.id;
  var away = venue === 'home' ? opp.id : mine.id;
  var sets;
  try {
    sets = (body.sets || []).map(function (s) { return [s[0], s[1]]; });
  } catch (err) { fail_('Please enter scores for sets 1 and 2.'); }
  var outcome = scoreOutcome_(sets, unfinished);
  var winner = outcome === 'home' ? home : outcome === 'away' ? away : '';
  if (unfinished && winner && winner !== mine.id) {
    fail_(opp.name + " were a set up, so their captain logs it, and you'll be asked to confirm it.");
  }
  if (!unfinished && winner !== mine.id) {
    fail_('That score is a win for ' + opp.name + ". The winning captain logs the result, and you'll be asked to confirm it.");
  }
  if (unfinished) ensureColumns_('Results', LATER_COLUMNS.Results);

  var settings = getSettings_();
  var result = withLock_(function () {
    var all = getResults_();
    var dayAgo = new Date(Date.now() - 864e5).toISOString();
    var recent = all.filter(function (r) { return loggerTeam_(r) === mine.id && r.submittedAt && r.submittedAt > dayAgo; });
    if (recent.length >= RESULTS_PER_DAY) {
      fail_('Your team has logged ' + RESULTS_PER_DAY + ' results in the last 24 hours. Please contact the league if you need to log more.');
    }
    var pair = [home, away].sort().join('|');
    var clash = all.some(function (r) {
      return r.season === settings.currentSeason && r.matchDate === matchDate &&
        [r.homeTeamId, r.awayTeamId].sort().join('|') === pair && (r.status === 'pending' || r.status === 'confirmed');
    });
    if (clash) fail_('A result for ' + byId(home).name + ' v ' + byId(away).name + ' on that date has already been logged.');

    var r = {
      id: Utilities.getUuid(), season: settings.currentSeason, division: mine.division, matchDate: matchDate,
      homeTeamId: home, awayTeamId: away, winnerTeamId: winner, sets: sets, unfinished: unfinished, status: 'pending',
      submittedBy: me.email, submittedAt: new Date().toISOString(), respondedBy: '', respondedAt: '', disputeReason: ''
    };
    appendRow_('Results', {
      'Result ID': r.id, 'Season': r.season, 'Division': r.division, 'Match date': r.matchDate,
      'Home team': r.homeTeamId, 'Away team': r.awayTeamId, 'Winner': r.winnerTeamId,
      'Score (home first)': scoreText_(r.sets), 'Status': r.status, 'Submitted by': r.submittedBy,
      'Submitted at': r.submittedAt, 'Unfinished': r.unfinished ? 'yes' : ''
    });
    return r;
  });

  var captains = getMembers_().filter(function (m) { return m.teamId === opp.id && (m.role === 'captain' || m.role === 'admin'); });
  sendEmail_('confirm_request', captains.map(function (m) { return m.email; }),
    'Please confirm: ' + mine.name + (unfinished ? ' v ' + opp.name + ' (unfinished)' : ' beat ' + opp.name),
    resultEmail_(settings, teams, result, 'Please confirm this result',
      mine.name + ' have logged ' + (unfinished ? 'an unfinished match' : 'a win') + ' against your team. Please sign in to the league site to confirm it, or dispute it if something is wrong.',
      'The result is not added to the league table until you confirm it.'),
    result.id);
  return result.id;
}

function respond_(body, me) {
  var decision = body.decision;
  if (decision !== 'confirm' && decision !== 'dispute') fail_('Please choose confirm or dispute.');
  var reason = text_(body.reason).slice(0, 1000);
  if (decision === 'dispute' && !reason) fail_('Please say what is wrong with the result.');

  var result = withLock_(function () {
    var r = getResults_().filter(function (x) { return x.id === text_(body.resultId); })[0];
    if (!r) fail_('Result not found.');
    var loser = confirmerTeam_(r);
    if (me.teamId !== loser || (me.role !== 'captain' && me.role !== 'admin')) {
      fail_("Only the other team's captain can confirm this result.");
    }
    if (r.status !== 'pending') fail_('This result has already been ' + r.status + '.');
    r.status = decision === 'confirm' ? 'confirmed' : 'disputed';
    r.respondedBy = me.email;
    r.respondedAt = new Date().toISOString();
    r.disputeReason = decision === 'dispute' ? reason : null;
    updateRow_('Results', r._row, {
      'Status': r.status, 'Responded by': r.respondedBy, 'Responded at': r.respondedAt,
      'Dispute reason': r.disputeReason || ''
    });
    r.loser = loser;
    return r;
  });

  var settings = getSettings_();
  var teams = getTeams_();
  var name = function (id) { var t = teams.filter(function (x) { return x.id === id; })[0]; return t ? t.name : id; };
  var winnerName = name(loggerTeam_(result)), loserName = name(result.loser);
  var confirmed = result.status === 'confirmed';

  // Only the player who logged the result is told; the league gets a daily summary instead.
  sendEmail_('result_' + result.status + '_winner', [result.submittedBy],
    'Your result was ' + result.status + ': ' + winnerName + ' v ' + loserName,
    resultEmail_(settings, teams, result, confirmed ? 'Your result is confirmed' : 'Your result was disputed',
      confirmed ? loserName + ' confirmed your result. It now counts in the league table.'
                : loserName + ' disputed your result. A league admin will look into it and email you the outcome.',
      'You logged this result.'),
    result.id);

  // Disputes: tell the league admins who can resolve it (not ones on either team).
  if (!confirmed) {
    var admins = getMembers_().filter(function (m) {
      return m.role === 'admin' && m.teamId !== result.homeTeamId && m.teamId !== result.awayTeamId;
    }).map(function (m) { return m.email; });
    var link = /^https:\/\//.test(settings.siteUrl) ? settings.siteUrl.replace(/#.*$/, '') + '#/disputes' : '';
    sendEmail_('dispute_admins', admins,
      'Dispute to resolve: ' + name(result.homeTeamId) + ' v ' + name(result.awayTeamId),
      resultEmail_({ leagueName: settings.leagueName, siteUrl: link, buttonLabel: 'Resolve on the Disputes page' }, teams, result,
        'A result needs resolving',
        loserName + ' have disputed the result ' + winnerName + ' logged. Please check the reason, speak to both teams, ' +
        'then confirm it, correct the score or void it on the Disputes page. Both teams are emailed the outcome.',
        "You're getting this because you're a league admin. Admins on either team can't resolve it, so they weren't sent this."),
      result.id);
  }
  return result.status;
}

// A league admin settles a disputed result: confirm it as logged, confirm it
// with a corrected score, or void it so the winner can log it again.
function resolveDispute_(body, me) {
  if (me.role !== 'admin') fail_('Only league admins can resolve disputes.');
  var decision = body.decision;
  if (decision !== 'confirm' && decision !== 'correct' && decision !== 'void') fail_('Please choose confirm, correct or void.');
  var note = text_(body.note).slice(0, 1000);
  var corrected = null;
  if (decision === 'correct') {
    try { corrected = (body.sets || []).map(function (x) { return [x[0], x[1]]; }); }
    catch (err) { fail_('Please enter scores for sets 1 and 2.'); }
  }
  ensureColumns_('Results', LATER_COLUMNS.Results);

  var result = withLock_(function () {
    var r = getResults_().filter(function (x) { return x.id === text_(body.resultId); })[0];
    if (!r) fail_('Result not found.');
    if (r.status !== 'disputed') fail_('This result is no longer disputed (it is ' + r.status + ').');
    if (me.teamId && (me.teamId === r.homeTeamId || me.teamId === r.awayTeamId)) {
      fail_("You can't resolve a dispute involving your own team. Ask another league admin.");
    }
    var changes = { 'Resolved by': me.email, 'Resolved at': new Date().toISOString(), 'Resolution note': note };
    r.previousSets = r.sets;
    if (decision === 'void') {
      r.status = 'void';
    } else {
      r.status = 'confirmed';
      if (corrected) {
        var outcome = scoreOutcome_(corrected, r.unfinished); // throws a readable error if the score isn't valid
        r.sets = corrected;
        r.winnerTeamId = outcome === 'home' ? r.homeTeamId : outcome === 'away' ? r.awayTeamId : '';
        changes['Score (home first)'] = scoreText_(corrected);
        changes['Winner'] = r.winnerTeamId;
      }
    }
    changes['Status'] = r.status;
    updateRow_('Results', r._row, changes);
    return r;
  });

  var settings = getSettings_();
  var teams = getTeams_();
  var name = function (id) { var t = teams.filter(function (x) { return x.id === id; })[0]; return t ? t.name : id; };
  var home = name(result.homeTeamId), away = name(result.awayTeamId);
  var heading, intro, subject;
  if (result.status === 'void') {
    subject = 'Result voided: ' + home + ' v ' + away;
    heading = 'Disputed result voided';
    intro = 'The league has voided this disputed result. It does not count, and the winning captain can log the match again.';
  } else if (decision === 'correct') {
    subject = 'Dispute resolved: ' + headline_(result, name) + ' (score corrected)';
    heading = 'Dispute resolved: score corrected';
    intro = 'The league has corrected the score (originally logged as ' + scoreText_(result.previousSets) +
      ') and confirmed the result. It now counts in the league table.';
  } else {
    subject = 'Dispute resolved: ' + headline_(result, name);
    heading = 'Dispute resolved: result confirmed';
    intro = 'The league has confirmed this result as it was logged. It now counts in the league table.';
  }
  if (note) intro += ' Note from the league: ' + note;
  // The player who logged it and the player who disputed it; the league sees it in the daily summary.
  sendEmail_('dispute_' + (result.status === 'void' ? 'void' : decision), [result.submittedBy, result.respondedBy], subject,
    resultEmail_(settings, teams, result, heading, intro, 'Resolved by a league admin.'), result.id);
  return result.status;
}

// Divisions are stored as e.g. "Division 1" and shown as "League 1".
function leagueLabel_(d) {
  return String(d || '').replace(/\bdivision\b/gi, function (m) { return m.charAt(0) === 'D' ? 'League' : 'league'; });
}

function dayOffset_(days) {
  return Utilities.formatDate(new Date(Date.now() + days * 864e5), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) fail_('The league site is busy. Please try again in a moment.');
  try {
    var out = fn();
    SpreadsheetApp.flush();
    return out;
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Writing the Sheet
// ---------------------------------------------------------------------------

// A leading apostrophe stores the value as plain text, so nothing typed on the
// website can become a formula, and scores like "6-4" don't turn into dates.
function cell_(v) {
  var s = String(v === null || v === undefined ? '' : v);
  return s ? "'" + s : '';
}

// Adds any of these columns that an older sheet doesn't have yet.
function ensureColumns_(tab, names) {
  var sh = sheet_(tab);
  var have = headersOf_(sh);
  names.forEach(function (n) {
    if (have.indexOf(n) < 0) {
      sh.getRange(1, have.length + 1).setValue(n).setFontWeight('bold');
      have.push(n);
    }
  });
}

function headersOf_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function (h) { return String(h).trim(); });
}

function appendRow_(tab, values) {
  var sh = sheet_(tab);
  var headers = headersOf_(sh);
  sh.appendRow(headers.map(function (h) { return h in values ? cell_(values[h]) : ''; }));
}

function updateRow_(tab, row, values) {
  var sh = sheet_(tab);
  var headers = headersOf_(sh);
  Object.keys(values).forEach(function (h) {
    var col = headers.indexOf(h);
    if (col >= 0) sh.getRange(row, col + 1).setValue(cell_(values[h]));
  });
}

// ---------------------------------------------------------------------------
// Score rules: two sets, then a championship tiebreak at one set all, which
// is recorded as 1-0 to the team that won it (it counts as one set and one
// game). Same rules as js/scoring.js on the website; tests/server checks the
// two agree.
// ---------------------------------------------------------------------------

function isValidSet_(h, a) {
  var hi = Math.max(h, a), lo = Math.min(h, a);
  return (hi === 6 && lo <= 4) || (hi === 7 && (lo === 5 || lo === 6));
}

function isValidTiebreak_(h, a) {
  return (h === 1 && a === 0) || (h === 0 && a === 1);
}

// sets: [[home, away], ...] -> 'home' | 'away', or a readable error
function scoreWinner(sets) {
  if (!Array.isArray(sets) || sets.length < 2 || sets.length > 3) fail_('Please enter scores for sets 1 and 2.');
  sets.forEach(function (s) {
    if (!Array.isArray(s) || s.length !== 2 || !s.every(function (n) { return typeof n === 'number' && n % 1 === 0 && n >= 0 && n <= 99; })) {
      fail_('Scores must be whole numbers.');
    }
  });
  for (var i = 0; i < 2; i++) {
    if (!isValidSet_(sets[i][0], sets[i][1])) {
      fail_('Set ' + (i + 1) + ' score ' + sets[i][0] + '-' + sets[i][1] + " isn't valid (e.g. 6-4, 7-5 or 7-6).");
    }
  }
  var homeSets = (sets[0][0] > sets[0][1] ? 1 : 0) + (sets[1][0] > sets[1][1] ? 1 : 0);
  if (homeSets !== 1) {
    if (sets.length === 3) fail_('No championship tiebreak is played after a straight-sets win.');
    return homeSets === 2 ? 'home' : 'away';
  }
  if (sets.length !== 3) fail_('At one set all, please enter the championship tiebreak score.');
  var h = sets[2][0], a = sets[2][1];
  if (!isValidTiebreak_(h, a)) {
    fail_('Championship tiebreak ' + h + '-' + a + " isn't valid: enter 1 for the team that won it and 0 for the other (1-0 or 0-1).");
  }
  return h > a ? 'home' : 'away';
}

// Finished or unfinished: 'home' | 'away' | 'level' (one set all, unfinished).
// An unfinished match has only its completed sets: one, or one set all, and no tiebreak.
function scoreOutcome_(sets, unfinished) {
  if (!unfinished) return scoreWinner(sets);
  if (!Array.isArray(sets) || sets.length < 1) fail_('Enter the sets that were completed (at least set 1).');
  if (sets.length > 2) fail_('An unfinished match has no championship tiebreak: enter only the completed sets.');
  sets.forEach(function (s, i) {
    if (!Array.isArray(s) || s.length !== 2 || !s.every(function (n) { return typeof n === 'number' && n % 1 === 0 && n >= 0 && n <= 99; })) {
      fail_('Scores must be whole numbers.');
    }
    if (!isValidSet_(s[0], s[1])) {
      fail_('Set ' + (i + 1) + ' score ' + s[0] + '-' + s[1] + " isn't a completed set (e.g. 6-4, 7-5 or 7-6). Leave out a set that wasn't finished.");
    }
  });
  var homeSets = sets.filter(function (s) { return s[0] > s[1]; }).length;
  if (sets.length === 2 && homeSets !== 1) fail_("Both sets were completed, so the match is finished: turn off 'Unfinished match'.");
  if (sets.length === 2) return 'level';
  return homeSets === 1 ? 'home' : 'away';
}

// "Oakfield beat Sutton" or "Sutton v Oakfield (unfinished)", for subjects.
function headline_(r, name) {
  if (r.unfinished || !r.winnerTeamId) return name(r.homeTeamId) + ' v ' + name(r.awayTeamId) + ' (unfinished)';
  return name(r.winnerTeamId) + ' beat ' + name(r.winnerTeamId === r.homeTeamId ? r.awayTeamId : r.homeTeamId);
}

// "Winner: X" or what an unfinished match stood at.
function outcomeText_(r, name) {
  if (!r.unfinished) return name(r.winnerTeamId);
  return r.winnerTeamId ? 'Unfinished, ' + name(r.winnerTeamId) + ' a set up' : 'Unfinished at one set all';
}

// [[6,4],[3,6],[1,0]] <-> "6-4, 3-6, 1-0"
function scoreText_(sets) {
  return sets.map(function (s) { return s[0] + '-' + s[1]; }).join(', ');
}

function parseScore_(text) {
  if (!text) return null;
  var parts = text.replace(/[\[\]]/g, '').split(/\s*,\s*|\s+/).filter(Boolean);
  var sets = parts.map(function (p) {
    var m = /^(\d{1,2})\s*[-–]\s*(\d{1,2})$/.exec(p);
    return m ? [Number(m[1]), Number(m[2])] : null;
  });
  if (!sets.length || !sets.every(Boolean)) return null;
  // Results logged before tiebreaks were scored 1-0 (e.g. "10-8") count as 1-0.
  var tb = sets[2];
  if (tb && tb[0] !== tb[1] && Math.max(tb[0], tb[1]) > 1) sets[2] = tb[0] > tb[1] ? [1, 0] : [0, 1];
  return sets;
}

// ---------------------------------------------------------------------------
// Email (sent from the Google account that deployed this script)
// ---------------------------------------------------------------------------

function esc_(t) {
  return String(t === null || t === undefined ? '' : t)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function emailShell_(settings, heading, innerHtml, footer) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16241d">' +
    '<div style="background:#0f3d2e;color:#fff;padding:18px 24px;border-radius:12px 12px 0 0">' +
    '<div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#d9f24a">' + esc_(settings.leagueName) + '</div>' +
    '<div style="font-size:22px;font-weight:bold;margin-top:4px">' + esc_(heading) + '</div></div>' +
    '<div style="border:1px solid #dfe7e2;border-top:none;padding:20px 24px;border-radius:0 0 12px 12px">' +
    innerHtml +
    (/^https:\/\//.test(settings.siteUrl)
      ? '<p style="margin:22px 0 6px"><a href="' + esc_(settings.siteUrl) + '" style="background:#0f3d2e;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;display:inline-block;font-weight:bold">' + esc_(settings.buttonLabel || 'Open the league site') + '</a></p>'
      : '') +
    '<p style="margin:16px 0 0;color:#5d6b63;font-size:13px">' + esc_(footer) + '</p></div></div>';
}

function resultEmail_(settings, teams, r, heading, intro, footer) {
  var name = function (id) { var t = teams.filter(function (x) { return x.id === id; })[0]; return t ? t.name : id; };
  var row = function (label, value, bold) {
    return '<tr><td style="padding:6px 0;color:#5d6b63;vertical-align:top">' + label + '</td>' +
      '<td style="padding:6px 0' + (bold ? ';font-weight:bold' : '') + '">' + value + '</td></tr>';
  };
  var date = new Date(r.matchDate + 'T12:00:00Z');
  return emailShell_(settings, heading,
    '<p style="margin:0 0 16px">' + esc_(intro) + '</p>' +
    '<table style="border-collapse:collapse;width:100%;font-size:15px">' +
    row('Date', esc_(Utilities.formatDate(date, 'UTC', 'EEEE d MMMM yyyy'))) +
    row('Home', esc_(name(r.homeTeamId))) +
    row('Away', esc_(name(r.awayTeamId))) +
    row('Score', esc_(scoreText_(r.sets)) + ' <span style="font-weight:normal;color:#5d6b63">(home first)</span>', true) +
    row(r.unfinished ? 'Result' : 'Winner', esc_(outcomeText_(r, name)), true) +
    (r.disputeReason ? row('Reason', esc_(r.disputeReason)) : '') +
    '</table>', footer);
}

// Never throws: a failed email must not stop a result being saved.
function sendEmail_(kind, to, subject, html, resultId) {
  var recipients = [];
  (to || []).forEach(function (e) { e = normEmail_(e); if (e && recipients.indexOf(e) < 0) recipients.push(e); });
  var outcome;
  try {
    if (!recipients.length) {
      outcome = 'not sent: no recipients';
    } else if (MailApp.getRemainingDailyQuota() < recipients.length) {
      outcome = "not sent: today's Gmail quota is used up";
    } else {
      var settings = getSettings_();
      var options = { to: recipients.join(','), subject: subject, htmlBody: html, name: settings.leagueName };
      if (settings.replyTo) options.replyTo = settings.replyTo;
      MailApp.sendEmail(options);
      outcome = 'sent';
    }
  } catch (err) {
    outcome = 'error: ' + (err && err.message ? err.message : err);
  }
  try {
    appendRow_('Email log', {
      'Time': new Date().toISOString(), 'Kind': kind, 'To': recipients.join(', '), 'Subject': subject,
      'Result ID': resultId || '', 'Outcome': outcome
    });
  } catch (err) { console.error(err); }
  return outcome === 'sent';
}

// ---------------------------------------------------------------------------
// One-off tools for the organiser (run from the Apps Script editor)
// ---------------------------------------------------------------------------

/** Creates the tabs, headers and dropdowns. Safe to run again. */
function setup() {
  var ss = SpreadsheetApp.getActive();
  Object.keys(TABS).forEach(function (name) {
    var headers = TABS[name];
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    } else {
      if (LATER_COLUMNS[name]) ensureColumns_(name, LATER_COLUMNS[name]);
      var have = headersOf_(sh);
      var missing = headers.filter(function (h) { return have.indexOf(h) < 0; });
      if (missing.length) {
        throw new Error('The "' + name + '" tab is missing the columns: ' + missing.join(', ') +
          '. Use a new, empty spreadsheet for this version of the site, or add those columns.');
      }
    }
  });

  var settings = ss.getSheetByName('Settings');
  if (settings.getLastRow() < 2) {
    settings.getRange(2, 1, 5, 3).setValues([
      ['League name', 'Tennis League', 'Shown at the top of the site and in emails'],
      ['Current season', String(new Date().getFullYear()), 'New results are filed under this season'],
      ['Site link', '', 'The GitHub Pages address, used for the button in emails'],
      ['League emails', '', 'Who gets the daily summary of results and disputes (comma separated)'],
      ['Reply-to email', '', 'Optional: where replies to the emails go']
    ]);
    settings.getRange('B2:B6').setNumberFormat('@');
  }

  var results = ss.getSheetByName('Results');
  setDropdown_(results, 'Status', STATUSES);
  setDropdown_(ss.getSheetByName('Members'), 'Role', ROLES);

  var teams = ss.getSheetByName('Teams');
  var activeCol = headersOf_(teams).indexOf('Active') + 1;
  teams.getRange(2, activeCol, Math.max(teams.getMaxRows() - 1, 1), 1)
    .setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());

  secret_();
  var first = ss.getSheetByName('Sheet1');
  if (first && ss.getSheets().length > 1 && first.getLastRow() === 0) ss.deleteSheet(first);
}

function setDropdown_(sh, header, options) {
  var col = headersOf_(sh).indexOf(header) + 1;
  if (col < 1) return;
  sh.getRange(2, col, Math.max(sh.getMaxRows() - 1, 1), 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build());
}

// ---------------------------------------------------------------------------
// Test data: try the site out, then remove every trace before going live.
// All test teams have IDs starting "test-", and test members use "+test-"
// versions of your own email address, so all their emails reach your inbox.
// ---------------------------------------------------------------------------

var TEST_PREFIX = 'test-';

function testEmail_(tag) {
  var me = normEmail_(Session.getEffectiveUser().getEmail());
  var at = me.lastIndexOf('@');
  return me.slice(0, at).replace(/\+.*$/, '') + '+' + TEST_PREFIX + tag + me.slice(at);
}

function isTestTeam_(id) { return text_(id).toLowerCase().indexOf(TEST_PREFIX) === 0; }
function isTestEmail_(email) { return normEmail_(email).indexOf('+' + TEST_PREFIX) > 0; }

/**
 * Adds test settings, four test teams (two divisions), four test captains,
 * a viewer and two confirmed results. Run clearTestData() to remove them.
 */
function loadTestData() {
  if (getTeams_().some(function (t) { return isTestTeam_(t.id); })) {
    throw new Error('Test data is already loaded. Run clearTestData first if you want to start again.');
  }
  var props = PropertiesService.getScriptProperties();
  var settingsSheet = sheet_('Settings');
  var saved = {};
  readTab_('Settings').forEach(function (r) { saved[text_(r.Setting).toLowerCase()] = text_(r.Value); });
  props.setProperty('SETTINGS_BEFORE_TEST', JSON.stringify(saved));
  var setValue = function (name, value) { setSetting_(name, value); };
  setValue('league name', 'Test Tennis League');
  setValue('current season', String(new Date().getFullYear()));
  if (!getSettings_().siteUrl) setValue('site link', 'https://samelgar141-netizen.github.io/Tennis-Results-Webpage/');
  setValue('league emails', testEmail_('league'));

  var teams = [
    ['test-north', 'Test North TC', 'Test Division 1'],
    ['test-south', 'Test South LTC', 'Test Division 1'],
    ['test-east', 'Test East Club', 'Test Division 1'],
    ['test-west', 'Test West Racquets', 'Test Division 2']
  ];
  teams.forEach(function (t) {
    appendRow_('Teams', { 'Team ID': t[0], 'Team name': t[1], 'Division': t[2] });
    var sh = sheet_('Teams');
    var col = headersOf_(sh).indexOf('Active') + 1;
    sh.getRange(sh.getLastRow(), col).setValue(true);
  });
  teams.forEach(function (t) {
    appendRow_('Members', { 'Email': testEmail_(t[0].slice(TEST_PREFIX.length)), 'Name': t[1] + ' captain', 'Role': 'captain', 'Team ID': t[0] });
  });
  appendRow_('Members', { 'Email': testEmail_('viewer'), 'Name': 'Test viewer', 'Role': 'viewer', 'Team ID': '' });

  var season = getSettings_().currentSeason;
  var day = function (n) { return dayOffset_(-n); };
  [['test-north', 'test-south', [[6, 4], [6, 3]], 10], ['test-east', 'test-north', [[4, 6], [6, 3], [1, 0]], 6]].forEach(function (m) {
    var winner = scoreWinner(m[2]) === 'home' ? m[0] : m[1];
    appendRow_('Results', {
      'Result ID': Utilities.getUuid(), 'Season': season, 'Division': 'Test Division 1', 'Match date': day(m[3]),
      'Home team': m[0], 'Away team': m[1], 'Winner': winner, 'Score (home first)': scoreText_(m[2]),
      'Status': 'confirmed', 'Submitted by': testEmail_(winner.slice(TEST_PREFIX.length)),
      'Submitted at': new Date(Date.now() - m[3] * 864e5).toISOString(),
      'Responded by': testEmail_((winner === m[0] ? m[1] : m[0]).slice(TEST_PREFIX.length)),
      'Responded at': new Date(Date.now() - (m[3] - 1) * 864e5).toISOString()
    });
  });
  SpreadsheetApp.flush();
  console.log('Test data loaded. Sign in on the website as ' + testEmail_('north') + ' (or south / east / west / viewer).');
}

/** Removes everything loadTestData added, plus any test results and emails, and restores Settings. */
function clearTestData() {
  var removedResults = {};
  deleteRowsWhere_('Results', function (r) {
    var test = isTestTeam_(r['Home team']) || isTestTeam_(r['Away team']);
    if (test) removedResults[text_(r['Result ID'])] = true;
    return test;
  });
  deleteRowsWhere_('Email log', function (r) {
    return removedResults[text_(r['Result ID'])] ||
      text_(r.To).split(/[,\s]+/).some(function (e) { return isTestEmail_(e); });
  });
  deleteRowsWhere_('Members', function (r) { return isTestEmail_(r.Email) || isTestTeam_(r['Team ID']); });
  deleteRowsWhere_('Teams', function (r) { return isTestTeam_(r['Team ID']); });

  var props = PropertiesService.getScriptProperties();
  var saved = props.getProperty('SETTINGS_BEFORE_TEST');
  if (saved) {
    saved = JSON.parse(saved);
    readTab_('Settings').forEach(function (r) {
      var name = text_(r.Setting).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(saved, name)) updateRow_('Settings', r._row, { 'Value': saved[name] });
    });
    props.deleteProperty('SETTINGS_BEFORE_TEST');
  }
  signEveryoneOut();
  SpreadsheetApp.flush();
  console.log('Test data removed and everyone signed out. Add your real teams and members, then start using the site.');
}

function setSetting_(name, value) {
  var row = readTab_('Settings').filter(function (r) { return text_(r.Setting).toLowerCase() === name; })[0];
  if (row) updateRow_('Settings', row._row, { 'Value': value });
  else appendRow_('Settings', { 'Setting': name.charAt(0).toUpperCase() + name.slice(1), 'Value': value });
}

function deleteRowsWhere_(tab, test) {
  var sh = sheet_(tab);
  readTab_(tab).filter(test).map(function (r) { return r._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (row) { sh.deleteRow(row); });
}

// ---------------------------------------------------------------------------
// Daily summary for the League emails
// ---------------------------------------------------------------------------

/**
 * Run this once from the editor: it emails the League emails a summary every
 * evening (about 8pm) of the day's confirmed, disputed and resolved results.
 * Running it again just replaces the schedule.
 */
function installDailySummary() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailySummary') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendDailySummary').timeBased().everyDays(1).atHour(20).create();
  console.log('Daily summary scheduled for about 8pm each day, to: ' + (getSettings_().leagueEmails.join(', ') || '(League emails is empty)'));
}

/** Stops the daily summary. */
function removeDailySummary() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailySummary') ScriptApp.deleteTrigger(t);
  });
}

/** Emails the League emails what happened since the last summary. Nothing happened, nothing sent. */
function sendDailySummary() {
  var props = PropertiesService.getScriptProperties();
  var now = new Date();
  var since = props.getProperty('LAST_SUMMARY_AT') || new Date(now.getTime() - 864e5).toISOString();
  var until = now.toISOString();
  var settings = getSettings_();
  var teams = getTeams_();
  var name = function (id) { var t = teams.filter(function (x) { return x.id === id; })[0]; return t ? t.name : id; };
  var inWindow = function (t) { return !!t && t > since && t <= until; };
  var results = getResults_();

  var confirmed = results.filter(function (r) { return r.status === 'confirmed' && inWindow(r.respondedAt) && !r.resolvedAt; });
  var disputed = results.filter(function (r) { return inWindow(r.respondedAt) && (r.status === 'disputed' || r.resolvedAt); });
  var resolved = results.filter(function (r) { return inWindow(r.resolvedAt); });
  var open = results.filter(function (r) { return r.status === 'disputed'; });
  props.setProperty('LAST_SUMMARY_AT', until);
  if (!confirmed.length && !disputed.length && !resolved.length) return false;

  var line = function (r, extra) {
    return '<li style="margin:0 0 8px"><strong>' + esc_(name(r.homeTeamId)) + ' v ' + esc_(name(r.awayTeamId)) + '</strong>' +
      (r.division ? ' <span style="color:#5d6b63">(' + esc_(leagueLabel_(r.division)) + ')</span>' : '') + '<br>' +
      esc_(scoreText_(r.sets)) + ' <span style="color:#5d6b63">home first</span> · ' + (r.unfinished ? '' : 'winner ') + esc_(outcomeText_(r, name)) +
      (extra ? '<br><span style="color:#5d6b63">' + esc_(extra) + '</span>' : '') + '</li>';
  };
  var section = function (title, items, render) {
    return items.length ? '<h3 style="margin:18px 0 8px;font-size:16px">' + esc_(title) + ' (' + items.length + ')</h3>' +
      '<ul style="margin:0;padding-left:18px">' + items.map(render).join('') + '</ul>' : '';
  };
  var html = emailShell_(settings, "Today's results",
    section('Confirmed', confirmed, function (r) { return line(r); }) +
    section('Disputed', disputed, function (r) { return line(r, 'Reason: ' + (r.disputeReason || 'none given')); }) +
    section('Disputes resolved', resolved, function (r) {
      return line(r, (r.status === 'void' ? 'Voided' : 'Confirmed') + ' by ' + r.resolvedBy + (r.resolutionNote ? ': ' + r.resolutionNote : ''));
    }) +
    '<p style="margin:18px 0 0">' + (open.length ? open.length + ' disputed result' + (open.length > 1 ? 's are' : ' is') +
      ' still waiting for a league admin.' : 'No disputes are waiting.') + '</p>',
    'Sent once a day to the League emails on the Settings tab.');
  var counts = [[confirmed, 'confirmed'], [disputed, 'disputed'], [resolved, 'resolved']]
    .filter(function (c) { return c[0].length; }).map(function (c) { return c[0].length + ' ' + c[1]; }).join(', ');
  return sendEmail_('daily_summary', settings.leagueEmails, settings.leagueName + ': daily summary (' + counts + ')', html, '');
}

/** Logs how many emails Gmail will still send today. Sign-in codes stop when it gets low. */
function checkEmailQuota() {
  console.log('Emails left today: ' + MailApp.getRemainingDailyQuota() + ' (sign-in codes stop at ' + EMAILS_KEPT_FOR_RESULTS + ')');
}

/** Signs everyone out of the website (they sign in again with a new code). */
function signEveryoneOut() {
  PropertiesService.getScriptProperties().setProperty('SESSION_SECRET', Utilities.getUuid() + Utilities.getUuid());
}

/** Sends a test email to you, to check that email works. */
function sendTestEmail() {
  var me = Session.getEffectiveUser().getEmail();
  MailApp.sendEmail({ to: me, subject: 'Tennis league: test email', htmlBody: emailShell_(getSettings_(), 'Email is working',
    '<p>This came from the league spreadsheet\'s script.</p>', 'You can delete this email.') });
}
