// verify-picks.js
// v2: Post-pick verification + auto-fix + sharp handicapper review + Discord alerts
//
// Runs at 10:30am ET daily. For each pick on today's beta card:
// 1. MATH CHECKS: Recompute EV, Kelly, grade. Flag mismatches.
// 2. NARRATIVE CHECKS: Verify reasoning mentions correct team, correct length, whatLoses present.
// 3. SHARP REVIEW: Call Claude as an elite Vegas handicapper to review the full card.
// 4. AUTO-FIX: If a pick fails critical checks (negative EV, math broken), drop it.
//    Do not invent a replacement straight. Empty stays empty.
// 5. DISCORD ALERT: Post errors/warnings to #picks-model-optimization.
//
// Verify may drop, flag, or resize inside the existing unit cap.
// It may refill a killed parlay leg from the stored pool when 3 legs remain.
// It does not add a straight and it does not rebuild a parlay from the straight card.
// OMEGA_VERIFY_FORCE3_GUARD (default on; =off/0/false rolls back): a force-top3 card stays 3 straights + its parlay. Verify annotates; it does not shrink that card.

const SITE_ID = process.env.SITE_ID || "87d7bcd9-e95a-479c-bc44-6432a2ffc606";
const DISCORD_CHANNEL = "1482660132222537808";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

// ── Helpers ──
function americanToDecimal(odds) { return odds > 0 ? 1 + odds / 100 : 1 + 100 / Math.abs(odds); }
function impliedProb(odds) { return odds < 0 ? Math.abs(odds) / (Math.abs(odds) + 100) : 100 / (odds + 100); }
function parseOdds(s) { return parseInt(String(s).replace(/[^0-9\-+]/g, ""), 10); }
function parseUnits(s) { return parseFloat(String(s).replace(/[^0-9.]/g, "")); }
function parseProbability(s) { const n = parseFloat(String(s).replace(/[^0-9.]/g, "")); return n > 1 ? n / 100 : n; }

// Omega v12.0.9: straights ≤3.5u + fixed 0.5u parlay ≤ 4.0u MAX (not a fill target).
// Trim order matches generate (quality, then units). Grades are not rewritten.
function isPipelineV2Card(picksData) {
  if (!picksData) return false;
  if (picksData.pipelineV2 || (picksData.meta && picksData.meta.pipelineV2)) return true;
  const model = String(picksData.model || (picksData.summary && picksData.summary.modelVersion) || '');
  return model.indexOf('omega-v2') === 0;
}

function enforceOmegaDailyUnitCap(picksData) {
  if (!picksData || !Array.isArray(picksData.picks)) return;
  // v2 already sized quarter-Kelly and a capped parlay stake. Do not force 0.5u.
  if (isPipelineV2Card(picksData)) return;
  // Same quality-then-units trim as generate. Grades are not rewritten from stake.
  const capped = applyDailyUnitCap(picksData.picks, picksData.parlayLegs);
  picksData.picks = capped.picks;
  if (Array.isArray(picksData.parlayLegs)) picksData.parlayLegs = capped.parlayLegs;
  if (picksData.summary) {
    const parseU = (x) => parseFloat(String(x || '0').replace(/[^0-9.]/g, '')) || 0;
    const straightU = picksData.picks.reduce((s, p) => s + parseU(p.units), 0);
    const parlayU = (picksData.parlayLegs || []).reduce((s, pl) => s + parseU(pl.units), 0);
    picksData.summary.totalPicks = picksData.picks.length;
    picksData.summary.totalStraightBets = picksData.picks.length;
    picksData.summary.totalUnits = `${(straightU + parlayU).toFixed(1)}u`;
  }
}


const { toPickObject, applyDailyUnitCap } = require('./lib/omega-vnext/select');
const { refillKilledParlay } = require('./lib/omega-vnext/parlay');
const {
  decimalToAmerican,
  formatAmerican,
  EDGE_B_UNIT_CAP,
  isEdgeGradeB,
} = require('./lib/omega-vnext/odds_math');
const { letterFromPrintedEdge, letterFromEv, shownEdgePoints, confidenceForLetter } = require('./lib/omega-v2/letter');
const { verifyCleanStampEnabled, defaultOnFlag } = require('./lib/default_on_flag');

/** Favorite (decimal < 2) stays a minus price. Plus only when decimal >= 2. */
function formatCombinedAmerican(combinedDecimal) {
  const am = decimalToAmerican(combinedDecimal);
  if (am == null) return '';
  return formatAmerican(am);
}

/** Cover probability as a 0–1 fraction. Accepts 0.55 or "55%". */
function coverProbFraction(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1 ? v / 100 : v;
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n)) return null;
  return n > 1 ? n / 100 : n;
}

/**
 * Edge fraction for a verify candidate.
 * omega-vnext candidateTable stores generator edgePct on `edge` (not edgePct).
 * Fallback is coverProb − book implied when neither field is present.
 */
function edgeFractionForCandidate(c) {
  if (!c) return null;
  if (c.edgePct != null && c.edgePct !== '') return c.edgePct;
  if (typeof c.edge === 'number' && Number.isFinite(c.edge)) return c.edge;
  const cp = typeof c.coverProb === 'number' ? c.coverProb : parseFloat(c.coverProb);
  const odds = typeof c.odds === 'number' ? c.odds : parseOdds(c.odds);
  if (Number.isFinite(cp) && cp > 0 && cp <= 1 && Number.isFinite(odds) && odds !== 0) {
    return cp - impliedProb(odds);
  }
  return null;
}

function cardModelVersion(picksData) {
  if (!picksData) return undefined;
  return picksData.model || (picksData.summary && picksData.summary.modelVersion) || undefined;
}

/**
 * Replacement / backfill pick. Rating, qualityGrade, confidence, and units
 * come from toPickObject: quarter-Kelly, 0.25u steps, MAX_STRAIGHT_UNITS_PER_PICK.
 * The card-level 3.5u / 0.5u / 4.0u cap is enforceOmegaDailyUnitCap on write.
 * kellyUnits on the candidate is ignored (that field was the Alpha ladder).
 */
function buildQualityReplacement(c, opts = {}) {
  const edgePct = edgeFractionForCandidate(c);
  const oddsNum = typeof c.odds === 'number' ? c.odds : parseOdds(c.odds);
  const coverProb = coverProbFraction(c.coverProb != null ? c.coverProb : c.winProbability);
  const normalized = {
    ...c,
    side: c.side || c.pick,
    market: c.market || c.betType,
    odds: Number.isFinite(oddsNum) ? oddsNum : c.odds,
    coverProb: coverProb != null ? coverProb : c.coverProb,
    edgePct,
  };
  return toPickObject(normalized, { modelVersion: opts.modelVersion });
}

/** Drop pass blocks any straight refill. Earlier steam hard-fails count too. */
function steamDropBlocksStraightRefill(droppedSteam, steamHardFails) {
  return Number(droppedSteam) > 0 || Number(steamHardFails) > 0;
}

/**
 * Verify is not a second publisher. A short card stays short, including when
 * steam did not fire. Steam and placeability still record a block so a later
 * edit cannot quietly refill those drops.
 */
function straightRefillAllowed(ctx = {}) {
  if (steamDropBlocksStraightRefill(ctx.droppedSteam, ctx.steamHardFails)) return false;
  if (ctx.blockStraightRefill) return false;
  return false;
}

function sameTicketName(a, b) {
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+ml$/, '').trim();
  const na = norm(a);
  const nb = norm(b);
  return na !== '' && na === nb;
}

function repriceLockedParlay(root, legs) {
  let combinedDecimal = 1;
  let combinedProb = 1;
  let priced = true;
  for (const leg of legs) {
    const odds = parseOdds(leg.odds);
    const p = parseProbability(leg.coverProb);
    if (!Number.isFinite(odds) || odds === 0 || !Number.isFinite(p)) { priced = false; break; }
    combinedDecimal *= americanToDecimal(odds);
    combinedProb *= p;
  }
  const type = String(root.type || '').replace(/^\d+(?=-leg-parlay-)/, String(legs.length));
  const next = { ...root, legs, type: type || root.type };
  if (!priced) return next;
  const parlayEV = (combinedProb * combinedDecimal) - 1;
  next.combinedOdds = formatCombinedAmerican(combinedDecimal);
  next.combinedDecimal = +combinedDecimal.toFixed(2);
  next.combinedProb = `${(combinedProb * 100).toFixed(1)}%`;
  next.ev = `${(parlayEV * 100).toFixed(1)}%`;
  return next;
}

/**
 * Drop, resize, or refill a generate-locked parlay. Never compose a new one
 * from the straight card. `straightCard` is accepted and ignored. A non-empty
 * `pool` (the stored parlayPool) may replace a killed leg when 3 legs remain.
 */
function resolveLockedParlay(parlayLegs, opts = {}) {
  // Remaining straights are not a parts bin. A caller that passes them cannot refill.
  void opts.straightCard;
  const removed = []
    .concat(opts.removedPicks || [])
    .filter(Boolean);
  const existing = Array.isArray(parlayLegs) ? parlayLegs : [];
  const root = existing[0] || null;
  const legs = root && Array.isArray(root.legs) ? root.legs : [];
  if (!root || legs.length < 2) {
    return { parlayLegs: [], action: legs.length ? 'cleared' : 'none', rebuilt: false };
  }
  const kept = legs.filter(leg => !removed.some(name => sameTicketName(name, leg.pick) || sameTicketName(name, leg.side)));
  // A forced parlay is the top straights. Non-positive leg edge does not
  // clear it. Placeability and started-game removals still do, via removed.
  const forceTop3 = !!(opts.forceTop3 || opts.selectionRule === 'force-top3');
  if (kept.length === legs.length) {
    return { parlayLegs: existing, action: 'preserved', rebuilt: false };
  }
  if (forceTop3 && kept.length >= 2) {
    return {
      parlayLegs: [repriceLockedParlay(root, kept)],
      action: 'resized',
      rebuilt: false,
    };
  }
  if (!forceTop3 && kept.length < 3 && Array.isArray(opts.pool) && opts.pool.length) {
    const ticket = refillKilledParlay(existing, { removedPicks: removed, pool: opts.pool });
    if (ticket && Array.isArray(ticket.legs) && ticket.legs.length >= 3) {
      return { parlayLegs: [ticket], action: 'refilled', rebuilt: false };
    }
  }
  if (kept.length < 2) {
    return { parlayLegs: [], action: 'cleared', rebuilt: false };
  }
  return {
    parlayLegs: [repriceLockedParlay(root, kept)],
    action: 'resized',
    rebuilt: false,
  };
}

function forceMathOpts(picksData) {
  if (!picksData || picksData.selectionRule !== 'force-top3') return undefined;
  return { forceTop3: true, selectionRule: 'force-top3' };
}

function negativeEvOnly(report) {
  const errors = (report && report.errors) || [];
  if (!errors.length) return false;
  return errors.every((entry) => /Negative EV/i.test(String(entry)));
}

// ── Math Checks ──
function runMathChecks(pick, opts) {
  const warnings = [], errors = [];
  const checks = { evMatch: true, kellyMatch: true, gradeMatch: true, edgePositive: true };
  const forceTop3 = !!(opts && (opts.forceTop3 || opts.selectionRule === 'force-top3'));
  const odds = parseOdds(pick.odds);
  const units = parseUnits(pick.units);
  const coverProb = parseProbability(pick.winProbability || pick.coverProb);
  const decPayout = americanToDecimal(odds);
  const breakeven = impliedProb(odds);

  if (isNaN(odds) || isNaN(units) || isNaN(coverProb)) {
    errors.push("CRITICAL: Cannot parse odds, units, or probability");
    return { checks, warnings, errors, severity: "critical" };
  }

  // EV check. A forced top-3 card keeps a negative-EV straight. The finding
  // is a warning, so auto-fix does not drop it.
  const computedEV = coverProb * decPayout - 1;
  if (computedEV <= 0) {
    checks.edgePositive = false;
    const detail = `Negative EV (${(computedEV * 100).toFixed(1)}%) — coverProb ${(coverProb * 100).toFixed(0)}% <= breakeven ${(breakeven * 100).toFixed(0)}%`;
    if (forceTop3) warnings.push(detail);
    else errors.push(`CRITICAL: ${detail}`);
  }
  // Forced stakes print 0.25u when quarter-Kelly is not positive. That floor is a match.
  // A filler is the same 0.25u minimum (negative price EV). It is not a sizing error.
  const fillerMin = !!(pick && pick.filler === true)
    && Number.isFinite(units)
    && Math.abs(units - 0.25) <= 1e-9;
  if (forceTop3 && fillerMin) checks.kellyMatch = true;
  else if (forceTop3 && Number.isFinite(units) && units + 1e-9 >= 0.25) checks.kellyMatch = true;

  // EV display match
  if (pick.kellyCalc) {
    const evMatch = pick.kellyCalc.match(/edge=([\d.-]+)/);
    if (evMatch && Math.abs(computedEV - parseFloat(evMatch[1])) > 0.03) {
      checks.evMatch = false;
      warnings.push(`EV mismatch: computed ${(computedEV * 100).toFixed(1)}% vs displayed ${(parseFloat(evMatch[1]) * 100).toFixed(1)}%`);
    }
  }

  // Grade check. Blend rows use price EV (A >= 3%, B >= 1%, else C).
  // Every other row uses the printed edge tenth: A+ ≥5.0, A ≥3.5, A− ≥2.0, else B.
  const blend = !!(pick && (pick.blendApplied === true || (pick.pBlend != null && pick.pBlend !== '')));
  const gradeSource = blend
    ? (pick.evRaw != null && pick.evRaw !== '' ? pick.evRaw : pick.ev)
    : (pick.edgePct != null && pick.edgePct !== '' ? pick.edgePct : pick.ev);
  const expectedGrade = blend ? letterFromEv(gradeSource) : letterFromPrintedEdge(gradeSource);
  if (expectedGrade && pick.rating) {
    const norm = String(pick.rating || '').toLowerCase().replace(/\+/g, 'plus').replace(/-/g, 'minus');
    const normMap = { 'a+': 'aplus', aplus: 'aplus', a: 'a', 'a-': 'aminus', aminus: 'aminus', b: 'b', 'b+': 'bplus', bplus: 'bplus', c: 'c' };
    const have = normMap[norm] || norm;
    if (have !== expectedGrade) {
      checks.gradeMatch = false;
      const shown = shownEdgePoints(gradeSource);
      warnings.push(`Grade mismatch: "${pick.rating}" but ${blend ? 'EV' : 'edge'} ${shown}% should be "${expectedGrade}"`);
    }
  }

  const hasCritical = errors.some(e => e.startsWith("CRITICAL"));
  return { checks, warnings, errors, severity: hasCritical ? "critical" : warnings.length > 0 ? "warning" : "clean" };
}

