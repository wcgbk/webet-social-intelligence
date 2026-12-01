'use strict';

/**
 * Held-out log loss. Fit only on 10/31–11/14. Score once on 11/15–11/29.
 * Uses calibrate.js Platt / isotonic and blend.js logit math.
 * Reads qa-data. No network. Does not change a card.
 */

const fs = require('fs');
const path = require('path');
const { etCalendarDate } = require('../../netlify/functions/lib/omega-vnext/odds_math');
const { logit, logistic } = require('../../netlify/functions/lib/omega-v2/blend');
const {
  logLoss, fitPlatt, applyPlatt, fitIsotonic, applyIsotonic, clipP,
} = require('../../netlify/functions/lib/omega-v2/calibrate');

const ROOT = path.resolve(__dirname, '../..');
const QA = path.join(ROOT, 'qa-data');
const SPORTS = ['NBA', 'NHL', 'NCAAM', 'NFL', 'NCAAF'];
const TRAIN_END = '2026-11-14';
const TEST_START = '2026-11-15';
const TEST_END = '2026-11-29';
const BOOT = 2000;

function norm(s) {
  let t = String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/\bsaint louis\b/g, 'st louis');
  t = t.replace(/\blos angeles clippers\b/g, 'la clippers');
  t = t.replace(/\bwichita st\b/g, 'wichita state');
  t = t.replace(/\bcsu northridge\b/g, 'cal state northridge');
  t = t.replace(/\bsouthern mississippi\b/g, 'southern miss');
  t = t.replace(/\bappalachian state\b/g, 'app state');
  return t;
}

function family(market, side) {
  const token = String(market || '').toLowerCase();
  const text = String(side || '');
  if (token === 'total' || /total/.test(token) || /^\s*(over|under)\b/i.test(text)) return 'Total';
  if (token === 'spread' || /spread|puck|run line/.test(token) || /[+-]\d/.test(text)) return 'Spread';
  return 'Moneyline';
}

