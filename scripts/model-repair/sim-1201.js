'use strict';

/**
 * Offline Tuesday-formula sim for the saved 11/29 and 11/30 boards.
 * Reads qa-data only. No network. Does not write a card, a blob, or Supabase.
 * No line polls, so a Pinnacle number within 1 point is not sigma-converted.
 * Live p is the stored Pinnacle power no-vig (recomputed when both sides exist).
 */

const fs = require('fs');
const path = require('path');

for (const key of [
  'OMEGA_POSITIVE_EV_ONLY',
  'OMEGA_WEBETAI_FORMULA',
  'OMEGA_EDGE_SOURCE',
  'OMEGA_STALE_EDGE',
  'OMEGA_EQUAL_SPORT',
  'OMEGA_LEAN_GRADE',
  'OMEGA_TWO_IF_THIN',
  'OMEGA_PROCESS_LOCK',
  'OMEGA_V2_SPORT_CAP',
  'OMEGA_V2_STRAIGHT_CAP_05U',
]) delete process.env[key];

const { noVigTwoWay, americanToDecimal, etCalendarDate } = require('../../netlify/functions/lib/omega-vnext/odds_math');
const { annotateCandidate, selectForcedTop3 } = require('../../netlify/functions/lib/omega-v2/select');
const { sizeForcedStraights } = require('../../netlify/functions/lib/omega-v2/size');
const { toPick, toParlay } = require('../../netlify/functions/lib/omega-v2/guards');
const { buildForcedParlay } = require('../../netlify/functions/lib/omega-v2/parlay');
const { FORMULA_VERSION, FORMULA_HASH } = require('../../netlify/functions/lib/omega-v2/process_lock');

const QA = path.join(__dirname, '../../qa-data');
const DK = new Set(['draftkings', 'hardrockbet', 'hardrock', 'hardrockbet_oh']);

function load(name) {
  return JSON.parse(fs.readFileSync(path.join(QA, name), 'utf8'));
}

function norm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9+ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function american(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return v;
  const n = Number(String(v == null ? '' : v).trim().replace(/[−–]/g, '-').replace(/^\+/, ''));
  return Number.isFinite(n) && n !== 0 ? n : null;
}

function marketFamily(market, side) {
  const token = String(market || '').toLowerCase();
  const text = String(side || '');
  if (token === 'total' || token === 'totals' || /total/.test(token) || /^\s*(over|under)\b/i.test(text)) return 'Total';
  if (token === 'spread' || token === 'spreads' || /spread|puck|run line/.test(token)) return 'Spread';
  return 'Moneyline';
}

function wholeUpSigned(n) {
  const x = Number(n) || 0;
  const mag = Math.ceil(Math.abs(x) - 1e-9);
  const v = mag === 0 ? 0 : mag;
  return x < 0 ? -v : v;
}

function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}

function bestDkHr(rows) {
  const map = new Map();
  for (const row of rows) {
    const book = String(row.book || '').toLowerCase();
    if (!DK.has(book)) continue;
    const odds = american(row.odds);
    if (odds == null) continue;
    const dec = americanToDecimal(odds);
    if (!(dec > 1)) continue;
    const key = [
      row.date,
      norm(row.matchup),
      marketFamily(row.market, row.side),
      norm(row.side),
      row.line == null ? '' : String(row.line),
    ].join('|');
    const prev = map.get(key);
    if (!prev || dec > prev.dec) map.set(key, { row, odds, dec, book });
  }
  return [...map.values()];
}

function pinnaclePower(row) {
  const sp = row.sharp_prices || {};
  const book = String(sp.sharpBook || '').toLowerCase();
  const devig = String(sp.sharpDevig || '').toLowerCase();
  const mine = american(sp.sharpOdds);
  const opp = american(sp.sharpOddsOther);
  if (book === 'pinnacle' && devig === 'power' && mine != null && opp != null) {
    const nv = noVigTwoWay(mine, opp);
    if (nv) return { p: nv.p1, source: 'pinnacle-power' };
  }
  return { p: null, source: book && devig ? `${book}-${devig}` : 'none' };
}

function indexScores(scores) {
  const byTeams = new Map();
  for (const s of scores || []) {
    if (!s || s.completed !== true) continue;
    if (!Number.isFinite(Number(s.home_score)) || !Number.isFinite(Number(s.away_score))) continue;
    const key = `${norm(s.away_team)}|${norm(s.home_team)}`;
    if (!byTeams.has(key)) byTeams.set(key, []);
    byTeams.get(key).push(s);
  }
  return byTeams;
}

function findScore(index, row) {
  const key = `${norm(row.away_team)}|${norm(row.home_team)}`;
  const list = index.get(key);
  if (!list || !list.length) return null;
  const want = row.date;
  const exact = list.filter((s) => String(s.date).slice(0, 10) === want);
  if (exact.length) return exact[0];
  const et = etCalendarDate(row.commence_time);
  const byEt = list.filter((s) => String(s.date).slice(0, 10) === et);
  return byEt.length ? byEt[0] : null;
}