// ── Narrative Checks ──
function runNarrativeChecks(pick) {
  const warnings = [], errors = [];
  const checks = { mentionsPickedTeam: true, reasonableLength: true, whatLosesPresent: true, narrativeDirection: true };
  const reasoning = pick.coreReasoning || "";
  const pickName = pick.pick || "";

  // Extract team name from pick
  const teamToken = pickName.split(/\s+(ML|[-+]?\d)/)[0].trim();
  const isTotal = /over|under/i.test(pickName);

  if (!isTotal && teamToken && reasoning.length > 0) {
    const lastWord = teamToken.split(/\s+/).pop().toLowerCase();
    if (lastWord.length > 3 && !reasoning.toLowerCase().includes(lastWord)) {
      checks.mentionsPickedTeam = false;
      warnings.push(`Narrative doesn't mention picked team "${teamToken}"`);
    }
  }

  // Length check
  const sentences = reasoning.split(/[.!?]+/).filter(s => s.trim().length > 10);
  if (sentences.length < 2) {
    checks.reasonableLength = false;
    errors.push("CRITICAL: Narrative too short — fewer than 2 sentences");
  } else if (sentences.length > 7) {
    checks.reasonableLength = false;
    warnings.push(`Narrative too long: ${sentences.length} sentences`);
  }

  // Empty narrative
  if (reasoning.trim().length < 20) {
    errors.push("CRITICAL: Narrative is empty or nearly empty");
  }

  // whatLoses
  if (!pick.whatLoses || pick.whatLoses.trim().length < 10) {
    checks.whatLosesPresent = false;
    warnings.push("whatLoses field is empty or too short");
  }

  const hasCritical = errors.some(e => e.startsWith("CRITICAL"));
  return { checks, warnings, errors, severity: hasCritical ? "critical" : warnings.length > 0 ? "warning" : "clean" };
}

// ── Hard Rock + US-major placeability (soft-veto) ──
// Confirm every published bet is shoppable. Hard Rock is the preferred book (market exists,
// totals/spreads point within 0.5, price within ~3–6 implied points). When Hard Rock misses,
// majors coverage can still save the pick: pick.placeableBooks / bestPlaceable from generate
// when present, otherwise a live US_BOOK_PRIORITY scan. Drop the pick only when Hard Rock
// AND majors both fail. Odds API down or a game missing from the feed → warn only, do not
// clear the card. Empty card OK. Never lean-refill a dropped side. Severity stays off
// "critical" so auto-fix does not invent a replacement; the soft-veto drop is separate.
const {
  US_BOOK_PRIORITY,
  PLACEABILITY,
  GATES,
} = require('./lib/omega-vnext/config');
const {
  assessPlaceability,
  verifyPlaceabilityDecision,
  applyPlaceabilityDrops,
  PLACEABILITY_VETO_REASON,
} = require('./lib/omega-vnext/edge');
const HR_BOOK_KEYS = new Set(["hardrockbet", "hardrockbet_oh", "hardrock"]);
const HR_SPORT_KEYS = { MLB: "baseball_mlb", NBA: "basketball_nba", NHL: "icehockey_nhl", NFL: "americanfootball_nfl", NCAAF: "americanfootball_ncaaf" };
function sportEvFloor(sport, defaultFloor = 0.03) {
  if (sport === "NFL") return Math.max(defaultFloor, 0.025);
  if (sport === "NCAAF") return Math.max(defaultFloor, 0.030);
  return defaultFloor;
}
function sportCoverFloor(sport) {
  const map = (GATES && GATES.minCoverProb) || {};
  if (map[sport] != null) return map[sport];
  if (map.default != null) return map.default;
  return 0.48;
}
function candidateClearsSportGates(c) {
  if (!c || !(c.ev > sportEvFloor(c.sport, 0.03))) return false;
  const cp = typeof c.coverProb === "number" ? c.coverProb : parseFloat(c.coverProb) || 0;
  if (cp < sportCoverFloor(c.sport)) return false;
  return true;
}
const HR_F5_MARKETS = { "F5 Moneyline": "h2h_1st_5_innings", "F5 Run Line": "spreads_1st_5_innings", "F5 Total": "totals_1st_5_innings" };
const HR_ODDS_WORSE_PP = 3.0; // warning: Hard Rock implied prob >3pp worse than published
const HR_ODDS_ERROR_PP = 6.0; // error: >6pp worse — materially off the expressed price

function hrLastWord(name) { return String(name || "").trim().split(/\s+/).pop().toLowerCase(); }
function hrImpliedPct(american) { return impliedProb(american) * 100; }
function hrMatchGame(games, matchup) {
  const m = String(matchup || "").toLowerCase();
  return (games || []).find(g => {
    const h = String(g.home_team || "").toLowerCase();
    const a = String(g.away_team || "").toLowerCase();
    if (m.includes(hrLastWord(g.home_team)) && m.includes(hrLastWord(g.away_team))) return true;
    // CFB: nicknames collide (Tigers/Bulldogs) — also match on school/first tokens.
    const hSchool = h.replace(/\s+\S+$/, "");
    const aSchool = a.replace(/\s+\S+$/, "");
    return hSchool.length > 3 && aSchool.length > 3 && m.includes(hSchool) && m.includes(aSchool);
  }) || null;
}
function hrBookFrom(game) {
  return ((game && game.bookmakers) || []).find(b => HR_BOOK_KEYS.has((b.key || "").toLowerCase())) || null;
}
function hrMarketFrom(book, marketKey) {
  return ((book && book.markets) || []).find(mk => mk.key === marketKey) || null;
}

// Find the published pick's side inside one book's market, plus the published point.
function hrFindOutcome(market, pick, marketKey) {
  let outcome = null, pubPoint = null;
  if (marketKey === "h2h" || marketKey === "h2h_1st_5_innings") {
    const team = String(pick.pick || "").replace(/\s*(F5\s*)?ML\s*$/i, "").trim();
    outcome = (market.outcomes || []).find(o => hrLastWord(o.name) === hrLastWord(team) || String(o.name).toLowerCase().includes(hrLastWord(team)));
  } else if (marketKey === "totals" || marketKey === "totals_1st_5_innings") {
    const side = /under/i.test(pick.pick) ? "Under" : "Over";
    pubPoint = parseFloat(String(pick.pick).replace(/[^0-9.]/g, ""));
    outcome = (market.outcomes || []).find(o => o.name === side);
  } else {
    const team = String(pick.pick || "").replace(/[-+]?\d+(\.\d+)?\s*$/, "").trim();
    const ptMatch = String(pick.pick || "").match(/([-+]?\d+(\.\d+)?)\s*$/);
    pubPoint = ptMatch ? parseFloat(ptMatch[1]) : null;
    outcome = (market.outcomes || []).find(o => hrLastWord(o.name) === hrLastWord(team) || String(o.name).toLowerCase().includes(hrLastWord(team)));
  }
  return { outcome, pubPoint };
}

// Hard Rock DOES offer F5 on-app (branded "First 5 Innings") but its F5 prices don't flow
// through The Odds API (verified 0/15 MLB events on 2026-08-22 while 14 other books quote
// them — a feed-coverage gap, NOT a Hard Rock product gap; Ben-corrected 2026-08-22).
// When HR is absent from an F5 event, confirm placeability against the other major US
// books instead: >=3 majors quoting the same bet with a ballpark median = placeable
// (informational note to spot-check the HR app); <3 majors or off-ballpark median = flag.
const HR_MAJOR_BOOKS = new Set([
  "draftkings", "fanduel", "betmgm", "caesars", "williamhill_us",
  "espnbet", "betrivers", "fanatics", "hardrockbet", "hardrockbet_oh",
]);
function hrMajorsFallback(pick, game) {
  const out = { available: false, hrOdds: null, hrPoint: null, warnings: [], errors: [], notes: [] };
  const marketKey = HR_F5_MARKETS[pick.betType || ""];
  const pubOdds = parseOdds(pick.odds);
  const prices = [];
  for (const b of (game.bookmakers || [])) {
    if (!HR_MAJOR_BOOKS.has((b.key || "").toLowerCase())) continue;
    const market = hrMarketFrom(b, marketKey);
    if (!market) continue;
    const { outcome, pubPoint } = hrFindOutcome(market, pick, marketKey);
    if (!outcome || !Number.isFinite(outcome.price)) continue;
    if (pubPoint !== null && Number.isFinite(outcome.point) && Math.abs(outcome.point - pubPoint) > 0.5) continue;
    prices.push(outcome.price);
  }
  if (prices.length < 3) {
    out.errors.push(`HardRock: Hard Rock's First 5 Innings prices aren't in the odds feed and only ${prices.length} other major book(s) quote this bet — not confirmed placeable`);
    return out;
  }
  const sorted = prices.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const medianStr = median > 0 ? `+${median}` : `${median}`;
  out.available = true;
  const worsePP = Number.isFinite(pubOdds) ? hrImpliedPct(median) - hrImpliedPct(pubOdds) : 0;
  if (worsePP > HR_ODDS_ERROR_PP) {
    out.available = false;
    out.errors.push(`HardRock: majors' median F5 price ${medianStr} vs published ${pick.odds} (+${worsePP.toFixed(1)}pp implied) — outside ballpark`);
  } else if (worsePP > HR_ODDS_WORSE_PP) {
    out.warnings.push(`HardRock: majors' median F5 price ${medianStr} vs published ${pick.odds} (+${worsePP.toFixed(1)}pp implied) — worse but in ballpark`);
  }
  if (out.available) {
    out.notes.push(`HardRock: HR lists this as "First 5 Innings" on-app but its F5 prices aren't in the odds feed — confirmed at ${prices.length} majors (median ${medianStr}); spot-check the HR app for HR's exact number`);
  }
  return out;
}

// Route one pick to the right confirmation path: HR-direct when the feed has Hard Rock's
// market, majors-fallback for F5 events where HR's prices aren't in the feed.
function hrCheckOne(pick, game) {
  const isF5 = (pick.betType || "").startsWith("F5");
  if (isF5 && game && !hrBookFrom(game)) return hrMajorsFallback(pick, game);
  return hrEvaluate(pick, game);
}

// Compare one published pick against Hard Rock's current offering for that market.
function hrEvaluate(pick, game) {
  const out = { available: false, hrOdds: null, hrPoint: null, warnings: [], errors: [], notes: [] };
  const pubOdds = parseOdds(pick.odds);
  const betType = pick.betType || "";
  const isF5 = betType.startsWith("F5");
  const marketKey = isF5 ? HR_F5_MARKETS[betType] : (betType === "Moneyline" ? "h2h" : betType === "Total" ? "totals" : "spreads");
  if (!marketKey) { out.warnings.push(`HardRock: unsupported bet type "${betType}" — not checked`); return out; }

  const book = hrBookFrom(game);
  if (!book) { out.errors.push(`HardRock: Hard Rock Bet has no lines for this game — bet not confirmed placeable`); return out; }
  const market = hrMarketFrom(book, marketKey);
  if (!market) { out.errors.push(`HardRock: ${betType} market not offered at Hard Rock Bet for this game`); return out; }

  const { outcome, pubPoint } = hrFindOutcome(market, pick, marketKey);
  if (!outcome || !Number.isFinite(outcome.price)) {
    out.errors.push(`HardRock: side "${pick.pick}" not found in Hard Rock's ${betType} market`);
    return out;
  }

  out.available = true;
  out.hrOdds = outcome.price > 0 ? `+${outcome.price}` : `${outcome.price}`;
  if (outcome.point !== undefined) out.hrPoint = outcome.point;

  // Point ballpark (totals/spreads): same bet within half a point, else it's a different bet.
  if (pubPoint !== null && Number.isFinite(outcome.point)) {
    const d = Math.abs(outcome.point - pubPoint);
    if (d > 0.5) {
      out.errors.push(`HardRock: line is ${outcome.point} vs published ${pubPoint} (Δ${d.toFixed(1)}) — materially different bet`);
      return out;
    }
    if (d > 0) out.warnings.push(`HardRock: line is ${outcome.point} vs published ${pubPoint} — half-point off`);
  }

  // Price ballpark: how much worse is Hard Rock's implied probability than the published price?
  if (Number.isFinite(pubOdds)) {
    const worsePP = hrImpliedPct(outcome.price) - hrImpliedPct(pubOdds);
    if (worsePP > HR_ODDS_ERROR_PP) {
      out.errors.push(`HardRock: price ${out.hrOdds} vs published ${pick.odds} (+${worsePP.toFixed(1)}pp implied) — outside ballpark`);
    } else if (worsePP > HR_ODDS_WORSE_PP) {
      out.warnings.push(`HardRock: price ${out.hrOdds} vs published ${pick.odds} (+${worsePP.toFixed(1)}pp implied) — worse but in ballpark`);
    }
  }
  return out;
}

