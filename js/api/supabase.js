// Supabase backend. The key used here is Supabase's public ("anon" /
// "publishable") key: it is designed to be visible in the browser. Everything
// it can do is limited by the Row Level Security rules in supabase/schema.sql.

const RESULT_COLUMNS =
  'id, season, division, match_date, home_team_id, away_team_id, winner_team_id, sets, status, submitted_at, responded_at, dispute_reason';

function friendly(error) {
  const msg = (error && error.message) || 'Something went wrong. Please try again.';
  if (/not on the league members list|signups not allowed|signup.*disabled|hook/i.test(msg)) {
    return new Error("That email isn't on the league's members list. Ask the league organiser to add you.");
  }
  if (/token has expired|otp.*(expired|invalid)|invalid.*(otp|token)/i.test(msg)) {
    return new Error('That code is wrong or has expired. Check the latest email, or send a new code.');
  }
  if (/rate limit|too many|security purposes/i.test(msg)) {
    return new Error('Too many attempts. Please wait a minute and try again.');
  }
  if (/failed to fetch|network/i.test(msg)) return new Error("Can't reach the league server. Check your connection.");
  return new Error(msg);
}

const toResult = (r) => ({
  id: r.id, season: r.season, division: r.division, matchDate: r.match_date,
  homeTeamId: r.home_team_id, awayTeamId: r.away_team_id, winnerTeamId: r.winner_team_id,
  sets: r.sets, status: r.status, submittedAt: r.submitted_at, respondedAt: r.responded_at,
  disputeReason: r.dispute_reason
});

export function createSupabaseApi({ supabaseUrl, supabaseKey }) {
  const client = window.supabase.createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
  });
  const run = async (promise) => {
    const { data, error } = await promise;
    if (error) throw friendly(error);
    return data;
  };

  return {
    isDemo: false,

    async getUser() {
      const { data } = await client.auth.getSession();
      return data.session ? { email: data.session.user.email } : null;
    },
    onAuthChange(callback) {
      client.auth.onAuthStateChange((event, session) => callback(event, session ? { email: session.user.email } : null));
    },
    async sendCode(email) {
      await run(client.auth.signInWithOtp({
        email: email.trim().toLowerCase(),
        options: { shouldCreateUser: true, emailRedirectTo: location.origin + location.pathname }
      }));
    },
    async verifyCode(email, code) {
      await run(client.auth.verifyOtp({ email: email.trim().toLowerCase(), token: code.trim(), type: 'email' }));
    },
    async signOut() { await client.auth.signOut(); },

    getProfile: () => run(client.rpc('my_profile')),
    getLeague: () => run(client.rpc('get_league')),
    async listTeams() {
      return run(client.from('teams').select('id, name, division, active').order('name'));
    },
    async listResults(season) {
      const rows = await run(client.from('results').select(RESULT_COLUMNS)
        .eq('season', season).neq('status', 'void')
        .order('match_date', { ascending: false }).order('submitted_at', { ascending: false }));
      return rows.map(toResult);
    },
    submitResult({ opponentId, venue, matchDate, sets }) {
      return run(client.rpc('submit_result', { p_opponent_id: opponentId, p_venue: venue, p_match_date: matchDate, p_sets: sets }));
    },
    respond(resultId, decision, reason) {
      return run(client.rpc('respond_to_result', { p_result_id: resultId, p_decision: decision, p_reason: reason || null }));
    }
  };
}
