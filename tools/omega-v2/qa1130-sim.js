'use strict';

/**
 * Offline card for 2026-11-29 and 2026-11-30 under the QA-1130 rules.
 * Reads /workspace/qa-1130/qa-data/board_candidates.json. Writes nothing.
 * Does not call the Odds API, Supabase, or the card generator.
 *
 * p = Pinnacle power no-vig (p_mkt_power, else p_mkt).
 * EV = p * decimal - 1. Edge = p - 1/decimal.
 * Drop a price longer than +400 or shorter than -300, and EV above 3%.
 * One side per game. Plus-EV ranks first, then EV, edge, and p.
 * The model gap breaks a tie only inside 0.1pp of EV.
 * EV under 0 is a Lean at 0.25u.
 * Three or more clears: top 3 and a 3-leg parlay.
 * Two clears: those two and a 2-leg parlay. No negative-EV third.
 * One clear: that one plus the next side as a Lean, and a lean 2-leg parlay.
 * None clear: the top two sides as Leans and a lean 2-leg parlay.
 */

const fs = require('fs');
const path = require('path');
const { americanToDecimal } = require('../../netlify/functions/lib/omega-vnext/odds_math');
const { quarterKellyFromDecimal } = require('../../netlify/functions/lib/omega-v2/size');
const { letterFromEv } = require('../../netlify/functions/lib/omega-v2/letter');
const {
  FORMULA_STALE_EV, FORMULA_MODEL_TIE_EV, FORMULA_DOG_CAP_AMERICAN, FAV_CAP_AMERICAN,
} = require('../../netlify/functions/lib/omega-v2/constants');

const DATA = process.env.QA1130_BOARD || '/workspace/qa-1130/qa-data/board_candidates.json';
const DATES = ['2026-11-29', '2026-11-30'];
const BOOKS = new Set(['draftkings', 'hardrockbet', 'hardrock', 'hardrockbet_oh', 'hardrockbet_fl']);

