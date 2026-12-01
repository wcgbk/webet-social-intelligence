'use strict';

/**
 * Offline selection diagnosis for 11/30 and 10/31–11/29.
 * Reads qa-data only. No network. Does not write a card.
 *
 * Live probability under current defaults is Pinnacle power no-vig.
 * EV = p × decimal(DK/HR) − 1. This script recomputes that p from the
 * stored two-sided sharp quote and walks the live filter order.
 */

const fs = require('fs');
const path = require('path');
const { noVigTwoWay, americanToImplied, americanToDecimal, evAtOdds, etCalendarDate } = require('../../netlify/functions/lib/omega-vnext/odds_math');
const { blendProb } = require('../../netlify/functions/lib/omega-v2/blend');
const { convertSigmaProb, conversionAllowed } = require('../../netlify/functions/lib/omega-v2/key_convert');
const { annotateCandidate, selectForcedTop3 } = require('../../netlify/functions/lib/omega-v2/select');
const { sizeForcedStraights } = require('../../netlify/functions/lib/omega-v2/size');
const { buildForcedParlay } = require('../../netlify/functions/lib/omega-v2/parlay');

const ROOT = path.resolve(__dirname, '../..');
const QA = path.join(ROOT, 'qa-data');
const DK = new Set(['draftkings', 'hardrockbet', 'hardrock', 'hardrockbet_oh']);
const TRAIN_END = '2026-11-14';
const TEST_START = '2026-11-15';
const TEST_END = '2026-11-29';

function load(name) {
  return JSON.parse(fs.readFileSync(path.join(QA, name), 'utf8'));
}

function norm(s) {
  let t = String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9+ ]/g, ' ')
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

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function american(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return v;
  const n = Number(String(v == null ? '' : v).trim().replace(/[−–]/g, '-').replace(/^\+/, ''));
  return Number.isFinite(n) && n !== 0 ? n : null;
}

function etDay(iso) {
  return etCalendarDate(iso);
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

function powerPair(a, b) {
  const nv = noVigTwoWay(a, b);
  if (!nv) return null;
  const i1 = americanToImplied(a);
  const i2 = americanToImplied(b);
  const mult = i1 / (i1 + i2);
  return {
    pPower: nv.p1,
    pOther: nv.p2,
    k: nv.k,
    vig: nv.vig,
    impliedMine: i1,
    impliedOpp: i2,
    pMult: mult,
    sum: i1 + i2,
  };
}

function classifyQuote(row) {
  const sp = row.sharp_prices || {};
  const book = String(sp.sharpBook || '').toLowerCase();
  const devig = String(sp.sharpDevig || '').toLowerCase();
  const mine = american(sp.sharpOdds);
  const opp = american(sp.sharpOddsOther);
  const stored = Number(row.p_mkt);
  const storedPower = Number(row.p_mkt_power);
  const out = {
    book,
    devig,
    sharpOdds: mine,
    sharpOddsOther: opp,
    stored: Number.isFinite(stored) ? stored : null,
    storedPower: Number.isFinite(storedPower) ? storedPower : null,
    kind: 'none',
    recomputed: null,
  };
  if (mine != null && opp != null && (devig === 'power' || devig === 'multiplicative')) {
    const pair = powerPair(mine, opp);
    if (pair) {
      out.recomputed = pair;
      if (book === 'pinnacle' && devig === 'power') out.kind = 'pinnacle-power-both';
      else if (devig === 'power') out.kind = 'other-book-power-both';
      else out.kind = book === 'pinnacle' ? 'pinnacle-multiplicative' : 'consensus-multiplicative';
      return out;
    }
  }
  if (mine != null && opp == null) out.kind = 'one-sided';
  else if (out.stored != null) out.kind = 'stored-only';
  return out;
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
    if (!prev || dec > prev.dec) {
      map.set(key, { row, odds, dec, book });
    }
  }
  return [...map.values()];
}

