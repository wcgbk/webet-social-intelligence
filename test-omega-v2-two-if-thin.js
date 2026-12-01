'use strict';

/**
 * OMEGA_TWO_IF_THIN. Default on.
 * Three or more sides with EV > 0: top 3 and a 3-leg parlay.
 * Exactly two: those two and a 2-leg parlay. No negative-EV third.
 * One: that one plus the next side as a Lean at 0.25u, and a lean 2-leg parlay.
 * None: the top two sides as Leans at 0.25u and a lean 2-leg parlay.
 * =off restores the forced top 3.
 * This file deletes the gate rollbacks so the default-on path is what it checks.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { twoIfThinEnabled, cardIsThinDay } = require('./netlify/functions/lib/omega-v2/constants');
const { annotateCandidate, selectForcedTop3 } = require('./netlify/functions/lib/omega-v2/select');
const { sizeForcedStraights } = require('./netlify/functions/lib/omega-v2/size');
const { toPick, toParlay } = require('./netlify/functions/lib/omega-v2/guards');
const { buildForcedParlay } = require('./netlify/functions/lib/omega-v2/parlay');
const { americanToDecimal } = require('./netlify/functions/lib/omega-vnext/odds_math');
const { buildCard } = require('./netlify/functions/lib/omega-v2/pipeline');
const { verifyPublishedCard } = require('./netlify/functions/lib/omega-v2/process_lock');
const { assessCardShape } = require('./netlify/functions/lib/omega-vnext/daily_check');
const verifyPicks = require('./netlify/functions/verify-picks-omega');

const AS_OF = Date.parse('2026-11-24T15:00:00Z');
const COMMENCE = '2026-11-25T00:00:00Z';
const DATE = '2026-11-24';

delete process.env.OMEGA_WEBETAI_FORMULA;
delete process.env.OMEGA_EDGE_SOURCE;
delete process.env.OMEGA_STALE_EDGE;
delete process.env.OMEGA_EQUAL_SPORT;
delete process.env.OMEGA_LEAN_GRADE;
delete process.env.OMEGA_TWO_IF_THIN;
delete process.env.OMEGA_PROCESS_LOCK;
// =off is the 11/30 lean-padding card. The default-on positive-EV path is a separate test.
process.env.OMEGA_POSITIVE_EV_ONLY = 'off';
delete process.env.OMEGA_V2_SPORT_CAP;
delete process.env.OMEGA_V2_STRAIGHT_CAP_05U;
delete process.env.OMEGA_V2_FORCE_TOP3;

function baseEnv(over) {
  return {
    OMEGA_V2_FORCE_TOP3: 'on',
    OMEGA_V2_MARKET_P: 'on',
    OMEGA_V2_LONGSHOT_ADJ: 'on',
    OMEGA_V2_BLEND_P: 'on',
    OMEGA_V2_BLEND_TRIM: 'on',
    ...(over || {}),
  };
}

function opts(env) {
  return { pregameAsOfMs: AS_OF, forceTop3: true, env };
}

function onGrid(units) {
  return Number.isFinite(units) && Math.abs(units * 4 - Math.round(units * 4)) <= 1e-6;
}

function side(name, pMkt, env) {
  return annotateCandidate({
    sport: 'NBA',
    matchup: `${name} Away @ ${name} Home`,
    pick: `${name} ML`,
    market: 'Moneyline',
    odds: -110,
    book: 'draftkings',
    gameKey: String(name).toLowerCase(),
    commenceTime: COMMENCE,
    calibration: { pCal: pMkt, pMkt, pModel: pMkt },
  }, opts(env || baseEnv()));
}

function taken(rows, env) {
  const selected = selectForcedTop3(rows, opts(env || baseEnv()));
  const sized = sizeForcedStraights(selected);
  const built = buildForcedParlay(sized, opts(env || baseEnv()));
  return {
    selected,
    sized,
    picks: sized.map(toPick),
    parlay: toParlay(built, sized.length),
    ticket: built,
  };
}

function assertStake(units, cap, label) {
  assert.ok(units >= 0.25 - 1e-9 && units <= cap + 1e-9, `${label} units ${units}`);
  assert.ok(onGrid(units), `${label} off the quarter grid ${units}`);
}

function assertLeanPick(pick) {
  assert.strictEqual(pick.thinLean, true, pick.pick);
  assert.strictEqual(pick.rating, 'lean');
  assert.strictEqual(pick.grade, 'Lean');
  assert.strictEqual(pick.qualityGrade, 'lean');
  assert.ok(!['a', 'b', 'c', 'aplus', 'aminus'].includes(pick.rating), pick.pick);
  assert.strictEqual(pick.unitsNum, 0.25);
}

function assertClearCard(card, n) {
  assert.strictEqual(card.selected.length, n);
  assert.strictEqual(card.selected.thinDay, undefined);
  assert.ok(card.selected.every((row) => row.ev > 0));
  assert.ok(card.picks.every((pick) => pick.thinLean !== true));
  assert.strictEqual(card.parlay.length, 1);
  assert.strictEqual(card.parlay[0].type, `${n}-leg`);
  assert.notStrictEqual(card.parlay[0].rating, 'lean');
  assert.strictEqual(card.parlay[0].legs.length, n);
  assertStake(card.ticket.units, 1, 'parlay');
  card.sized.forEach((row) => assertStake(row.units, 0.5, row.pick));
}

function candidate(name, pMkt) {
  return {
    sport: 'NBA',
    matchup: `${name} Away @ ${name} Home`,
    pick: `${name} ML`,
    market: 'Moneyline',
    odds: '-110',
    book: 'draftkings',
    pModel: pMkt,
    pMkt,
    modelProjection: 3,
    projMethod: 'nba-margin',
    commenceTime: COMMENCE,
  };
}

async function build(candidates) {
  const savedSame = process.env.OMEGA_SAME_DAY_ONLY;
  process.env.OMEGA_SAME_DAY_ONLY = 'off';
  try {
    return await buildCard({
      date: DATE,
      pregameAsOfMs: AS_OF,
      history: [],
      gradedBoardRows: [],
      candidates,
    });
  } finally {
    if (savedSame == null) delete process.env.OMEGA_SAME_DAY_ONLY;
    else process.env.OMEGA_SAME_DAY_ONLY = savedSame;
  }
}

async function main() {
  assert.strictEqual(twoIfThinEnabled(), true);
  assert.strictEqual(twoIfThinEnabled({ OMEGA_TWO_IF_THIN: 'off' }), false);
  assert.strictEqual(cardIsThinDay({ thinDay: { cleared: 2, reason: 'two-clear' } }), true);
  assert.strictEqual(cardIsThinDay({ thinDay: { cleared: 2 } }, { OMEGA_TWO_IF_THIN: 'off' }), false);

  const orders = fs.readFileSync(path.join(__dirname, 'docs/STANDING-ORDERS.md'), 'utf8');
  assert.ok(orders.includes('If only two picks and two team parlay meet our minimum daily pick requirements and are more likely to be more profitable then go with that as an option if 3 won\'t work that day.'));
  assert.ok(orders.includes('OMEGA_TWO_IF_THIN'));
  const html = fs.readFileSync(path.join(__dirname, 'daily-omega/index.html'), 'utf8');
  assert.ok(html.includes('2-Team Parlay'));
  assert.ok(html.includes('Top Parlay'));
  assert.ok(html.includes('Daily Lock Parlay'));

  const env = baseEnv();
  const five = ['ClearA', 'ClearB', 'ClearC', 'ClearD', 'ClearE'].map((name, i) => side(name, 0.536 - i * 0.002, env));
  five.forEach((row) => assert.ok(row.ev > 0 && row.ev <= 0.03, `${row.pick} ev ${row.ev}`));
  const fiveCard = taken(five, env);
  assertClearCard(fiveCard, 3);
  assert.deepStrictEqual(fiveCard.picks.map((pick) => pick.pick), ['ClearA ML', 'ClearB ML', 'ClearC ML']);

  const threeCard = taken(five.slice(0, 3), env);
  assertClearCard(threeCard, 3);
  assert.deepStrictEqual(threeCard.picks.map((pick) => pick.pick), ['ClearA ML', 'ClearB ML', 'ClearC ML']);

  const neg = side('Neg', 0.48, env);
  const negB = side('NegB', 0.46, env);
  assert.ok(neg.ev < 0 && negB.ev < 0);
  const twoCard = taken([five[0], five[1], neg], env);
  assert.strictEqual(twoCard.selected.length, 2);
  assert.deepStrictEqual(twoCard.selected.thinDay, { cleared: 2, reason: 'two-clear' });
  assert.deepStrictEqual(twoCard.picks.map((pick) => pick.pick), ['ClearA ML', 'ClearB ML']);
  assert.ok(twoCard.picks.every((pick) => pick.evRaw > 0 && pick.thinLean !== true));
  assert.strictEqual(twoCard.parlay.length, 1);
  assert.strictEqual(twoCard.parlay[0].type, '2-leg');
  assert.strictEqual(twoCard.parlay[0].legs.length, 2);
  assert.notStrictEqual(twoCard.parlay[0].rating, 'lean');
  assert.notStrictEqual(twoCard.parlay[0].lean, true);
  assertStake(twoCard.ticket.units, 1, 'two-clear parlay');
  twoCard.sized.forEach((row) => assertStake(row.units, 0.5, row.pick));

  const dec = americanToDecimal(-110);
  let flatP = 1 / dec;
  let flat = side('Flat', flatP, env);
  if (!(flat.ev <= 0)) {
    flatP -= 1e-4;
    flat = side('Flat', flatP, env);
  }
  assert.ok(!(flat.ev > 0), `flat ev ${flat.ev}`);
  const oneCard = taken([five[0], flat, neg], env);
  assert.strictEqual(oneCard.selected.length, 2);
  assert.deepStrictEqual(oneCard.selected.thinDay, { cleared: 1, reason: 'one-clear' });
  assert.strictEqual(oneCard.picks[0].pick, 'ClearA ML');
  assert.strictEqual(oneCard.picks[0].thinLean, undefined);
  assert.ok(oneCard.picks[0].evRaw > 0);
  assert.strictEqual(oneCard.picks[1].pick, 'Flat ML');
  assertLeanPick(oneCard.picks[1]);
  assert.strictEqual(oneCard.parlay[0].type, '2-leg');
  assert.strictEqual(oneCard.parlay[0].lean, true);
  assert.strictEqual(oneCard.parlay[0].rating, 'lean');
  assert.strictEqual(oneCard.parlay[0].grade, 'Lean');
  assertStake(oneCard.ticket.units, 1, 'one-clear parlay');

  const noneCard = taken([side('NegA', 0.5, env), neg, negB], env);
  assert.strictEqual(noneCard.selected.length, 2);
  assert.deepStrictEqual(noneCard.selected.thinDay, { cleared: 0, reason: 'none-clear' });
  assert.deepStrictEqual(noneCard.picks.map((pick) => pick.pick), ['NegA ML', 'Neg ML']);
  noneCard.picks.forEach(assertLeanPick);
  assert.strictEqual(noneCard.parlay[0].lean, true);
  assert.strictEqual(noneCard.parlay[0].type, '2-leg');
  assert.ok(noneCard.picks.every((pick) => pick.evRaw < 0));

  const only = taken([neg], env);
  assert.strictEqual(only.selected.length, 1);
  assert.strictEqual(only.selected.thinDay.reason, 'none-clear');
  assertLeanPick(only.picks[0]);
  assert.strictEqual(only.parlay.length, 0);

  const empty = selectForcedTop3([], opts(env));
  assert.strictEqual(empty.length, 0);
  assert.deepStrictEqual(empty.thinDay, { cleared: 0, reason: 'empty-slate' });

  const forced = taken([five[0], five[1], neg], baseEnv({ OMEGA_TWO_IF_THIN: 'off' }));
  assert.strictEqual(forced.selected.length, 3);
  assert.strictEqual(forced.selected.thinDay, undefined);
  assert.deepStrictEqual(forced.picks.map((pick) => pick.pick), ['ClearA ML', 'ClearB ML', 'Neg ML']);
  assert.ok(forced.picks[2].evRaw < 0);
  assert.strictEqual(forced.parlay[0].type, '3-leg');

  const published = await build([candidate('ClearA', 0.536), candidate('ClearB', 0.534), candidate('Neg', 0.48)]);
  assert.strictEqual(published.picks.length, 2);
  assert.deepStrictEqual(published.thinDay, { cleared: 2, reason: 'two-clear' });
  assert.strictEqual(published.short, false);
  assert.strictEqual(published.parlayLegs.length, 1);
  assert.strictEqual(published.parlayLegs[0].legs.length, 2);
  assert.notStrictEqual(published.parlayLegs[0].lean, true);
  assert.strictEqual(published.publishLock.reason, 'thin-day');
  assert.strictEqual(published.publishLock.cleared, 2);
  published.picks.forEach((pick) => assertStake(pick.unitsNum, 0.5, pick.pick));
  assertStake(published.parlayLegs[0].unitsNum, 1, 'built parlay');
  published.generatedAt = '2026-11-24T15:00:00.000Z';
  const shape = assessCardShape(published, DATE, {});
  assert.strictEqual(shape.status, 'ok', JSON.stringify(shape));
  const report = verifyPublishedCard(published, { env: {} });
  assert.strictEqual(report.ok, true, JSON.stringify(report.failures));

  const unmarked = JSON.parse(JSON.stringify(published));
  delete unmarked.thinDay;
  delete unmarked.publishLock;
  assert.strictEqual(verifyPublishedCard(unmarked, { env: {} }).code, 'short-card');
  assert.strictEqual(assessCardShape(unmarked, DATE, {}).code, 'straight-count');
  assert.strictEqual(assessCardShape(published, DATE, { OMEGA_TWO_IF_THIN: 'off' }).code, 'straight-count');
  const lockedOff = JSON.parse(JSON.stringify(published));
  delete lockedOff.thinDay;
  lockedOff.publishLock = { eligible: 3, published: 2, reason: 'thin-day' };
  assert.strictEqual(verifyPublishedCard(lockedOff, { env: { OMEGA_TWO_IF_THIN: 'off' } }).code, 'short-card');

  process.env.OMEGA_TWO_IF_THIN = 'off';
  const oldCard = await build([candidate('ClearA', 0.536), candidate('ClearB', 0.534), candidate('Neg', 0.48)]);
  delete process.env.OMEGA_TWO_IF_THIN;
  assert.strictEqual(oldCard.picks.length, 3);
  assert.strictEqual(oldCard.thinDay, undefined);
  assert.ok(oldCard.picks.some((pick) => pick.pick === 'Neg ML' && pick.evRaw < 0));
  assert.strictEqual(oldCard.parlayLegs[0].legs.length, 3);

  const thinFloor = {
    picks: [{ pick: 'A ML' }, { pick: 'B ML' }],
    thinDay: { cleared: 2, reason: 'two-clear' },
    parlayLegs: [{ legs: [{ pick: 'A ML' }, { pick: 'B ML' }] }],
  };
  const snap = {
    picks: [{ pick: 'A ML' }, { pick: 'B ML' }, { pick: 'C ML' }],
    parlayLegs: [{ legs: [{ pick: 'A ML' }, { pick: 'B ML' }, { pick: 'C ML' }] }],
  };
  const held = verifyPicks.enforceForceTop3Floor(JSON.parse(JSON.stringify(thinFloor)), snap);
  assert.strictEqual(held.restored, 0);
  assert.strictEqual(held.parlayRestored, false);
  process.env.OMEGA_TWO_IF_THIN = 'off';
  const refilled = JSON.parse(JSON.stringify(thinFloor));
  const floor = verifyPicks.enforceForceTop3Floor(refilled, snap);
  delete process.env.OMEGA_TWO_IF_THIN;
  assert.strictEqual(floor.restored, 1);
  assert.strictEqual(refilled.picks.length, 3);

  console.log('two-if-thin ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
