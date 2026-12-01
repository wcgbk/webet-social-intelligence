'use strict';

/**
 * OMEGA_PROCESS_LOCK. Default on.
 * =off restores the 11:00 revert-and-write, and leaves stamps and the
 * daily process-lock check off.
 * This file deletes the flag so a gate child still tests the default.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

delete process.env.OMEGA_PROCESS_LOCK;
delete process.env.OMEGA_CARD_RELOCK_AUTH;
delete process.env.OMEGA_EDGE_SOURCE;
delete process.env.OMEGA_LEAN_GRADE;
delete process.env.OMEGA_WEBETAI_FORMULA;
delete process.env.OMEGA_STALE_EDGE;
delete process.env.OMEGA_EQUAL_SPORT;
delete process.env.OMEGA_CLV_MOVED_LINE;
delete process.env.OMEGA_V2_STRAIGHT_CAP_05U;
delete process.env.OMEGA_V2_FORCE_TOP3;
delete process.env.OMEGA_V2_MARKET_SKILL;
delete process.env.OMEGA_PIPELINE_V2;
// Lean fills in this file are the =off rollback. The default-on path is a separate test.
process.env.OMEGA_POSITIVE_EV_ONLY = 'off';

const lock = require('./netlify/functions/lib/omega-v2/process_lock');
const cardLock = require('./netlify/functions/lib/omega-vnext/card_lock');
const { storePicks } = require('./netlify/functions/lib/omega-vnext/store');
const { dailyChecks, checkProcessLock } = require('./netlify/functions/lib/omega-vnext/daily_check');
const { letterFromEv } = require('./netlify/functions/lib/omega-v2/letter');
const { quarterKellyFromDecimal } = require('./netlify/functions/lib/omega-v2/size');
const { americanToDecimal } = require('./netlify/functions/lib/omega-vnext/odds_math');
const { buildCard } = require('./netlify/functions/lib/omega-v2/pipeline');

const DATE = '2026-11-16';
const AFTER = '2026-11-16T16:30:00.000Z';
const BEFORE = '2026-11-16T15:30:00.000Z';
const ON = { OMEGA_PROCESS_LOCK: 'on' };
const ROOT = __dirname;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function memoryStore(seed) {
  const data = new Map();
  for (const [key, value] of Object.entries(seed || {})) data.set(key, clone(value));
  return {
    data,
    async getJSON(key) {
      if (!data.has(key)) return null;
      const value = data.get(key);
      return value == null ? value : clone(value);
    },
    async setJSON(key, value) {
      data.set(key, value == null ? value : clone(value));
    },
    async get(key) { return this.getJSON(key); },
    async set(key, value) { data.set(key, value); },
  };
}

function card(odds, extraPick) {
  const pick = Object.assign({
    pick: 'Over 228.5',
    sport: 'NBA',
    matchup: 'A @ B',
    betType: 'Total',
    market: 'Total',
    odds,
    units: '0.25u',
    unitsNum: 0.25,
    stakeUsd: 38,
    grade: 'b',
    rating: 'b',
  }, extraPick || {});
  return {
    date: DATE,
    picks: [pick],
    parlayLegs: [{ type: '1-leg', combinedOdds: '+200', units: '0.25u', unitsNum: 0.25, legs: [] }],
  };
}

function straight(spec) {
  const p = spec.p;
  const odds = spec.odds;
  const dec = americanToDecimal(odds);
  const ev = p * dec - 1;
  const edge = p - (1 / dec);
  const kelly = quarterKellyFromDecimal(p, dec, lock.FORMULA_PARAMS.straightCap, { floorToQuarter: true });
  const letter = letterFromEv(ev);
  const lean = letter === 'lean';
  return {
    sport: spec.sport,
    matchup: spec.matchup,
    pick: spec.pick,
    market: 'Moneyline',
    betType: 'Moneyline',
    odds: String(odds),
    line: null,
    pBet: p,
    evRaw: ev,
    edgePct: edge,
    winProbability: p,
    unitsNum: lean ? 0.25 : kelly.units,
    units: lean ? '0.25u' : `${kelly.units}u`,
    rating: letter,
    grade: lean ? 'Lean' : letter,
    ...(lean ? { lean: true } : {}),
    p_source: lock.P_SOURCE,
    formula_version: lock.FORMULA_VERSION,
    formula_hash: lock.FORMULA_HASH,
    rank_input: 'ev',
  };
}

function published(picks, reason) {
  const ticket = picks.length
    ? {
      type: `${picks.length}-leg`,
      unitsNum: 0.25,
      rating: picks.some((row) => row.rating === 'lean') ? 'lean' : 'b',
      lean: picks.some((row) => row.rating === 'lean') ? true : undefined,
      legs: picks.map((row) => ({
        sport: row.sport,
        matchup: row.matchup,
        pick: row.pick,
        odds: row.odds,
        line: row.line,
        p_source: row.p_source,
        formula_version: row.formula_version,
        formula_hash: row.formula_hash,
        rank_input: 'ev',
      })),
    }
    : null;
  return {
    date: DATE,
    p_source: lock.P_SOURCE,
    formula_version: lock.FORMULA_VERSION,
    formula_hash: lock.FORMULA_HASH,
    picks,
    parlayLegs: ticket ? [ticket] : [],
    ...(reason ? { publishLock: { eligible: picks.length, published: picks.length, reason } } : {}),
  };
}

function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  return Promise.resolve()
    .then(fn)
    .finally(() => { console.error = orig; })
    .then((value) => ({ value, lines }));
}

async function main() {
  assert.strictEqual(lock.FLAG, 'OMEGA_PROCESS_LOCK');
  assert.strictEqual(lock.RELOCK_ENV, 'OMEGA_CARD_RELOCK_AUTH');
  assert.strictEqual(lock.P_SOURCE, 'pinnacle-novig');
  assert.strictEqual(lock.livePSource({}), 'pinnacle-novig');
  assert.strictEqual(lock.livePSource({ OMEGA_EDGE_SOURCE: 'off' }), 'blend-logit-0.35');
  assert.strictEqual(lock.livePSource({ OMEGA_EDGE_SOURCE: 'model' }), 'model');
  assert.strictEqual(lock.processLockEnabled({}), true);
  assert.strictEqual(lock.processLockEnabled({ OMEGA_PROCESS_LOCK: 'off' }), false);
  assert.strictEqual(lock.processLockEnabled({ OMEGA_PROCESS_LOCK: '0' }), false);
  assert.strictEqual(lock.relockAuthorized(DATE, { OMEGA_CARD_RELOCK_AUTH: DATE }), true);
  assert.strictEqual(lock.relockAuthorized(DATE, { OMEGA_CARD_RELOCK_AUTH: '2026-11-17' }), false);
  assert.strictEqual(lock.relockAuthorized(DATE, {}), false);

  assert.strictEqual(lock.FORMULA_VERSION, 'webetai-market-2026-12-01');
  assert.strictEqual(lock.FORMULA_HASH, '8bdcdb1b1fe98aea');
  assert.strictEqual(lock.FORMULA_PARAMS.publishRule, 'positive-ev-only');
  assert.strictEqual(lock.FORMULA_PARAMS.edgeSource, 'market');
  assert.strictEqual(lock.FORMULA_PARAMS.edgeWeight, 0);
  assert.strictEqual(lock.FORMULA_PARAMS.tiebreakEv, 0.001);
  assert.strictEqual(lock.FORMULA_PARAMS.staleEv, 0.03);
  assert.strictEqual(lock.FORMULA_PARAMS.rankingKey, 'ev');
  assert.ok(Object.isFrozen(lock.FORMULA_PARAMS));
  assert.ok(Object.isFrozen(lock.FORMULA_FREEZE));
  assert.throws(() => { lock.FORMULA_PARAMS.edgeWeight = 1; }, TypeError);
  assert.strictEqual(lock.FORMULA_PARAMS.edgeWeight, 0);
  assert.throws(() => { lock.FORMULA_FREEZE.version = 'mutated'; }, TypeError);

  const orders = fs.readFileSync(path.join(ROOT, 'docs/STANDING-ORDERS.md'), 'utf8');
  assert.ok(orders.includes('Get it all done tonight and deployed with all processes fixed for consistency.'));
  assert.ok(orders.includes(lock.FORMULA_VERSION), 'dated formula entry');
  assert.ok(orders.includes(lock.FORMULA_HASH));
  assert.ok(orders.includes('OMEGA_CARD_RELOCK_AUTH=2026-11-30'));
  assert.ok(orders.includes('Only WeBet can order a re-run.'));

  const untouched = { picks: [{ pick: 'A', odds: '-110' }] };
  lock.stampPublishedCard(untouched, { OMEGA_PROCESS_LOCK: 'off' });
  assert.strictEqual(untouched.p_source, undefined);
  assert.strictEqual(untouched.picks[0].p_source, undefined);
  lock.notePublishShape(untouched, 0, { OMEGA_PROCESS_LOCK: 'off' });
  assert.strictEqual(untouched.publishLock, undefined);

  const picks = [
    straight({ p: 0.55, odds: -110, sport: 'NBA', matchup: 'Celtics @ Heat', pick: 'Celtics ML' }),
    straight({ p: 0.56, odds: -105, sport: 'NHL', matchup: 'Bruins @ Rangers', pick: 'Bruins ML' }),
    straight({ p: 0.48, odds: 120, sport: 'NCAAM', matchup: 'Lehigh @ Army', pick: 'Lehigh ML' }),
  ];
  const good = published(picks);
  const goodReport = lock.verifyPublishedCard(good, { env: ON });
  assert.strictEqual(goodReport.ok, true, JSON.stringify(goodReport.failures));

  const drifted = clone(good);
  drifted.picks[0].evRaw = drifted.picks[0].evRaw + 0.02;
  const drift = lock.verifyPublishedCard(drifted, { env: ON });
  assert.strictEqual(drift.ok, false);
  assert.strictEqual(drift.code, 'p-source-mismatch');

  const wrongSource = clone(good);
  wrongSource.p_source = 'blend-logit-0.35';
  wrongSource.picks[0].p_source = 'blend-logit-0.35';
  assert.strictEqual(lock.verifyPublishedCard(wrongSource, { env: ON }).code, 'p-source-mismatch');

  const noParlay = clone(good);
  noParlay.parlayLegs = [];
  assert.strictEqual(lock.verifyPublishedCard(noParlay, { env: ON }).code, 'parlay-leg-count');

  const otherLegs = clone(good);
  otherLegs.parlayLegs[0].legs[0].pick = 'Someone else ML';
  assert.strictEqual(lock.verifyPublishedCard(otherLegs, { env: ON }).code, 'parlay-legs-differ');

  const lean = straight({ p: 0.4, odds: -110, sport: 'NBA', matchup: 'A @ B', pick: 'A ML' });
  assert.ok(lean.evRaw < 0);
  assert.strictEqual(lean.rating, 'lean');
  assert.strictEqual(lean.unitsNum, 0.25);
  const leanCard = published([lean], 'fewer-than-3-eligible');
  const leanOk = lock.verifyPublishedCard(leanCard, { env: ON });
  assert.strictEqual(leanOk.ok, true, JSON.stringify(leanOk.failures));
  const banned = clone(leanCard);
  banned.picks[0].rating = 'c';
  banned.picks[0].grade = 'c';
  assert.strictEqual(lock.verifyPublishedCard(banned, { env: ON }).code, 'lean-grade');
  const heavy = clone(leanCard);
  heavy.picks[0].unitsNum = 0.5;
  assert.strictEqual(lock.verifyPublishedCard(heavy, { env: ON }).code, 'lean-grade');

  const short = published(picks.slice(0, 2));
  delete short.publishLock;
  assert.strictEqual(lock.verifyPublishedCard(short, { env: ON }).code, 'short-card');
  short.publishLock = { eligible: 1, published: 2, reason: 'fewer-than-3-eligible' };
  const shortOk = lock.verifyPublishedCard(short, { env: ON });
  assert.strictEqual(shortOk.ok, true, JSON.stringify(shortOk.failures));
  const empty = { date: DATE, picks: [], parlayLegs: [] };
  assert.strictEqual(lock.verifyPublishedCard(empty, { env: ON }).code, 'empty-card');

  const logged = await captureErrors(() => lock.logVerifyFailure(drift, DATE));
  assert.ok(logged.lines.some((line) => line.includes('HARD FAIL') && line.includes('p-source-mismatch') && line.includes('card still publishes')));

  const idsOn = dailyChecks(ON).map((row) => row[0]);
  assert.strictEqual(idsOn[idsOn.length - 1], 'process-lock');
  assert.deepStrictEqual(idsOn.slice(0, 3), ['pulls', 'card', 'same-day']);
  const idsOff = dailyChecks({ OMEGA_PROCESS_LOCK: 'off' }).map((row) => row[0]);
  assert.ok(!idsOff.includes('process-lock'));
  const hard = await captureErrors(() => checkProcessLock({
    date: DATE,
    env: ON,
    card: {
      date: DATE,
      formula_version: lock.FORMULA_VERSION,
      formula_hash: lock.FORMULA_HASH,
      p_source: 'not-the-live-source',
      picks: [{
        pick: 'X',
        odds: '-110',
        formula_version: lock.FORMULA_VERSION,
        formula_hash: lock.FORMULA_HASH,
        p_source: 'not-the-live-source',
      }],
      parlayLegs: [],
    },
  }));
  assert.strictEqual(hard.value.status, 'fail');
  assert.strictEqual(hard.value.code, 'p-source-mismatch');
  assert.ok(hard.lines.some((line) => line.includes('HARD FAIL') && line.includes('p-source-mismatch')));
  const dailyOk = await checkProcessLock({ date: DATE, env: ON, card: good });
  assert.strictEqual(dailyOk.status, 'ok');
  assert.strictEqual(dailyOk.code, 'ok');

  const legacyCard = published(picks);
  delete legacyCard.formula_version;
  delete legacyCard.formula_hash;
  for (const pick of legacyCard.picks) {
    delete pick.formula_version;
    delete pick.formula_hash;
  }
  for (const ticket of legacyCard.parlayLegs) {
    delete ticket.formula_version;
    delete ticket.formula_hash;
    for (const leg of ticket.legs || []) {
      delete leg.formula_version;
      delete leg.formula_hash;
    }
  }
  const legacyReport = lock.verifyPublishedCard(legacyCard, { env: ON });
  assert.strictEqual(legacyReport.ok, true, JSON.stringify(legacyReport.failures));
  assert.strictEqual(legacyReport.code, 'legacy-unstamped');
  const legacy = await captureErrors(() => checkProcessLock({ date: DATE, env: ON, card: legacyCard }));
  assert.strictEqual(legacy.value.status, 'ok');
  assert.strictEqual(legacy.value.code, 'legacy-unstamped');
  assert.ok(!legacy.lines.some((line) => line.includes('HARD FAIL')));
  assert.ok(legacy.lines.some((line) => line.includes('legacy-unstamped')));
  const legacyShort = published(picks.slice(0, 2));
  delete legacyShort.formula_version;
  delete legacyShort.publishLock;
  for (const pick of legacyShort.picks) delete pick.formula_version;
  for (const ticket of legacyShort.parlayLegs) {
    delete ticket.formula_version;
    for (const leg of ticket.legs || []) delete leg.formula_version;
  }
  assert.strictEqual(lock.verifyPublishedCard(legacyShort, { env: ON }).code, 'short-card');
  assert.strictEqual(lock.verifyPublishedCard({ date: DATE, picks: [], parlayLegs: [] }, { env: ON }).code, 'empty-card');

  const key = `picks-${DATE}`;
  const snapKey = cardLock.snapshotKey(DATE);
  const alertKey = `omega-ops/process-lock-${DATE}`;
  const locked = card('-110');
  const main = memoryStore({ [key]: locked, [snapKey]: locked });
  const next = card('+150');
  assert.strictEqual(await storePicks(DATE, next, {
    force: true,
    now: AFTER,
    env: ON,
    stores: { main, v1: memoryStore() },
  }), false);
  assert.strictEqual(main.data.get(key).picks[0].odds, '-110');
  const alerts = main.data.get(alertKey);
  assert.ok(alerts && alerts.alerts.some((row) => row.code === 'card-overwrite-refused' && row.reason === 'after-11-locked'));

  const early = memoryStore();
  assert.strictEqual(await storePicks(DATE, card('+150'), {
    force: true,
    now: BEFORE,
    env: ON,
    stores: { main: early, v1: memoryStore() },
  }), true);
  assert.strictEqual(early.data.get(key).picks[0].odds, '+150');

  const gradedStore = memoryStore({ [key]: locked, [snapKey]: locked });
  const graded = card('-110', { result: 'win', profit: 0.25, finalScore: '110-100', settledAt: AFTER });
  assert.strictEqual(await storePicks(DATE, graded, {
    force: true,
    now: AFTER,
    env: ON,
    stores: { main: gradedStore, v1: memoryStore() },
  }), true);
  assert.strictEqual(gradedStore.data.get(key).picks[0].odds, '-110');
  assert.strictEqual(gradedStore.data.get(key).picks[0].result, 'win');

  const authStore = memoryStore({ [key]: locked, [snapKey]: locked });
  assert.strictEqual(await storePicks(DATE, card('+150'), {
    force: true,
    now: AFTER,
    env: { OMEGA_PROCESS_LOCK: 'on', OMEGA_CARD_RELOCK_AUTH: DATE },
    stores: { main: authStore, v1: memoryStore() },
  }), true);
  assert.strictEqual(authStore.data.get(key).picks[0].odds, '+150');
  assert.strictEqual(authStore.data.get(snapKey).picks[0].odds, '+150');

  const offStore = memoryStore({ [key]: locked });
  const offCard = card('+150', { result: 'win', profit: 1 });
  assert.strictEqual(await storePicks(DATE, offCard, {
    force: true,
    now: AFTER,
    env: { OMEGA_PROCESS_LOCK: 'off' },
    stores: { main: offStore, v1: memoryStore() },
  }), true);
  assert.strictEqual(offStore.data.get(key).picks[0].odds, '-110');
  assert.strictEqual(offStore.data.get(key).picks[0].result, 'win');

  const shadow = memoryStore({ [key]: locked, [snapKey]: locked });
  assert.strictEqual(await storePicks(DATE, card('+150'), {
    force: true,
    shadow: true,
    now: AFTER,
    env: ON,
    stores: { main: shadow, v1: memoryStore() },
  }), true);
  assert.strictEqual(shadow.data.get(`omega-shadow/picks-${DATE}`).picks[0].odds, '+150');
  assert.strictEqual(shadow.data.get(key).picks[0].odds, '-110');

  const down = {
    data: new Map(),
    async getJSON() { throw new Error('blob down'); },
    async get() { throw new Error('blob down'); },
    async setJSON(storeKey, value) { this.data.set(storeKey, clone(value)); },
    async set() {},
  };
  assert.strictEqual(await storePicks(DATE, card('+150'), {
    force: true,
    now: AFTER,
    env: ON,
    stores: { main: down, v1: memoryStore() },
  }), true);
  assert.strictEqual(down.data.get(key).picks[0].odds, '+150');

  const seeded = memoryStore({ [snapKey]: locked });
  await assert.rejects(
    () => cardLock.seedCardLock(DATE, card('+150'), {
      force: true,
      now: AFTER,
      env: ON,
      store: seeded,
      readSnapshot: (storeKey) => seeded.getJSON(storeKey),
      writeSnapshot: (storeKey, value) => seeded.setJSON(storeKey, value),
    }),
    (err) => err && err.code === 'PROCESS_LOCK',
  );
  assert.strictEqual(seeded.data.get(snapKey).picks[0].odds, '-110');
  const reseed = memoryStore({ [snapKey]: locked });
  const taken = await cardLock.seedCardLock(DATE, card('+150'), {
    force: true,
    now: AFTER,
    env: { OMEGA_PROCESS_LOCK: 'on', OMEGA_CARD_RELOCK_AUTH: DATE },
    store: reseed,
    readSnapshot: (storeKey) => reseed.getJSON(storeKey),
    writeSnapshot: (storeKey, value) => reseed.setJSON(storeKey, value),
  });
  assert.strictEqual(taken.picks[0].odds, '+150');

  const savedSame = process.env.OMEGA_SAME_DAY_ONLY;
  process.env.OMEGA_SAME_DAY_ONLY = 'off';
  const built = await buildCard({
    date: '2026-11-24',
    pregameAsOfMs: Date.parse('2026-11-24T15:00:00Z'),
    history: [],
    gradedBoardRows: [],
    candidates: [
      { sport: 'NBA', matchup: 'Celtics @ Heat', pick: 'Celtics ML', market: 'Moneyline', odds: '-110', book: 'draftkings', pModel: 0.6, pMkt: 0.53, modelProjection: 4.5, projMethod: 'nba-margin', commenceTime: '2026-11-25T00:00:00Z' },
      { sport: 'NHL', matchup: 'Bruins @ Rangers', pick: 'Bruins ML', market: 'Moneyline', odds: '-105', book: 'hardrockbet', pModel: 0.56, pMkt: 0.52, modelProjection: 0.4, projMethod: 'nhl-margin', commenceTime: '2026-11-25T00:00:00Z' },
      { sport: 'NCAAM', matchup: 'Lehigh @ Army', pick: 'Lehigh ML', market: 'Moneyline', odds: '+120', book: 'draftkings', pModel: 0.5, pMkt: 0.46, modelProjection: 3, projMethod: 'ncaam-standings', commenceTime: '2026-11-25T00:00:00Z' },
    ],
  });
  const one = await buildCard({
    date: '2026-11-24',
    pregameAsOfMs: Date.parse('2026-11-24T15:00:00Z'),
    history: [],
    gradedBoardRows: [],
    candidates: [
      { sport: 'NBA', matchup: 'Celtics @ Heat', pick: 'Celtics ML', market: 'Moneyline', odds: '-110', book: 'draftkings', pModel: 0.6, pMkt: 0.53, modelProjection: 4.5, projMethod: 'nba-margin', commenceTime: '2026-11-25T00:00:00Z' },
    ],
  });
  if (savedSame == null) delete process.env.OMEGA_SAME_DAY_ONLY;
  else process.env.OMEGA_SAME_DAY_ONLY = savedSame;

  assert.strictEqual(built.p_source, 'pinnacle-novig');
  assert.strictEqual(built.formula_version, lock.FORMULA_VERSION);
  assert.strictEqual(built.formula_hash, lock.FORMULA_HASH);
  assert.ok(built.picks.length >= 1);
  for (const pick of built.picks) {
    assert.strictEqual(pick.p_source, 'pinnacle-novig');
    assert.strictEqual(pick.formula_version, lock.FORMULA_VERSION);
    assert.strictEqual(pick.formula_hash, lock.FORMULA_HASH);
    assert.strictEqual(pick.rank_input, 'ev');
    assert.ok(!/alpha|omega/i.test(`${pick.pick} ${pick.edgePct || ''} ${pick.grade || ''}`));
  }
  const builtReport = lock.verifyPublishedCard(built, { env: ON });
  assert.strictEqual(builtReport.ok, true, JSON.stringify(builtReport.failures));
  const oneReport = lock.verifyPublishedCard(one, { env: ON });
  assert.strictEqual(oneReport.ok, true, JSON.stringify(oneReport.failures));
  assert.ok(one.publishLock);
  assert.strictEqual(one.publishLock.reason, 'fewer-than-3-eligible');
  assert.ok(one.picks.length < 3);

  const must = {
    'netlify/functions/lib/omega-vnext/store.js': /refuseLockedOverwrite/,
    'netlify/functions/lib/omega-legacy-v11.js': /omega-v2\/process_lock/,
    'netlify/functions/verify-picks-omega.js': /refuseLockedOverwrite/,
    'netlify/functions/fix-omega-card-1103.js': /refuseLockedOverwrite/,
    'netlify/functions/regrade-omega-letters.js': /refuseLockedOverwrite/,
    'netlify/functions/confirm-starters-mlb.js': /refuseLockedOverwrite/,
    'netlify/functions/track-clv-omega.js': /refuseLockedOverwrite/,
    'tools/omega-v2/regen-card-once.js': /relockAuthorized/,
    'netlify/functions/lib/omega-vnext/card_lock.js': /processLockEnabled/,
    'netlify/functions/lib/omega-v2/pipeline.js': /stampPublishedCard/,
    'netlify/functions/lib/omega-vnext/index.js': /verifyPublishedCard/,
    'netlify/functions/lib/omega-vnext/daily_check.js': /checkProcessLock/,
    'tools/omega-v2/gate.js': /OMEGA_PROCESS_LOCK = 'off'/,
  };
  for (const [file, pattern] of Object.entries(must)) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(src, pattern, file);
  }
  assert.ok(!fs.readFileSync(path.join(ROOT, 'netlify/functions/lib/omega-legacy-v11.js'), 'utf8').includes("omega-vnext/process_lock"));

  const regen = path.join(ROOT, 'tools/omega-v2/regen-card-once.js');
  const childEnv = Object.assign({}, process.env);
  delete childEnv.OMEGA_CARD_RELOCK_AUTH;
  delete childEnv.NETLIFY_AUTH_TOKEN;
  delete childEnv.PICKS_SECRET_KEY;
  childEnv.OMEGA_PROCESS_LOCK = 'on';
  const dry = spawnSync(process.execPath, [regen, '--date', DATE, '--dry-run'], { env: childEnv, encoding: 'utf8' });
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /OMEGA_CARD_RELOCK_AUTH=2026-11-16/);
  const refused = spawnSync(process.execPath, [regen, '--date', DATE], { env: childEnv, encoding: 'utf8' });
  assert.strictEqual(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /REFUSED overwrite of picks-2026-11-16/);
  assert.doesNotMatch(refused.stdout, /generate HTTP/);
  childEnv.OMEGA_PROCESS_LOCK = 'off';
  const rollback = spawnSync(process.execPath, [regen, '--date', DATE], { env: childEnv, encoding: 'utf8' });
  assert.strictEqual(rollback.status, 1);
  assert.match(rollback.stderr, /NETLIFY_AUTH_TOKEN missing/);
  assert.doesNotMatch(`${rollback.stdout}\n${rollback.stderr}`, /REFUSED overwrite/);

  console.log('process lock ok');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
