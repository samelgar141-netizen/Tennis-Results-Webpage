// League scoring rules: two sets, then a championship tiebreak at one set all,
// recorded as 1-0 to the team that won it. The server (apps-script/Code.gs, scoreWinner)
// enforces exactly the same rules; this copy gives instant feedback in the
// form. tests/server/code.test.mjs checks they agree.

const SET_SCORES = ['6-0', '6-1', '6-2', '6-3', '6-4', '7-5', '7-6'];

export function isValidSet(h, a) {
  return SET_SCORES.includes(`${Math.max(h, a)}-${Math.min(h, a)}`);
}

export function isValidTiebreak(h, a) {
  return (h === 1 && a === 0) || (h === 0 && a === 1);
}

// sets: [[home, away], [home, away], [home, away]?] -> { winner: 'home' | 'away' }
export function validateScore(sets) {
  if (!Array.isArray(sets) || sets.length < 2 || sets.length > 3) {
    throw new Error('Please enter scores for sets 1 and 2.');
  }
  for (const s of sets) {
    if (!Array.isArray(s) || s.length !== 2 || !s.every((n) => Number.isInteger(n) && n >= 0 && n <= 99)) {
      throw new Error('Scores must be whole numbers.');
    }
  }
  for (let i = 0; i < 2; i++) {
    const [h, a] = sets[i];
    if (!isValidSet(h, a)) throw new Error(`Set ${i + 1} score ${h}-${a} isn't valid (e.g. 6-4, 7-5 or 7-6).`);
  }
  const homeSets = sets.slice(0, 2).filter(([h, a]) => h > a).length;
  if (homeSets !== 1) {
    if (sets.length === 3) throw new Error('No championship tiebreak is played after a straight-sets win.');
    return { winner: homeSets === 2 ? 'home' : 'away' };
  }
  if (sets.length !== 3) throw new Error('At one set all, please enter the championship tiebreak score.');
  const [h, a] = sets[2];
  if (!isValidTiebreak(h, a)) {
    throw new Error(`Championship tiebreak ${h}-${a} isn't valid: enter 1 for the team that won it and 0 for the other (1-0 or 0-1).`);
  }
  return { winner: h > a ? 'home' : 'away' };
}

// Sets from one side's point of view, e.g. [[6,4],[3,6],[1,0]] -> "6–4 3–6 [1–0]"
export function formatScore(sets, { flip = false } = {}) {
  return sets.map((s, i) => {
    const [x, y] = flip ? [s[1], s[0]] : s;
    return i === 2 ? `[${x}–${y}]` : `${x}–${y}`;
  }).join('  ');
}

// League points for one match, from the sets each side won:
// 2-0 win 5, 2-1 win 4, 1-2 loss 2, 0-2 loss 1.
export const POINTS = { won20: 5, won21: 4, lost21: 2, lost20: 1 };
export function matchPoints(setsWon, setsLost) {
  if (setsWon > setsLost) return setsLost === 0 ? POINTS.won20 : POINTS.won21;
  return setsWon === 0 ? POINTS.lost20 : POINTS.lost21;
}
