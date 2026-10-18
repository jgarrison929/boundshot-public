'use strict';
/**
 * Boundshot team score (slice 4) — shared rules for the server Match and the
 * local sim (vs AI / hotseat). Mirrored as ESM in public/js/score.js.
 *
 * Score = KOs scored by each team this match. Every KO of a player on team X
 * (enemy shot, burial, fall, or self-damage) is credited to the OTHER team.
 * Forfeits / disconnects are not KOs (no point awarded). Friendly fire is off,
 * so a teammate can never KO an ally.
 *
 * Series = in-room rematch wins: { A, B, draws, games }. Reset when the room
 * roster changes or someone leaves (server/lobby.js owns resets).
 */

const TEAM_NAMES = { A: 'Azure', B: 'Crimson' };
const TEAM_HEX = { A: '#4da3ff', B: '#ff6b6b' };

function otherTeam(team) { return team === 'B' ? 'A' : 'B'; }

function createScore() { return { A: 0, B: 0 }; }

function createSeries() { return { A: 0, B: 0, draws: 0, games: 0 }; }

/**
 * Credit every newly-dead (non-forfeited) player to the opposing team.
 * Idempotent: `credited` (Set of slots) remembers who was already counted.
 * @returns {Array<{slot:number, team:string, scoredBy:string}>} newly credited KOs
 */
function tallyKOs(score, players, credited) {
  const out = [];
  for (const p of players || []) {
    if (!p || credited.has(p.slot)) continue;
    const dead = !p.alive || p.hp <= 0;
    if (!dead) continue;
    credited.add(p.slot);
    if (p.forfeited) continue;
    const scoredBy = otherTeam(p.team || 'A');
    score[scoredBy] = (score[scoredBy] | 0) + 1;
    out.push({ slot: p.slot, team: p.team, scoredBy });
  }
  return out;
}

/** Record one finished match into a series (winnerTeam null → draw). */
function recordSeries(series, winnerTeam) {
  if (winnerTeam === 'A' || winnerTeam === 'B') series[winnerTeam]++;
  else series.draws++;
  series.games++;
  return series;
}

/** Perspective view for the HUD: my team first. */
function scoreView(score, series, myTeam) {
  const mine = myTeam === 'B' ? 'B' : 'A';
  const enemy = otherTeam(mine);
  const s = score || createScore();
  const v = {
    myTeam: mine,
    enemyTeam: enemy,
    mine: s[mine] | 0,
    enemy: s[enemy] | 0,
    myName: TEAM_NAMES[mine],
    enemyName: TEAM_NAMES[enemy],
    text: `My Team ${s[mine] | 0} : ${s[enemy] | 0} Enemy`,
    seriesText: '',
  };
  if (series && series.games > 0) {
    v.seriesText = `Series ${series[mine] | 0}-${series[enemy] | 0}` + (series.draws ? ` (${series.draws} draw${series.draws > 1 ? 's' : ''})` : '');
  }
  return v;
}

module.exports = {
  TEAM_NAMES, TEAM_HEX, otherTeam, createScore, createSeries, tallyKOs, recordSeries, scoreView,
};