function indexScores(scores) {
  const map = new Map();
  for (const s of scores) {
    if (!s || s.completed !== true) continue;
    if (!Number.isFinite(Number(s.home_score)) || !Number.isFinite(Number(s.away_score))) continue;
    const key = `${norm(s.away_team)}|${norm(s.home_team)}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(s);
  }
  return map;
}

function findScore(index, row) {
  const list = index.get(`${norm(row.away_team)}|${norm(row.home_team)}`);
  if (!list) return null;
  const exact = list.filter((s) => String(s.date).slice(0, 10) === row.date);
  if (exact.length) return exact[0];
  const et = etCalendarDate(row.commence_time);
  const byEt = list.filter((s) => String(s.date).slice(0, 10) === et);
  return byEt[0] || null;
}

function grade(row, score) {
  const market = family(row.market, row.side);
  const home = Number(score.home_score);
  const away = Number(score.away_score);
  if (market === 'Total') {
    const line = Number(row.line);
    if (!Number.isFinite(line)) return null;
    const total = home + away;
    if (Math.abs(total - line) < 1e-9) return 'push';
    const over = /^\s*over\b/i.test(row.side);
    return (over ? total > line : total < line) ? 'win' : 'loss';
  }
  const side = norm(row.side);
  const homeN = norm(row.home_team);
  const awayN = norm(row.away_team);
  let team;
  let opp;
  if (side.startsWith(homeN)) {
    team = home;
    opp = away;
  } else if (side.startsWith(awayN)) {
    team = away;
    opp = home;
  } else return null;
  const line = market === 'Spread' ? Number(row.line) : 0;
  if (market === 'Spread' && !Number.isFinite(line)) return null;
  const adj = team + line;
  if (Math.abs(adj - opp) < 1e-9) return 'push';
  return adj > opp ? 'win' : 'loss';
}

function anchor(pPin, pModel, b) {
  const a = logit(pPin);
  const c = logit(pModel);
  if (a == null || c == null) return null;
  const p = logistic(a + (b * (c - a)));
  return p == null ? null : clipP(p);
}

function meanLL(rows, pOf) {
  const ps = [];
  const ys = [];
  for (const row of rows) {
    const p = pOf(row);
    if (p == null || !Number.isFinite(p)) return null;
    ps.push(p);
    ys.push(row.y);
  }
  if (!ps.length) return null;
  return logLoss(ps, ys);
}

function fitB(rows) {
  let best = { b: 0, train: Infinity };
  for (let i = -5; i <= 20; i += 1) {
    const b = i * 0.05;
    const ll = meanLL(rows, (r) => anchor(r.pPin, r.pModel, b));
    if (ll != null && ll < best.train - 1e-12) best = { b, train: ll };
  }
  return best;
}

function fitRecal(rows) {
  const ps = rows.map((r) => r.pModel);
  const ys = rows.map((r) => r.y);
  const platt = fitPlatt(ps, ys);
  const iso = fitIsotonic(ps, ys);
  const plattLL = meanLL(rows, (r) => applyPlatt(r.pModel, platt));
  const isoLL = meanLL(rows, (r) => applyIsotonic(iso, r.pModel));
  const rawLL = meanLL(rows, (r) => r.pModel);
  let method = 'raw';
  let train = rawLL;
  if (plattLL < train - 1e-12) {
    method = 'platt';
    train = plattLL;
  }
  if (isoLL < train - 1e-12) {
    method = 'isotonic';
    train = isoLL;
  }
  return { method, train, platt, iso, plattLL, isoLL, rawLL };
}

function predictRecal(fit, row) {
  if (fit.method === 'platt') return applyPlatt(row.pModel, fit.platt);
  if (fit.method === 'isotonic') return applyIsotonic(fit.iso, row.pModel);
  return clipP(row.pModel);
}

function lcg(seed) {
  let x = seed >>> 0;
  return () => {
    x = (1664525 * x + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

function bootstrap(rows, pOf, seed) {
  const rand = lcg(seed);
  const n = rows.length;
  const basePin = rows.map((r) => r.llPin);
  const baseAlt = rows.map((r) => {
    const p = clipP(pOf(r));
    const y = r.y;
    return -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  });
  const deltas = new Array(BOOT);
  for (let i = 0; i < BOOT; i += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) {
      const k = Math.floor(rand() * n);
      s += baseAlt[k] - basePin[k];
    }
    deltas[i] = s / n;
  }
  deltas.sort((a, b) => a - b);
  const point = baseAlt.reduce((s, v) => s + v, 0) / n - basePin.reduce((s, v) => s + v, 0) / n;
  return {
    delta: point,
    lo: deltas[Math.floor(0.025 * BOOT)],
    hi: deltas[Math.floor(0.975 * BOOT)],
  };
}

function loadRows() {
  const board = JSON.parse(fs.readFileSync(path.join(QA, 'board_candidates.json'), 'utf8'));
  const scores = JSON.parse(fs.readFileSync(path.join(QA, 'card_tables.json'), 'utf8')).scores;
  const index = indexScores(scores);
  const seen = new Map();
  for (const row of board) {
    if (row.date < '2026-10-31' || row.date > TEST_END) continue;
    const sport = String(row.sport || '').toUpperCase() === 'NCAAB' ? 'NCAAM' : String(row.sport || '').toUpperCase();
    if (!SPORTS.includes(sport)) continue;
    const pModel = Number(row.p_model);
    const pPin = Number(row.p_mkt);
    if (!(pModel > 0 && pModel < 1) || !(pPin > 0 && pPin < 1)) continue;
    const market = family(row.market, row.side);
    const side = norm(row.side);
    const home = norm(row.home_team);
    const over = /^\s*over\b/i.test(row.side);
    const keep = market === 'Total' ? over : side.startsWith(home);
    if (!keep) continue;
    const key = [row.date, norm(row.matchup), market, row.line == null ? '' : String(row.line)].join('|');
    if (seen.has(key)) continue;
    const score = findScore(index, row);
    if (!score) continue;
    const result = grade(row, score);
    if (result !== 'win' && result !== 'loss') continue;
    seen.set(key, {
      date: row.date,
      sport,
      market,
      y: result === 'win' ? 1 : 0,
      pModel,
      pPin,
      proj: row.proj_method || null,
    });
  }
  const rows = [...seen.values()];
  for (const row of rows) {
    const p = clipP(row.pPin);
    row.llPin = -(row.y * Math.log(p) + (1 - row.y) * Math.log(1 - p));
  }
  return rows;
}

function reportSport(sport, rows) {
  const train = rows.filter((r) => r.date <= TRAIN_END);
  const test = rows.filter((r) => r.date >= TEST_START && r.date <= TEST_END);
  const empty = { sport, trainN: train.length, testN: test.length };
  if (train.length < 30 || test.length < 20) return { ...empty, skipped: true };
  const bFit = fitB(train);
  const recal = fitRecal(train);
  const cells = {
    pin: meanLL(test, (r) => r.pPin),
    raw: meanLL(test, (r) => r.pModel),
    recal: meanLL(test, (r) => predictRecal(recal, r)),
    anchor: meanLL(test, (r) => anchor(r.pPin, r.pModel, bFit.b)),
  };
  const seed = sport.split('').reduce((s, ch) => s + ch.charCodeAt(0), 1000);
  return {
    ...empty,
    b: bFit.b,
    trainB: bFit.train,
    recalMethod: recal.method,
    trainRecal: recal.train,
    test: cells,
    ci: {
      raw: bootstrap(test, (r) => r.pModel, seed),
      recal: bootstrap(test, (r) => predictRecal(recal, r), seed + 17),
      anchor: bootstrap(test, (r) => anchor(r.pPin, r.pModel, bFit.b), seed + 29),
    },
    projNull: test.filter((r) => !r.proj).length,
  };
}

function main() {
  const rows = loadRows();
  const bySport = {};
  for (const sport of SPORTS) bySport[sport] = rows.filter((r) => r.sport === sport);
  const table = SPORTS.map((sport) => reportSport(sport, bySport[sport]));
  const pooled = reportSport('ALL', rows);
  const out = {
    split: { train: `2026-10-31..${TRAIN_END}`, test: `${TEST_START}..${TEST_END}` },
    unit: 'one home side (moneyline and spread) or Over (total) per game and number. Pushes dropped. Log loss uses calibrate.js clip [0.02, 0.98].',
    n: {
      all: rows.length,
      train: rows.filter((r) => r.date <= TRAIN_END).length,
      test: rows.filter((r) => r.date >= TEST_START).length,
      bySport: Object.fromEntries(SPORTS.map((s) => [s, {
        train: bySport[s].filter((r) => r.date <= TRAIN_END).length,
        test: bySport[s].filter((r) => r.date >= TEST_START).length,
      }])),
    },
    pooled,
    sports: table,
    beatsPin: table.concat([pooled]).filter((row) => row.test && (
      row.ci.raw.hi < 0 || row.ci.recal.hi < 0 || row.ci.anchor.hi < 0
    )).map((row) => row.sport),
  };
  const dest = path.join(__dirname, 'oos-logloss.json');
  fs.writeFileSync(dest, JSON.stringify(out, null, 2));
  const line = (row) => {
    if (!row.test) return `${row.sport} skipped train ${row.trainN} test ${row.testN}`;
    const f = (n) => n.toFixed(4);
    const c = (ci) => `${f(ci.delta)} [${f(ci.lo)}, ${f(ci.hi)}]`;
    return [
      row.sport,
      `n ${row.trainN}/${row.testN}`,
      `pin ${f(row.test.pin)}`,
      `raw ${f(row.test.raw)} d ${c(row.ci.raw)}`,
      `recal ${row.recalMethod} ${f(row.test.recal)} d ${c(row.ci.recal)}`,
      `anchor b=${row.b} ${f(row.test.anchor)} d ${c(row.ci.anchor)}`,
    ].join(' | ');
  };
  console.log(line(pooled));
  for (const row of table) console.log(line(row));
  console.log('beats', out.beatsPin);
  console.log('wrote', dest);
}

main();
