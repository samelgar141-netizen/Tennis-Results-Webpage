// League table from confirmed results. The championship tiebreak counts as a
// set, and as a 1–0 game. Points: 2-0 win 5, 2-1 win 4, 1-2 loss 2, 0-2 loss 1.
// Unfinished: one set all 2 each; one set up 2 to the team ahead, 1 behind.
// Their completed sets and games count in the differences.
// Ranked by points, then set difference, then game difference.
import { matchPoints } from './scoring.js';

export function computeStandings(results, teams) {
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) {
      const team = teams.find((t) => t.id === id);
      rows.set(id, { teamId: id, name: team ? team.name : id, played: 0, won: 0, lost: 0, points: 0, setsFor: 0, setsAgainst: 0, gamesFor: 0, gamesAgainst: 0, form: [] });
    }
    return rows.get(id);
  };
  teams.forEach((t) => row(t.id));

  const confirmed = results.filter((r) => r.status === 'confirmed')
    .sort((a, b) => a.matchDate.localeCompare(b.matchDate));
  for (const r of confirmed) {
    const home = row(r.homeTeamId), away = row(r.awayTeamId);
    let homeSets = 0, awaySets = 0;
    r.sets.forEach(([h, a], i) => {
      const tiebreak = i === 2;
      if (h > a) { home.setsFor++; away.setsAgainst++; homeSets++; } else { away.setsFor++; home.setsAgainst++; awaySets++; }
      const [gh, ga] = tiebreak ? (h > a ? [1, 0] : [0, 1]) : [h, a];
      home.gamesFor += gh; home.gamesAgainst += ga;
      away.gamesFor += ga; away.gamesAgainst += gh;
    });
    const unfinished = !!r.unfinished;
    for (const side of [home, away]) {
      side.played++;
      // An unfinished match is played, but neither won nor lost.
      if (unfinished) side.form.push('U');
      else {
        const won = side.teamId === r.winnerTeamId;
        side[won ? 'won' : 'lost']++;
        side.form.push(won ? 'W' : 'L');
      }
      side.points += side === home ? matchPoints(homeSets, awaySets, { unfinished }) : matchPoints(awaySets, homeSets, { unfinished });
    }
  }

  return [...rows.values()]
    .map((r) => ({ ...r, form: r.form.slice(-5), setDiff: r.setsFor - r.setsAgainst, gameDiff: r.gamesFor - r.gamesAgainst }))
    .sort((a, b) => b.points - a.points || b.setDiff - a.setDiff || b.gameDiff - a.gameDiff || b.won - a.won || a.name.localeCompare(b.name))
    .map((r, i) => ({ ...r, position: i + 1 }));
}
