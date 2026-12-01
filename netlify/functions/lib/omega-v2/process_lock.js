'use strict';

/**
 * Process lock for the published card. Default on.
 * OMEGA_PROCESS_LOCK=off restores the previous write, stamp, and check behavior.
 * The card still publishes when a check fails. The check logs and alerts.
 *
 * Live probability is Pinnacle no-vig (pinnacle-novig) when OMEGA_EDGE_SOURCE
 * is market. The model is only the 0.1pp tiebreak. This file does not
 * change that math. It names it, freezes the parameters, and refuses a
 * locked-card overwrite after 11:00 AM ET unless OMEGA_CARD_RELOCK_AUTH
 * is that exact ET date.
 */

const crypto = require('crypto');
const {
  namedDefaultOn,
  FORMULA_EDGE_W,
  FORMULA_MODEL_TIE_EV,
  FORMULA_STALE_EV,
  FORMULA_DOG_CAP_AMERICAN,
  FORMULA_MAX_LINE_DIFF,
  FAV_CAP_AMERICAN,
  STRAIGHT_CAP_05U,
  MAX_STRAIGHTS,
  KELLY_FRACTION,
  UNIT_DOLLARS,
  edgeSourceMode,
  straightCap05uEnabled,
  twoIfThinEnabled,
  positiveEvOnlyEnabled,
  cardIsThinDay,
} = require('./constants');
const { letterFromEv, leanGradeEnabled } = require('./letter');
const { quarterKellyFromDecimal } = require('./size');
const { americanToDecimal } = require('../omega-vnext/odds_math');
const {
  isCardLocked,
  snapshotKey,
  LOCKED_PICK_FIELDS,
  LOCKED_PARLAY_FIELDS,
} = require('../omega-vnext/card_lock');
const { replayNoWrite } = require('../omega-vnext/no_write');
const { opsAlert } = require('../omega-vnext/ops_alert');

const FLAG = 'OMEGA_PROCESS_LOCK';
const RELOCK_ENV = 'OMEGA_CARD_RELOCK_AUTH';
const P_SOURCE = 'pinnacle-novig';
const FORMULA_VERSION = 'webetai-market-2026-12-01';
const P_TOL = 0.0005;
const RANK_INPUT = 'ev';

const FORMULA_PARAMS = {
  edgeSource: 'market',
  edgeWeight: FORMULA_EDGE_W,
  tiebreakEv: FORMULA_MODEL_TIE_EV,
  staleEv: FORMULA_STALE_EV,
  rankingKey: RANK_INPUT,
  leanRule: 'ev<0:Lean:0.25u',
  dogCapAmerican: FORMULA_DOG_CAP_AMERICAN,
  favCapAmerican: FAV_CAP_AMERICAN,
  lineConvertLimit: FORMULA_MAX_LINE_DIFF,
  straightCap: STRAIGHT_CAP_05U,
  leanStake: 0.25,
  maxStraights: MAX_STRAIGHTS,
  kellyFraction: KELLY_FRACTION,
  unitDollars: UNIT_DOLLARS,
  publishRule: 'positive-ev-only',
};

function hashParams(params) {
  return crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

const FORMULA_HASH = hashParams(FORMULA_PARAMS);
deepFreeze(FORMULA_PARAMS);
const FORMULA_FREEZE = deepFreeze({
  version: FORMULA_VERSION,
  hash: FORMULA_HASH,
  params: FORMULA_PARAMS,
});

function processLockEnabled(env) {
  return namedDefaultOn(FLAG, env);
}

function relockAuthorized(dateISO, env) {
  const source = env == null ? process.env : env;
  let raw = source[RELOCK_ENV];
  if ((raw == null || String(raw).trim() === '') && source !== process.env) {
    const inherited = process.env[RELOCK_ENV];
    if (inherited != null && String(inherited).trim() !== '') raw = inherited;
  }
  return String(raw == null ? '' : raw).trim() === String(dateISO || '');
}

/** Named live probability. Market mode is Pinnacle no-vig. */
function livePSource(env) {
  const mode = edgeSourceMode(env);
  if (mode === 'blend') return 'blend-logit-0.35';
  if (mode === 'model') return 'model';
  return P_SOURCE;
}

function usableCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  const picks = Array.isArray(card.picks) ? card.picks.length : 0;
  const parlays = Array.isArray(card.parlayLegs) ? card.parlayLegs.length : 0;
  return picks > 0 || parlays > 0;
}