function etDate(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

function pinP(row) {
  const power = Number(row && row.p_mkt_power);
  if (power > 0 && power < 1) return power;
  const mkt = Number(row && row.p_mkt);
  if (mkt > 0 && mkt < 1) return mkt;
  return null;
}

function oddsText(odds) {
  const n = Number(odds);
  if (!Number.isFinite(n)) return String(odds);
  return n > 0 ? `+${n}` : String(n);
}

function score(row) {
  const p = pinP(row);
  const dec = americanToDecimal(row.odds);
  if (p == null || !(dec > 1)) return null;
  const ev = p * dec - 1;
  const edge = p - (1 / dec);
  const model = Number(row.p_model);
  const gap = (model > 0 && model < 1) ? (model - p) : 0;
  return { p, dec, ev, edge, gap };
}

function outOfBand(odds) {
  const n = Number(odds);
  if (!Number.isFinite(n) || n === 0) return true;
  if (n > FORMULA_DOG_CAP_AMERICAN) return true;
  return n < FAV_CAP_AMERICAN;
}

function better(a, b) {
  const aPos = a.ev > 0;
  const bPos = b.ev > 0;
  if (aPos !== bPos) return aPos ? -1 : 1;
  const ev = b.ev - a.ev;
  if (Math.abs(ev) <= FORMULA_MODEL_TIE_EV && a.gap !== b.gap) return b.gap > a.gap ? 1 : -1;
  if (ev) return ev > 0 ? 1 : -1;
  if (a.edge !== b.edge) return b.edge > a.edge ? 1 : -1;
  if (a.p !== b.p) return b.p > a.p ? 1 : -1;
  return String(a.row.side).localeCompare(String(b.row.side));
}

function stakeFor(scored) {
  const letter = letterFromEv(scored.ev);
  if (letter === 'lean' || letter === 'c' || !(scored.ev > 0)) return 0.25;
  const kelly = quarterKellyFromDecimal(scored.p, scored.dec, 0.5, { floorToQuarter: true });
  let units = kelly.units >= 0.25 ? kelly.units : 0.25;
  if (units > 0.5) units = 0.5;
  if (letter === 'b' && units > 0.5) units = 0.5;
  return units;
}

function gradeLabel(ev) {
  const letter = letterFromEv(ev);
  if (letter === 'lean') return 'Lean';
  if (letter === 'a') return 'A';
  if (letter === 'b') return 'B';
  if (letter === 'c') return 'C';
  return letter || '?';
}

function lineOf(row, scored, units) {
  return [
    row.sport,
    row.market,
    row.side,
    oddsText(row.odds),
    row.book,
    `p=${scored.p.toFixed(3)}`,
    `EV=${(scored.ev * 100).toFixed(2)}%`,
    `edge=${(scored.edge * 100).toFixed(2)}pp`,
    gradeLabel(scored.ev),
    `${units}u`,
    row.matchup,
  ].join(' | ');
}

function whyNot(row) {
  if (!BOOKS.has(String(row.book || '').toLowerCase())) return 'not DK/HR';
  if (etDate(row.commence_time) !== row.date) return 'not same ET day';
  if (outOfBand(row.odds)) return 'price band';
  const scored = score(row);
  if (!scored) return 'no price';
  if (scored.ev > FORMULA_STALE_EV) return `stale EV ${(scored.ev * 100).toFixed(2)}%`;
  return `not on the card (EV ${(scored.ev * 100).toFixed(2)}%)`;
}

function cardPlan(ranked) {
  const cleared = ranked.filter((item) => item.ev > 0);
  if (cleared.length >= 3) {
    return { legs: ranked.slice(0, 3), cleared: cleared.length, reason: 'three-or-more' };
  }
  if (cleared.length === 2) {
    return { legs: cleared.slice(0, 2), cleared: 2, reason: 'two-clear' };
  }
  if (cleared.length === 1) {
    return { legs: ranked.slice(0, Math.min(2, ranked.length)), cleared: 1, reason: 'one-clear' };
  }
  return { legs: ranked.slice(0, Math.min(2, ranked.length)), cleared: 0, reason: ranked.length ? 'none-clear' : 'empty-slate' };
}

function simDay(rows, date) {
  const day = rows.filter((row) => row && row.date === date);
  const live = day.filter((row) => row.is_pick === true);
  const pool = [];
  for (const row of day) {
    if (!BOOKS.has(String(row.book || '').toLowerCase())) continue;
    if (etDate(row.commence_time) !== date) continue;
    if (outOfBand(row.odds)) continue;
    const scored = score(row);
    if (!scored) continue;
    if (scored.ev > FORMULA_STALE_EV) continue;
    pool.push({ row, ...scored });
  }
  const best = new Map();
  for (const item of pool) {
    const key = String(item.row.matchup || '').toLowerCase();
    const prev = best.get(key);
    if (!prev || better(item, prev) < 0) best.set(key, item);
  }
  const ranked = [...best.values()].sort(better);
  const plan = cardPlan(ranked);
  const legs = plan.legs.map((item) => ({ ...item, units: stakeFor(item) }));
  const lean = legs.some((item) => !(item.ev > 0));
  return {
    date,
    day: day.length,
    pool: pool.length,
    games: best.size,
    cleared: plan.cleared,
    reason: plan.reason,
    live,
    legs,
    lean,
  };
}

function main() {
  delete process.env.OMEGA_LEAN_GRADE;
  delete process.env.OMEGA_EDGE_SOURCE;
  delete process.env.OMEGA_STALE_EDGE;
  if (!fs.existsSync(DATA)) {
    console.error(`missing board file: ${DATA}`);
    process.exit(1);
  }
  const rows = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  if (!Array.isArray(rows)) {
    console.error('board_candidates.json is not an array');
    process.exit(1);
  }
  console.log('QA-1130 sim. Market p, stale EV above 3% out, equal sports, Lean under 0 EV.');
  console.log('Thin day: 2 straights and a 2-leg parlay when fewer than 3 sides clear.');
  console.log('Reads the saved board only. Does not write the card.');
  for (const date of DATES) {
    const day = simDay(rows, date);
    console.log('');
    console.log(`== ${date} ==`);
    console.log(`board rows ${day.day}, in-band DK/HR sides ${day.pool}, games ${day.games}, cleared ${day.cleared} (${day.reason})`);
    console.log('live card:');
    if (!day.live.length) console.log('  (no is_pick rows)');
    for (const row of day.live) {
      const scored = score(row);
      const ev = scored ? `${(scored.ev * 100).toFixed(2)}%` : 'n/a';
      console.log(`  ${row.sport} ${row.market} ${row.side} ${oddsText(row.odds)} ${row.book} storedEV=${row.ev} pinEV=${ev} -> ${whyNot(row)}`);
    }
    console.log('new card:');
    if (!day.legs.length) console.log('  (no qualified side)');
    day.legs.forEach((item, i) => {
      console.log(`  ${i + 1}. ${lineOf(item.row, item, item.units)}`);
    });
    const n = day.legs.length;
    const tag = day.lean ? `Lean ${n}-Team Parlay` : `${n}-Team Parlay`;
    console.log(`${tag}: ${day.legs.map((item) => item.row.side).join(' + ') || '(none)'}`);
  }
}

main();
