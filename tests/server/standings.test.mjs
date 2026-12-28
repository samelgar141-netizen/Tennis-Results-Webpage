// League table maths: points, set and game difference, and ranking.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStandings } from '../../js/standings.js';
import { matchPoints } from '../../js/scoring.js';

const teams = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase() }));
let n = 0;
const result = (home, away, sets, status = 'confirmed') => {
  const homeSets = sets.filter(([h, a]) => h > a).length;
  return { id: String(++n), homeTeamId: home, awayTeamId: away, sets, status, matchDate: `2026-05-${String(n).padStart(2, '0')}`,
    winnerTeamId: homeSets * 2 > sets.length ? home : away };
};
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.teamId, r]));

test('points: 5 for a 2-0 win, 4 for 2-1, 2 for a 1-2 loss, 1 for 0-2', () => {
  assert.deepEqual([matchPoints(2, 0), matchPoints(2, 1), matchPoints(1, 2), matchPoints(0, 2)], [5, 4, 2, 1]);
  const t = byId(computeStandings([result('a', 'b', [[6, 4], [6, 3]]), result('c', 'a', [[6, 4], [3, 6], [0, 1]])], teams));
  assert.equal(t.a.points, 5 + 4);
  assert.equal(t.b.points, 1);
  assert.equal(t.c.points, 2);
});

test('the championship tiebreak counts as one set and one game', () => {
  const t = byId(computeStandings([result('a', 'b', [[6, 4], [3, 6], [1, 0]])], teams));
  assert.deepEqual([t.a.setsFor, t.a.setsAgainst, t.a.setDiff], [2, 1, 1]);
  assert.deepEqual([t.a.gamesFor, t.a.gamesAgainst, t.a.gameDiff], [6 + 3 + 1, 4 + 6 + 0, 0]);
  assert.deepEqual([t.b.gamesFor, t.b.gamesAgainst, t.b.gameDiff], [10, 10, 0]);
});

test('ranked by points, then set difference, then game difference; only confirmed results count', () => {
  const rows = computeStandings([
    result('a', 'c', [[6, 0], [6, 0]]), // a 5, c 1
    result('b', 'c', [[6, 4], [6, 4]]), // b 5, c 1 -> a and b level on points and sets; a has more games
    result('c', 'a', [[6, 0], [6, 0]], 'pending'),
    result('c', 'b', [[6, 0], [6, 0]], 'disputed')
  ], teams);
  assert.deepEqual(rows.map((r) => [r.name, r.points, r.setDiff, r.gameDiff]), [['A', 5, 2, 12], ['B', 5, 2, 4], ['C', 2, -4, -16]]);
  assert.deepEqual(rows.map((r) => r.position), [1, 2, 3]);
});

test('a mix of 2-0 and 2-1 results adds up correctly', () => {
  // A loses twice 2-1 (2 + 2 = 4 pts, set diff -2); B wins 2-1 then loses 0-2 (4 + 1 = 5 pts, set diff -1);
  // C wins 2-1 and 2-0 (4 + 5 = 9 pts).
  const rows = computeStandings([
    result('a', 'b', [[6, 4], [4, 6], [0, 1]]),
    result('a', 'c', [[6, 4], [4, 6], [0, 1]]),
    result('b', 'c', [[0, 6], [0, 6]])
  ], teams);
  assert.deepEqual(rows.map((r) => [r.name, r.points]), [['C', 9], ['B', 5], ['A', 4]]);
});

test('unfinished: one set all 2 points each; one set up 2 to the team ahead and 1 behind', () => {
  assert.deepEqual([matchPoints(1, 1, { unfinished: true }), matchPoints(1, 0, { unfinished: true }), matchPoints(0, 1, { unfinished: true })], [2, 2, 1]);
  const level = { ...result('a', 'b', [[6, 4], [3, 6]]), unfinished: true, winnerTeamId: '' };
  const ahead = { ...result('c', 'a', [[7, 5]]), unfinished: true, winnerTeamId: 'c' };
  const t = byId(computeStandings([level, ahead], teams));
  assert.deepEqual([t.a.points, t.b.points, t.c.points], [2 + 1, 2, 2]);
  // Played, but neither won nor lost; completed sets and games still count.
  assert.deepEqual([t.a.played, t.a.won, t.a.lost, t.a.form], [2, 0, 0, ['U', 'U']]);
  assert.deepEqual([t.a.setsFor, t.a.setsAgainst, t.a.gamesFor, t.a.gamesAgainst], [1, 2, 6 + 3 + 5, 4 + 6 + 7]);
  assert.deepEqual([t.c.setsFor, t.c.gamesFor, t.c.gamesAgainst], [1, 7, 5]);
});