function lockedPickView(row) {
  const out = {};
  if (!row || typeof row !== 'object') return out;
  for (const field of LOCKED_PICK_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, field) && row[field] !== undefined) {
      out[field] = row[field];
    }
  }
  return out;
}

function lockedParlayView(row) {
  const out = {};
  if (!row || typeof row !== 'object') return out;
  for (const field of LOCKED_PARLAY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, field) && row[field] !== undefined) {
      out[field] = row[field];
    }
  }
  out.legs = Array.isArray(row.legs) ? row.legs.map(lockedPickView) : [];
  return out;
}

function lockedView(card) {
  const src = card && typeof card === 'object' ? card : {};
  return {
    picks: Array.isArray(src.picks) ? src.picks.map(lockedPickView) : [],
    parlayLegs: Array.isArray(src.parlayLegs) ? src.parlayLegs.map(lockedParlayView) : [],
  };
}

function sameLocked(a, b) {
  try {
    return JSON.stringify(lockedView(a)) === JSON.stringify(lockedView(b));
  } catch (_) {
    return false;
  }
}

async function readKey(deps, key, which) {
  const options = deps || {};
  if (which === 'snapshot' && typeof options.readSnapshot === 'function') {
    return options.readSnapshot(key);
  }
  if (which === 'current' && typeof options.readCurrent === 'function') {
    return options.readCurrent();
  }
  const store = options.store;
  if (store && typeof store.getJSON === 'function') return store.getJSON(key);
  if (store && typeof store.get === 'function') return store.get(key, { type: 'json' });
  return null;
}

async function loadLockedCard(dateISO, deps) {
  const key = snapshotKey(dateISO);
  let snapshotFailed = false;
  let currentFailed = false;
  let snapshot = null;
  let current = null;
  try {
    snapshot = await readKey(deps, key, 'snapshot');
  } catch (_) {
    snapshotFailed = true;
    snapshot = null;
  }
  if (usableCard(snapshot)) return { card: snapshot, via: 'snapshot' };
  try {
    if (deps && typeof deps.readCurrent === 'function') current = await deps.readCurrent();
    else current = await readKey(deps, `picks-${dateISO}`, 'current');
  } catch (_) {
    currentFailed = true;
    current = null;
  }
  if (usableCard(current)) return { card: current, via: 'current' };
  if (snapshotFailed && currentFailed) return { card: null, via: 'unreadable' };
  return { card: null, via: 'none' };
}

/**
 * allow: write may proceed.
 * refuse: a locked card exists after 11:00 ET and this write would change it.
 * Grading that keeps the locked pick fields is allow, reason grading-or-same.
 */
async function assessProcessOverwrite(dateISO, nextCard, deps) {
  const options = deps || {};
  const env = options.env != null ? options.env : process.env;
  if (!processLockEnabled(env)) return { action: 'allow', reason: 'flag-off' };
  if (options.dryRun || options.shadow || options.simMode || options.replay) {
    return { action: 'allow', reason: 'not-live' };
  }
  if (replayNoWrite(env)) return { action: 'allow', reason: 'replay' };
  if (!isCardLocked(dateISO, options.now)) return { action: 'allow', reason: 'before-11' };
  if (relockAuthorized(dateISO, env)) return { action: 'allow', reason: 'relock-auth' };
  const loaded = await loadLockedCard(dateISO, options);
  if (loaded.via === 'unreadable') {
    console.error(`[process-lock] ${dateISO} locked card unreadable; allowing write`);
    return { action: 'allow', reason: 'unreadable' };
  }
  if (!loaded.card) return { action: 'allow', reason: 'no-locked-card' };
  if (sameLocked(loaded.card, nextCard)) return { action: 'allow', reason: 'grading-or-same' };
  return {
    action: 'refuse',
    reason: 'after-11-locked',
    via: loaded.via,
    lockedCard: loaded.card,
  };
}

