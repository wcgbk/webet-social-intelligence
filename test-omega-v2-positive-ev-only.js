'use strict';

/**
 * OMEGA_POSITIVE_EV_ONLY. Default on.
 * Three or more sides with EV > 0: top 3 and a 3-leg parlay.
 * Exactly two: those two and a 2-leg parlay.
 * Exactly one: that straight only. No lean. No parlay.
 * Zero: no straights, no parlay, thinDay reason no-positive-ev.
 * =off restores the 11/30 lean padding (a1c738e) on these fixtures.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { positiveEvOnlyEnabled, cardIsThinDay } = require('./netlify/functions/lib/omega-v2/constants');
const { annotateCandidate, selectForcedTop3 } = require('./netlify/functions/lib/omega-v2/select');
const { sizeForcedStraights } = require('./netlify/functions/lib/omega-v2/size');
const { toPick, toParlay } = require('./netlify/functions/lib/omega-v2/guards');
const { buildForcedParlay } = require('./netlify/functions/lib/omega-v2/parlay');
const { buildCard } = require('./netlify/functions/lib/omega-v2/pipeline');
const { verifyPublishedCard, notePublishShape, FORMULA_VERSION } = require('./netlify/functions/lib/omega-v2/process_lock');
const { assessCardShape, checkProcessLock } = require('./netlify/functions/lib/omega-vnext/daily_check');
const { gradeDay } = require('./netlify/functions/get-results-omega')._test;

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
delete process.env.OMEGA_V2_SPORT_CAP;
delete process.env.OMEGA_V2_STRAIGHT_CAP_05U;
delete process.env.OMEGA_V2_FORCE_TOP3;
delete process.env.OMEGA_POSITIVE_EV_ONLY;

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

function stampShape(card) {
  card.generatedAt = '2026-11-24T15:00:00.000Z';
  return card;
}

async function main() {
  assert.strictEqual(positiveEvOnlyEnabled(), true);
  assert.strictEqual(positiveEvOnlyEnabled({ OMEGA_POSITIVE_EV_ONLY: 'off' }), false);
  assert.strictEqual(FORMULA_VERSION, 'webetai-market-2026-12-01');

  const env = baseEnv();
  const clears = ['A', 'B', 'C', 'D'].map((name, i) => side(name, 0.536 - i * 0.002, env));
  clears.forEach((row) => assert.ok(row.ev > 0 && row.ev <= 0.03, `${row.pick} ${row.ev}`));
  const neg = side('Neg', 0.48, env);
  const negB = side('NegB', 0.46, env);
  assert.ok(neg.ev < 0 && negB.ev < 0);

  const three = taken(clears, env);
  assert.strictEqual(three.selected.length, 3);
  assert.strictEqual(three.selected.thinDay, undefined);
  assert.strictEqual(three.parlay.length, 1);
  assert.strictEqual(three.parlay[0].type, '3-leg');
  assert.strictEqual(three.parlay[0].legs.length, 3);
  assert.ok(three.picks.every((pick) => pick.evRaw > 0 && pick.thinLean !== true));

  const two = taken([clears[0], clears[1], neg], env);
  assert.strictEqual(two.selected.length, 2);
  assert.deepStrictEqual(two.selected.thinDay, { cleared: 2, reason: 'two-clear' });
  assert.ok(two.picks.every((pick) => pick.evRaw > 0 && pick.thinLean !== true));
  assert.strictEqual(two.parlay.length, 1);
  assert.strictEqual(two.parlay[0].type, '2-leg');
  assert.strictEqual(two.parlay[0].legs.length, 2);
  assert.notStrictEqual(two.parlay[0].lean, true);

  const one = taken([clears[0], neg, negB], env);
  assert.strictEqual(one.selected.length, 1);
  assert.deepStrictEqual(one.selected.thinDay, { cleared: 1, reason: 'one-clear' });
  assert.strictEqual(one.picks[0].pick, 'A ML');
  assert.ok(one.picks[0].evRaw > 0);
  assert.notStrictEqual(one.picks[0].thinLean, true);
  assert.notStrictEqual(one.picks[0].rating, 'lean');
  assert.strictEqual(one.parlay.length, 0);
  assert.strictEqual(one.ticket.publish, false);

  const none = taken([neg, negB], env);
  assert.strictEqual(none.selected.length, 0);
  assert.deepStrictEqual(none.selected.thinDay, { cleared: 0, reason: 'no-positive-ev' });
  assert.strictEqual(none.parlay.length, 0);

  const built3 = stampShape(await build([candidate('A', 0.536), candidate('B', 0.534), candidate('C', 0.532), candidate('Neg', 0.48)]));
  assert.strictEqual(built3.picks.length, 3);
  assert.strictEqual(built3.thinDay, undefined);
  assert.strictEqual(built3.parlayLegs[0].legs.length, 3);
  assert.strictEqual(built3.formula_version, FORMULA_VERSION);
  assert.strictEqual(verifyPublishedCard(built3, { env: {} }).ok, true);
  assert.strictEqual(assessCardShape(built3, DATE, {}).status, 'ok');

  const built2 = stampShape(await build([candidate('A', 0.536), candidate('B', 0.534), candidate('Neg', 0.48)]));
  assert.strictEqual(built2.picks.length, 2);
  assert.deepStrictEqual(built2.thinDay, { cleared: 2, reason: 'two-clear' });
  assert.strictEqual(built2.parlayLegs[0].legs.length, 2);
  assert.strictEqual(built2.short, false);
  assert.ok(built2.picks.every((pick) => pick.evRaw > 0));
  const report2 = verifyPublishedCard(built2, { env: {} });
  assert.strictEqual(report2.ok, true, JSON.stringify(report2.failures));
  assert.strictEqual(assessCardShape(built2, DATE, {}).status, 'ok');

  const built1 = stampShape(await build([candidate('A', 0.536), candidate('Neg', 0.48), candidate('NegB', 0.46)]));
  assert.strictEqual(built1.picks.length, 1);
  assert.deepStrictEqual(built1.thinDay, { cleared: 1, reason: 'one-clear' });
  assert.strictEqual(built1.parlayLegs.length, 0);
  assert.ok(built1.picks[0].evRaw > 0);
  assert.notStrictEqual(built1.picks[0].rating, 'lean');
  const report1 = verifyPublishedCard(built1, { env: {} });
  assert.strictEqual(report1.ok, true, JSON.stringify(report1.failures));
  assert.notStrictEqual(report1.code, 'p-source-mismatch');
  assert.strictEqual(assessCardShape(built1, DATE, {}).status, 'ok');
  const withParlay = JSON.parse(JSON.stringify(built1));
  withParlay.parlayLegs = [{ legs: [{ pick: built1.picks[0].pick, matchup: built1.picks[0].matchup, sport: 'NBA', odds: '-110' }] }];
  assert.strictEqual(verifyPublishedCard(withParlay, { env: {} }).code, 'parlay-leg-count');
  assert.strictEqual(assessCardShape(withParlay, DATE, {}).code, 'parlay-leg-count');

  const built0 = stampShape(await build([candidate('Neg', 0.48), candidate('NegB', 0.46), candidate('NegC', 0.44)]));
  assert.strictEqual(built0.picks.length, 0);
  assert.strictEqual(built0.parlayLegs.length, 0);
  assert.deepStrictEqual(built0.thinDay, { cleared: 0, reason: 'no-positive-ev' });
  assert.strictEqual(built0.noPlays, true);
  assert.strictEqual(built0.noPlaysTitle, 'No Qualifying Plays Today');
  assert.ok(!/alpha|omega/i.test(`${built0.noPlaysTitle} ${built0.noPlaysReason}`));
  assert.strictEqual(built0.formula_version, FORMULA_VERSION);
  assert.strictEqual(built0.pass, true);
  const report0 = verifyPublishedCard(built0, { env: {} });
  assert.strictEqual(report0.ok, true, JSON.stringify(report0.failures));
  assert.strictEqual(report0.code, 'ok');
  assert.notStrictEqual(report0.code, 'empty-card');
  assert.notStrictEqual(report0.code, 'p-source-mismatch');
  assert.notStrictEqual(report0.code, 'card-missing');
  const shape0 = assessCardShape(built0, DATE, {});
  assert.strictEqual(shape0.status, 'ok', JSON.stringify(shape0));
  assert.notStrictEqual(shape0.code, 'card-missing');
  const logged = [];
  const origLog = console.log;
  console.log = (...args) => { logged.push(args.map(String).join(' ')); };
  notePublishShape({ date: DATE, picks: [], thinDay: { cleared: 0, reason: 'no-positive-ev' } }, 8, {});
  console.log = origLog;
  assert.ok(logged.some((line) => line.includes('no-positive-ev') && line.includes('Card passes')));
  const lock = await checkProcessLock({ date: DATE, env: {}, card: built0 });
  assert.strictEqual(lock.status, 'ok');
  assert.strictEqual(lock.code, 'ok');

  const bareEmpty = { date: DATE, picks: [], parlayLegs: [] };
  assert.strictEqual(verifyPublishedCard(bareEmpty, { env: {} }).code, 'empty-card');
  assert.strictEqual(assessCardShape(stampShape(bareEmpty), DATE, {}).code, 'straight-count');

  const off = baseEnv({ OMEGA_POSITIVE_EV_ONLY: 'off' });
  const offOne = taken([side('A', 0.536, off), side('Flat', 0.5, off), side('Neg', 0.46, off)], off);
  assert.strictEqual(offOne.selected.length, 2);
  assert.deepStrictEqual(offOne.selected.thinDay, { cleared: 1, reason: 'one-clear' });
  assert.strictEqual(offOne.picks[1].thinLean, true);
  assert.strictEqual(offOne.picks[1].rating, 'lean');
  assert.strictEqual(offOne.picks[1].unitsNum, 0.25);
  assert.strictEqual(offOne.parlay[0].type, '2-leg');
  assert.strictEqual(offOne.parlay[0].lean, true);
  const offNone = taken([side('NegA', 0.5, off), side('Neg', 0.48, off), side('NegB', 0.46, off)], off);
  assert.strictEqual(offNone.selected.length, 2);
  assert.deepStrictEqual(offNone.selected.thinDay, { cleared: 0, reason: 'none-clear' });
  assert.ok(offNone.picks.every((pick) => pick.thinLean === true && pick.rating === 'lean' && pick.evRaw < 0));
  assert.strictEqual(offNone.parlay[0].lean, true);
  assert.strictEqual(offNone.parlay[0].type, '2-leg');
  const offEmpty = selectForcedTop3([], opts(off));
  assert.deepStrictEqual(offEmpty.thinDay, { cleared: 0, reason: 'empty-slate' });
  assert.strictEqual(cardIsThinDay({ thinDay: { cleared: 0, reason: 'no-positive-ev' } }, { OMEGA_POSITIVE_EV_ONLY: 'off', OMEGA_TWO_IF_THIN: 'off' }), false);

  const emptyGrade = await gradeDay(DATE, { picks: [], parlayLegs: [] }, { games: [] });
  assert.strictEqual(emptyGrade, null);
  const oneGrade = await gradeDay(DATE, {
    picks: [{ sport: 'NBA', matchup: 'A Away @ A Home', pick: 'A ML', odds: '-110', units: '0.25u', rating: 'b' }],
    parlayLegs: [],
  }, { games: [] });
  assert.ok(oneGrade);
  assert.ok(!oneGrade.picks.some((pick) => pick.sport === 'PARLAY'));
  assert.strictEqual(oneGrade.picks.length, 1);

  const orders = fs.readFileSync(path.join(__dirname, 'docs/STANDING-ORDERS.md'), 'utf8');
  assert.ok(orders.includes('Fix it all now and have it ready to run for Tuesday\'s picks.'));
  assert.ok(orders.includes('webetai-market-2026-12-01'));
  assert.ok(orders.includes('8bdcdb1b1fe98aea'));
  assert.ok(orders.includes('no-positive-ev'));
  const edge = fs.readFileSync(path.join(__dirname, 'edge/index.html'), 'utf8');
  const mvp = fs.readFileSync(path.join(__dirname, 'mvp/index.html'), 'utf8');
  assert.ok(edge.includes('picks.length >= 2'));
  assert.ok(mvp.includes('picks.length >= 2'));
  assert.ok(edge.includes('${picks.length}-Team Parlay'));
  assert.ok(mvp.includes('${picks.length}-Team Parlay'));

  console.log('positive-ev-only ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