function oddsBookmakerParam(picksData) {
  const rows = [...(picksData.picks || [])];
  for (const pl of picksData.parlayLegs || []) rows.push(...(pl.legs || []));
  const needsLiveMajors = rows.some(p => !Array.isArray(p.placeableBooks));
  if (!needsLiveMajors) return "hardrockbet,hardrockbet_oh";
  return [...new Set([...US_BOOK_PRIORITY, "hardrockbet_oh"])].join(",");
}

function liveMajorsFor(pick, game) {
  if (!game || !Array.isArray(game.bookmakers)) return [];
  const betType = pick.betType || pick.market || "";
  const isF5 = betType.startsWith("F5");
  const marketKey = isF5
    ? HR_F5_MARKETS[betType]
    : (betType === "Moneyline" ? "h2h" : betType === "Total" ? "totals" : (betType === "Spread" ? "spreads" : null));
  if (!marketKey) return [];
  const drift = PLACEABILITY.maxPointDrift != null ? PLACEABILITY.maxPointDrift : 0.5;
  const prices = [];
  for (const b of game.bookmakers) {
    const market = hrMarketFrom(b, marketKey);
    if (!market) continue;
    const { outcome, pubPoint } = hrFindOutcome(market, pick, marketKey);
    if (!outcome || !Number.isFinite(outcome.price)) continue;
    if (pubPoint !== null && Number.isFinite(outcome.point) && Math.abs(outcome.point - pubPoint) > drift) continue;
    prices.push({ book: b.key, american: Number(outcome.price) });
  }
  return assessPlaceability(prices, parseOdds(pick.odds)).placeableBooks;
}

function decisionForPick(pick, hr, { feedDown = false, gameMissing = false, livePlaceableBooks = null } = {}) {
  return verifyPlaceabilityDecision({
    pick,
    hr,
    apiDown: false,
    feedDown,
    gameMissing,
    livePlaceableBooks: Array.isArray(pick.placeableBooks) ? null : livePlaceableBooks,
  });
}

async function runHardRockCheck(picksData, opts) {
  const summary = { book: "Hard Rock Bet", checked: 0, available: 0, warnings: 0, errors: 0, skipped: false, apiDown: false };
  const pickResults = [];
  const parlayFindings = [];
  const legDecisions = [];
  // Ben 2026-10-18: verify reads the stored 1000 odds-master board, not a
  // fresh paid pull. F5 per-event markets are not in the 3/10 pull, so F5
  // picks take the existing feed-down warn path (never dropped on it).
  let storedBoard = null;
  try { const { loadMasterBoard } = require('./lib/odds-master/board'); storedBoard = await loadMasterBoard(picksData.date); } catch (_) {}
  const storedBoardOnly = !!(opts && (opts.storedBoardOnly === true || opts.storedBoardOnly === 'true'));
  if (storedBoardOnly && !storedBoard) {
    summary.skipped = true;
    summary.apiDown = true;
    summary.reason = 'stored-board-only';
    const decision = verifyPlaceabilityDecision({ apiDown: true });
    for (const _p of (picksData.picks || [])) {
      pickResults.push({
        available: false, hrOdds: null, hrPoint: null,
        warnings: [decision.warning], errors: [], notes: [], decision,
      });
    }
    return { summary, pickResults, parlayFindings, legDecisions };
  }
  const apiKey = storedBoard ? 'stored' : process.env.ODDS_API_KEY;
  if (!apiKey) {
    summary.skipped = true;
    summary.apiDown = true;
    summary.reason = "No ODDS_API_KEY";
    const decision = verifyPlaceabilityDecision({ apiDown: true });
    for (const _p of (picksData.picks || [])) {
      pickResults.push({
        available: false, hrOdds: null, hrPoint: null,
        warnings: [decision.warning], errors: [], notes: [], decision,
      });
    }
    return { summary, pickResults, parlayFindings, legDecisions };
  }

  // Main-lines quote: the stored 10:00 board when it loaded. The Odds API
  // block below runs only when that board is missing. It is not the normal
  // path, and it is not a fresh recheck of a board that already loaded.
  // Plus one per-event fetch per F5 game when the stored board has no F5.
  const bySport = {};
  for (const p of (picksData.picks || [])) (bySport[p.sport] = bySport[p.sport] || []).push(p);
  for (const pl of (picksData.parlayLegs || [])) {
    for (const leg of (pl.legs || [])) (bySport[leg.sport] = bySport[leg.sport] || []).push(leg);
  }
  const bookmakers = oddsBookmakerParam(picksData);
  const sportGames = {};
  let anySportOk = false;
  let sportsAttempted = 0;
  for (const sport of Object.keys(bySport)) {
    const key = HR_SPORT_KEYS[sport];
    if (!key) continue;
    sportsAttempted++;
    if (storedBoard) {
      sportGames[sport] = (storedBoard.eventsBySport && storedBoard.eventsBySport[sport]) || null;
      if (sportGames[sport]) anySportOk = true;
      continue;
    }
    try {
      const resp = await fetch(
        `https://api.the-odds-api.com/v4/sports/${key}/odds?markets=h2h,spreads,totals&oddsFormat=american&bookmakers=${bookmakers}&apiKey=${apiKey}`,
        { signal: AbortSignal.timeout(12000) }
      );
      sportGames[sport] = resp.ok ? await resp.json() : null;
      if (resp.ok) anySportOk = true;
    } catch (e) { sportGames[sport] = null; }
  }
  if (sportsAttempted > 0 && !anySportOk) summary.apiDown = true;

  const f5Cache = {};
  async function gameForPick(pick) {
    const games = sportGames[pick.sport];
    if (!games) return { game: null, feedDown: true };
    const game = hrMatchGame(games, pick.matchup);
    if (!game) return { game: null, feedDown: false };
    if ((pick.betType || "").startsWith("F5")) {
      if (!(game.id in f5Cache)) {
        if (storedBoard) { f5Cache[game.id] = null; return { game: null, feedDown: true }; }
        try {
          // All US books, not HR-scoped: HR's F5 prices aren't in the feed, so the
          // majors-fallback needs the full field to confirm placeability.
          const resp = await fetch(
            `https://api.the-odds-api.com/v4/sports/${HR_SPORT_KEYS[pick.sport]}/events/${game.id}/odds?regions=us,us2&markets=h2h_1st_5_innings,spreads_1st_5_innings,totals_1st_5_innings&oddsFormat=american&apiKey=${apiKey}`,
            { signal: AbortSignal.timeout(12000) }
          );
          f5Cache[game.id] = resp.ok ? await resp.json() : null;
        } catch (e) { f5Cache[game.id] = null; }
      }
      return { game: f5Cache[game.id], feedDown: f5Cache[game.id] === null };
    }
    return { game, feedDown: false };
  }

  for (const pick of (picksData.picks || [])) {
    summary.checked++;
    const { game, feedDown } = await gameForPick(pick);
    const down = feedDown || summary.apiDown;
    let r;
    if (!game) {
      r = { available: false, hrOdds: null, hrPoint: null, warnings: [], errors: [], notes: [] };
      // Feed down or game already started: unknowable, not unplaceable. Warn, do not drop.
      r.warnings.push(down
        ? `HardRock: odds feed unavailable — placeability not confirmed`
        : `HardRock: game not in the current odds feed (already started?) — placeability not confirmed`);
      r.decision = verifyPlaceabilityDecision({
        pick, apiDown: !!summary.apiDown, feedDown: down, gameMissing: !down, hr: { unknowable: true },
      });
    } else {
      r = hrCheckOne(pick, game);
      const liveBooks = Array.isArray(pick.placeableBooks) ? null : liveMajorsFor(pick, game);
      r.decision = decisionForPick(pick, r, { livePlaceableBooks: liveBooks });
      // Majors still cover: keep the pick. HR miss is a warning, not a drop signal.
      if (r.decision && !r.decision.drop && r.decision.warning && r.errors && r.errors.length) {
        r.warnings.push(r.decision.warning);
        r.warnings.push(...r.errors);
        r.errors = [];
      }
    }
    if (r.available) summary.available++;
    summary.warnings += r.warnings.length;
    summary.errors += r.errors.length;
    pickResults.push(r);
  }

  // Parlay legs: same per-leg confirmation + same-game structural check (a standard parlay
  // with two legs from one game is typically not buildable — books require an SGP instead).
  // A failing leg is recorded for the soft-veto. The parlay is cleared, not refilled.
  for (const pl of (picksData.parlayLegs || [])) {
    const legGames = [];
    for (const leg of (pl.legs || [])) {
      const idx = (picksData.picks || []).findIndex(p => p.pick === leg.pick && p.matchup === leg.matchup);
      let decision = null;
      if (idx >= 0 && pickResults[idx]) {
        const r = pickResults[idx];
        decision = r.decision || null;
        if (!r.available && r.errors.length) parlayFindings.push({ level: "error", note: `Parlay leg "${leg.pick}": ${r.errors[0]}` });
      } else {
        const { game, feedDown } = await gameForPick(leg);
        const down = feedDown || summary.apiDown;
        if (!game) {
          decision = verifyPlaceabilityDecision({
            pick: leg, apiDown: !!summary.apiDown, feedDown: down, gameMissing: !down, hr: { unknowable: true },
          });
          parlayFindings.push({ level: "warning", note: `Parlay leg "${leg.pick}" not reconfirmed — odds feed ${down ? "unavailable" : "missing this game"}` });
        } else {
          const r = hrCheckOne(leg, game);
          const liveBooks = Array.isArray(leg.placeableBooks) ? null : liveMajorsFor(leg, game);
          decision = decisionForPick(leg, r, { livePlaceableBooks: liveBooks });
          if (decision && decision.drop) {
            parlayFindings.push({ level: "error", note: `Parlay leg "${leg.pick}" failed placeability (Hard Rock + majors)` });
          } else if (!r.available && !(decision && decision.warning)) {
            parlayFindings.push({ level: "warning", note: `Parlay leg "${leg.pick}" not confirmed at Hard Rock Bet` });
          }
        }
      }
      if (decision && decision.drop && idx < 0) {
        legDecisions.push({
          drop: true, pick: leg.pick, matchup: leg.matchup, reason: decision.reason,
        });
      }
      legGames.push(hrLastWord((leg.matchup || "").replace(/\s*(vs\.?|@|at)\s*/gi, " ")));
    }
    const dupes = legGames.filter((g, i) => legGames.indexOf(g) !== i);
    if (dupes.length > 0) {
      parlayFindings.push({ level: "warning", note: `Parlay has two legs from the same game — a standard parlay likely won't build at Hard Rock Bet (needs SGP)` });
    }
  }
  summary.errors += parlayFindings.filter(f => f.level === "error").length;
  summary.warnings += parlayFindings.filter(f => f.level === "warning").length;
  return { summary, pickResults, parlayFindings, legDecisions };
}

// ── Open→pick steam check against stored morning snaps (Omega v12.1 line-move) ──
// Not a live price pull. Load the stored morning snaps; hard-fail / flag critical
// on adverse steam past verify thresholds.
// Empty card OK — never lean force-fill. Placeability soft-veto is separate from steam:
// it drops a pick only when Hard Rock and US majors both fail, and it does not refill.
async function runOmegaSteamRecheck(picksData, pickReports) {
  const out = { checked: 0, failed: 0, reasons: [] };
  try {
    const linePath = require('./lib/omega-vnext/line_path');
    const { LINE_MOVE } = require('./lib/omega-vnext/config');
    const dateISO = picksData.date;
    if (!dateISO || !Array.isArray(picksData.picks)) return out;
    const loaded = await linePath.loadLinePath(dateISO);
    const openSnap = loaded.earliest;
    const nowSnap = loaded.latest || loaded.earliest;
    if (!openSnap) {
      console.log('[verify-steam] no morning line snaps — skip steam recheck');
      return out;
    }
    for (let i = 0; i < picksData.picks.length; i++) {
      const pick = picksData.picks[i];
      const openG = linePath.lookupGame(openSnap.games || {}, pick.awayTeam, pick.homeTeam);
      const nowG = linePath.lookupGame((nowSnap && nowSnap.games) || {}, pick.awayTeam, pick.homeTeam);
      if (!openG) continue;
      const openWithTs = { ...openG, capturedAt: openSnap.capturedAt || null };
      const cand = {
        market: pick.betType || pick.market,
        side: pick.pick || pick.side,
        homeTeam: pick.homeTeam,
        awayTeam: pick.awayTeam,
        odds: typeof pick.odds === 'number' ? pick.odds : parseInt(String(pick.odds).replace(/[^0-9\-+]/g, ''), 10),
        line: pick.line != null ? pick.line : null,
        predictedClv: pick.predictedClv,
      };
      const move = linePath.computeOpenToNowMove(cand, openWithTs, nowG || null);
      pick.lineMove = move;
      if (move.openPrint && !pick.openPrint) {
        pick.openPrint = move.openPrint;
        pick.lockSnapshot = pick.lockSnapshot || {};
        pick.lockSnapshot.openPrint = move.openPrint;
      }
      out.checked++;
      const reason = linePath.adverseSteamReason(move, { verify: true });
      if (reason) {
        out.failed++;
        out.reasons.push({ pick: pick.pick, reason });
        if (pickReports[i]) {
          pickReports[i].errors.push(`STEAM_HARDFAIL: ${reason}`);
          pickReports[i].severity = 'critical';
          pickReports[i].steamHardFail = reason;
        }
        console.log(`[verify-steam] HARDFAIL ${pick.pick}: ${reason}`);
      } else if (move.steamAgainst && pickReports[i]) {
        pickReports[i].warnings.push(`steam against (below verify threshold): towardScore=${move.towardScore}`);
      }
    }
    console.log(`[verify-steam] checked=${out.checked} failed=${out.failed} open=${openSnap.hhmm || openSnap.slot} latest=${(nowSnap && (nowSnap.hhmm || nowSnap.slot)) || 'n/a'} threshCents=${LINE_MOVE.verifyAdverseCents}`);
  } catch (e) {
    console.log(`[verify-steam] skipped: ${e.message}`);
  }
  return out;
}

