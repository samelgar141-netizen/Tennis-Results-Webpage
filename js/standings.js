// League table from confirmed results. The championship tiebreak counts as a
// set, and as a 1–0 game, as is usual for league scoring.

export function computeStandings(results, teams) {
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) {
      const team = teams.find((t) => t.id === id);
      rows.set(id, { teamId: id, name: team ? team.name : id, played: 0, won: 0, lost: 0, setsFor: 0, setsAgainst: 0, gamesFor: 0, gamesAgainst: 0, form: [] });
    }
    return rows.get(id);
  };
  teams.forEach((t) => row(t.id));

  const confirmed = results.filter((r) => r.status === 'confirmed')
    .sort((a, b) => a.matchDate.localeCompare(b.matchDate));
  for (const r of confirmed) {
    const home = row(r.homeTeamId), away = row(r.awayTeamId);
    r.sets.forEach(([h, a], i) => {
      const tiebreak = i === 2;
      if (h > a) { home.setsFor++; away.setsAgainst++; } else { away.setsFor++; home.setsAgainst++; }
      const [gh, ga] = tiebreak ? (h > a ? [1, 0] : [0, 1]) : [h, a];
      home.gamesFor += gh; home.gamesAgainst += ga;
      away.gamesFor += ga; away.gamesAgainst += gh;
    });
    for (const side of [home, away]) {
      side.played++;
      const won = side.teamId === r.winnerTeamId;
      side[won ? 'won' : 'lost']++;
      side.form.push(won ? 'W' : 'L');
    }
  }

  return [...rows.values()]
    .map((r) => ({ ...r, form: r.form.slice(-5), setDiff: r.setsFor - r.setsAgainst, gameDiff: r.gamesFor - r.gamesAgainst }))
    .sort((a, b) => b.won - a.won || b.setDiff - a.setDiff || b.gameDiff - a.gameDiff || a.lost - b.lost || a.name.localeCompare(b.name))
    .map((r, i) => ({ ...r, position: i + 1 }));
}
