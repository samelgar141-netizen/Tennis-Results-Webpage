// Google Apps Script backend (apps-script/Code.gs). Same interface as
// api/demo.js. The web app URL is public by design: every request is checked
// by the script, which only trusts its own signed sign-in token.

const SESSION_KEY = 'tennis-session';
const OFFLINE = "Can't reach the league server. Check your connection and try again.";

function readSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    return s && s.token && s.email && s.expires > Date.now() ? s : null;
  } catch { return null; }
}
function writeSession(s) {
  try { s ? localStorage.setItem(SESSION_KEY, JSON.stringify(s)) : localStorage.removeItem(SESSION_KEY); } catch { /* private mode */ }
}

export function createAppsScriptApi({ appsScriptUrl }) {
  const listeners = [];
  const emit = (event, user) => listeners.forEach((cb) => cb(event, user));
  const signOutLocally = () => {
    const had = !!readSession();
    writeSession(null);
    if (had) emit('SIGNED_OUT', null);
  };

  async function call(action, params = {}) {
    const session = readSession();
    let res;
    try {
      // text/plain keeps this a "simple" request, which Apps Script can answer cross-site.
      res = await fetch(appsScriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, token: session?.token, ...params }),
        redirect: 'follow',
        credentials: 'omit'
      });
    } catch { throw new Error(OFFLINE); }
    let body;
    try { body = await res.json(); } catch { throw new Error(OFFLINE); }
    if (!body.ok) {
      if (body.code === 'auth') signOutLocally();
      throw new Error(body.error || 'Something went wrong. Please try again.');
    }
    return body.data;
  }

  return {
    isDemo: false,

    async getUser() {
      const s = readSession();
      return s ? { email: s.email } : null;
    },
    onAuthChange(cb) { listeners.push(cb); },
    async sendCode(email) {
      await call('sendCode', { email: email.trim().toLowerCase() });
    },
    async verifyCode(email, code) {
      const s = await call('verifyCode', { email: email.trim().toLowerCase(), code: String(code).trim() });
      writeSession(s);
      emit('SIGNED_IN', { email: s.email });
    },
    async signOut() { signOutLocally(); },

    getProfile: () => call('getProfile'),
    getLeague: () => call('getLeague'),
    listTeams: () => call('listTeams'),
    listResults: (season) => call('listResults', { season }),
    submitResult: ({ opponentId, venue, matchDate, sets, unfinished = false }) => call('submitResult', { opponentId, venue, matchDate, sets, unfinished: !!unfinished }),
    respond: (resultId, decision, reason) => call('respond', { resultId, decision, reason: reason || '' }),
    resolveDispute: (resultId, decision, { sets, note } = {}) => call('resolveDispute', { resultId, decision, sets, note: note || '' })
  };
}