function gradeSide(row, score) {
  if (!score) return null;
  const market = marketFamily(row.market, row.side);
  const home = Number(score.home_score);
  const away = Number(score.away_score);
  if (market === 'Total') {
    const line = Number(row.line);
    if (!Number.isFinite(line)) return null;
    const total = home + away;
    const over = /^\s*over\b/i.test(row.side);
    const under = /^\s*under\b/i.test(row.side);
    if (!over && !under) return null;
    if (Math.abs(total - line) < 1e-9) return 'push';
    const overWins = total > line;
    return (over && overWins) || (under && !overWins) ? 'win' : 'loss';
  }
  const side = norm(row.side);
  const homeN = norm(row.home_team);
  const awayN = norm(row.away_team);
  let teamScore;
  let oppScore;
  if (side.startsWith(homeN) || side.includes(homeN)) {
    teamScore = home;
    oppScore = away;
  } else if (side.startsWith(awayN) || side.includes(awayN)) {
    teamScore = away;
    oppScore = home;
  } else return null;
  const line = market === 'Spread' ? Number(row.line) : 0;
  if (market === 'Spread' && !Number.isFinite(line)) return null;
  const adj = teamScore + (market === 'Spread' ? line : 0);
  if (Math.abs(adj - oppScore) < 1e-9) return 'push';
  return adj > oppScore ? 'win' : 'loss';
}

function profitUnits(result, odds) {
  if (result === 'push') return 0;
  if (result === 'win') return odds > 0 ? odds / 100 : 100 / Math.abs(odds);
  if (result === 'loss') return -1;
  return null;
}

function cardFor(date, items, scoreIndex) {
  const asOf = Date.parse(`${date}T15:00:00Z`);
  const opts = { cardDate: date, pregameAsOfMs: asOf, date };
  const cands = items.map((item) => {
    const row = item.row;
    return {
      sport: row.sport,
      matchup: row.matchup,
      pick: row.side,
      side: row.side,
      market: marketFamily(row.market, row.side),
      odds: item.odds,
      line: row.line,
      book: item.book,
      commenceTime: row.commence_time,
      homeTeam: row.home_team,
      awayTeam: row.away_team,
      pModel: row.p_model,
      pMkt: item.pPin,
      modelProjection: row.model_projection,
      projMethod: row.proj_method,
      calibration: {
        pCal: row.p_cal,
        pMkt: item.pPin,
        pModel: row.p_model,
      },
    };
  });
  const annotated = cands.map((c) => annotateCandidate(c, opts));
  const selected = selectForcedTop3(annotated, opts);
  const sized = sizeForcedStraights(selected);
  const ticket = buildForcedParlay(sized, opts);
  const picks = sized.map(toPick);
  const parlay = toParlay(ticket, sized.length);
  const graded = picks.map((pick, i) => {
    const row = {
      market: pick.market || pick.betType,
      side: pick.pick,
      line: sized[i] && sized[i].line,
      home_team: sized[i] && sized[i].homeTeam,
      away_team: sized[i] && sized[i].awayTeam,
      date,
      commence_time: pick.commenceTime,
    };
    const score = findScore(scoreIndex, row);
    const result = gradeSide(row, score);
    const stake = Number(pick.unitsNum);
    const per = result ? profitUnits(result, american(pick.odds)) : null;
    const units = per == null || !Number.isFinite(stake) ? null : per * stake;
    return {
      side: pick.pick,
      sport: pick.sport,
      market: pick.market || pick.betType,
      book: pick.book,
      price: pick.odds,
      p: pick.pBet,
      ev: pick.evRaw,
      grade: pick.grade,
      units: pick.units,
      result,
      profitUnits: units == null ? null : round6(units),
    };
  });
  let record = null;
  if (date === '2026-11-29') {
    let w = 0;
    let l = 0;
    let push = 0;
    let pending = 0;
    let u = 0;
    for (const g of graded) {
      if (!g.result || g.profitUnits == null) pending += 1;
      else {
        if (g.result === 'win') w += 1;
        else if (g.result === 'loss') l += 1;
        else push += 1;
        u += g.profitUnits;
      }
    }
    record = {
      w, l, push, pending,
      units: round6(u),
      dollars: wholeUpSigned(u * 150),
    };
  }
  return {
    date,
    formula: FORMULA_VERSION,
    hash: FORMULA_HASH,
    boardSides: items.length,
    qualified: annotated.filter((r) => r.qualified).length,
    positiveEv: annotated.filter((r) => r.qualified && r.ev > 0).length,
    thinDay: selected.thinDay || null,
    picks: graded,
    parlay: parlay.length ? {
      type: parlay[0].type,
      legs: (parlay[0].legs || []).map((leg) => leg.pick),
      units: parlay[0].units,
      ev: ticket.ev,
      grade: parlay[0].grade,
    } : null,
    record,
    note: 'Pinnacle power on the same number only. A consensus fair is not a bet. No line polls, so a Pinnacle number within 1 point is not sigma-converted.',
  };
}

function main() {
  const board = load('board_candidates.json');
  const scores = load('card_tables.json').scores;
  const scoreIndex = indexScores(scores);
  const tagged = bestDkHr(board).map((item) => {
    const fair = pinnaclePower(item.row);
    return { ...item, pPin: fair.p, fairSource: fair.source };
  });
  const sides = tagged.filter((item) => item.pPin != null);
  const dropped = {};
  for (const item of tagged) {
    if (item.pPin != null) continue;
    if (item.row.date !== '2026-11-29' && item.row.date !== '2026-11-30') continue;
    dropped[item.fairSource] = (dropped[item.fairSource] || 0) + 1;
  }
  const out = {
    formula: FORMULA_VERSION,
    hash: FORMULA_HASH,
    rule: 'EV>0 only. 3+ top 3 + 3-leg. 2 + 2-leg. 1 straight, no parlay. 0 no-play. p is Pinnacle power on the same number.',
    nonPinnacleDropped: dropped,
    cards: ['2026-11-29', '2026-11-30'].map((date) => cardFor(date, sides.filter((s) => s.row.date === date), scoreIndex)),
  };
  const dest = path.join(__dirname, 'sim-1201.json');
  fs.writeFileSync(dest, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main();