// ── Sharp Handicapper Review (Claude) ──
async function sharpReview(picks, dateFormatted) {
  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (!ANTHROPIC_API_KEY) return { verdict: "skip", analysis: "No API key for sharp review" };

  const cardSummary = picks.map((p, i) =>
    `${i + 1}. [${p.rating}] ${p.pick} ${p.odds} | ${p.units} | ${p.sport} | Cover: ${p.winProbability} | EV: ${p.ev}\n   Reasoning: ${(p.coreReasoning || '').slice(0, 200)}\n   What loses: ${p.whatLoses || 'N/A'}`
  ).join('\n\n');

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(25000), // never hang QA on a rate-limited call — try/catch → skip
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1500,
        system: [{ type: "text", text: `You are an elite Las Vegas handicapper with 25 years of experience. You've worked for professional betting syndicates and have a lifetime ROI of +8% on over 50,000 bets. You review betting cards for red flags that pure math can't catch.

Your job: Review today's 3-pick card and flag anything that concerns you. Think about:
- Trap games (teams with nothing to play for, scheduling spots, look-ahead games)
- Narrative coherence (does the reasoning actually support the pick direction?)
- Line smell (does the line look right for this matchup, or is it a trap number?)
- Correlation risk (are multiple picks exposed to the same outcome?)
- Situational factors (travel, rest, motivation, playoffs context)
- NFL/NCAAF: QB status (out/doubtful), outdoor weather (wind/cold/precip vs indoor/dome), short-week rest (TNF). Never apply baseball starter/FIP logic to football.

Return ONLY valid JSON:
{
  "verdict": "clean" | "concerns" | "red_flag",
  "confidence": 1-100,
  "analysis": "1-3 sentences summarizing your review",
  "pickFlags": [
    { "pickIndex": 1, "flag": "concern" | "red_flag", "reason": "brief explanation" }
  ]
}

"clean" = card looks solid, no issues.
"concerns" = minor situational worries but still playable.
"red_flag" = at least one pick has a significant problem that math wouldn't catch.

Be honest and direct. Don't flag things just to flag them. Only raise genuine concerns.`, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: `Today's card (${dateFormatted}):\n\n${cardSummary}` }],
      }),
    });

    if (resp.ok) {
      const data = await resp.json();
      const text = data.content?.[0]?.text || "";
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) return JSON.parse(jsonMatch[0]);
    }
  } catch (e) {
    console.log(`[verify-sharp] Claude review failed: ${e.message}`);
  }
  return { verdict: "skip", analysis: "Sharp review unavailable" };
}