async function recordProcessRefusal(dateISO, decision, deps) {
  const reason = decision && decision.reason ? decision.reason : 'after-11-locked';
  const line = `[process-lock] REFUSED overwrite of picks-${dateISO} after 11:00 ET reason=${reason}`;
  console.error(line);
  try {
    opsAlert('card-overwrite-refused', `date=${dateISO} reason=${reason}`);
  } catch (_) { /* the refuse still holds */ }
  const record = {
    code: 'card-overwrite-refused',
    date: dateISO,
    at: new Date().toISOString(),
    reason,
    via: decision && decision.via ? decision.via : null,
    line,
  };
  const key = `omega-ops/process-lock-${dateISO}`;
  const options = deps || {};
  try {
    if (typeof options.writeAlert === 'function') {
      await options.writeAlert(key, record);
      return record;
    }
    const store = options.store;
    if (store && typeof store.setJSON === 'function') {
      let prev = null;
      try {
        if (typeof store.getJSON === 'function') prev = await store.getJSON(key);
        else if (typeof store.get === 'function') prev = await store.get(key, { type: 'json' });
      } catch (_) { prev = null; }
      const alerts = Array.isArray(prev && prev.alerts) ? prev.alerts.slice(-19) : [];
      alerts.push(record);
      await store.setJSON(key, { date: dateISO, alerts });
      return record;
    }
    const { storeJson, readJson } = require('../omega-vnext/store');
    let prev = null;
    try { prev = await readJson(key); } catch (_) { prev = null; }
    const alerts = Array.isArray(prev && prev.alerts) ? prev.alerts.slice(-19) : [];
    alerts.push(record);
    await storeJson(key, { date: dateISO, alerts });
  } catch (err) {
    console.error(`[process-lock] alert write failed for ${dateISO}: ${err && err.message ? err.message : err}`);
  }
  return record;
}

async function refuseLockedOverwrite(dateISO, nextCard, deps) {
  const decision = await assessProcessOverwrite(dateISO, nextCard, deps || {});
  if (decision.action !== 'refuse') return { refused: false, decision };
  await recordProcessRefusal(dateISO, decision, deps || {});
  return { refused: true, decision };
}

function stampRow(row, source) {
  if (!row || typeof row !== 'object') return;
  row.p_source = source;
  row.formula_version = FORMULA_VERSION;
  row.formula_hash = FORMULA_HASH;
  row.rank_input = RANK_INPUT;
}

/** Adds p_source, formula_version, and formula_hash. Flag off leaves the card untouched. */
function stampPublishedCard(card, env) {
  if (!processLockEnabled(env) || !card || typeof card !== 'object') return card;
  const source = livePSource(env);
  card.p_source = source;
  card.formula_version = FORMULA_VERSION;
  card.formula_hash = FORMULA_HASH;
  for (const pick of card.picks || []) stampRow(pick, source);
  for (const ticket of card.parlayLegs || []) {
    stampRow(ticket, source);
    for (const leg of ticket.legs || []) stampRow(leg, source);
  }
  return card;
}

/**
 * Log when the slate has fewer than 3 eligible sides, or when a full slate
 * still published fewer than 3. Does not add or drop a pick.
 */
