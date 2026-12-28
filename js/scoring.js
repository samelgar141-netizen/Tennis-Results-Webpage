// League scoring rules: two sets, then a championship tiebreak at one set all,
// recorded as 1-0 to the team that won it. Unfinished matches record only
// their completed sets. The server (apps-script/Code.gs, scoreWinner)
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
// An unfinished match has only its completed sets (one, or one set all) and
// no tiebreak: { winner: 'home' | 'away' } for the team a set up, or
// { winner: null } at one set all.
export function validateScore(sets, { unfinished = false } = {}) {
  if (unfinished) return validateUnfinished(sets);
  if (!Array.isArray(sets) || sets.length < 2 || sets.length > 3) {
    throw new Error('Please enter scores for sets 1 and 2.');
  }
  checkNumbers(sets);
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

function checkNumbers(sets) {
  for (const s of sets) {
    if (!Array.isArray(s) || s.length !== 2 || !s.every((n) => Number.isInteger(n) && n >= 0 && n <= 99)) {
      throw new Error('Scores must be whole numbers.');
    }
  }
}

function validateUnfinished(sets) {
  if (!Array.isArray(sets) || sets.length < 1) throw new Error('Enter the sets that were completed (at least set 1).');
  if (sets.length > 2) throw new Error('An unfinished match has no championship tiebreak: enter only the completed sets.');
  checkNumbers(sets);
  sets.forEach(([h, a], i) => {
    if (!isValidSet(h, a)) throw new Error(`Set ${i + 1} score ${h}-${a} isn't a completed set (e.g. 6-4, 7-5 or 7-6). Leave out a set that wasn't finished.`);
  });
  const homeSets = sets.filter(([h, a]) => h > a).length;
  if (sets.length === 2 && homeSets !== 1) throw new Error("Both sets were completed, so the match is finished: turn off 'Unfinished match'.");
  if (sets.length === 2) return { winner: null };
  return { winner: homeSets === 1 ? 'home' : 'away' };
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
// Unfinished matches: one set all, 2 points each; one set up, 2 to the team
// ahead and 1 to the team behind.
export const UNFINISHED_POINTS = { level: 2, ahead: 2, behind: 1 };
export function matchPoints(setsWon, setsLost, { unfinished = false } = {}) {
  if (unfinished) {
    if (setsWon === setsLost) return UNFINISHED_POINTS.level;
    return setsWon > setsLost ? UNFINISHED_POINTS.ahead : UNFINISHED_POINTS.behind;
  }
  if (setsWon > setsLost) return setsLost === 0 ? POINTS.won20 : POINTS.won21;
  return setsWon === 0 ? POINTS.lost20 : POINTS.lost21;
}