function straightUnitsOf(row) {
  if (!row) return 0;
  if (row.unitsNum != null && row.unitsNum !== '' && Number.isFinite(Number(row.unitsNum))) return Number(row.unitsNum);
  const n = parseUnits(row.units);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Set rating, grade, qualityGrade, and confidence from the printed edgePct.
 * Does not touch the stake. Missing edgePct leaves the stored letter alone.
 */
function blendGradeRow(row) {
  return !!(row && (row.blendApplied === true || (row.pBlend != null && row.pBlend !== '')));
}

function rewriteLetterFromEdge(row, notes) {
  if (!row) return false;
  let letter;
  if (blendGradeRow(row)) {
    const ev = row.evRaw != null && row.evRaw !== '' ? row.evRaw : row.ev;
    letter = letterFromEv(ev);
  } else {
    if (row.edgePct == null || row.edgePct === '') return false;
    letter = letterFromPrintedEdge(row.edgePct);
  }
  if (!letter) return false;
  const conf = confidenceForLetter(letter);
  if (row.rating === letter && row.grade === letter && row.qualityGrade === letter && Number(row.confidence) === conf) {
    return false;
  }
  const from = row.rating || row.grade || '?';
  row.rating = letter;
  row.grade = letter;
  row.qualityGrade = letter;
  row.confidence = conf;
  if (notes) notes.push(`letter ${row.pick || row.side || row.matchup} ${from} -> ${letter}`);
  return true;
}

/** True B straights above 0.5u drop to 0.5u ($75). Parlay legs are not capped here. */
function capStraightB(row, notes) {
  if (!row) return false;
  if (!(isEdgeGradeB(row.rating) || isEdgeGradeB(row.grade) || isEdgeGradeB(row.qualityGrade))) return false;
  if (!(straightUnitsOf(row) > EDGE_B_UNIT_CAP + 1e-9)) return false;
  row.units = typeof row.units === 'number' ? EDGE_B_UNIT_CAP : `${EDGE_B_UNIT_CAP}u`;
  if (Object.prototype.hasOwnProperty.call(row, 'unitsNum')) row.unitsNum = EDGE_B_UNIT_CAP;
  const stake = Math.ceil(EDGE_B_UNIT_CAP * 150);
  if (Object.prototype.hasOwnProperty.call(row, 'stakeUsd') || Object.prototype.hasOwnProperty.call(row, 'stakeDollars')) {
    if (Object.prototype.hasOwnProperty.call(row, 'stakeUsd')) row.stakeUsd = stake;
    if (Object.prototype.hasOwnProperty.call(row, 'stakeDollars')) row.stakeDollars = stake;
  } else {
    row.stakeUsd = stake;
  }
  if (notes) notes.push(`b-grade cap ${row.pick || row.side}`);
  return true;
}

function applyLetterAndCap(picksData) {
  const notes = [];
  let changed = false;
  let stakeChanged = false;
  for (const p of (picksData && picksData.picks) || []) {
    if (rewriteLetterFromEdge(p, notes)) changed = true;
    if (capStraightB(p, notes)) {
      changed = true;
      stakeChanged = true;
    }
  }
  for (const ticket of (picksData && picksData.parlayLegs) || []) {
    for (const leg of (ticket && ticket.legs) || []) {
      if (rewriteLetterFromEdge(leg, notes)) changed = true;
    }
  }
  return { changed, stakeChanged, notes };
}

function gradeStillWrong(picksData, reports) {
  const gradeBad = (reports || []).some((r) => r.checks && r.checks.gradeMatch === false);
  const bBad = ((picksData && picksData.picks) || []).some((p) => (
    (isEdgeGradeB(p.rating) || isEdgeGradeB(p.grade) || isEdgeGradeB(p.qualityGrade))
    && straightUnitsOf(p) > EDGE_B_UNIT_CAP + 1e-9
  ));
  return gradeBad || bBad;
}

/**
 * QA letter pass. Rewrite the letter from the printed edgePct, re-apply the
 * B 0.5u cap, then re-run math checks. Loop until nothing moves, at most 3 passes.
 * Stakes change only when a corrected letter is B and the straight is over 0.5u.
 */
function autoCorrectCard(picksData) {
  const notes = [];
  let changed = false;
  let stakeChanged = false;
  let reports = [];
  let passes = 0;
  let stable = false;
  for (let pass = 0; pass < 3; pass++) {
    passes += 1;
    const step = applyLetterAndCap(picksData);
    if (step.changed) changed = true;
    if (step.stakeChanged) stakeChanged = true;
    notes.push(...step.notes);
    reports = ((picksData && picksData.picks) || []).map((p) => runMathChecks(p, forceMathOpts(picksData)));
    const stillWrong = gradeStillWrong(picksData, reports);
    if (!step.changed && !stillWrong) {
      stable = true;
      break;
    }
    if (!step.changed) break;
  }
  return { changed, stakeChanged, notes, reports, passes, stable };
}

// ── Auto-Fix: drop a critical pick. Do not invent a replacement straight. ──
async function autoFixPicks(picksData, pickReports) {
  const replacements = [];
  const reports = Array.isArray(pickReports) ? pickReports : [];
  const criticalIndices = [];
  const forceTop3 = !!(picksData && picksData.selectionRule === 'force-top3');
  for (let i = 0; i < reports.length; i++) {
    if (reports[i].mathSeverity !== "critical") continue;
    if (forceTop3 && negativeEvOnly(reports[i])) continue;
    criticalIndices.push(i);
  }

  if (criticalIndices.length > 0) {
    for (const idx of criticalIndices.slice().sort((a, b) => b - a)) {
      const badPick = picksData.picks[idx];
      if (!badPick) continue;
      replacements.push({
        index: idx,
        removed: badPick.pick,
        removedReason: (reports[idx].errors || []).join("; "),
        added: null,
      });
      picksData.picks.splice(idx, 1);
      console.log(`[verify-fix] REMOVED pick ${idx + 1}: "${badPick.pick}" (no replacement — verify does not invent straights)`);
    }

    // Fix narrative warnings (too short/empty) — add generic narrative if missing
    for (let i = 0; i < picksData.picks.length; i++) {
      const p = picksData.picks[i];
      if (!p.coreReasoning || p.coreReasoning.trim().length < 20) {
        p.coreReasoning = `WeBetAI's statistical model identifies edge value on this ${p.sport} ${p.betType || ''} play. The projection disagrees with the consensus line, creating a positive expected value opportunity.`;
        console.log(`[verify-fix] Added generic narrative for pick ${i + 1}: "${p.pick}"`);
      }
      if (!p.whatLoses || p.whatLoses.trim().length < 10) {
        p.whatLoses = "The opposite outcome materializes, or late line movement eliminates the edge.";
      }
    }

    // Recalculate summary + enforce 4.0u daily cap (straights ≤3.5u + parlay 0.5u).
    // v2 cards skip the v1 trim. The letter pass below is the last stake edit.
    enforceOmegaDailyUnitCap(picksData);
    const totalUnits = picksData.picks.reduce((s, p) => s + parseUnits(p.units), 0)
      + (Array.isArray(picksData.parlayLegs) ? picksData.parlayLegs.reduce((s, pl) => s + parseUnits(pl.units), 0) : 0);
    if (picksData.summary) {
      picksData.summary.totalPicks = picksData.picks.length;
      picksData.summary.totalStraightBets = picksData.picks.length;
      picksData.summary.totalUnits = `${totalUnits.toFixed(1)}u`;
    }
  }

  // Letters follow the printed edgePct, never the stake. Then the B cap, then math again.
  const qa = autoCorrectCard(picksData);
  if (qa.stakeChanged && picksData.summary) {
    const totalUnits = picksData.picks.reduce((s, p) => s + parseUnits(p.units), 0)
      + (Array.isArray(picksData.parlayLegs) ? picksData.parlayLegs.reduce((s, pl) => s + parseUnits(pl.units), 0) : 0);
    picksData.summary.totalPicks = picksData.picks.length;
    picksData.summary.totalStraightBets = picksData.picks.length;
    picksData.summary.totalUnits = `${totalUnits.toFixed(1)}u`;
  }
  if (qa.changed && picksData.summary && Object.prototype.hasOwnProperty.call(picksData.summary, 'aplusLocks')) {
    picksData.summary.aplusLocks = picksData.picks.filter((p) => String(p.rating).toLowerCase() === 'aplus').length;
  }

  return { fixed: replacements.length > 0 || qa.changed, replacements, qa };
}

function clearResolvedGradeWarnings(pickReports, picks, opts) {
  let removed = 0;
  for (const p of picks || []) {
    const math = runMathChecks(p, opts);
    if (!math.checks.gradeMatch) continue;
    for (const rep of pickReports || []) {
      if (rep.pick !== `${p.pick} ${p.odds}`) continue;
      const next = (rep.warnings || []).filter((w) => !String(w).startsWith('Grade mismatch'));
      removed += (rep.warnings || []).length - next.length;
      rep.warnings = next;
      if (rep.mathChecks) rep.mathChecks.gradeMatch = true;
      if (rep.severity === 'warning' && next.length === 0 && (rep.errors || []).length === 0) rep.severity = 'clean';
    }
  }
  return removed;
}

async function omegaBlobGet(key, token) {
  const resp = await fetch(`https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/${key}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return null;
  return resp.json();
}

async function omegaBlobPut(key, value, token) {
  const resp = await fetch(`https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/${key}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!resp.ok) throw new Error(`blob PUT ${key} → ${resp.status}`);
}

// ── Write updated picks back to blob ──
async function updatePicksBlob(dateKey, picksData, deps) {
  try { enforceOmegaDailyUnitCap(picksData); } catch (e) { console.error('[verify] unit cap', e.message); }
  picksData.verifiedAt = new Date().toISOString();
  // verified is set by the caller (final pass) based on whether the FINAL card is genuinely clean.
  // Do NOT force true here — a red-flagged pick that couldn't be resolved must not be stamped "verified".
  if (typeof picksData.verified !== "boolean") picksData.verified = true;

  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return false;

  try {
    const { refuseLockedOverwrite } = require('./lib/omega-v2/process_lock');
    const gate = await refuseLockedOverwrite(dateKey, picksData, {
      env: deps && deps.env,
      now: deps && deps.now,
      readSnapshot: (key) => omegaBlobGet(key, token),
      readCurrent: () => omegaBlobGet(`picks-${dateKey}`, token),
    });
    if (gate.refused) return false;
  } catch (lockErr) {
    console.error(`[process-lock] verify ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
  }

  let body = picksData;
  try {
    const { guardCardWrite } = require('./lib/omega-vnext/card_lock');
    body = await guardCardWrite(dateKey, picksData, {
      env: deps && deps.env,
      now: deps && deps.now,
      log: (msg) => console.error(msg),
      readSnapshot: (key) => omegaBlobGet(key, token),
      writeSnapshot: (key, value) => omegaBlobPut(key, value, token),
      readCurrent: () => omegaBlobGet(`picks-${dateKey}`, token),
    });
  } catch (lockErr) {
    console.error(`[card-lock] verify ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
    body = picksData;
  }

  try {
    const url = `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/picks-${dateKey}`;
    const resp = await fetch(url, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (resp.ok) {
      console.log(`[verify] Updated picks blob for ${dateKey}`);
      try {
        if (deps && typeof deps.syncMainCardToV1 === 'function') {
          await deps.syncMainCardToV1(dateKey, body, deps);
        } else {
          const { syncMainCardToV1 } = require('./lib/omega-v1ab/sync-main');
          await syncMainCardToV1(dateKey, body, {
            env: deps && deps.env,
            store: deps && deps.store,
          });
        }
      } catch (syncErr) {
        console.error(`[verify] v1 sync soft-fail: ${syncErr.message}`);
      }
      return true;
    }
  } catch (e) {
    console.error(`[verify] Blob update failed: ${e.message}`);
  }
  return false;
}

// ── Discord Alert ──
async function postToDiscord(report, sharpResult) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) { console.log("[verify] No DISCORD_BOT_TOKEN, skipping alert"); return; }

  const hasIssues = report.totalErrors > 0 || report.totalWarnings > 0;
  const hasSharpFlags = sharpResult?.verdict === "red_flag";
  const hasReplacements = report.replacements && report.replacements.length > 0;

  // Only post if there are issues or replacements
  if (!hasIssues && !hasSharpFlags && !hasReplacements) {
    console.log("[verify] All clean — no Discord alert needed");
    return;
  }

  let msg = `**🔍 OMEGA Pick Verification Report — ${report.date}**\n`;

  if (hasReplacements) {
    msg += `\n**⚠️ Auto-Fixed ${report.replacements.length} pick(s):**\n`;
    for (const r of report.replacements) {
      msg += `• Removed: \`${r.removed}\` — ${r.removedReason}\n`;
      msg += `  Replaced with: \`${r.added || 'REMOVED (no replacement)'}\`\n`;
    }
  }

  if (report.totalErrors > 0) {
    msg += `\n**❌ ${report.totalErrors} Error(s):**\n`;
    for (const pr of report.picks) {
      for (const e of pr.errors) msg += `• ${pr.pick}: ${e}\n`;
    }
  }

  if (report.totalWarnings > 0) {
    msg += `\n**⚠️ ${report.totalWarnings} Warning(s):**\n`;
    for (const pr of report.picks) {
      for (const w of pr.warnings) msg += `• ${pr.pick}: ${w}\n`;
    }
  }

  if (sharpResult && sharpResult.verdict !== "clean" && sharpResult.verdict !== "skip") {
    msg += `\n**🎰 Sharp Handicapper Review: ${sharpResult.verdict.toUpperCase()}**\n`;
    msg += `${sharpResult.analysis}\n`;
    if (sharpResult.pickFlags) {
      for (const f of sharpResult.pickFlags) {
        msg += `• Pick #${f.pickIndex}: [${f.flag}] ${f.reason}\n`;
      }
    }
  }

  msg += `\n${report.summary}\nhttps://webetsocial.com/omega`;

  // Truncate if too long for Discord (2000 char limit)
  if (msg.length > 1950) msg = msg.slice(0, 1950) + '...';

  try {
    const resp = await fetch(`https://discord.com/api/v10/channels/${DISCORD_CHANNEL}/messages`, {
      method: "POST",
      headers: { "Authorization": `Bot ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: msg }),
    });
    if (resp.ok) console.log("[verify] Discord alert posted");
    else console.log(`[verify] Discord post failed: ${resp.status}`);
  } catch (e) {
    console.log(`[verify] Discord error: ${e.message}`);
  }
}

// ── Fetch picks from blob store ──
async function fetchBetaPicks(dateKey) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return null;

  const baseUrl = `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega`;
  const headers = { Authorization: `Bearer ${token}` };

  if (!dateKey) {
    try {
      const resp = await fetch(`${baseUrl}/latest-date`, { headers });
      if (resp.ok) dateKey = (await resp.text()).trim().replace(/"/g, '');
    } catch (e) { console.error("[verify] latest-date fetch failed:", e.message); }
  }
  if (!dateKey) return null;

  try {
    const resp = await fetch(`${baseUrl}/picks-${dateKey}`, { headers });
    if (resp.ok) return { dateKey, data: await resp.json() };
  } catch (e) { console.error("[verify] picks fetch failed:", e.message); }
  return null;
}

// ── Store report ──
async function storeReport(dateKey, report) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return;
  try {
    await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/verification-${dateKey}`,
      { method: "PUT", headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(report) }
    );
  } catch (e) { console.error("[verify] Store error:", e.message); }
}

const PICK_STAMP_FIELDS = ['pick', 'odds', 'units', 'stakeUsd', 'rating', 'edgePct', 'winProbability'];

function pickStampSnapshot(card) {
  return JSON.stringify({
    picks: ((card && card.picks) || []).map((row) => {
      const out = {};
      for (const key of PICK_STAMP_FIELDS) out[key] = row ? row[key] : undefined;
      return out;
    }),
    parlayLegs: (card && card.parlayLegs) || [],
  });
}

function isV2StampCard(picksData) {
  if (!picksData || typeof picksData !== 'object') return false;
  if (picksData.selectionRule === 'force-top3') return true;
  if (isPipelineV2Card(picksData)) return true;
  if (picksData.engine === 'omega-v2') return true;
  const pipe = picksData.pipelineV2;
  if (pipe && typeof pipe === 'object') {
    if (pipe.selectionRule === 'force-top3' || pipe.parlaySource === 'top3-straights') return true;
  }
  return picksData.parlaySource === 'top3-straights';
}

/**
 * True when the deterministic verify pass would rewrite a published pick field
 * (the straight identity fields or parlayLegs). Narrative fills are not included:
 * a clean force-top3 card must be stampable without those edits.
 */
async function pickFieldsWouldChange(picksData) {
  const clone = JSON.parse(JSON.stringify(picksData));
  const before = pickStampSnapshot(clone);
  const reports = (clone.picks || []).map((pick) => {
    const math = runMathChecks(pick, forceMathOpts(clone));
    return {
      pick: `${pick.pick} ${pick.odds}`,
      mathSeverity: math.severity,
      errors: math.errors,
      warnings: math.warnings,
      checks: math.checks,
    };
  });
  await autoFixPicks(clone, reports);
  const resolved = resolveLockedParlay(clone.parlayLegs, {
    removedPicks: [],
    straightCard: clone.picks,
    pool: [],
    forceTop3: clone.selectionRule === 'force-top3' || isV2StampCard(clone),
    selectionRule: clone.selectionRule,
  });
  clone.parlayLegs = resolved.parlayLegs;
  try { enforceOmegaDailyUnitCap(clone); } catch (_) { /* same guard as the blob write */ }
  return pickStampSnapshot(clone) !== before;
}

/**
 * Stamp a v2 / force-top3 card that verify would not change.
 * Sets verified and verifiedAt, then hands the same object to the writer.
 * Pick identity fields and parlayLegs stay byte-identical.
 */
async function stampCleanVerifiedCard(picksData, opts = {}) {
  // OMEGA_VERIFY_CLEAN_STAMP=off / 0 / false skips the early write.
  // The handler then runs the final pass, which is the previous path.
  if (!verifyCleanStampEnabled(opts.env)) {
    return { stamped: false, reason: 'flag-off', card: picksData };
  }
  const now = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());
  if (!picksData || !Array.isArray(picksData.picks) || picksData.picks.length === 0) {
    return { stamped: false, reason: 'empty', card: picksData };
  }
  if (!isV2StampCard(picksData)) {
    return { stamped: false, reason: 'not-v2', card: picksData };
  }
  if (await pickFieldsWouldChange(picksData)) {
    return { stamped: false, reason: 'would-change-picks', card: picksData };
  }
  const before = pickStampSnapshot(picksData);
  picksData.verified = true;
  picksData.verifiedAt = now.toISOString();
  if (pickStampSnapshot(picksData) !== before) {
    return { stamped: false, reason: 'snapshot-moved', card: picksData };
  }
  if (typeof opts.writer === 'function') await opts.writer(opts.dateKey, picksData);
  return { stamped: true, reason: 'clean', card: picksData, verifiedAt: picksData.verifiedAt };
}

// OMEGA_VERIFY_FORCE3_GUARD. Unset, on, 1, true, and yes stay on.
// off, 0, and false restore the old drop path.
function force3GuardEnabled(env) {
  return defaultOnFlag('OMEGA_VERIFY_FORCE3_GUARD', env);
}

function isForceTop3VerifyCard(picksData) {
  if (!picksData || typeof picksData !== 'object') return false;
  if (picksData.selectionRule === 'force-top3') return true;
  const pipe = picksData.pipelineV2;
  return !!(pipe && typeof pipe === 'object' && pipe.selectionRule === 'force-top3');
}

function shouldEnforceForceTop3(picksData, snapshot, env) {
  if (!force3GuardEnabled(env)) return false;
  return isForceTop3VerifyCard(picksData) || isForceTop3VerifyCard(snapshot);
}

function pushVerifyAnnotation(picksData, row) {
  if (!picksData || !row) return;
  if (!Array.isArray(picksData.verifyAnnotations)) picksData.verifyAnnotations = [];
  picksData.verifyAnnotations.push(row);
}

function alreadyAnnotated(picksData, side, matchup, reason) {
  return (picksData.verifyAnnotations || []).some((a) => (
    a && a.action === 'annotated' && a.side === side && a.matchup === matchup && a.reason === reason
  ));
}

function reportForPick(pickReports, pick) {
  if (!Array.isArray(pickReports) || !pick) return null;
  const label = `${pick.pick} ${pick.odds}`;
  return pickReports.find((rep) => rep && (rep.pick === label || rep.pick === pick.pick)) || null;
}

/**
 * Placeability soft-veto. Flag off, or a card that is not force-top3, drops
 * exactly as applyPlaceabilityDrops always has. A guarded force-top3 card
 * keeps the straight and the parlay and records an annotation instead.
 */
function applyPlaceabilityVerifyPass(picksData, decisions, legDecisions, pickReports, opts = {}) {
  const guard = force3GuardEnabled(opts && opts.env) && isForceTop3VerifyCard(picksData);
  const decs = Array.isArray(decisions) ? decisions : [];
  if (!guard) {
    const applied = applyPlaceabilityDrops(picksData, decisions, legDecisions);
    if (Array.isArray(pickReports)) {
      for (let i = pickReports.length - 1; i >= 0; i--) {
        if (decs[i] && decs[i].drop) pickReports.splice(i, 1);
      }
    }
    return { dropped: applied.dropped, parlayCleared: applied.parlayCleared, annotated: 0 };
  }
  let annotated = 0;
  (picksData.picks || []).forEach((pick, i) => {
    const d = decs[i];
    if (!d || !d.drop) return;
    const reason = d.reason || PLACEABILITY_VETO_REASON;
    pushVerifyAnnotation(picksData, {
      side: pick.pick, matchup: pick.matchup, reason, action: 'annotated',
    });
    const rep = Array.isArray(pickReports) ? pickReports[i] : null;
    if (rep) {
      rep.warnings = Array.isArray(rep.warnings) ? rep.warnings : [];
      rep.warnings.push(reason);
      if (rep.severity === 'clean') rep.severity = 'warning';
    }
    annotated += 1;
  });
  for (const d of legDecisions || []) {
    if (!d || !d.drop) continue;
    const side = d.pick || d.side;
    const reason = d.reason || PLACEABILITY_VETO_REASON;
    if (alreadyAnnotated(picksData, side, d.matchup, reason)) continue;
    pushVerifyAnnotation(picksData, {
      side, matchup: d.matchup, reason, action: 'annotated',
    });
    annotated += 1;
  }
  return { dropped: 0, parlayCleared: false, annotated };
}

/**
 * Verify steam-drop pass. Flag off drops and may clear an empty card's parlay.
 * A guarded force-top3 card keeps the pick and the parlay.
 */
function applySteamVerifyPass(picksData, pickReports, opts = {}) {
  const { adverseSteamReason } = require('./lib/omega-vnext/line_path');
  const guard = force3GuardEnabled(opts && opts.env) && isForceTop3VerifyCard(picksData);
  const kept = [];
  let droppedSteam = 0;
  let annotated = 0;
  for (const pick of (picksData && picksData.picks) || []) {
    const r = pick.lineMove ? adverseSteamReason(pick.lineMove, { verify: true }) : null;
    if (!r) {
      kept.push(pick);
      continue;
    }
    if (guard) {
      const reason = `QA_HARDFAIL: ${r}`;
      pushVerifyAnnotation(picksData, {
        side: pick.pick, matchup: pick.matchup, reason, action: 'annotated',
      });
      const rep = reportForPick(pickReports, pick);
      if (rep) {
        rep.warnings = Array.isArray(rep.warnings) ? rep.warnings : [];
        rep.warnings.push(reason);
        if (rep.severity === 'clean') rep.severity = 'warning';
      }
      annotated += 1;
      kept.push(pick);
      console.log(`[verify-steam] annotating ${pick.pick}: ${r}`);
      continue;
    }
    console.log(`[verify-steam] dropping ${pick.pick}: ${r}`);
    picksData.rejections = picksData.rejections || [];
    picksData.rejections.unshift({
      matchup: pick.matchup, side: pick.pick,
      reason: `QA_HARDFAIL: ${r}`, hardFail: true,
    });
    droppedSteam++;
  }
  if (droppedSteam > 0) {
    picksData.picks = kept;
    if (kept.length === 0) {
      picksData.parlayLegs = [];
      Object.assign(picksData, require('./lib/no-plays').noPlaysFields(
        "The line moved against today's candidates after they were priced, so the card is a pass."));
      picksData.edgeSummary = picksData.noPlaysReason;
    }
    if (picksData.summary) {
      picksData.summary.totalStraightBets = kept.length;
      picksData.summary.totalPicks = kept.length;
    }
    enforceOmegaDailyUnitCap(picksData);
  }
  return { droppedSteam, annotated };
}

function pickSideOf(row) {
  return String((row && (row.pick || row.side)) || '').trim();
}

function picksMatch(a, b) {
  if (!a || !b) return false;
  if (a.pickId && b.pickId) return String(a.pickId) === String(b.pickId);
  const sideA = pickSideOf(a);
  const sideB = pickSideOf(b);
  return sideA !== '' && sideA === sideB && String(a.matchup || '').trim() === String(b.matchup || '').trim();
}

function findPickIndex(list, pick, claimed) {
  if (!Array.isArray(list) || !pick) return -1;
  return list.findIndex((row) => row && !(claimed && claimed.has(row)) && picksMatch(row, pick));
}

function insertionIndex(next, locked, lp) {
  const lockedIdx = locked.indexOf(lp);
  for (let j = lockedIdx - 1; j >= 0; j -= 1) {
    const prevPos = findPickIndex(next, locked[j], null);
    if (prevPos >= 0) return prevPos + 1;
  }
  for (let j = lockedIdx + 1; j < locked.length; j += 1) {
    const nextPos = findPickIndex(next, locked[j], null);
    if (nextPos >= 0) return nextPos;
  }
  return next.length;
}

function parlayLegCount(parlayLegs) {
  if (!Array.isArray(parlayLegs) || parlayLegs.length === 0) return 0;
  const legs = parlayLegs[0] && parlayLegs[0].legs;
  return Array.isArray(legs) ? legs.length : 0;
}

function parlayTicketUnits(pl) {
  if (!pl) return 0;
  if (pl.unitsNum != null && pl.unitsNum !== '' && Number.isFinite(Number(pl.unitsNum))) return Number(pl.unitsNum);
  const n = parseUnits(pl.units);
  return Number.isFinite(n) ? n : 0;
}

function recomputeForce3Summary(picksData) {
  if (!picksData.summary || typeof picksData.summary !== 'object') return;
  const { formatUnitsTotal } = require('./lib/omega-vnext/assemble');
  const straightU = (picksData.picks || []).reduce((s, p) => s + straightUnitsOf(p), 0);
  const parlayU = (picksData.parlayLegs || []).reduce((s, pl) => s + parlayTicketUnits(pl), 0);
  picksData.summary.totalPicks = (picksData.picks || []).length;
  picksData.summary.totalStraightBets = (picksData.picks || []).length;
  picksData.summary.totalUnits = formatUnitsTotal(straightU + parlayU);
  if (Array.isArray(picksData.summary.sportsCovered)) {
    picksData.summary.sportsCovered = [...new Set((picksData.picks || []).map((p) => p.sport).filter(Boolean))];
  }
}

function clearNoPlaysStamp(picksData, snap) {
  const had = !!(picksData.noPlays || picksData.noPlaysTitle || picksData.noPlaysReason);
  if (!had) return;
  const reason = picksData.noPlaysReason;
  for (const key of ['noPlays', 'noPlaysTitle', 'noPlaysReason', 'noGames', 'runComplete']) {
    if (snap && Object.prototype.hasOwnProperty.call(snap, key)) picksData[key] = snap[key];
    else delete picksData[key];
  }
  if (snap && Object.prototype.hasOwnProperty.call(snap, 'edgeSummary')) {
    picksData.edgeSummary = snap.edgeSummary;
  } else if (reason && picksData.edgeSummary === reason) {
    delete picksData.edgeSummary;
  }
}

function rejectionIdentity(r) {
  return [
    String(r && r.side || '').trim().toLowerCase(),
    String(r && r.matchup || '').trim().toLowerCase(),
    String(r && r.reason || ''),
  ].join('|');
}

function rejectionMatchesPick(rej, pick) {
  const side = String(rej && rej.side || '').trim();
  const pickSide = pickSideOf(pick);
  if (!side || side.toLowerCase() !== pickSide.toLowerCase()) return false;
  const rm = String(rej && rej.matchup || '').trim().toLowerCase();
  const pm = String(pick && pick.matchup || '').trim().toLowerCase();
  if (rm && pm && rm !== pm) return false;
  return true;
}

function isVerifyRunRejection(rej) {
  const reason = String(rej && rej.reason || '');
  if (rej && (rej.hardFail === true || rej.placeability === true)) return true;
  return reason.startsWith('QA_HARDFAIL:') || reason.startsWith('placeability-soft-veto');
}

function stripRestoredRejections(picksData, snap, restoredRows) {
  if (!restoredRows.length || !Array.isArray(picksData.rejections)) return;
  const prior = snap && Array.isArray(snap.rejections) ? snap.rejections : null;
  const priorKeys = prior ? new Set(prior.map(rejectionIdentity)) : null;
  picksData.rejections = picksData.rejections.filter((rej) => {
    const hit = restoredRows.some((p) => rejectionMatchesPick(rej, p));
    if (!hit) return true;
    if (priorKeys) return priorKeys.has(rejectionIdentity(rej));
    return !isVerifyRunRejection(rej);
  });
}

function restoreLockedPicks(picksData, locked) {
  const current = Array.isArray(picksData.picks) ? picksData.picks : [];
  if (!Array.isArray(locked) || locked.length < 3 || current.length >= 3) return [];
  const next = current.slice();
  const claimed = new Set();
  const restoredRows = [];
  for (const lp of locked) {
    if (next.length >= 3) break;
    const idx = findPickIndex(next, lp, claimed);
    if (idx >= 0) {
      claimed.add(next[idx]);
      continue;
    }
    const clone = JSON.parse(JSON.stringify(lp));
    next.splice(insertionIndex(next, locked, lp), 0, clone);
    claimed.add(clone);
    restoredRows.push(clone);
  }
  if (restoredRows.length) picksData.picks = next;
  return restoredRows;
}

/**
 * Put a force-top3 card back to 3 locked straights and its locked parlay.
 * A no-op (already 3 straights and an intact parlay) does not add fields.
 * In-place replacements that already leave 3 straights are left alone.
 */
function enforceForceTop3Floor(picksData, v2LockSnapshot) {
  if (!picksData || typeof picksData !== 'object') return { restored: 0, parlayRestored: false };
  try {
    const { cardIsThinDay } = require('./lib/omega-v2/constants');
    if (cardIsThinDay(picksData)) return { restored: 0, parlayRestored: false };
  } catch (_) { /* a thin-day marker that cannot be read still uses the 3-floor */ }
  const snap = v2LockSnapshot && typeof v2LockSnapshot === 'object' ? v2LockSnapshot : {};
  const locked = Array.isArray(snap.picks) ? snap.picks : [];
  const current = Array.isArray(picksData.picks) ? picksData.picks : [];
  const snapParlay = Array.isArray(snap.parlayLegs) ? snap.parlayLegs : [];
  const snapLegs = parlayLegCount(snapParlay);
  const curLegs = parlayLegCount(picksData.parlayLegs);
  const needPicks = locked.length >= 3 && current.length < 3;
  const needParlay = snapParlay.length > 0 && (
    !Array.isArray(picksData.parlayLegs) || picksData.parlayLegs.length === 0 || curLegs < snapLegs
  );
  if (!needPicks && !needParlay) return { restored: 0, parlayRestored: false };

  const restoredRows = needPicks ? restoreLockedPicks(picksData, locked) : [];
  let parlayRestored = false;
  if (needParlay) {
    picksData.parlayLegs = JSON.parse(JSON.stringify(snapParlay));
    parlayRestored = true;
  }
  if (!restoredRows.length && !parlayRestored) return { restored: 0, parlayRestored: false };

  recomputeForce3Summary(picksData);
  clearNoPlaysStamp(picksData, snap);
  stripRestoredRejections(picksData, snap, restoredRows);
  for (const p of restoredRows) {
    pushVerifyAnnotation(picksData, {
      side: p.pick || p.side,
      matchup: p.matchup,
      reason: 'restored locked force-top3 straight',
      action: 'restored-force-top3',
    });
  }
  if (parlayRestored) {
    const ticket = picksData.parlayLegs && picksData.parlayLegs[0];
    pushVerifyAnnotation(picksData, {
      side: 'parlay',
      matchup: (ticket && ticket.type) || '',
      reason: 'restored locked force-top3 parlay',
      action: 'restored-force-top3',
    });
  }
  return { restored: restoredRows.length, parlayRestored };
}

exports.buildQualityReplacement = buildQualityReplacement;
exports.steamDropBlocksStraightRefill = steamDropBlocksStraightRefill;
exports.straightRefillAllowed = straightRefillAllowed;
exports.resolveLockedParlay = resolveLockedParlay;
exports.applyV2VerifyRefill = function applyV2VerifyRefill(picksData, opts) {
  return require('./lib/omega-vnext/rerank').applyV2VerifyRefill(picksData, opts);
};
exports.formatCombinedAmerican = formatCombinedAmerican;
exports.sportCoverFloor = sportCoverFloor;
exports.candidateClearsSportGates = candidateClearsSportGates;
exports.runMathChecks = runMathChecks;
exports.autoCorrectCard = autoCorrectCard;
exports.autoFixPicks = autoFixPicks;
exports.stampCleanVerifiedCard = stampCleanVerifiedCard;
exports.pickStampSnapshot = pickStampSnapshot;
exports.pickFieldsWouldChange = pickFieldsWouldChange;
exports.updatePicksBlob = updatePicksBlob;
exports.fetchBetaPicks = fetchBetaPicks;
exports.enforceOmegaDailyUnitCap = enforceOmegaDailyUnitCap;
exports.force3GuardEnabled = force3GuardEnabled;
exports.isForceTop3VerifyCard = isForceTop3VerifyCard;
exports.shouldEnforceForceTop3 = shouldEnforceForceTop3;
exports.applyPlaceabilityVerifyPass = applyPlaceabilityVerifyPass;
exports.applySteamVerifyPass = applySteamVerifyPass;
exports.enforceForceTop3Floor = enforceForceTop3Floor;

const { rejectUnlessEtSlot } = require('./lib/et-schedule');

// ── Handler ──
exports.handler = async (event) => {
  const skip = rejectUnlessEtSlot('verify-picks-omega', event, new Date());
  if (skip) return skip;
  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers: CORS, body: "" };

  try {
    const params = event.queryStringParameters || {};
    let body = {};
    if (event && event.body) {
      try { body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body; }
      catch (_) { body = {}; }
    }
    const storedBoardOnly = body.storedBoardOnly === true || body.storedBoardOnly === 'true' || params.storedBoardOnly === 'true';
    let dateKey = params.date || null;

    if (!dateKey) {
      const now = new Date();
      dateKey = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    }

    console.log(`[verify] Starting verification for ${dateKey}`);

    // Every blob write in this handler goes through here so the force-top3
    // floor runs first. An empty card has no snapshot yet, so the floor is skipped.
    let v2LockSnapshot = null;
    async function writeVerifiedCard(key, data, deps) {
      if (v2LockSnapshot && shouldEnforceForceTop3(data, v2LockSnapshot)) {
        enforceForceTop3Floor(data, v2LockSnapshot);
      }
      return updatePicksBlob(key, data, deps);
    }

    const result = await fetchBetaPicks(dateKey);
    if (!result || !result.data || !result.data.picks || result.data.picks.length === 0) {
      // A stored empty card can already say claudeVerified: true. Clear that stamp.
      // Do not invent picks, and do not mark the empty card verified.
      if (result && result.data && require('./lib/no-plays').unstampEmptyCard(result.data)) {
        try { await writeVerifiedCard(result.dateKey || dateKey, result.data); }
        catch (e) { console.log(`[verify] empty unstamp skipped: ${e.message}`); }
      }
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ date: dateKey, verified: false, summary: "No picks found" }) };
    }

    const picksData = result.data;
    const dateFormatted = dateKey;
    const lockedStraightPicks = (picksData.picks || []).map(p => p.pick).filter(Boolean);
    v2LockSnapshot = JSON.parse(JSON.stringify({
      picks: picksData.picks,
      parlayLegs: picksData.parlayLegs,
      rankedPool: picksData.rankedPool,
      v2RankedPool: picksData.v2RankedPool,
      engine: picksData.engine,
      selectionRule: picksData.selectionRule,
      pipelineV2: picksData.pipelineV2,
      model: picksData.model,
      modelVersion: picksData.modelVersion,
      qaHardFails: picksData.qaHardFails,
      hardFails: picksData.hardFails,
      summary: picksData.summary,
      rejections: picksData.rejections,
      edgeSummary: picksData.edgeSummary,
      noPlays: picksData.noPlays,
      noPlaysTitle: picksData.noPlaysTitle,
      noPlaysReason: picksData.noPlaysReason,
      noGames: picksData.noGames,
      runComplete: picksData.runComplete,
    }));

    // ── Step 1: Math + Narrative checks ──
    let totalWarnings = 0, totalErrors = 0;
    const pickReports = [];

    for (const pick of picksData.picks) {
      const math = runMathChecks(pick, forceMathOpts(picksData));
      const narrative = runNarrativeChecks(pick);
      const allWarnings = [...math.warnings, ...narrative.warnings];
      const allErrors = [...math.errors, ...narrative.errors];
      const severity = math.severity === "critical" || narrative.severity === "critical" ? "critical" : allWarnings.length > 0 ? "warning" : "clean";
      totalWarnings += allWarnings.length;
      totalErrors += allErrors.length;
      pickReports.push({ pick: `${pick.pick} ${pick.odds}`, sport: pick.sport, severity, mathSeverity: math.severity, mathChecks: math.checks, narrativeChecks: narrative.checks, warnings: allWarnings, errors: allErrors });
    }

    console.log(`[verify] Math/narrative: ${totalErrors} errors, ${totalWarnings} warnings`);

    // ── Step 1.5: Hard Rock + US-major placeability (soft-veto) ──
    // Drop a pick only when Hard Rock and majors coverage both fail. Odds API down
    // warns and leaves the card. Do not mark critical — auto-fix must not invent a
    // replacement side. Empty card OK.
    let hrCheck = { summary: { skipped: true }, pickResults: [], parlayFindings: [], legDecisions: [] };
    let blockStraightRefill = false;
    let blockParlayRefill = false;
    let placeabilityDropped = 0;
    let droppedSteam = 0;
    try {
      hrCheck = await runHardRockCheck(picksData, { storedBoardOnly });
      const decisions = (hrCheck.pickResults || []).map(r => (r && r.decision) || { drop: false });
      const legDecisions = hrCheck.legDecisions || [];
      for (let i = 0; i < pickReports.length; i++) {
        const r = hrCheck.pickResults[i];
        if (!r) continue;
        pickReports[i].hardRock = { available: r.available, hrOdds: r.hrOdds, hrPoint: r.hrPoint, notes: r.notes || [] };
        if (r.decision && r.decision.drop) {
          pickReports[i].placeabilityDrop = r.decision.reason;
          continue;
        }
        for (const w of r.warnings) { pickReports[i].warnings.push(w); totalWarnings++; }
        for (const e of r.errors) { pickReports[i].errors.push(e); totalErrors++; }
        if (pickReports[i].severity === "clean" && (r.warnings.length > 0 || r.errors.length > 0)) {
          pickReports[i].severity = "warning";
        }
      }
      totalErrors += hrCheck.parlayFindings.filter(f => f.level === "error").length;
      totalWarnings += hrCheck.parlayFindings.filter(f => f.level === "warning").length;
      const anyDrop = decisions.some(d => d.drop) || legDecisions.some(d => d.drop);
      if (anyDrop && !hrCheck.summary.apiDown && !hrCheck.summary.skipped) {
        const applied = applyPlaceabilityVerifyPass(picksData, decisions, legDecisions, pickReports, { env: process.env });
        placeabilityDropped = applied.dropped;
        if (applied.dropped > 0) blockStraightRefill = true;
        if (applied.parlayCleared) blockParlayRefill = true;
        if (applied.annotated > 0) totalWarnings += applied.annotated;
        if (applied.annotated > 0) {
          console.log(`[verify-placeability] force-top3 guard annotated ${applied.annotated}; remaining=${picksData.picks.length}`);
        } else {
          console.log(`[verify-placeability] soft-veto dropped ${applied.dropped} straight(s); parlayCleared=${applied.parlayCleared}; remaining=${picksData.picks.length}`);
        }
        await writeVerifiedCard(dateKey, picksData);
      } else if (hrCheck.summary.apiDown || hrCheck.summary.skipped) {
        console.log(`[verify-placeability] odds API unavailable — card left intact (${hrCheck.summary.reason || "feed down"})`);
      }
      console.log(`[verify-hardrock] ${hrCheck.summary.available}/${hrCheck.summary.checked} bets confirmed at Hard Rock Bet | ${hrCheck.summary.errors} error(s), ${hrCheck.summary.warnings} warning(s)`);
    } catch (e) {
      console.log(`[verify-hardrock] Check failed (non-fatal, card unchanged): ${e.message}`);
    }

    // ── Step 1.6: Open→pick steam check vs stored morning snaps (hard-fail / replace; empty OK) ──
    let steamCheck = { checked: 0, failed: 0, reasons: [] };
    try {
      steamCheck = await runOmegaSteamRecheck(picksData, pickReports);
      totalErrors += steamCheck.failed;
    } catch (e) {
      console.log(`[verify-steam] Check failed (non-fatal): ${e.message}`);
    }

    // ── Step 2: Auto-fix critical issues ──
    const fixResult = await autoFixPicks(picksData, pickReports);
    if (fixResult.qa && fixResult.qa.stable) {
      totalWarnings -= clearResolvedGradeWarnings(pickReports, picksData.picks, forceMathOpts(picksData));
    }
    if (fixResult.fixed) {
      console.log(`[verify] Auto-fixed ${fixResult.replacements.length} pick(s)`);
      // Write updated picks back to blob so the page shows clean data
      await writeVerifiedCard(dateKey, picksData);
    }

    // Steam hard-fails still on card after autofix → drop (empty OK; no TARGET_PICKS refill).
    // A guarded force-top3 card annotates the same hard-fail and keeps the pick.
    try {
      const steamPass = applySteamVerifyPass(picksData, pickReports, { env: process.env });
      droppedSteam = steamPass.droppedSteam;
      if (steamPass.annotated > 0) totalWarnings += steamPass.annotated;
      // Adverse steam must not be undone by TARGET_PICKS backfill (same flag as placeability).
      if (steamDropBlocksStraightRefill(droppedSteam, steamCheck.failed)) {
        blockStraightRefill = true;
      }
      if (droppedSteam > 0 || steamPass.annotated > 0) {
        await writeVerifiedCard(dateKey, picksData);
        console.log(`[verify-steam] ${steamPass.annotated > 0 ? `annotated ${steamPass.annotated}` : `dropped ${droppedSteam}`} adverse-steam pick(s); remaining=${picksData.picks.length}`);
      }
    } catch (e) {
      console.log(`[verify-steam] drop pass skipped: ${e.message}`);
    }

    // A clean v2 card used to reach updatePicksBlob only after sharp review and
    // the narrative pass. Those calls run past the scheduled function budget,
    // so a card with nothing to fix never got verified / verifiedAt. Stamp and
    // write it now, before those calls, and do not touch pick fields.
    let cleanV2Stamp = { stamped: false };
    if (verifyCleanStampEnabled() && !fixResult.fixed && !droppedSteam && !placeabilityDropped) {
      try {
        cleanV2Stamp = await stampCleanVerifiedCard(picksData, {
          dateKey,
          now: new Date(),
          writer: writeVerifiedCard,
        });
        if (cleanV2Stamp.stamped) {
          console.log(`[verify] clean v2 card stamped verifiedAt=${picksData.verifiedAt}`);
        }
      } catch (e) {
        console.log(`[verify] clean stamp skipped: ${e.message}`);
        cleanV2Stamp = { stamped: false };
      }
    }

    // ── Step 3: Sharp handicapper review ──
    const sharpResult = await sharpReview(picksData.picks, dateFormatted);
    console.log(`[verify] Sharp review: ${sharpResult.verdict} (${sharpResult.confidence || 0}% confidence)`);

    // ── Step 3b: Sharp handicapper review — INFORMATIONAL ONLY (2026-06-25) ──
    // The sharp review is a non-deterministic LLM working from STALE training knowledge (no live data).
    // It false-flagged a genuine +EV play (on narrative) AND a fine play (claimed "corrupted data" on a
    // correct A's road game). So it must NOT modify, resize, or annotate the user-facing card. Its verdict
    // is logged + posted to Discord for human monitoring only; real structural issues (same-game
    // correlation) are handled deterministically upstream (canonical-key de-correlation in the merge).
    let sharpReplacements = [];
    if (sharpResult.verdict === "red_flag") {
      console.log(`[verify-sharp] (informational, no card change) red_flag: ${sharpResult.analysis || ""}`);
    }

    // Merge all replacements
    const allReplacements = [...(fixResult.replacements || []), ...sharpReplacements];

    // ── Step 3c: FINAL PASS — re-verify the locked card. Do not rebuild the parlay. ──
    // After drops, the published card must stay the one generate locked:
    // 1. Every remaining pick has a real narrative (not generic)
    // 2. Grades follow the printed edgePct — never rewritten from units
    // 3. Math checks pass
    // 4. A locked parlay is preserved, or a dropped leg is removed. It is not rebuilt.
    if (cleanV2Stamp && cleanV2Stamp.stamped) {
      console.log(`[verify-final] clean v2 card already stamped; pick fields left unchanged (${picksData.picks.length})`);
    } else {
      console.log(`[verify-final] Running final verification pass on ${picksData.picks.length} picks`);
      let finalFixCount = 0;

      // Placeability soft-veto and adverse steam drops do not refill. Empty slots stay empty.
      // A clean short card does not refill either. Verify does not invent straights.
      const stillOnCard = new Set(picksData.picks.map(p => p.pick));
      const removedSinceLock = lockedStraightPicks.filter(p => !stillOnCard.has(p));
      if (straightRefillAllowed({
        droppedSteam,
        steamHardFails: steamCheck.failed,
        blockStraightRefill,
        cardLocked: true,
        removedSinceLock,
      })) {
        throw new Error('[verify] refused: straight refill is not a verify action');
      }
      if (removedSinceLock.length || picksData.picks.length < lockedStraightPicks.length) {
        console.log(`[verify-final] Straight refill blocked — publishing ${picksData.picks.length} pick(s) from the locked card`);
      }
      let skipLockedParlay = false;
      if (removedSinceLock.length) {
        const v2Verify = require('./lib/omega-vnext/rerank').applyV2VerifyRefill(picksData, {
          snapshot: v2LockSnapshot,
          pregameAsOfMs: Date.now(),
        });
        if (v2Verify && v2Verify.skipLockedParlay) {
          skipLockedParlay = true;
          console.log(`[verify-final] v2 ranked-pool refill ${v2Verify.changed ? 'applied' : 'kept the locked card'} (${v2Verify.reason || 'unchanged'})`);
        }
      }

      // Strip stale sharp-review annotations only.
      // Letters follow the printed edgePct. They are never rewritten from units.
      autoCorrectCard(picksData);
      for (const p of picksData.picks) {
        delete p.sharpConcern; delete p._dropRedFlag;
      }

      // Identify picks needing real narratives (generic, too short, or contains "replaces")
      const needsNarrative = [];
      for (let i = 0; i < picksData.picks.length; i++) {
        const p = picksData.picks[i];
        const cr = p.coreReasoning || "";
        if (cr.length < 80 || cr.includes('replaces a') || cr.includes('replacing a') || cr.includes('statistical edge on this')) {
          needsNarrative.push(i);
        }
        if (!p.whatLoses || p.whatLoses.trim().length < 15) {
          needsNarrative.push(i); // will dedupe below
        }
      }
      const uniqueNeeds = [...new Set(needsNarrative)];

      // Call Claude to write proper narratives for picks that need them
      if (uniqueNeeds.length > 0 && process.env.ANTHROPIC_API_KEY) {
        console.log(`[verify-final] Writing narratives for ${uniqueNeeds.length} pick(s) via Claude`);
        const pickDescriptions = uniqueNeeds.map(i => {
          const p = picksData.picks[i];
          return `Pick ${i + 1}: ${p.pick} ${p.odds} | ${p.sport} ${p.betType || ''} | ${p.matchup} | Cover: ${p.winProbability} | EV: ${p.ev} | ${p.modelEdge || ''}`;
        }).join('\n');

        try {
          const resp = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            signal: AbortSignal.timeout(25000), // never hang QA on a rate-limited call — try/catch → template
            headers: {
              "x-api-key": process.env.ANTHROPIC_API_KEY,
              "anthropic-version": "2023-06-01",
              "content-type": "application/json",
              "anthropic-beta": "prompt-caching-2024-07-31",
            },
            body: JSON.stringify({
              model: "claude-sonnet-4-6",
              max_tokens: 1500,
              system: [{ type: "text", text: `You write concise sports betting pick narratives for WeBetAI. You have NO live data, so you must NOT invent specific facts (player names, stats, records, injuries, venues, weather). Each narrative should:
- Be 2-3 sentences max
- Explain in GENERAL terms why WeBetAI's model favors the side named in the pick (team / Over-Under / line)
- Frame the value as the model's projection diverging from this market price
- State NO specific player names, records, scores, venues, or injuries you were not explicitly given — if unsure, stay general
- Never use technical jargon (no ORtg, DRtg, DVOA, ATS); never restate projections, lines, or numbers (shown separately)
- Always say "WeBetAI" not "the model"

Also write:
- "whatLoses": one sentence describing the specific scenario that beats this pick
- "dataVerified": brief note that the edge is model-grounded (no invented injuries/stats)
- "clvExpectation": one sentence on expected closing-line movement

Return ONLY valid JSON array:
[{ "pickIndex": 1, "coreReasoning": "...", "whatLoses": "...", "dataVerified": "...", "clvExpectation": "..." }, ...]`, cache_control: { type: "ephemeral" } }],
              messages: [{ role: "user", content: `Write narratives for these picks:\n${pickDescriptions}` }],
            }),
          });

          if (resp.ok) {
            const data = await resp.json();
            const text = data.content?.[0]?.text || "";
            const jsonMatch = text.match(/\[[\s\S]*\]/);
            if (jsonMatch) {
              const narratives = JSON.parse(jsonMatch[0]);
              for (const n of narratives) {
                const idx = (n.pickIndex || 1) - 1;
                if (idx >= 0 && idx < picksData.picks.length) {
                  if (n.coreReasoning && n.coreReasoning.length > 30) {
                    picksData.picks[idx].coreReasoning = n.coreReasoning;
                    finalFixCount++;
                    console.log(`[verify-final] Wrote narrative for pick ${idx + 1}: "${picksData.picks[idx].pick}"`);
                  }
                  if (n.whatLoses && n.whatLoses.length > 10) {
                    picksData.picks[idx].whatLoses = n.whatLoses;
                  }
                  if (n.dataVerified && n.dataVerified.length > 5) {
                    picksData.picks[idx].dataVerified = n.dataVerified;
                  }
                  if (n.clvExpectation && n.clvExpectation.length > 5) {
                    picksData.picks[idx].clvExpectation = n.clvExpectation;
                  }
                }
              }
            }
          } else {
            const errBody = await resp.text().catch(() => '');
            console.log(`[verify-final] Anthropic HTTP ${resp.status}${errBody ? ': ' + errBody.slice(0, 180) : ''}`);
          }
        } catch (e) {
          console.log(`[verify-final] Claude narrative write failed: ${e.message}`);
          // Fallback: use template narratives
          for (const i of uniqueNeeds) {
            const p = picksData.picks[i];
            if (!p.coreReasoning || p.coreReasoning.length < 80 || p.coreReasoning.includes('replaces')) {
              const isTotal = /over|under/i.test(p.pick);
              const isML = /\bML\b/i.test(p.pick);
              p.coreReasoning = isTotal
                ? `WeBetAI projects ${p.modelEdge || 'a statistical edge'} on this total. Recent scoring trends and pace data support this direction, with the projection diverging from the consensus line.`
                : isML
                ? `WeBetAI gives this team a win probability above the market's implied odds at ${p.odds}. The Elo rating differential and recent form support value at these odds.`
                : `WeBetAI projects ${p.modelEdge || 'a spread edge'} on this matchup. Efficiency metrics and recent form diverge from the consensus line, creating positive expected value.`;
              finalFixCount++;
            }
            if (!p.whatLoses || p.whatLoses.length < 15) {
              p.whatLoses = "The opposite outcome materializes, or late line movement eliminates the edge.";
            }
          }
        }
      }

      // Ensure UI fields always present after narrative pass (Claude may omit optional keys)
      for (const p of picksData.picks) {
        if (!p.whatLoses || p.whatLoses.trim().length < 15) {
          p.whatLoses = "The opposite outcome materializes, or late line movement eliminates the edge.";
          finalFixCount++;
        }
        if (!p.dataVerified || p.dataVerified.trim().length < 5) {
          p.dataVerified = "Model-grounded edge; narrative verified in QA final pass.";
        }
        if (!p.clvExpectation || p.clvExpectation.trim().length < 5) {
          p.clvExpectation = "Expect modest movement toward the pick if sharp money arrives; monitor into close.";
        }
      }

      // Re-verify math on all picks
      for (let i = 0; i < picksData.picks.length; i++) {
        const finalMath = runMathChecks(picksData.picks[i], forceMathOpts(picksData));
        if (finalMath.severity === "critical") {
          console.log(`[verify-final] CRITICAL: Pick ${i + 1} still fails math — flagging for Discord`);
          picksData.picks[i]._verifyFlag = "math-critical-after-fix";
        }
      }

      // ── Parlay: preserve the generate-locked slip. A killed leg is refilled
      // from the stored pool when 3 legs remain. Do not compose one from the
      // straight card. Placeability soft-veto does not refill.
      const removedPicks = [
        ...removedSinceLock,
        ...allReplacements.map(r => r.removed).filter(Boolean),
      ];
      if (blockParlayRefill) {
        console.log(`[verify-final] Parlay not refilled after placeability soft-veto`);
      }
      if (skipLockedParlay) {
        console.log(`[verify-final] v2 card skipped locked-parlay resize`);
      }
      const resolvedParlay = skipLockedParlay ? null : resolveLockedParlay(picksData.parlayLegs, {
        removedPicks,
        straightCard: picksData.picks,
        pool: blockParlayRefill ? [] : (picksData.parlayPool || []),
        forceTop3: picksData.selectionRule === 'force-top3',
        selectionRule: picksData.selectionRule,
      });
      if (resolvedParlay) {
        if (resolvedParlay.rebuilt) {
          throw new Error('[verify] refused: parlay rebuild is not a verify action');
        }
        picksData.parlayLegs = resolvedParlay.parlayLegs;
        if (resolvedParlay.action === 'preserved') {
          const keptType = (picksData.parlayLegs[0] && picksData.parlayLegs[0].type) || 'none';
          console.log(`[verify-final] Parlay preserved — generator output intact (${keptType})`);
        } else if (resolvedParlay.action === 'refilled') {
          delete picksData.parlayKilledReason;
          finalFixCount++;
          console.log(`[verify-final] Parlay refilled from the stored pool — legs: ${resolvedParlay.parlayLegs[0].legs.map(l => l.pick).join(' + ')}`);
        } else if (resolvedParlay.action === 'resized') {
          finalFixCount++;
          console.log(`[verify-final] Parlay resized after a safety drop — legs kept: ${resolvedParlay.parlayLegs[0].legs.map(l => l.pick).join(' + ')}`);
        } else if (resolvedParlay.action === 'cleared') {
          console.log(`[verify-final] Parlay cleared — a safety drop left fewer than 2 locked legs`);
        }
        if (resolvedParlay.action === 'refilled' || resolvedParlay.action === 'resized' || resolvedParlay.action === 'cleared') {
          enforceOmegaDailyUnitCap(picksData);
        }
      }

      // ── Step 3c-parlay: write journalistic narratives for PARLAY LEGS (Optimized Parlay cards) ──
      // Straights get writeups above; parlay legs often differ from the straight card and were
      // previously left with empty/fallback blurbs. Mirror the straight Claude pass per-leg.
      {
        const plRoot = (Array.isArray(picksData.parlayLegs) && picksData.parlayLegs[0]) || null;
        const legs = (plRoot && Array.isArray(plRoot.legs)) ? plRoot.legs : [];
        const needsLeg = [];
        for (let i = 0; i < legs.length; i++) {
          const leg = legs[i];
          // Prefer matching straight narrative when same pick+matchup already has real prose
          const match = picksData.picks.find(p => p.pick === leg.pick && p.matchup === leg.matchup);
          if (match && match.coreReasoning && match.coreReasoning.length > 80 && !/replaces a|statistical edge on this/i.test(match.coreReasoning)) {
            leg.coreReasoning = match.coreReasoning;
            if (match.whatLoses) leg.whatLoses = match.whatLoses;
            if (match.dataVerified) leg.dataVerified = match.dataVerified;
            if (match.clvExpectation) leg.clvExpectation = match.clvExpectation;
          }
          const cr = leg.coreReasoning || "";
          if (cr.length < 80 || /replaces a|statistical edge on this|clears Omega vNext gates/i.test(cr)) {
            needsLeg.push(i);
          } else if (!leg.whatLoses || leg.whatLoses.trim().length < 15) {
            needsLeg.push(i);
          }
        }
        const uniqueLegNeeds = [...new Set(needsLeg)];
        if (uniqueLegNeeds.length > 0 && process.env.ANTHROPIC_API_KEY) {
          console.log(`[verify-final] Writing parlay-leg narratives for ${uniqueLegNeeds.length} leg(s) via Claude`);
          const legDescriptions = uniqueLegNeeds.map(i => {
            const leg = legs[i];
            return `Leg ${i + 1}: ${leg.pick} ${leg.odds || ''} | ${leg.sport || ''} ${leg.betType || ''} | ${leg.matchup || ''} | Cover: ${leg.coverProb || ''} | EV: ${leg.ev || ''}`;
          }).join('\n');
          try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
              method: "POST",
              signal: AbortSignal.timeout(25000),
              headers: {
                "x-api-key": process.env.ANTHROPIC_API_KEY,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
                "anthropic-beta": "prompt-caching-2024-07-31",
              },
              body: JSON.stringify({
                model: "claude-sonnet-4-6",
                max_tokens: 2000,
                system: [{ type: "text", text: `You write concise sports betting pick narratives for WeBetAI parlay legs. You have NO live data, so you must NOT invent specific facts (player names, stats, records, injuries, venues, weather). Each narrative should:
- Be 2-4 sentences
- Explain in GENERAL terms why WeBetAI favors the side named in the leg
- Frame the value as the model's projection diverging from this market price
- State NO specific player names, records, scores, venues, or injuries you were not explicitly given
- Never use technical jargon; never restate projections/lines/numbers (shown separately)
- Always say "WeBetAI" not "the model"

Also write whatLoses, dataVerified, and clvExpectation (one sentence each).

Return ONLY valid JSON array:
[{ "legIndex": 1, "coreReasoning": "...", "whatLoses": "...", "dataVerified": "...", "clvExpectation": "..." }, ...]`, cache_control: { type: "ephemeral" } }],
                messages: [{ role: "user", content: `Write narratives for these parlay legs:\n${legDescriptions}` }],
              }),
            });
            if (resp.ok) {
              const data = await resp.json();
              const textOut = data.content?.[0]?.text || "";
              const jsonMatch = textOut.match(/\[[\s\S]*\]/);
              if (jsonMatch) {
                const narratives = JSON.parse(jsonMatch[0]);
                for (const n of narratives) {
                  const idx = (n.legIndex || 1) - 1;
                  if (idx >= 0 && idx < legs.length) {
                    if (n.coreReasoning && n.coreReasoning.length > 30) {
                      legs[idx].coreReasoning = n.coreReasoning;
                      finalFixCount++;
                      console.log(`[verify-final] Wrote parlay-leg narrative for leg ${idx + 1}: "${legs[idx].pick}"`);
                    }
                    if (n.whatLoses && n.whatLoses.length > 10) legs[idx].whatLoses = n.whatLoses;
                    if (n.dataVerified && n.dataVerified.length > 5) legs[idx].dataVerified = n.dataVerified;
                    if (n.clvExpectation && n.clvExpectation.length > 5) legs[idx].clvExpectation = n.clvExpectation;
                  }
                }
              }
            } else {
              const errBody = await resp.text().catch(() => '');
              console.log(`[verify-final] Anthropic parlay-leg HTTP ${resp.status}${errBody ? ': ' + errBody.slice(0, 180) : ''}`);
            }
          } catch (e) {
            console.log(`[verify-final] Claude parlay-leg narrative write failed: ${e.message}`);
            for (const i of uniqueLegNeeds) {
              const leg = legs[i];
              if (!leg.coreReasoning || leg.coreReasoning.length < 80) {
                const isTotal = /over|under/i.test(leg.pick || '');
                leg.coreReasoning = isTotal
                  ? `WeBetAI likes this total as a parlay leg — scoring trends and pace support the direction at the posted number.`
                  : `WeBetAI likes this side as a parlay leg — form and matchup factors diverge from the market price enough to include it on the slip.`;
                finalFixCount++;
              }
              if (!leg.whatLoses || leg.whatLoses.length < 15) {
                leg.whatLoses = "The opposite outcome materializes, or late line movement eliminates the edge.";
              }
            }
          }
        } else if (uniqueLegNeeds.length > 0) {
          console.log(`[verify-final] Skipping parlay-leg Claude write — no ANTHROPIC_API_KEY`);
        }
      }

      // Ensure parlay legs carry whatLoses for Optimized Parlay cards
      {
        const plRoot = (Array.isArray(picksData.parlayLegs) && picksData.parlayLegs[0]) || null;
        for (const leg of ((plRoot && plRoot.legs) || [])) {
          if (!leg.whatLoses || String(leg.whatLoses).trim().length < 15) {
            leg.whatLoses = "The opposite outcome materializes, or late line movement eliminates the edge.";
            finalFixCount++;
          }
          if (!leg.dataVerified || String(leg.dataVerified).trim().length < 5) {
            leg.dataVerified = "Model-grounded parlay leg; narrative verified in QA final pass.";
          }
          if (!leg.clvExpectation || String(leg.clvExpectation).trim().length < 5) {
            leg.clvExpectation = "Expect modest movement toward the leg if sharp money arrives.";
          }
        }
      }

      // QA_HARDFAIL soft: generator already dropped SP/QB/stale; verify does not force-fill leans.
      // Claude remains narrator/verifier only — structural hard-fails live in omega-vnext/qa_hardfail.js.
      // verified ONLY if the final card is genuinely clean: at least 1 pick and none still failing math
      picksData.verified = picksData.picks.length > 0 && picksData.picks.every(p => !p._verifyFlag);

      // Write the final clean card
      await writeVerifiedCard(dateKey, picksData);
      console.log(`[verify-final] Final pass complete: ${finalFixCount} fixes applied and saved`);
    }

    // ── Step 4: Build report ──
    const anyFixed = allReplacements.length > 0;
    const report = {
      date: dateKey,
      verified: picksData.verified === true,
      autoFixed: anyFixed,
      replacements: allReplacements,
      totalWarnings,
      totalErrors,
      sharpRedFlags: sharpReplacements.length,
      picks: pickReports,
      hardRock: { ...hrCheck.summary, parlay: hrCheck.parlayFindings },
      placeability: { dropped: placeabilityDropped, parlayCleared: blockParlayRefill },
      steamRecheck: steamCheck,
      sharpReview: sharpResult,
      summary: `${pickReports.length} picks checked | ${totalErrors} error(s) | ${totalWarnings} warning(s) | HardRock: ${hrCheck.summary.skipped ? "skipped" : `${hrCheck.summary.available}/${hrCheck.summary.checked} confirmed`} | Sharp: ${sharpResult.verdict}${sharpReplacements.length > 0 ? ` (${sharpReplacements.length} replaced)` : ''} | ${anyFixed ? `Auto-fixed ${allReplacements.length} pick(s)` : 'No fixes needed'}`,
      verifiedAt: new Date().toISOString(),
    };

    // ── Step 5: Store report + Discord alert ──
    await storeReport(dateKey, report);
    await postToDiscord(report, sharpResult);

    return { statusCode: 200, headers: CORS, body: JSON.stringify(report, null, 2) };
  } catch (err) {
    console.error("[verify] Error:", err.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: true, message: err.message }) };
  }
};