function notePublishShape(card, eligible, env) {
  if (!processLockEnabled(env) || !card || typeof card !== 'object') return card;
  const published = Array.isArray(card.picks) ? card.picks.length : 0;
  const n = Number(eligible);
  const eligibleN = Number.isFinite(n) && n >= 0 ? n : 0;
  const thin = card.thinDay && typeof card.thinDay === 'object' ? card.thinDay : null;
  if (thin && thin.reason === 'no-positive-ev' && published === 0) {
    console.log(`[process-lock] date=${card.date || ''} no-positive-ev: published 0 of ${eligibleN} eligible sides. Card passes.`);
    card.publishLock = {
      eligible: eligibleN,
      published: 0,
      reason: 'no-positive-ev',
      cleared: Number(thin.cleared) || 0,
    };
    return card;
  }
  if (eligibleN >= 3 && published >= 3) return card;
  let reason = eligibleN >= 3 ? 'short-card' : 'fewer-than-3-eligible';
  if (thin && (twoIfThinEnabled(env) || positiveEvOnlyEnabled(env)) && eligibleN >= 3 && published < 3) reason = 'thin-day';
  console.error(`[process-lock] date=${card.date || ''} published ${published} of ${eligibleN} eligible sides: ${reason}`);
  card.publishLock = {
    eligible: eligibleN,
    published,
    reason,
    ...(thin && reason === 'thin-day' ? { cleared: thin.cleared } : {}),
  };
  return card;
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function percentToProb(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) > 1 ? value / 100 : value;
  }
  const text = String(value).trim();
  if (!text) return null;
  const n = parseFloat(text.replace(/[−–]/g, '-').replace(/[^0-9.+-]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (/%/.test(text) || Math.abs(n) > 1) return n / 100;
  return n;
}

function storedP(pick) {
  const pBet = finite(pick && pick.pBet);
  if (pBet != null && pBet > 0 && pBet < 1) return pBet;
  const blend = finite(pick && pick.pBlend);
  if (blend != null && blend > 0 && blend < 1) return blend;
  const win = percentToProb(pick && pick.winProbability);
  if (win != null && win > 0 && win < 1) return win;
  const cover = percentToProb(pick && pick.coverProb);
  if (cover != null && cover > 0 && cover < 1) return cover;
  return null;
}

function storedEv(pick) {
  if (pick && pick.evRaw != null && pick.evRaw !== '') {
    const n = finite(pick.evRaw);
    if (n != null) return Math.abs(n) > 1 ? n / 100 : n;
  }
  return percentToProb(pick && pick.ev);
}

function unitsOf(pick) {
  if (!pick || typeof pick !== 'object') return null;
  if (pick.unitsNum != null && pick.unitsNum !== '') {
    const n = finite(pick.unitsNum);
    if (n != null) return n;
  }
  const n = parseFloat(String(pick.units == null ? '' : pick.units).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function closeEnough(got, want) {
  return got != null && want != null && Math.abs(got - want) <= P_TOL + 1e-9;
}

function norm(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function legId(row) {
  return [norm(row && row.sport), norm(row && row.matchup), norm(row && (row.pick || row.side)), norm(row && row.odds), norm(row && row.line)].join('|');
}

function sameLegs(a, b) {
  const left = (a || []).map(legId).sort();
  const right = (b || []).map(legId).sort();
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

function pushFail(failures, code, extra) {
  failures.push(Object.assign({ code }, extra || {}));
}

/** A card published under the formula lock. The stamp is the gate, not the date. */
function formulaStamped(card) {
  if (!card || typeof card !== 'object') return false;
  if (card.formula_version) return true;
  const picks = Array.isArray(card.picks) ? card.picks : [];
  if (picks.some((pick) => pick && pick.formula_version)) return true;
  const tickets = Array.isArray(card.parlayLegs) ? card.parlayLegs : [];
  return tickets.some((ticket) => ticket && (
    ticket.formula_version || (Array.isArray(ticket.legs) && ticket.legs.some((leg) => leg && leg.formula_version))
  ));
}

function checkStraight(pick, index, env, failures) {
  const source = livePSource(env);
  if (!pick || pick.p_source !== source) {
    pushFail(failures, 'p-source-mismatch', { index, p_source: pick && pick.p_source || null });
  }
  if (!pick || pick.formula_version !== FORMULA_VERSION || pick.formula_hash !== FORMULA_HASH) {
    pushFail(failures, 'formula-version-mismatch', { index });
  }
  if (!pick || pick.rank_input !== RANK_INPUT) {
    pushFail(failures, 'p-source-mismatch', { index, field: 'rank_input' });
  }
  const p = storedP(pick);
  const dec = americanToDecimal(pick && pick.odds);
  if (p == null || !(dec > 1)) {
    pushFail(failures, 'p-source-mismatch', { index, field: 'p' });
    return;
  }
  const evWant = p * dec - 1;
  const edgeWant = p - (1 / dec);
  const evGot = storedEv(pick);
  const edgeGot = percentToProb(pick.edgePct != null ? pick.edgePct : pick.priceEdgePct);
  const winGot = percentToProb(pick.winProbability);
  if (!closeEnough(evGot, evWant)) pushFail(failures, 'p-source-mismatch', { index, field: 'ev' });
  if (!closeEnough(edgeGot, edgeWant)) pushFail(failures, 'p-source-mismatch', { index, field: 'edge' });
  if (!closeEnough(winGot, p)) pushFail(failures, 'p-source-mismatch', { index, field: 'winProbability' });
  const letter = letterFromEv(evWant, env);
  const rating = norm(pick.rating);
  const units = unitsOf(pick);
  if (positiveEvOnlyEnabled(env) && !(evWant > 0)) {
    pushFail(failures, 'negative-ev', { index, ev: evWant });
    return;
  }
  const thinLean = !!(pick && pick.thinLean === true && twoIfThinEnabled(env));
  if (thinLean || (evWant < 0 && leanGradeEnabled(env))) {
    const letterOk = rating === 'lean' && norm(pick.grade) === 'lean';
    const banned = rating === 'a' || rating === 'b' || rating === 'c' || rating === 'aplus' || rating === 'aminus';
    if (!letterOk || banned || units == null || Math.abs(units - 0.25) > 1e-9) {
      pushFail(failures, 'lean-grade', { index, rating: pick.rating || null, units });
    }
    return;
  }
  if (rating !== letter) pushFail(failures, 'p-source-mismatch', { index, field: 'grade', letter, rating });
  const kelly = quarterKellyFromDecimal(p, dec, STRAIGHT_CAP_05U, { floorToQuarter: true });
  let ceiling = kelly.units;
  if (straightCap05uEnabled(env)) ceiling = Math.min(ceiling, STRAIGHT_CAP_05U);
  if (letter === 'c' || letter === 'lean') ceiling = 0.25;
  else if (letter === 'b') ceiling = Math.min(ceiling, 0.5);
  const onGrid = units != null && Math.abs(units * 4 - Math.round(units * 4)) <= 1e-6;
  if (units == null || !onGrid || units < 0.25 - 1e-9 || units > ceiling + 1e-9) {
    pushFail(failures, 'p-source-mismatch', { index, field: 'stake', units, ceiling });
  }
}

/**
 * Hard-fail report. Does not throw and does not write the card.
 * code is the first failure. p-source-mismatch means the printed win %,
 * edge, EV, grade, rank input, or stake does not come from the one p.
 * That check runs only when the card is stamped with formula_version.
 * An unstamped card that still has a valid shape returns legacy-unstamped.
 */
function verifyPublishedCard(card, opts) {
  const env = opts && opts.env != null ? opts.env : process.env;
  const failures = [];
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, code: 'card-missing', failures: [{ code: 'card-missing' }] };
  }
  const picks = Array.isArray(card.picks) ? card.picks : [];
  const ticket = Array.isArray(card.parlayLegs) ? card.parlayLegs[0] : null;
  const legs = ticket && Array.isArray(ticket.legs) ? ticket.legs.filter(Boolean) : [];
  const stamped = formulaStamped(card);
  if (picks.length && stamped) {
    if (card.p_source !== livePSource(env)) {
      pushFail(failures, 'p-source-mismatch', { where: 'card', p_source: card.p_source || null });
    }
    if (card.formula_version !== FORMULA_VERSION || card.formula_hash !== FORMULA_HASH) {
      pushFail(failures, 'formula-version-mismatch', { where: 'card' });
    }
    picks.forEach((pick, index) => checkStraight(pick, index, env, failures));
  }
  if (picks.length === 3) {
    if (!ticket || legs.length !== 3) pushFail(failures, 'parlay-leg-count', { legs: legs.length });
    else if (!sameLegs(picks, legs)) pushFail(failures, 'parlay-legs-differ');
  } else if (picks.length > 3) {
    pushFail(failures, 'straight-count', { straights: picks.length });
  } else {
    const reason = card.publishLock && card.publishLock.reason;
    const thin = cardIsThinDay(card, env);
    const thinObj = card.thinDay && typeof card.thinDay === 'object' && !Array.isArray(card.thinDay) ? card.thinDay : null;
    const noPlay = picks.length === 0 && thinObj && thinObj.reason === 'no-positive-ev';
    const oneClear = positiveEvOnlyEnabled(env) && thin && picks.length === 1 && thinObj && thinObj.reason === 'one-clear';
    const thinReason = reason === 'thin-day' && twoIfThinEnabled(env);
    const allowed = reason === 'fewer-than-3-eligible' || thinReason || thin;
    if (noPlay) {
      if (ticket && legs.length) pushFail(failures, 'parlay-leg-count', { legs: legs.length });
    } else if (picks.length === 0) {
      pushFail(failures, 'empty-card', { straights: 0 });
    } else if (oneClear) {
      if (ticket && legs.length) pushFail(failures, 'parlay-leg-count', { legs: legs.length });
    } else if (thin && picks.length === 2) {
      if (!ticket || legs.length !== 2) pushFail(failures, 'parlay-leg-count', { legs: legs.length });
      else if (!sameLegs(picks, legs)) pushFail(failures, 'parlay-legs-differ');
    } else if (!allowed) {
      pushFail(failures, 'short-card', { straights: picks.length });
    } else if (ticket && legs.length && !sameLegs(picks, legs)) {
      pushFail(failures, 'parlay-legs-differ');
    }
  }
  if (ticket && leanGradeEnabled(env) && picks.some((pick) => pick && (pick.lean === true || norm(pick.rating) === 'lean'))) {
    if (ticket.lean !== true && norm(ticket.rating) !== 'lean') {
      pushFail(failures, 'lean-grade', { where: 'parlay' });
    }
  }
  if (!failures.length) {
    if (!stamped && picks.length) return { ok: true, code: 'legacy-unstamped', failures };
    return { ok: true, code: 'ok', failures };
  }
  return { ok: false, code: failures[0].code, failures };
}

function logVerifyFailure(report, dateISO) {
  if (!report || report.ok) return;
  const codes = (report.failures || []).slice(0, 6).map((row) => row.code).join(',');
  const detail = `date=${dateISO || ''} code=${report.code} ${codes}`;
  console.error(`[process-lock] HARD FAIL ${report.code} ${detail} (card still publishes)`);
  try { opsAlert(report.code || 'p-source-mismatch', detail); } catch (_) { /* still published */ }
}

module.exports = {
  FLAG,
  RELOCK_ENV,
  P_SOURCE,
  FORMULA_VERSION,
  FORMULA_HASH,
  FORMULA_PARAMS,
  FORMULA_FREEZE,
  P_TOL,
  RANK_INPUT,
  processLockEnabled,
  relockAuthorized,
  livePSource,
  sameLocked,
  assessProcessOverwrite,
  recordProcessRefusal,
  refuseLockedOverwrite,
  stampPublishedCard,
  notePublishShape,
  verifyPublishedCard,
  logVerifyFailure,
};