function indexScores(scores) {
  const byTeams = new Map();
  for (const s of scores) {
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
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact[0];
  const et = etDay(row.commence_time);
  const byEt = list.filter((s) => String(s.date).slice(0, 10) === et);
  if (byEt.length) return byEt[0];
  return null;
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

function recordOf(items) {
  let w = 0;
  let l = 0;
  let p = 0;
  let u = 0;
  let pending = 0;
  for (const it of items) {
    if (!it.result) {
      pending += 1;
      continue;
    }
    if (it.result === 'win') w += 1;
    else if (it.result === 'loss') l += 1;
    else p += 1;
    u += it.units;
  }
  return {
    n: items.length,
    decided: w + l + p,
    pending,
    w,
    l,
    p,
    units: round6(u),
    dollars: wholeUpSigned(u * 150),
  };
}

function bucketEv(ev) {
  if (ev == null) return 'na';
  if (ev <= -0.05) return '<=-5%';
  if (ev <= -0.03) return '-5–-3%';
  if (ev <= -0.01) return '-3–-1%';
  if (ev <= 0) return '-1–0%';
  if (ev <= 0.01) return '0–1%';
  if (ev <= 0.03) return '1–3%';
  if (ev <= 0.05) return '3–5%';
  if (ev <= 0.10) return '5–10%';
  return '>10%';
}

function buildSnapshots(pin) {
  const events = new Map();
  for (const r of pin) {
    const id = r[0];
    if (!events.has(id)) events.set(id, []);
    events.get(id).push(r);
  }
  const byTeamDay = new Map();
  for (const [id, rows] of events) {
    const teams = new Set();
    const days = new Set();
    for (const r of rows) {
      const name = norm(r[3]);
      if (name && name !== 'over' && name !== 'under') teams.add(name);
      const day = etDay(r[7]);
      if (day) days.add(day);
    }
    for (const day of days) {
      for (const team of teams) {
        const key = `${day}|${team}`;
        if (!byTeamDay.has(key)) byTeamDay.set(key, new Set());
        byTeamDay.get(key).add(id);
      }
    }
  }
  return { events, byTeamDay };
}

function eventFor(index, row) {
  const day = row.date;
  const home = index.byTeamDay.get(`${day}|${norm(row.home_team)}`);
  const away = index.byTeamDay.get(`${day}|${norm(row.away_team)}`);
  if (!home || !away) return null;
  const ids = [];
  for (const id of home) if (away.has(id)) ids.push(id);
  if (!ids.length) return null;
  return ids[0];
}

function pinnacleLines(index, eventId, row) {
  const rows = index.events.get(eventId) || [];
  const market = marketFamily(row.market, row.side);
  const want = market === 'Total' ? 'totals' : (market === 'Spread' ? 'spreads' : 'h2h');
  const sideName = market === 'Total'
    ? (/^\s*over\b/i.test(row.side) ? 'over' : 'under')
    : null;
  const morning = [];
  for (const r of rows) {
    if (r[2] !== want) continue;
    if (String(r[6]) !== 'snapshot') continue;
    if (etDay(r[7]) !== row.date) continue;
    if (market !== 'Total') {
      const nm = norm(r[3]);
      if (nm !== norm(row.side).replace(/ [+-]?\d+(\.\d+)?$/, '').trim()
        && !norm(row.side).startsWith(nm)) continue;
    } else if (sideName && norm(r[3]) !== sideName) continue;
    morning.push(r);
  }
  const byPoint = new Map();
  for (const r of morning) {
    const point = r[4] === '' || r[4] == null ? null : Number(r[4]);
    const key = point == null ? 'ml' : String(point);
    const prev = byPoint.get(key);
    const ts = String(r[7]);
    if (!prev || ts > prev.ts) byPoint.set(key, { point, odds: Number(r[5]), ts, source: r[8] });
  }
  return [...byPoint.values()];
}

function lineGap(lines, betLine, market) {
  if (!lines.length) return { status: 'no-snapshot', dist: null };
  if (market === 'Moneyline') {
    return { status: 'ml', dist: 0, quote: lines[0] };
  }
  const line = Number(betLine);
  if (!Number.isFinite(line)) return { status: 'no-bet-line', dist: null };
  let best = null;
  for (const q of lines) {
    if (q.point == null || !Number.isFinite(q.point)) continue;
    const dist = Math.abs(q.point - line);
    if (!best || dist < best.dist) best = { dist, quote: q };
  }
  if (!best) return { status: 'no-number', dist: null };
  if (best.dist < 1e-9) return { status: 'same-line', dist: 0, quote: best.quote };
  return { status: best.dist <= 1 + 1e-9 ? 'within-1' : 'over-1', dist: best.dist, quote: best.quote };
}

/** 10:15 ET generate is 15:15 UTC. Use the Pinnacle snapshot nearest that clock. */
const PULL_TARGET_MS = 15 * 60 + 15;

function minutesOfDay(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function teamOfSide(row) {
  const side = norm(row.side);
  const home = norm(row.home_team);
  const away = norm(row.away_team);
  if (side.startsWith(home)) return home;
  if (side.startsWith(away)) return away;
  return null;
}

/**
 * Both sides of this number at the morning Pinnacle snapshot.
 * Exact point only. A different number is reported and not used as p.
 */
function snapshotPower(index, row) {
  const eventId = eventFor(index, row);
  if (!eventId) return { status: 'no-event' };
  const market = marketFamily(row.market, row.side);
  const want = market === 'Total' ? 'totals' : (market === 'Spread' ? 'spreads' : 'h2h');
  const rows = (index.events.get(eventId) || []).filter((r) => r[2] === want && r[6] === 'snapshot' && etDay(r[7]) === row.date);
  if (!rows.length) return { status: 'no-snapshot' };
  const byTs = new Map();
  for (const r of rows) {
    if (!byTs.has(r[7])) byTs.set(r[7], []);
    byTs.get(r[7]).push(r);
  }
  let bestTs = null;
  let bestD = Infinity;
  for (const ts of byTs.keys()) {
    const mins = minutesOfDay(ts);
    if (mins == null) continue;
    const d = Math.abs(mins - PULL_TARGET_MS);
    if (d < bestD) {
      bestD = d;
      bestTs = ts;
    }
  }
  const pull = byTs.get(bestTs) || [];
  const line = market === 'Moneyline' ? null : Number(row.line);
  if (market !== 'Moneyline' && !Number.isFinite(line)) return { status: 'no-bet-line', ts: bestTs };
  const mineName = market === 'Total'
    ? (/^\s*over\b/i.test(row.side) ? 'over' : (/^\s*under\b/i.test(row.side) ? 'under' : null))
    : teamOfSide(row);
  if (!mineName) return { status: 'no-side', ts: bestTs };
  const samePoint = (r) => {
    if (market === 'Moneyline') return true;
    const p = Number(r[4]);
    return Number.isFinite(p) && Math.abs(p - line) < 1e-6;
  };
  const mine = pull.find((r) => norm(r[3]) === mineName && samePoint(r));
  let opp = null;
  if (market === 'Total') {
    const wantName = mineName === 'over' ? 'under' : 'over';
    opp = pull.find((r) => norm(r[3]) === wantName && samePoint(r));
  } else if (market === 'Moneyline') {
    const other = mineName === norm(row.home_team) ? norm(row.away_team) : norm(row.home_team);
    opp = pull.find((r) => norm(r[3]) === other);
  } else {
    opp = pull.find((r) => norm(r[3]) !== mineName && samePoint(r) === false
      ? Math.abs(Number(r[4]) + line) < 1e-6
      : (norm(r[3]) !== mineName && Math.abs(Number(r[4]) + line) < 1e-6));
    opp = pull.find((r) => norm(r[3]) !== mineName && Math.abs(Number(r[4]) + line) < 1e-6);
  }
  if (mine && opp) {
    const pair = powerPair(Number(mine[5]), Number(opp[5]));
    if (!pair) return { status: 'bad-price', ts: bestTs };
    return {
      status: 'exact',
      p: pair.pPower,
      pair,
      odds: Number(mine[5]),
      oppOdds: Number(opp[5]),
      ts: bestTs,
      minutesOff: bestD,
    };
  }
  const points = [];
  for (const r of pull) {
    if (norm(r[3]) !== mineName) continue;
    const p = market === 'Moneyline' ? null : Number(r[4]);
    if (market !== 'Moneyline' && Number.isFinite(p)) points.push(p);
  }
  if (market === 'Moneyline' || !points.length) return { status: 'no-pair', ts: bestTs };
  let nearest = null;
  for (const p of points) {
    const dist = Math.abs(p - line);
    if (nearest == null || dist < nearest) nearest = dist;
  }
  return {
    status: nearest <= 1 + 1e-9 ? 'within-1' : 'over-1',
    dist: nearest,
    ts: bestTs,
  };
}

/** 10:00 ET odds pull is 15:00 UTC. Generate reads that pull, not 15:15. */
const PULL_10AM_MIN = 15 * 60;

function sideNameOf(row, market) {
  if (market === 'Total') {
    if (/^\s*over\b/i.test(row.side)) return 'over';
    if (/^\s*under\b/i.test(row.side)) return 'under';
    return null;
  }
  return teamOfSide(row);
}

function pullsFor(index, row) {
  const eventId = eventFor(index, row);
  if (!eventId) return { status: 'no-event', byTs: null, market: marketFamily(row.market, row.side) };
  const market = marketFamily(row.market, row.side);
  const want = market === 'Total' ? 'totals' : (market === 'Spread' ? 'spreads' : 'h2h');
  const rows = (index.events.get(eventId) || []).filter((r) => r[2] === want && r[6] === 'snapshot' && etDay(r[7]) === row.date);
  if (!rows.length) return { status: 'no-snapshot', byTs: null, market };
  const byTs = new Map();
  for (const r of rows) {
    if (!byTs.has(r[7])) byTs.set(r[7], []);
    byTs.get(r[7]).push(r);
  }
  return { status: 'ok', byTs, market };
}

function exactAt(pull, row, market) {
  const line = market === 'Moneyline' ? null : Number(row.line);
  if (market !== 'Moneyline' && !Number.isFinite(line)) return null;
  const mineName = sideNameOf(row, market);
  if (!mineName) return null;
  const samePoint = (r) => {
    if (market === 'Moneyline') return true;
    const p = Number(r[4]);
    return Number.isFinite(p) && Math.abs(p - line) < 1e-6;
  };
  const mine = pull.find((r) => norm(r[3]) === mineName && samePoint(r));
  let opp = null;
  if (market === 'Total') {
    const wantName = mineName === 'over' ? 'under' : 'over';
    opp = pull.find((r) => norm(r[3]) === wantName && samePoint(r));
  } else if (market === 'Moneyline') {
    const other = mineName === norm(row.home_team) ? norm(row.away_team) : norm(row.home_team);
    opp = pull.find((r) => norm(r[3]) === other);
  } else {
    opp = pull.find((r) => norm(r[3]) !== mineName && Math.abs(Number(r[4]) + line) < 1e-6);
  }
  if (!mine || !opp) return null;
  const pair = powerPair(Number(mine[5]), Number(opp[5]));
  if (!pair) return null;
  return { p: pair.pPower, odds: Number(mine[5]), oppOdds: Number(opp[5]) };
}

function nearestOff(pull, row, market) {
  const line = Number(row.line);
  if (!Number.isFinite(line)) return null;
  const mineName = sideNameOf(row, market);
  if (!mineName) return null;
  const points = new Set();
  for (const r of pull) {
    if (norm(r[3]) !== mineName) continue;
    const p = Number(r[4]);
    if (Number.isFinite(p)) points.add(p);
  }
  let best = null;
  for (const from of points) {
    const dist = Math.abs(from - line);
    if (dist < 1e-9) continue;
    if (best == null || dist < best.dist) best = { dist, from };
  }
  if (!best) return null;
  const mine = pull.find((r) => norm(r[3]) === mineName && Math.abs(Number(r[4]) - best.from) < 1e-6);
  let opp = null;
  if (market === 'Total') {
    const wantName = mineName === 'over' ? 'under' : 'over';
    opp = pull.find((r) => norm(r[3]) === wantName && Math.abs(Number(r[4]) - best.from) < 1e-6);
  } else {
    opp = pull.find((r) => norm(r[3]) !== mineName && Math.abs(Number(r[4]) + best.from) < 1e-6);
  }
  if (!mine || !opp) return { dist: best.dist, from: best.from, p: null };
  const pair = powerPair(Number(mine[5]), Number(opp[5]));
  return {
    dist: best.dist,
    from: best.from,
    p: pair ? pair.pPower : null,
  };
}

function withPin(s, p, source) {
  const pinEv = p * s.dec - 1;
  const edge = p - s.implied;
  return {
    ...s,
    pPin: p,
    pinEv,
    edge,
    fairSource: source,
    stale: pinEv > 0.03,
    mismatch8: Math.abs(edge) > 0.08,
    edge10: edge > 0.10,
  };
}

/**
 * Exact-line p is board sharp, else a snapshot power that matches stored
 * p_mkt, else the 10:00 ET exact pair. A different number within 1 point
 * uses convertSigmaProb (NHL and MLB stay unconverted).
 */
function fairAudit(index, sides) {
  const bias = {
    snapshotExact: 0,
    nearestAgreesStored: 0,
    nearestDisagreesStored: 0,
    storedMatchedSomePull: 0,
    storedUnmatched: 0,
    plusEvNearest: 0,
    plusEvIfStored: 0,
    flipOff: 0,
    flipOn: 0,
    inBandNearest: 0,
    inBandIfStored: 0,
  };
  const corrected = [];
  const converted = [];
  const dropped = { noPair: 0, notConvertible: 0, over1: 0, convertFail: 0 };
  for (const s of sides) {
    if (!s.sameDay) continue;
    const pack = pullsFor(index, s.row);
    const market = pack.market;
    let matched = null;
    let closest10 = null;
    let closestD = Infinity;
    if (pack.byTs) {
      for (const [ts, pull] of pack.byTs) {
        const exact = exactAt(pull, s.row, market);
        if (exact && s.quote.stored != null && Math.abs(exact.p - s.quote.stored) < 1e-6 && !matched) {
          matched = { ts, p: exact.p };
        }
        const mins = minutesOfDay(ts);
        if (mins == null) continue;
        const d = Math.abs(mins - PULL_10AM_MIN);
        if (d < closestD) {
          closestD = d;
          closest10 = pull;
        }
      }
    }
    if (s.fairSource === 'snapshot-exact' && s.quote.stored != null) {
      bias.snapshotExact += 1;
      if (Math.abs(s.pPin - s.quote.stored) < 1e-4) bias.nearestAgreesStored += 1;
      else bias.nearestDisagreesStored += 1;
      if (matched) bias.storedMatchedSomePull += 1;
      else bias.storedUnmatched += 1;
      const evStored = s.quote.stored * s.dec - 1;
      if (s.pinEv > 0) bias.plusEvNearest += 1;
      if (evStored > 0) bias.plusEvIfStored += 1;
      if (s.pinEv > 0 && !(evStored > 0)) bias.flipOff += 1;
      if (!(s.pinEv > 0) && evStored > 0) bias.flipOn += 1;
      if (s.pinEv > 0 && s.pinEv <= 0.03 && !s.outOfBand) bias.inBandNearest += 1;
      if (evStored > 0 && evStored <= 0.03 && !s.outOfBand) bias.inBandIfStored += 1;
    }
    if (s.fairSource === 'board-sharp') {
      corrected.push(s);
      continue;
    }
    if (matched) {
      corrected.push(withPin(s, s.quote.stored, 'verified-stored'));
      continue;
    }
    if (closest10) {
      const exact10 = exactAt(closest10, s.row, market);
      if (exact10) {
        corrected.push(withPin(s, exact10.p, 'snapshot-10am'));
        continue;
      }
      const near = nearestOff(closest10, s.row, market);
      if (!near || near.p == null) {
        dropped.noPair += 1;
        continue;
      }
      if (near.dist > 1 + 1e-9) {
        dropped.over1 += 1;
        continue;
      }
      if (!conversionAllowed(s.row.sport, market)) {
        dropped.notConvertible += 1;
        continue;
      }
      const side = market === 'Total' ? sideNameOf(s.row, market) : 'spread';
      const conv = convertSigmaProb({
        sport: s.row.sport,
        market,
        p: near.p,
        fromPoint: near.from,
        toPoint: Number(s.row.line),
        side,
        maxDist: 1,
      });
      if (!conv || conv.p == null) {
        dropped.convertFail += 1;
        continue;
      }
      converted.push(withPin(s, conv.p, 'sigma-convert'));
      continue;
    }
    dropped.noPair += 1;
  }
  const band = (list) => list.filter((s) => s.pinEv > 0 && s.pinEv <= 0.03 && !s.outOfBand && !s.mismatch8 && !s.edge10 && !s.stale);
  return {
    bias,
    dropped,
    exact: corrected.length,
    converted: converted.length,
    exactPlus: corrected.filter((s) => s.pinEv > 0).length,
    convertedPlus: converted.filter((s) => s.pinEv > 0).length,
    funnelExact: funnel(corrected).stages,
    funnelWithSigma: funnel(corrected.concat(converted)).stages,
    inBandExact: recordOf(band(corrected)),
    inBandSigmaOnly: recordOf(band(converted)),
    inBandBoth: recordOf(band(corrected.concat(converted))),
    sigmaBySport: converted.reduce((m, s) => {
      const k = s.row.sport;
      if (!m[k]) m[k] = { n: 0, pos: 0, inBand: 0 };
      m[k].n += 1;
      if (s.pinEv > 0) m[k].pos += 1;
      if (s.pinEv > 0 && s.pinEv <= 0.03 && !s.outOfBand) m[k].inBand += 1;
      return m;
    }, {}),
  };
}

function funnel(sides) {
  const stages = [];
  let cur = sides.slice();
  const snap = (name) => {
    const pos = cur.filter((s) => s.pinEv != null && s.pinEv > 0);
    stages.push({
      stage: name,
      sides: cur.length,
      pinEvPos: pos.length,
    });
  };
  snap('0 best DK/HR price');
  cur = cur.filter((s) => s.sameDay);
  snap('1 same ET day');
  cur = cur.filter((s) => s.fairSource && s.pinEv != null);
  snap('2 same-line Pinnacle power (both sides)');
  cur = cur.filter((s) => !s.outOfBand);
  snap('3 price band -300 to +400');
  cur = cur.filter((s) => !s.mismatch8);
  snap('4 not |p−implied| > 8pp');
  cur = cur.filter((s) => !s.edge10);
  snap('5 not price edge > 10pp');
  cur = cur.filter((s) => !s.stale);
  snap('6 not stale EV > 3%');
  const pos = cur.filter((s) => s.pinEv > 0);
  stages.push({ stage: '7 qualified and EV>0 (before one-per-game)', sides: cur.length, pinEvPos: pos.length });
  const best = new Map();
  for (const s of cur) {
    const key = `${s.row.date}|${norm(s.row.matchup)}`;
    const prev = best.get(key);
    if (!prev || s.pinEv > prev.pinEv) best.set(key, s);
  }
  const games = [...best.values()];
  const gamePos = games.filter((s) => s.pinEv > 0);
  stages.push({
    stage: '8 one side per game (best pin EV)',
    sides: games.length,
    pinEvPos: gamePos.length,
  });
  stages.push({
    stage: '9 status veto (NBA injury / NHL goalie default off)',
    sides: games.length,
    pinEvPos: gamePos.length,
    removed: 0,
  });
  stages.push({
    stage: '10 market_skill (does not move p when edge weight is 0)',
    sides: games.length,
    pinEvPos: gamePos.length,
    removed: 0,
  });
  return { stages, qualified: cur, gamePos, games };
}

function hist(items, pick) {
  const order = ['<=-5%', '-5–-3%', '-3–-1%', '-1–0%', '0–1%', '1–3%', '3–5%', '5–10%', '>10%'];
  const counts = {};
  for (const k of order) counts[k] = 0;
  for (const it of items) {
    const ev = pick(it);
    if (ev == null) continue;
    counts[bucketEv(ev)] += 1;
  }
  return counts;
}

function replayCard(sides) {
  const cands = sides.map((s) => {
    const row = s.row;
    return {
      sport: row.sport,
      matchup: row.matchup,
      pick: row.side,
      side: row.side,
      market: marketFamily(row.market, row.side),
      odds: s.odds,
      line: row.line,
      book: s.book,
      commenceTime: row.commence_time,
      homeTeam: row.home_team,
      awayTeam: row.away_team,
      pModel: row.p_model,
      pMkt: s.pPin,
      p_model: row.p_model,
      modelProjection: row.model_projection,
      projMethod: row.proj_method,
      calibration: {
        pCal: row.p_cal,
        pMkt: s.pPin,
        pModel: row.p_model,
        pShrink: row.p_cal,
      },
    };
  });
  const opts = { cardDate: '2026-11-30', pregameAsOfMs: Date.parse('2026-11-30T15:15:00Z') };
  const annotated = cands.map((c) => annotateCandidate(c, opts));
  const selected = selectForcedTop3(annotated, opts);
  const sized = sizeForcedStraights(selected);
  const parlay = buildForcedParlay(sized, opts);
  return {
    thinDay: selected.thinDay || null,
    nAnnotated: annotated.length,
    qualified: annotated.filter((r) => r.qualified).length,
    reject: annotated.reduce((m, r) => {
      if (r.qualified) return m;
      const k = r.rejectReason || 'qualified-false';
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {}),
    picks: sized.map((r) => ({
      pick: r.pick,
      sport: r.sport,
      market: r.market,
      odds: r.odds,
      book: r.book,
      pBet: r.pBet,
      pMkt: r.calibration && r.calibration.pMkt,
      ev: r.ev,
      units: r.units,
      thinLean: r.thinLean === true,
      qualified: r.qualified,
      reject: r.rejectReason,
    })),
    parlay: parlay.publish ? {
      legs: parlay.legs.length,
      ev: parlay.ev,
      units: parlay.units,
    } : { publish: false, skip: parlay.skipReason },
  };
}

function main() {
  const board = load('board_candidates.json');
  const scores = load('card_tables.json').scores;
  const pin = load('pinnacle_snapshots.json');
  const scoreIndex = indexScores(scores);
  const snapIndex = buildSnapshots(pin);
  const sides = bestDkHr(board).map((item) => {
    const row = item.row;
    const quote = classifyQuote(row);
    const dec = item.dec;
    const implied = 1 / dec;
    let pPin = null;
    let fairSource = null;
    if (quote.kind === 'pinnacle-power-both') {
      pPin = quote.recomputed.pPower;
      fairSource = 'board-sharp';
    }
    let snap = null;
    if (row.date >= '2026-10-31' && row.date <= '2026-11-30') snap = snapshotPower(snapIndex, row);
    if (pPin == null && snap && snap.status === 'exact') {
      pPin = snap.p;
      fairSource = 'snapshot-exact';
    }
    const pinEv = pPin == null ? null : (pPin * dec - 1);
    const edge = pPin == null ? null : (pPin - implied);
    const commenceEt = etDay(row.commence_time);
    const sameDay = commenceEt === row.date;
    const outOfBand = item.odds > 400 || item.odds < -300;
    const mismatch8 = edge != null && Math.abs(edge) > 0.08;
    const edge10 = edge != null && edge > 0.10;
    const stale = pinEv != null && pinEv > 0.03;
    const score = findScore(scoreIndex, row);
    const result = score ? gradeSide(row, score) : null;
    const units = result ? profitUnits(result, item.odds) : null;
    const gradeMiss = !score ? 'no-score' : (result ? null : 'side-unparsed');
    return {
      row,
      odds: item.odds,
      dec,
      book: item.book,
      quote,
      pPin,
      pinEv,
      edge,
      implied,
      sameDay,
      outOfBand,
      mismatch8,
      edge10,
      stale,
      kind: fairSource || quote.kind,
      quoteKind: quote.kind,
      fairSource,
      result,
      units,
      gradeMiss,
      snap,
    };
  });

  const day = (d) => sides.filter((s) => s.row.date === d);
  const span = sides.filter((s) => s.row.date >= '2026-10-31' && s.row.date <= '2026-11-29');
  const today = day('2026-11-30');

  const examples = [];
  const want = [
    ['2026-11-30', 'chicago blackhawks +1.5'],
    ['2026-11-30', 'nashville predators +1.5'],
    ['2026-11-30', 'dallas mavericks'],
    ['2026-11-30', 'carolina hurricanes'],
    ['2026-11-30', 'denver nuggets'],
  ];
  for (const [date, needle] of want) {
    const hit = sides.find((s) => s.row.date === date && norm(s.row.side) === norm(needle) && DK.has(s.book));
    if (!hit) continue;
    const q = hit.quote;
    const pair = q.recomputed;
    const pCal = Number(hit.row.p_cal);
    const pModel = Number(hit.row.p_model);
    const blend35 = pair ? blendProb(pair.pPower, pCal, 0.35) : null;
    const blendModel = pair ? blendProb(pair.pPower, pModel, 0.35) : null;
    examples.push({
      date,
      side: hit.row.side,
      market: hit.row.market,
      line: hit.row.line,
      book: hit.book,
      odds: hit.odds,
      decimal: round6(hit.dec),
      implied: round6(hit.implied),
      sharpBook: q.book,
      sharpDevig: q.devig,
      sharpOdds: q.sharpOdds,
      sharpOddsOther: q.sharpOddsOther,
      impliedSharp: pair ? round6(pair.impliedMine) : null,
      impliedOpp: pair ? round6(pair.impliedOpp) : null,
      overround: pair ? round6(pair.vig) : null,
      k: pair ? round6(pair.k) : null,
      pPower: pair ? pair.pPower : null,
      pMult: pair ? pair.pMult : null,
      storedPMkt: q.stored,
      storedPower: q.storedPower,
      powerMinusStored: pair && q.stored != null ? pair.pPower - q.stored : null,
      pCal,
      pModel,
      evAtPower: pair ? pair.pPower * hit.dec - 1 : null,
      evAtStoredPCal: Number.isFinite(pCal) ? pCal * hit.dec - 1 : null,
      evAtBlend35Cal: blend35 == null ? null : blend35 * hit.dec - 1,
      blend35,
      blendModel,
      boardEv: hit.row.ev,
      boardEdge: hit.row.edge_pct,
    });
  }

  const quoteKinds = {};
  for (const s of span.concat(today)) {
    quoteKinds[s.kind] = (quoteKinds[s.kind] || 0) + 1;
  }

  const pinSides = span.filter((s) => s.fairSource && s.sameDay);
  const posBand = pinSides.filter((s) => s.pinEv > 0 && s.pinEv <= 0.03 && !s.outOfBand);
  const posAll = pinSides.filter((s) => s.pinEv > 0);
  const tail = pinSides.filter((s) => s.pinEv > 0.03);
  const nonPos = pinSides.filter((s) => s.pinEv != null && s.pinEv <= 0);

  const gapCounts = {};
  let oddsMatch = 0;
  let oddsMismatch = 0;
  let gapChecked = 0;
  let snapAgreesStored = 0;
  let snapDisagreesStored = 0;
  for (const s of pinSides) {
    if (!s.snap) continue;
    gapChecked += 1;
    gapCounts[s.snap.status] = (gapCounts[s.snap.status] || 0) + 1;
    if (s.fairSource === 'board-sharp' && s.snap.status === 'exact' && s.quote.sharpOdds != null) {
      if (Math.abs(s.snap.odds - s.quote.sharpOdds) < 1e-6) oddsMatch += 1;
      else oddsMismatch += 1;
    }
    if (s.snap.status === 'exact' && s.quote.stored != null) {
      const d = Math.abs(s.snap.p - s.quote.stored);
      if (d < 1e-4) snapAgreesStored += 1;
      else snapDisagreesStored += 1;
    }
  }
  const missingPin = span.filter((s) => s.sameDay && !s.fairSource);
  const missingGap = {};
  for (const s of missingPin) {
    const st = s.snap ? s.snap.status : 'not-joined';
    missingGap[st] = (missingGap[st] || 0) + 1;
  }

  const devigErr = [];
  let maxAbs = 0;
  let nCompare = 0;
  let sumAbsPower = 0;
  let sumAbsMult = 0;
  for (const s of span.concat(today)) {
    const pair = s.quote.recomputed;
    if (!pair || s.quote.stored == null) continue;
    if (s.quote.kind !== 'pinnacle-power-both') continue;
    nCompare += 1;
    const d = Math.abs(pair.pPower - s.quote.stored);
    const dm = Math.abs(pair.pMult - s.quote.stored);
    sumAbsPower += d;
    sumAbsMult += dm;
    if (d > maxAbs) maxAbs = d;
    if (d > 1e-6) devigErr.push({ side: s.row.side, date: s.row.date, d, stored: s.quote.stored, power: pair.pPower });
  }

  const pairSum = [];
  const byGame = new Map();
  for (const s of today.filter((x) => x.fairSource)) {
    const key = `${norm(s.row.matchup)}|${marketFamily(s.row.market, s.row.side)}|${s.row.line}`;
    if (!byGame.has(key)) byGame.set(key, []);
    byGame.get(key).push(s.pPin);
  }
  for (const [key, ps] of byGame) {
    if (ps.length === 2) pairSum.push({ key, sum: ps[0] + ps[1] });
  }

  const days = {};
  for (const s of span) {
    if (!days[s.row.date]) days[s.row.date] = [];
    days[s.row.date].push(s);
  }
  let daysWithClear = 0;
  const dayClears = [];
  for (const date of Object.keys(days).sort()) {
    const f = funnel(days[date]);
    const n = f.gamePos.length;
    if (n > 0) daysWithClear += 1;
    dayClears.push({ date, clears: n, qualifiedGames: f.games.length });
  }

  const replayPool = today.filter((s) => s.sameDay && s.fairSource && s.pPin != null);
  const card = replayCard(replayPool);
  const auditSpan = fairAudit(snapIndex, span);
  const auditToday = fairAudit(snapIndex, today);

  const publishedBlend = examples.map((ex) => ({
    side: ex.side,
    pBetIf035Cal: ex.blend35,
    evIf035: ex.evAtBlend35Cal,
    evPower: ex.evAtPower,
    evPCal: ex.evAtStoredPCal,
  }));

  const out = {
    note: 'pin EV uses recomputed Pinnacle power no-vig of both stored sharp prices, times the DK/HR decimal, minus 1.',
    devigCheck: {
      pinnaclePowerRowsCompared: nCompare,
      meanAbsPowerVsStored: nCompare ? sumAbsPower / nCompare : null,
      meanAbsMultVsStored: nCompare ? sumAbsMult / nCompare : null,
      maxAbsPowerVsStored: maxAbs,
      mismatchesOver1e6: devigErr.length,
      sampleMismatch: devigErr.slice(0, 5),
    },
    quoteKindsOnBestDkHr: quoteKinds,
    examples,
    publishedBlend,
    todayPairSums: pairSum.slice(0, 12),
    funnel1130: funnel(today).stages,
    funnel1031to1129: funnel(span).stages,
    evHistSameDayPinPower: hist(pinSides, (s) => s.pinEv),
    results: {
      allSameDayPinPower: recordOf(pinSides),
      evNonPositive: recordOf(nonPos),
      ev0to3: recordOf(posBand),
      evAbove3: recordOf(tail),
      evPositiveAny: recordOf(posAll),
    },
    inBand0to3: {
      n: posBand.length,
      bySport: posBand.reduce((m, s) => {
        m[s.row.sport] = (m[s.row.sport] || 0) + 1;
        return m;
      }, {}),
      byMarket: posBand.reduce((m, s) => {
        const k = marketFamily(s.row.market, s.row.side);
        m[k] = (m[k] || 0) + 1;
        return m;
      }, {}),
    },
    snapshotLineCheck: {
      pinFairChecked: gapChecked,
      status: gapCounts,
      boardSharpOddsMatch10amSnapshot: oddsMatch,
      boardSharpOddsMismatch10amSnapshot: oddsMismatch,
      snapshotAgreesStoredPmkt: snapAgreesStored,
      snapshotDisagreesStoredPmkt: snapDisagreesStored,
      noExactPinPair: missingPin.length,
      noExactStatus: missingGap,
    },
    gradeMiss: span.reduce((m, s) => {
      if (!s.fairSource) return m;
      const k = s.gradeMiss || 'graded';
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {}),
    fairSource: span.reduce((m, s) => {
      const k = s.fairSource || s.quoteKind || 'none';
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {}),
    daysWithAtLeastOneClear: daysWithClear,
    dayClears,
    replay1130CurrentDefaults: card,
    fairAuditMonth: {
      bias: auditSpan.bias,
      dropped: auditSpan.dropped,
      exact: auditSpan.exact,
      converted: auditSpan.converted,
      exactPlus: auditSpan.exactPlus,
      convertedPlus: auditSpan.convertedPlus,
      funnelExact: auditSpan.funnelExact,
      funnelWithSigma: auditSpan.funnelWithSigma,
      inBandExact: auditSpan.inBandExact,
      inBandSigmaOnly: auditSpan.inBandSigmaOnly,
      inBandBoth: auditSpan.inBandBoth,
      sigmaBySport: auditSpan.sigmaBySport,
    },
    fairAudit1130: {
      exact: auditToday.exact,
      converted: auditToday.converted,
      exactPlus: auditToday.exactPlus,
      convertedPlus: auditToday.convertedPlus,
      dropped: auditToday.dropped,
      funnelWithSigma: auditToday.funnelWithSigma,
    },
    vig: (() => {
      const gaps = pinSides.map((s) => s.implied - s.pPin).filter((x) => Number.isFinite(x));
      const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const pos = gaps.filter((g) => g > 0).length;
      return { n: gaps.length, meanImpliedMinusPin: mean, dkImpliedAbovePin: pos };
    })(),
  };
  const dest = path.join(__dirname, 'selection-1130.json');
  fs.writeFileSync(dest, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({
    wrote: dest,
    devigMaxAbs: out.devigCheck.maxAbsPowerVsStored,
    funnel30: out.funnel1130,
    funnelMonth: out.funnel1031to1129,
    results: out.results,
    daysWithClear: daysWithClear,
    replay: card,
    examples: examples.map((e) => ({
      side: e.side,
      odds: e.odds,
      sharp: [e.sharpOdds, e.sharpOddsOther],
      pPower: e.pPower,
      stored: e.storedPMkt,
      evPower: e.evAtPower,
      evPCal: e.evAtStoredPCal,
      k: e.k,
      vig: e.overround,
    })),
    snapshot: out.snapshotLineCheck,
    vig: out.vig,
    hist: out.evHistSameDayPinPower,
  }, null, 2));
}

main();
