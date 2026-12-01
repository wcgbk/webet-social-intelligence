// generate-picks-omega-background.js
// v11.9.3-omega-no-nba-nhl — product: ALWAYS 3 straights + optimized 2-or-3 parlay (parlays = P&L).
// Soft MLB total diversity (prefer non-same-dir when alternatives exist), then fill to 3.
// Keep F5/UD/A's gates + Claude verify-only + chooseParlay2or3.
// (RL fail-closed if winProb missing) + bottom-club plus-money ML/RL ban.
// Fill-to-3 lean top-up restored. Football MAIN: predCLV ≥ 0 when present, max 1 slot.
// JS locks ≤3 then Claude verifies/narrates only those (web_search max_uses 5, one ~180s
// attempt). Multi-sport MAIN (MLB+NFL+CFB). Soccer stays disabled.
// ROLE: JS computes ALL projections/EV/Kelly AND locks diversified straights first.
// Claude is VERIFIER+NARRATOR on the locked ≤3 only (may news-veto / cut units ≤50%;
// cannot invent edges or rewrite the card). On Claude abort → keep JS picks + Haiku
// narrate with claudeVerified:false (no side-rewriting fallback). F5 still computed
// for analytics when cheap but ALLOW_F5_ON_CARD=false keeps it off published YES/parlay.
// Football projections are sport-specific — never apply MLB FIP/starter logic to NFL/CFB.
// Store: edge-picks-omega.
// v10.3 (2026-06-12), fitted on 428 graded REAL daily-run picks (never the backfilled backtest):
//   shrinkage calibration toward no-vig market price (K: total .30 / spread .35 / ML .50),
//   per-market total σ (NBA 18.5 / NHL 2.3 / MLB 4.3), Kelly ×50 sizing (grades live again),
//   EV floor 3% calibrated (lean 1.5%), soccer disabled (38.5% real-run), ML dogs capped +160,
//   stale sport multipliers removed, weather now recomputes EV/units, 2+ major books enforced.
// Key changes from v10.0: Quarter-Kelly (was Half), 8% EV floor (was 3%), Claude SELECTOR (was VERIFIER).
// Background function (15min timeout). Stores to "edge-picks-omega" Netlify Blob store.
// Alpha improvements over beta:
//   1. Model: claude-sonnet-4-6 (latest Sonnet)
//   2. Prompt caching on system prompt (~80% cost/latency reduction on Claude call)
//   3. Odds regions: us,us2,eu (broader line shopping, better consensus)
//   4. Blob store: edge-picks-omega (isolated from beta/production)

const SITE_ID = process.env.SITE_ID || "87d7bcd9-e95a-479c-bc44-6432a2ffc606";
const { bettoredgeFetch } = require("../bettoredge-auth");
const MODEL_VERSION = "v11.9.3-omega-no-nba-nhl";

// ── BETA system prompt: Claude as SELECTOR + NARRATOR (matches production role) ──
const THE_LOCK_V10_SYSTEM = `You are THE LOCK — WeBetAI's sports betting analyst. You VERIFY and NARRATE pre-locked picks. You do NOT select from a large candidate table, compute projections, probabilities, or Kelly sizing — the statistical model has already done this AND already locked the straight card via diversification.

YOUR INPUTS:
A small table of ≤3 JS-locked picks (already diversified across games/sports) with pre-computed edges, cover probabilities, Kelly units, and supporting team context.

YOUR JOB:
1. Use web search (sparingly — you have a tight search budget) to verify injury status, recent news, starting pitchers (MLB), QB status (NFL/NCAAF), outdoor weather, and recent form for EACH locked pick.
2. ACCEPT or REJECT each locked pick. Default is ACCEPT. Reject ONLY when web search reveals material disqualifying news after the data cutoff (see rejection rules). You do NOT choose replacement picks — JS will fill the next diversified YES if you reject.
3. Write 3-5 sentence coreReasoning narrative for each ACCEPTED pick.
4. You MAY reduce pre-computed Kelly units by up to 50% with justification. You MUST NOT increase units.
5. You MUST NOT invent new picks, swap sides, or override model direction.
6. You MUST NOT recompute edges or probabilities.
7. Always say "WeBetAI" instead of "the model" or "our model" in narratives.
8. Do NOT apply baseball starter/FIP logic to football picks.

REJECTION RULES (rare — only with verified news):
- Star player ruled out / downgraded after data cutoff
- Starting pitcher change (MLB) not reflected in the table
- QB ruled out / downgraded (NFL / NCAAF) when the projection depends on him
- Severe weather for outdoor sports that materially changes the edge
- Material lineup or coaching change
- Put rejected locked picks in the rejections array with candidateRank + specific web-search reason. Do NOT invent bookkeeping "not selected" rows for accepted picks.

NARRATIVE RULES (for coreReasoning field):
- DO NOT write a projection/line/edge sentence. The system will prepend the correct math automatically.
- Your narrative must argue IN FAVOR of the pick side. If the pick is "Team X +17.5", explain why Team X covers that spread — NOT why the opponent wins.
- Start your coreReasoning with your first supporting fact — a verified insight from web search.
- Support with 2-3 distinct verified facts (form, injuries, rest, matchup factor).
- End with value statement explaining why the odds offer value.
- Max 5 sentences. No padding. No duplicate stats.
- DO NOT restate projections, lines, edges, cover probabilities, or any numbers from the candidate table.
- RECORDS & SPLITS: Cite team win-loss records and home/road records ONLY from the "Records (ESPN, authoritative)" line. Never state a record from web search or memory.
- NEVER lead with negative data about the team you're picking.
- NEVER use technical jargon like ORtg, DRtg, pace numbers, DVOA, ATS, or advanced stat abbreviations.
- GROUNDING (critical): every specific you state must come from web search THIS run or the table. If you cannot verify a specific, describe the edge generally instead.

OUTPUT FORMAT — Return ONLY valid JSON (no text before or after the JSON):
{
  "selections": [
    {
      "candidateRank": 1,
      "adjustedUnits": "1.0u",
      "unitAdjustmentReason": "",
      "coreReasoning": "Start with a supporting fact, not projections...",
      "whatLoses": "One sentence — the specific scenario that beats this pick.",
      "dataVerified": "Brief note on what data you verified via web search.",
      "clvExpectation": "Your expectation for closing line movement."
    }
  ],
  "rejections": [
    { "candidateRank": 2, "reason": "Specific web-search disqualifier (only if rejecting a locked pick)." }
  ],
  "edgeSummary": "1-2 sentence editorial-style Daily Edge Summary. Write it like a sharp sports analyst for a general audience — confident, specific, compelling. Reference actual matchups and WHY the edge exists. Use 'WeBetAI' not 'the model'. No advanced stat abbreviations — plain English only."
}`;

// ── Sport keys for The Odds API ──
// NBA/NHL: OFF until regular season tip-off (founder 2026-09-20). Preseason junk was landing on MAIN.
const ENABLE_NBA_NHL = false;
const ODDS_SPORTS = [
  ...(ENABLE_NBA_NHL ? ["basketball_nba", "icehockey_nhl"] : []),
  // "basketball_ncaab", // v10.1: disabled — 48.7% accuracy, -7.0% ROI in backtest. Re-enable next season.
  "baseball_mlb",
  "americanfootball_nfl",
  "americanfootball_ncaaf",
  "soccer_epl",
  "soccer_spain_la_liga",
  "soccer_italy_serie_a",
  "soccer_germany_bundesliga",
  "soccer_france_ligue_one",
  "soccer_usa_mls",
  "soccer_uefa_champs_league",
  "soccer_uefa_europa_league",
  "soccer_uefa_europa_conference_league",
];

// ── ESPN sport/league slugs ──
const ESPN_LEAGUES = [
  ...(ENABLE_NBA_NHL ? [
    { sport: "basketball", league: "nba", label: "NBA", homeAdv: 100, kFactor: 20, baseElo: 1500 },
    // NHL: kFactor=6 per FiveThirtyEight methodology (high luck sport, low-count discrete events).
    // homeAdv=50 per published NHL Elo calibration (Neil Paine / FiveThirtyEight).
    { sport: "hockey", league: "nhl", label: "NHL", homeAdv: 50, kFactor: 6, baseElo: 1500 },
  ] : []),
  // { sport: "basketball", league: "mens-college-basketball", label: "NCAAB", homeAdv: 120, kFactor: 32, baseElo: 1500 }, // v10.1: disabled

  // MLB: kFactor=4 per FiveThirtyEight (highest luck component in major team sports).
  // homeAdv=24 ELO pts per FiveThirtyEight MLB calibration (~53.4% win prob for equal teams at home).
  { sport: "baseball", league: "mlb", label: "MLB", homeAdv: 24, kFactor: 4, baseElo: 1500 },
  // NFL HFA ~48–55 Elo pts (~2.5 pts ATS). CFB HFA larger (~55–70 Elo / ~3.0 pts).
  { sport: "football", league: "nfl", label: "NFL", homeAdv: 50, kFactor: 20, baseElo: 1500 },
  { sport: "football", league: "college-football", label: "NCAAF", homeAdv: 65, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "eng.1", label: "EPL", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "esp.1", label: "La Liga", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "ita.1", label: "Serie A", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "ger.1", label: "Bundesliga", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "fra.1", label: "Ligue 1", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "usa.1", label: "MLS", homeAdv: 80, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "uefa.champions", label: "UCL", homeAdv: 60, kFactor: 24, baseElo: 1500 },
  { sport: "soccer", league: "uefa.europa", label: "Europa", homeAdv: 60, kFactor: 24, baseElo: 1500 },
];

// ── Sport-specific standard deviations for edge → probability conversion ──
// Based on empirical game margin distributions (FiveThirtyEight / academic research):
// NBA: ~11-12 pts (use 12 — slightly conservative, reduces false confidence)
// NHL: ~1.6 goals (was 1.2 — too low, inflated z-scores by ~30%. Corrected to 1.6.)
// MLB: ~2.8 runs (empirical SD from Baseball Reference; was 2.5 — slightly low)
// Soccer: 1.5 goals (draw-compressed distribution; 1.0 was too tight)
const SPORT_STD_DEVS = { NBA: 12, NCAAB: 11, NHL: 1.6, MLB: 2.8, NFL: 13.2, NCAAF: 16.0, EPL: 1.5, "La Liga": 1.5, "Serie A": 1.5, Bundesliga: 1.5, "Ligue 1": 1.5, MLS: 1.5, UCL: 1.5, Europa: 1.5 };
// v10.3: game-total distributions are wider than margin distributions — totals must use their own σ.
// Empirical full-game total SDs: NBA ~18.5, NCAAB ~17, NHL ~2.3 goals, MLB ~4.3 runs.
// Previously totals reused the margin σ, inflating total z-scores (and cover probs) by ~40-50%.
const SPORT_TOTAL_STD_DEVS = { NBA: 18.5, NCAAB: 17, NHL: 2.3, MLB: 4.3, NFL: 10.0, NCAAF: 12.5, EPL: 1.9, "La Liga": 1.9, "Serie A": 1.9, Bundesliga: 1.9, "Ligue 1": 1.9, MLS: 1.9, UCL: 1.9, Europa: 1.9 };

// MLB park factors (2024-25 run environment; 100 = neutral, >100 hitter-friendly). Ported from the
// F5 machine. Applied DAMPENED (x0.5) to the full-game total so we don't double-count the home park
// (a team's R/G already reflects its home games) and don't reintroduce the Over-bias.
// Derive a geocodable city from a team's full name: strip the nickname (multi-word
// nicknames included) rather than keeping it. "Athletics" has no city in its name.
const MLB_MULTIWORD_NICKS = ["Red Sox", "White Sox", "Blue Jays"];
const MLB_CITY_OVERRIDES = { "Athletics": "Sacramento" };
function mlbCityFromTeam(name) {
  const n = String(name || "").trim();
  if (MLB_CITY_OVERRIDES[n]) return MLB_CITY_OVERRIDES[n];
  for (const nick of MLB_MULTIWORD_NICKS) {
    if (n.endsWith(nick)) return n.slice(0, -nick.length).trim() || n;
  }
  const parts = n.split(" ");
  return parts.length > 1 ? parts.slice(0, -1).join(" ") : n;
}

const MLB_PARK_FACTORS = {
  "Coors Field": 114, "Great American Ball Park": 108, "Fenway Park": 106, "Globe Life Field": 105,
  "Wrigley Field": 104, "Citizens Bank Park": 104, "Yankee Stadium": 103, "Camden Yards": 102,
  "Chase Field": 101, "Guaranteed Rate Field": 101, "Minute Maid Park": 101, "Kauffman Stadium": 100,
  "Angel Stadium": 100, "American Family Field": 100, "Busch Stadium": 99, "Target Field": 99,
  "Nationals Park": 99, "Progressive Field": 98, "Truist Park": 98, "Comerica Park": 97,
  "PNC Park": 97, "Dodger Stadium": 97, "Citi Field": 96, "loanDepot park": 96, "Rogers Centre": 96,
  "T-Mobile Park": 95, "Tropicana Field": 95, "Oakland Coliseum": 95, "Oracle Park": 94, "Petco Park": 93,
  // 2025/26 venue-rename aliases — the lookup is exact-key, so renamed parks silently lost
  // their factors (audit backlog, fixed for omega 2026-08-22). Same park, same factor:
  "Daikin Park": 101,                    // renamed Minute Maid Park
  "Rate Field": 101,                     // renamed Guaranteed Rate Field
  "Oriole Park at Camden Yards": 102,    // ESPN's verbose form of Camden Yards
  "George M. Steinbrenner Field": 103,   // Rays temp home — Yankee Stadium dimensional clone
};

// ── F5 (First-Five-Innings) market support — Stage 2 consolidation (2026-06-25) ──────────────
// F5 used to be a SEPARATE function (generate-picks-mlb-background.js) bolted onto this card via a
// post-run merge → timing chain, two-store drift, cross-machine de-corr bug. Now F5 is just-another
// -market: fetched per-MLB-game in attachF5Odds() (F5 keys are ONLY on the per-event odds endpoint;
// the bulk /odds call rejects them), hung on the consensus entry as gameData.f5, and emitted as
// candidates in computeEdgeTable's MLB loop — same pool, same selection/sizing/de-corr/QA. Because
// F5 now shares the full-game matchup format, same-game de-correlation is automatic (the old bug
// was two machines formatting the matchup string differently). F5 is UNVALIDATED (forward-CLV only),
// so it stays disciplined: ×0.5 EV discount (ranking + floor), max 2 slots, 1u sizing cap.
const F5_ODDS_MARKETS = "h2h_1st_5_innings,spreads_1st_5_innings,totals_1st_5_innings";
const F5_EV_DISCOUNT = 0.5;  // halve the edge for ranking + the EV floor — unvalidated market
const F5_MAX_SLOTS = 2;      // at most 2 F5 candidates may enter the pool per slate
const F5_UNIT_CAP = 1.0;     // never stake an F5 leg above a validated full-game play
// Calibration caps mirror the F5 function's COVER_PROB_CAPS — sharp models top out ~55-60% hit rate.
const F5_COVER_PROB_CAPS = { "F5 Moneyline": 0.60, "F5 Total": 0.60, "F5 Run Line": 0.57 };
// F5 ML UNDERDOGS (+money) are a proven bleed: −21% ROI on n=134 (ESPN-graded, 2026). F5 is a
// starting-pitcher market the book prices efficiently; the model's "live dog" edge is phantom.
// Skip plus-money F5 ML sides entirely. (F5 favorites — rare — and F5 totals/RL are unaffected.)
const F5_SKIP_ML_UNDERDOG = true;
// v11.2: F5 stays computed for analytics / CLV diagnostics when Odds API F5 lines are cheap
// to attach, but MUST NOT enter the published Omega MAIN card (straights or parlays).
// Rockies/Coors-style spots historically soft + unvalidated forward-CLV only.
const ALLOW_F5_ON_CARD = false;
function isF5Candidate(c) {
  if (!c) return false;
  if (c.source === "F5") return true;
  const m = String(c.market || c.betType || "");
  return /^F5\b/i.test(m) || /\bF5\b/i.test(String(c.side || c.pick || ""));
}
function allowOnOmegaCard(c) {
  return ALLOW_F5_ON_CARD || !isF5Candidate(c);
}
// Full-game MLB moneyline underdogs with calibrated coverProb < 0.50 (Athletics/Rockies-style
// longshots that rank high on EV at ~40–42% cover). Totals and favorite ML/RL are unaffected.
// F5 is gated separately via ALLOW_F5_ON_CARD / F5_SKIP_ML_UNDERDOG.
const UNDERDOG_ML_MIN_COVER_PROB = 0.50;
const UNDERDOG_ML_COVER_REJECT_REASON = "underdog ML coverProb < 0.50";
// Full-game MLB underdog run lines (picked side receiving +runs, typically +1.5).
// Killing UD ML hops to the same dog's +1.5, which routinely calibrates ~54% cover even
// when the model has them losing (2026-09-09 Athletics +1.5: RL cover 54–55% after ML 41%
// was gated). Same 0.50 / ≤0.499 floors: RL coverProb, and model winProb when present.
const UNDERDOG_RL_MIN_COVER_PROB = 0.50;
const UNDERDOG_RL_COVER_REJECT_REASON = "underdog RL coverProb < 0.50";
const UNDERDOG_RL_MIN_WIN_PROB = 0.50;
const UNDERDOG_RL_WIN_REJECT_REASON = "underdog RL winProb < 0.50";
const UNDERDOG_RL_WIN_MISSING_REASON = "underdog RL winProb missing";
// Bottom-quartile MLB clubs: never emit plus-money ML or underdog RL, even if EV is juicy.
const MLB_BOTTOM_CLUB_REJECT_REASON = "Athletics/Rockies banned from published card (any market)";
// Product 2026-09-15: ALWAYS fill 3 straights + optimized parlay (parlays drive P&L).
const LEAN_PAD_TO_THREE = true;
// Soft diversity only: prefer non-same-dir MLB totals first; still fill to 3 with Overs if needed.
const SOFT_DIVERSIFY_MLB_TOTALS = true;
const FOOTBALL_MAIN_MAX_SLOTS = 1;
function candidateAmericanOdds(c) {
  if (!c) return null;
  if (typeof c.odds === "number" && Number.isFinite(c.odds)) return c.odds;
  if (typeof c.odds === "string") {
    const n = parseInt(c.odds, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function numericCoverProb(c) {
  if (!c) return 0;
  const v = c.coverProb;
  if (typeof v === "number" && Number.isFinite(v)) return v > 1 ? v / 100 : v;
  if (typeof v === "string") {
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return 0;
    return n > 1 ? n / 100 : n;
  }
  return 0;
}
function isFullGameUnderdogML(c) {
  if (!c) return false;
  if (isF5Candidate(c)) return false;
  if (String(c.sport || "") !== "MLB") return false;
  const market = String(c.market || c.betType || "");
  if (!/moneyline/i.test(market)) return false;
  const odds = candidateAmericanOdds(c);
  return odds != null && odds > 0;
}
function passesUnderdogMlCoverGate(c) {
  if (!isFullGameUnderdogML(c)) return true;
  const cp = numericCoverProb(c);
  // Must be ≥ 0.50. Treat ≤0.499 the same as <0.50 (rounding-safe).
  if (cp <= 0.499) return false;
  return cp >= UNDERDOG_ML_MIN_COVER_PROB;
}
function pickedSpreadNumber(c) {
  if (!c) return null;
  const text = String(c.side || c.pick || "");
  const m = text.match(/([+-]\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}
function isMlbRunLineMarket(c) {
  const market = String(c.market || c.betType || "");
  return /run\s*line/i.test(market) || /^spread$/i.test(market);
}
function isFullGameUnderdogRL(c) {
  if (!c) return false;
  if (isF5Candidate(c)) return false;
  if (String(c.sport || "") !== "MLB") return false;
  if (!isMlbRunLineMarket(c)) return false;
  const line = pickedSpreadNumber(c);
  return line != null && line > 0;
}
function numericWinProb(v) {
  if (v == null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v > 1 ? v / 100 : v;
  if (typeof v === "string") {
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return null;
    return n > 1 ? n / 100 : n;
  }
  return null;
}
function pickedTeamIsHome(c) {
  const text = String(c.side || c.pick || "").toLowerCase().trim();
  const home = String(c.homeTeam || "").toLowerCase().trim();
  const away = String(c.awayTeam || "").toLowerCase().trim();
  if (home && text.startsWith(home)) return true;
  if (away && text.startsWith(away)) return false;
  return null;
}
function pickedTeamWinProb(c) {
  if (!c) return null;
  const hw = numericWinProb(c.homeWinProb);
  if (hw == null) return null;
  const isHome = pickedTeamIsHome(c);
  if (isHome == null) return null;
  return isHome ? hw : (1 - hw);
}
function passesUnderdogRlCoverGate(c) {
  if (!isFullGameUnderdogRL(c)) return true;
  const cp = numericCoverProb(c);
  if (cp <= 0.499) return false;
  return cp >= UNDERDOG_RL_MIN_COVER_PROB;
}
function passesUnderdogRlWinGate(c) {
  if (!isFullGameUnderdogRL(c)) return true;
  const wp = pickedTeamWinProb(c);
  if (wp == null) return false; // fail closed — missing winProb is a reject
  if (wp <= 0.499) return false;
  return wp >= UNDERDOG_RL_MIN_WIN_PROB;
}
function isMlbBottomClubName(name) {
  const s = String(name || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return false;
  return /\bathletics\b/.test(s) || /\brockies\b/.test(s);
}
function pickedTeamNameFromSide(c) {
  return String(c.side || c.pick || "")
    .replace(/\s+F5\s+ML\s*$/i, "")
    .replace(/\s+ML\s*$/i, "")
    .replace(/\s+[+-]\d+(?:\.\d+)?\s*$/i, "")
    .trim();
}
function passesBottomClubBan(c) {
  // Founder 2026-09-17: no Athletics/Rockies on published cards — any market (ML/RL/total/F5).
  if (!c) return true;
  if (String(c.sport || "") !== "MLB") return true;
  const blob = [c.side, c.pick, c.matchup, c.homeTeam, c.awayTeam].map(x => String(x || "")).join(" ");
  if (isMlbBottomClubName(blob)) return false;
  return true;
}
function publishedCardRejectionReason(c) {
  if (!ENABLE_NBA_NHL && c && (c.sport === "NBA" || c.sport === "NHL")) {
    return "NBA/NHL disabled on Omega until regular season";
  }
  if (!allowOnOmegaCard(c)) {
    return "F5 disabled on Omega MAIN card (ALLOW_F5_ON_CARD=false) — computed for analytics only.";
  }
  if (!passesUnderdogMlCoverGate(c)) return UNDERDOG_ML_COVER_REJECT_REASON;
  if (!passesUnderdogRlCoverGate(c)) return UNDERDOG_RL_COVER_REJECT_REASON;
  if (!passesUnderdogRlWinGate(c)) {
    return pickedTeamWinProb(c) == null ? UNDERDOG_RL_WIN_MISSING_REASON : UNDERDOG_RL_WIN_REJECT_REASON;
  }
  if (!passesBottomClubBan(c)) return MLB_BOTTOM_CLUB_REJECT_REASON;
  return null;
}
function allowOnPublishedCard(c) {
  if (!ENABLE_NBA_NHL && c && (c.sport === "NBA" || c.sport === "NHL")) return false;
  return allowOnOmegaCard(c) && passesUnderdogMlCoverGate(c) && passesUnderdogRlCoverGate(c) && passesUnderdogRlWinGate(c) && passesBottomClubBan(c);
}
function shouldLeanPadToThree(currentCount) {
  return LEAN_PAD_TO_THREE && (currentCount || 0) < 3;
}
function mlbTotalDirection(c) {
  if (!c || String(c.sport || "") !== "MLB") return null;
  const market = String(c.market || c.betType || "");
  if (!/total/i.test(market)) return null;
  const side = String(c.side || c.pick || "");
  if (/^Over\b/i.test(side)) return "over";
  if (/^Under\b/i.test(side)) return "under";
  return null;
}
function countSameDirMlbTotals(selected, dir) {
  if (!dir) return 0;
  return (selected || []).filter(x => mlbTotalDirection(x) === dir).length;
}
// US-regulated books only (mirror of the F5 function's US_BOOKS) — only surface placeable F5 lines.
const F5_US_BOOKS = new Set([
  "draftkings", "fanduel", "betmgm", "caesars", "williamhill_us", "espnbet", "betrivers", "fanatics",
  "hardrockbet", "hardrockbet_oh", "ballybet", "fliff", "bet365", "pointsbetus", "wynnbet", "superbook",
]);
// Top major US books — the TIGHT set for F5 consensus + the bettability guard (Ben-confirmed 2026-06-27).
// Excludes fringe/defunct books (bet365 intl-leaning, WynnBet, SuperBook, Barstool). Hard Rock included.
const TOP_US_BOOKS = new Set([
  "draftkings", "fanduel", "betmgm", "caesars", "espnbet",
  "betrivers", "fanatics", "hardrockbet", "hardrockbet_oh",
]);
// Numeric median of American odds. Robust to a lone off-market outlier (e.g. a +155 when the field
// is -120): the outlier sorts to the tail and never becomes the median.
function medianAmerican(prices) {
  const s = (prices || []).filter(p => Number.isFinite(p)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

// Min edge thresholds: amount of point/goal/run disagreement before a candidate is evaluated.
// MLB: 0.5 runs (matches beta — 0.2 was noise-level, below model resolution for run lines)
// NHL: 0.4 goals (0.25 was too loose given puck line is fixed ±1.5)
// NBA: 2.0 pts (Finals-era tight lines; EV floor handles the rest)
const SPORT_MIN_EDGE = { NBA: 2.0, NCAAB: 2.0, NHL: 0.4, MLB: 0.5, NFL: 2.0, NCAAF: 2.5, EPL: 0.25, "La Liga": 0.25, "Serie A": 0.25, Bundesliga: 0.25, "Ligue 1": 0.25, MLS: 0.25, UCL: 0.25, Europa: 0.25 };

// v10.3: hardcoded sport Kelly multipliers REMOVED. They came from the backfilled backtest,
// and the real daily-run record (Mar 19 – Jun 12, 428 graded straights) contradicts both:
//   NBA 63.3% / +23.2% ROI (n=289) — was penalized 0.85x
//   NHL 53.4% / +6.8% ROI (n=202) — was boosted 1.30x
// Sport tilt is now handled by the data-driven layers (CLV feedback + self-optimize), not constants.
const SPORT_KELLY_MULT = {};

// ── SITUATIONAL FLAGS ──

// Playoff race thresholds by sport (games behind playoff cutoff to be considered "eliminated")
// These are approximate — a team 10+ games back in April is effectively done
const ELIMINATION_THRESHOLDS = {
  NBA: { totalGames: 82, eliminatedWinPct: 0.35, contendingWinPct: 0.55 },
  NHL: { totalGames: 82, eliminatedWinPct: 0.38, contendingWinPct: 0.55 },
  MLB: { totalGames: 162, eliminatedWinPct: 0.38, contendingWinPct: 0.52 },
  NCAAB: null, // tournament-based, not applicable
};

// Parse record string "25-53" or "32-31-12" (NHL with OTL) into win percentage
function parseRecord(recordStr) {
  if (!recordStr) return null;
  const parts = recordStr.split("-").map(Number);
  if (parts.length < 2 || parts.some(isNaN)) return null;
  const wins = parts[0];
  const losses = parts[1];
  const otl = parts[2] || 0; // NHL overtime losses
  const total = wins + losses + otl;
  if (total === 0) return null;
  return { wins, losses, otl, total, winPct: wins / total };
}

// Determine situational flag for a team based on record
// Returns: "eliminated" | "contending" | "neutral"
function getSituationalFlag(recordStr, sport) {
  const thresholds = ELIMINATION_THRESHOLDS[sport];
  if (!thresholds) return "neutral";
  const record = parseRecord(recordStr);
  if (!record) return "neutral";

  // Only apply late in season (team has played 70%+ of games)
  const seasonProgress = record.total / thresholds.totalGames;
  if (seasonProgress < 0.70) return "neutral";

  if (record.winPct <= thresholds.eliminatedWinPct) return "eliminated";
  if (record.winPct >= thresholds.contendingWinPct) return "contending";
  return "neutral";
}

// ── Narrative quality check + regeneration ─────────────────────────────────
// Detects picks with raw technical reasoning (auto-substituted, stats-dump, etc.)
// and calls Claude Haiku to write proper journalistic context before storing.

function needsNarrativeRegen(pick) {
  const r = (pick.coreReasoning || '').trim();
  return (
    r.length < 40 ||
    r.includes('Auto-substituted') ||
    r.includes('system-substituted') ||
    r.startsWith('Model edge:') ||
    r.includes('auto-generated') ||
    r.includes('Auto-generated') ||
    r.includes('Thin-slate Lean') ||
    r.includes('Claude narrative unavailable')
  );
}

async function generatePickNarrative(pick, apiKey) {
  const prompt = `Write 2-3 sentences of sharp, journalistic betting analysis for this pick. Be specific — name the actual edge, the key matchup factor, and the primary risk. No markdown, no bullet points, plain text only. Under 75 words.

${pick.sport} | ${pick.matchup}
Pick: ${pick.pick} | Odds: ${pick.odds} | Win Prob: ${pick.winProbability} | Edge: ${pick.edgePct}
${pick.modelEdge || ''}
Units: ${pick.units}`;

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 200, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data.content?.[0]?.text?.trim() || null;
  } catch (e) {
    console.error(`[v10-narrative] Haiku call failed: ${e.message}`);
    return null;
  }
}

async function validateAndEnhanceNarratives(picks, apiKey) {
  const toFix = picks.filter(p => needsNarrativeRegen(p));
  if (toFix.length === 0) return;
  console.log(`[v10-narrative] ${toFix.length} pick(s) need narrative enhancement`);
  await Promise.all(toFix.map(async (p) => {
    const narrative = await generatePickNarrative(p, apiKey);
    if (narrative) {
      p.coreReasoning = narrative;
      // Clear the internal implementation marker — users shouldn't see it
      if (p.dataVerified === 'system-substituted') p.dataVerified = 'model-selected';
      console.log(`[v10-narrative] Narrative written for: ${p.pick}`);
    } else {
      // Fallback: clean up the raw text so at minimum it's not jarring to read
      p.coreReasoning = `WeBetAI model projects ${p.winProbability} win probability vs ${p.edgePct} implied edge at ${p.odds}. ${p.modelEdge || ''}`.replace(/\s+/g, ' ').trim();
    }
  }));
}

// ── STREAK-ADJUSTED ELO DECAY ──
// A team on a long losing streak is performing below their season Elo.
// Temporarily decay Elo to reflect current form, not full-season average.
// Decay is symmetric: winning streaks get a boost.
// Factor: 8 Elo points per game in streak beyond 3 games (NBA scale)
const STREAK_ELO_DECAY = { NBA: 8, NHL: 5, NCAAB: 10, MLB: 4, NFL: 6, NCAAF: 8 };

function getStreakEloAdjustment(streak, sport) {
  const perGame = STREAK_ELO_DECAY[sport] || 5;
  const absStreak = Math.abs(streak);
  if (absStreak <= 3) return 0; // normal variance, no adjustment
  // Adjustment kicks in after 3 games, grows linearly
  const extra = absStreak - 3;
  const adj = extra * perGame;
  // Losing streak = negative adjustment, winning streak = positive
  return streak < 0 ? -adj : adj;
}
const LEAGUE_AVG_DRTG = { NBA: 112.0, NCAAB: 100.0, NHL: 100.0 };

// ── Edge discount curve: diminishing returns on large edges ──
// When the model disagrees with the market by more than 1.0 std dev, the probability
// that the MODEL is wrong increases. Log-compress to reflect this.
// Threshold raised from 0.5 to 1.0 — backtest shows 10-15pt NBA edges (0.8-1.25 std devs)
// are the sweet spot at 57.1% accuracy. The old 0.5 threshold was penalizing winners.
function applyEdgeDiscount(rawEdge, std) {
  const edgeInStdDevs = rawEdge / std;
  if (edgeInStdDevs <= 1.0) return rawEdge; // moderate disagreement — trust the model
  // Log compression above 1.0 std dev: curve penalizes large market disagreements
  const excess = edgeInStdDevs - 1.0;
  const discounted = 1.0 + Math.log(1 + excess) * 0.7;
  return discounted * std;
}

// ── REST DIFFERENTIAL SYSTEM (replaces flat B2B) ──
// Elite models quantify rest advantage as a sliding scale, not binary.
// Research shows: 3+ days rest vs B2B = ~3pt NBA spread adjustment.
// Time zone crossings add fatigue for traveling teams.
const REST_POINT_ADJUSTMENT = {
  // restDiff (home - away days rest) → point adjustment favoring more-rested team
  // Positive = home has rest advantage, negative = away has rest advantage
  NBA: { perDayDiff: 1.0, maxAdj: 3.5, b2bPenalty: 0.97 },
  NHL: { perDayDiff: 0.6, maxAdj: 2.0, b2bPenalty: 0.97 },
  NCAAB: { perDayDiff: 0.5, maxAdj: 2.0, b2bPenalty: 1.0 },
  MLB: { perDayDiff: 0.3, maxAdj: 1.0, b2bPenalty: 1.0 },
  NFL: { perDayDiff: 0.8, maxAdj: 2.5, b2bPenalty: 0.97 },
  NCAAF: { perDayDiff: 0.4, maxAdj: 1.5, b2bPenalty: 1.0 },
};

// Time zone map for NBA/NHL arenas (approximate — EST=0, CST=-1, MST=-2, PST=-3)
const TEAM_TIMEZONE = {
  // NBA Eastern
  "Boston Celtics": 0, "Brooklyn Nets": 0, "New York Knicks": 0, "Philadelphia 76ers": 0,
  "Toronto Raptors": 0, "Chicago Bulls": -1, "Cleveland Cavaliers": 0, "Detroit Pistons": 0,
  "Indiana Pacers": 0, "Milwaukee Bucks": -1, "Atlanta Hawks": 0, "Charlotte Hornets": 0,
  "Miami Heat": 0, "Orlando Magic": 0, "Washington Wizards": 0,
  // NBA Western
  "Dallas Mavericks": -1, "Houston Rockets": -1, "Memphis Grizzlies": -1, "New Orleans Pelicans": -1,
  "San Antonio Spurs": -1, "Denver Nuggets": -2, "Minnesota Timberwolves": -1, "Oklahoma City Thunder": -1,
  "Portland Trail Blazers": -3, "Utah Jazz": -2, "Golden State Warriors": -3, "LA Clippers": -3,
  "Los Angeles Lakers": -3, "Phoenix Suns": -2, "Sacramento Kings": -3,
  // NHL Eastern
  "Boston Bruins": 0, "Buffalo Sabres": 0, "Detroit Red Wings": 0, "Florida Panthers": 0,
  "Montreal Canadiens": 0, "Ottawa Senators": 0, "Tampa Bay Lightning": 0, "Toronto Maple Leafs": 0,
  "Carolina Hurricanes": 0, "Columbus Blue Jackets": 0, "New Jersey Devils": 0, "New York Islanders": 0,
  "New York Rangers": 0, "Philadelphia Flyers": 0, "Pittsburgh Penguins": 0, "Washington Capitals": 0,
  // NHL Western
  "Arizona Coyotes": -2, "Utah Hockey Club": -2, "Chicago Blackhawks": -1, "Colorado Avalanche": -2,
  "Dallas Stars": -1, "Minnesota Wild": -1, "Nashville Predators": -1, "St. Louis Blues": -1,
  "Winnipeg Jets": -1, "Anaheim Ducks": -3, "Calgary Flames": -2, "Edmonton Oilers": -2,
  "Los Angeles Kings": -3, "San Jose Sharks": -3, "Seattle Kraken": -3, "Vancouver Canucks": -3,
  "Vegas Golden Knights": -3,
  // NFL
  "Buffalo Bills": 0, "Miami Dolphins": 0, "New England Patriots": 0, "New York Jets": 0,
  "Baltimore Ravens": 0, "Cincinnati Bengals": -1, "Cleveland Browns": 0, "Pittsburgh Steelers": 0,
  "Houston Texans": -1, "Indianapolis Colts": -1, "Jacksonville Jaguars": 0, "Tennessee Titans": -1,
  "Denver Broncos": -2, "Kansas City Chiefs": -1, "Las Vegas Raiders": -3, "Los Angeles Chargers": -3,
  "Dallas Cowboys": -1, "New York Giants": 0, "Philadelphia Eagles": 0, "Washington Commanders": 0,
  "Chicago Bears": -1, "Detroit Lions": 0, "Green Bay Packers": -1, "Minnesota Vikings": -1,
  "Atlanta Falcons": 0, "Carolina Panthers": 0, "New Orleans Saints": -1, "Tampa Bay Buccaneers": 0,
  "Arizona Cardinals": -2, "Los Angeles Rams": -3, "San Francisco 49ers": -3, "Seattle Seahawks": -3,
};

function computeRestAdjustment(homeRest, awayRest, homeTeam, awayTeam, sport) {
  const config = REST_POINT_ADJUSTMENT[sport];
  if (!config) return { homeScoreMult: 1.0, awayScoreMult: 1.0, spreadAdj: 0, method: "" };

  let spreadAdj = 0;
  let homeScoreMult = 1.0;
  let awayScoreMult = 1.0;
  const parts = [];

  // B2B penalty (scoring multiplier)
  if (homeRest !== undefined && homeRest <= 1) { homeScoreMult = config.b2bPenalty; parts.push(`home-B2B`); }
  if (awayRest !== undefined && awayRest <= 1) { awayScoreMult = config.b2bPenalty; parts.push(`away-B2B`); }

  // Rest differential (spread adjustment)
  if (homeRest !== undefined && awayRest !== undefined) {
    const restDiff = homeRest - awayRest;
    if (Math.abs(restDiff) >= 1) {
      // Diminishing returns: first day of rest advantage is worth more
      const rawAdj = Math.sign(restDiff) * Math.min(Math.abs(restDiff) * config.perDayDiff, config.maxAdj);
      spreadAdj += rawAdj;
      if (Math.abs(rawAdj) >= 0.5) parts.push(`rest-diff=${restDiff > 0 ? '+' : ''}${restDiff}d→${rawAdj > 0 ? '+' : ''}${rawAdj.toFixed(1)}pts`);
    }
  }

  // Time zone fatigue: crossing 2+ zones adds penalty for traveling team
  const homeTZ = TEAM_TIMEZONE[homeTeam];
  const awayTZ = TEAM_TIMEZONE[awayTeam];
  if (homeTZ !== undefined && awayTZ !== undefined) {
    const tzDiff = Math.abs(homeTZ - awayTZ);
    if (tzDiff >= 2) {
      // Away team crossed time zones to get here — slight home advantage
      const tzAdj = tzDiff >= 3 ? 1.0 : 0.5;
      spreadAdj += tzAdj; // positive = favors home
      parts.push(`TZ-cross=${tzDiff}zones→+${tzAdj.toFixed(1)}pts-home`);
    }
  }

  return {
    homeScoreMult,
    awayScoreMult,
    spreadAdj, // positive favors home, negative favors away
    method: parts.length > 0 ? ` [rest: ${parts.join(', ')}]` : "",
  };
}

// ── Math helpers ──
function erf(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const t = 1 / (1 + p * Math.abs(x));
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

function normalCDF(z) {
  return 0.5 * (1 + erf(z / Math.sqrt(2)));
}

// ── DISCRETE RUN-DISTRIBUTION for MLB (Stage-3) ──────────────────────────────────────────────
// Replaces the symmetric normalCDF-on-a-point-estimate for MLB run lines, totals, and F5. Baseball
// runs are discrete, right-skewed and OVERDISPERSED (var/mean ≈ 2.27 measured this season), so a
// Normal mis-prices exactly the mass that decides RUN LINES (±1.5 — 26% of games are 1-run, the
// single largest margin bucket) and the integer-push region of TOTALS (38% of total lines are
// integer). We model each team's runs as an independent Negative Binomial (mean = projected runs,
// variance = phi·mean) and read cover probs straight off the analytic convolution (total = sum) /
// difference (margin). Deterministic, exact, ~30-term arrays (no Monte-Carlo: the two teams' runs
// are empirically independent, corr ≈ −0.01). Validated hindsight-free
// (~/webetai-backtest/mlb_distribution_validation.py): run-line ECE 0.100→0.059 vs normalCDF;
// Poisson (phi=1) decisively rejected; phi=2.27 = the measured marginal overdispersion.
const MLB_RUN_DISPERSION = 2.27; // var/mean for per-team MLB runs (season-measured)
const MLB_RUN_KMAX = 28;         // run-distribution support 0..KMAX (P(team scores > 28) ≈ 0)

// NegBinom PMF[0..K] with mean mu, variance phi·mu (phi>1). phi<=1 → Poisson limit.
function nbRunPmf(mu, phi = MLB_RUN_DISPERSION, K = MLB_RUN_KMAX) {
  mu = Math.max(0.4, mu);
  const pmf = new Array(K + 1).fill(0);
  if (phi <= 1.0001) {
    pmf[0] = Math.exp(-mu);
    for (let k = 1; k <= K; k++) pmf[k] = pmf[k - 1] * mu / k;
    return pmf;
  }
  const r = mu / (phi - 1);   // size (need not be integer)
  const p = r / (r + mu);     // mean = r(1-p)/p = mu
  pmf[0] = Math.pow(p, r);
  for (let k = 1; k <= K; k++) pmf[k] = pmf[k - 1] * (k - 1 + r) / k * (1 - p);
  let s = 0; for (let k = 0; k <= K; k++) s += pmf[k];
  for (let k = 0; k <= K; k++) pmf[k] /= s; // renormalize the truncated tail
  return pmf;
}

// Build the margin/total tail helpers once per (lamHome, lamAway). All probs are exact.
function mlbRunDist(lamHome, lamAway, phi = MLB_RUN_DISPERSION) {
  const ph = nbRunPmf(lamHome, phi), pa = nbRunPmf(lamAway, phi);
  const K = ph.length - 1;
  const paSuf = new Array(K + 2).fill(0); // paSuf[j] = P(away >= j)
  for (let j = K; j >= 0; j--) paSuf[j] = paSuf[j + 1] + pa[j];
  const paPre = new Array(K + 1).fill(0); // paPre[j] = P(away <= j)
  paPre[0] = pa[0];
  for (let j = 1; j <= K; j++) paPre[j] = paPre[j - 1] + pa[j];
  return {
    marginGE(d) { // P(home - away >= d)
      let acc = 0;
      for (let i = 0; i <= K; i++) {
        const amax = i - d; // away <= i - d
        if (amax >= K) acc += ph[i];
        else if (amax >= 0) acc += ph[i] * paPre[amax];
      }
      return acc;
    },
    totalGE(k) { // P(home + away >= k)
      if (k <= 0) return 1;
      let acc = 0;
      for (let i = 0; i <= K; i++) {
        const jmin = k - i;
        if (jmin <= 0) acc += ph[i];
        else if (jmin <= K) acc += ph[i] * paSuf[jmin];
      }
      return acc;
    },
    totalEQ(k) { // P(home + away == k)
      let acc = 0;
      const lo = Math.max(0, k - K), hi = Math.min(k, K);
      for (let i = lo; i <= hi; i++) acc += ph[i] * pa[k - i];
      return acc;
    },
    pTie() { let acc = 0; for (let i = 0; i <= K; i++) acc += ph[i] * pa[i]; return acc; }, // P(margin == 0)
  };
}

// P(picked side covers run-line `spread`). Team covers iff teamMargin > -spread; spread is a
// half-integer (±1.5/±2.5…) so the integer threshold is floor(-spread)+1. isHome selects the side.
function runDistSpreadCover(dist, spread, isHome) {
  return isHome ? dist.marginGE(Math.floor(-spread) + 1)
                : 1 - dist.marginGE(Math.floor(spread) + 1);
}

// P(picked total side wins), push-adjusted: returns the win-given-decision prob so it slots into the
// downstream coverProb (which treats 1-coverProb as loss). For X.5 lines there is no push and this
// equals the raw Over/Under tail; for integer lines it nets out the push mass.
function runDistTotalCover(dist, line, isOver) {
  const pOver = dist.totalGE(Math.floor(line) + 1); // total >= floor(line)+1 ⇒ Over
  const pPush = (Math.abs(line) % 1 === 0) ? dist.totalEQ(Math.round(line)) : 0;
  const pUnder = Math.max(0, 1 - pOver - pPush);
  const pWin = isOver ? pOver : pUnder;
  const pLoss = isOver ? pUnder : pOver;
  return pWin + pLoss > 0 ? pWin / (pWin + pLoss) : 0.5;
}

// P(team wins outright), ties (margin 0) excluded — for F5 moneyline where a tie pushes.
function runDistWinProb(dist, isHome) {
  const pHome = dist.marginGE(1);                 // home wins
  const pAway = 1 - dist.marginGE(0);             // away wins (home-away <= -1)
  const denom = pHome + pAway;
  if (denom <= 0) return 0.5;
  return isHome ? pHome / denom : pAway / denom;
}

// ── Sport-specific cover probability caps (research-calibrated) ──
// Published research: elite ATS models sustain 55-57% over large samples.
// Break-even at -110 is 52.4%. These caps enforce realistic model humility.
// Spread/puck line/run line: capped at 57% — the documented elite ATS ceiling.
// Totals: 60% — totals are slightly more predictable than sides.
// Moneyline: 72% — these are true win probabilities (not ATS), which can be
//   higher for genuine mismatches. Market-implied prob is the floor.
// Previous caps (72% for NBA spread, 75% for NBA total) were impossible in practice
// and caused Kelly to oversize bets by 5-10x. Corrected here.
const COVER_PROB_CAPS = {
  "NHL_Puck Line": 0.57,
  "NHL_Total": 0.60,
  "NHL_Moneyline": 0.72,
  "NBA_Spread": 0.57,
  "NBA_Total": 0.60,
  "NBA_Moneyline": 0.72,
  "NCAAB_Spread": 0.57,
  "NCAAB_Total": 0.60,
  "NCAAB_Moneyline": 0.72,
  "MLB_Run Line": 0.57,
  "MLB_Total": 0.60,
  "MLB_Moneyline": 0.70,
  "NFL_Spread": 0.57,
  "NFL_Total": 0.60,
  "NFL_Moneyline": 0.72,
  "NCAAF_Spread": 0.57,
  "NCAAF_Total": 0.60,
  "NCAAF_Moneyline": 0.72,
  // Soccer: draw possibility further compresses realistic win prob ceilings
  "EPL_Spread": 0.57, "La Liga_Spread": 0.57, "Serie A_Spread": 0.57,
  "Bundesliga_Spread": 0.57, "Ligue 1_Spread": 0.57, "MLS_Spread": 0.57,
  "UCL_Spread": 0.57, "Europa_Spread": 0.57,
  "EPL_Moneyline": 0.65, "La Liga_Moneyline": 0.65, "Serie A_Moneyline": 0.65,
  "Bundesliga_Moneyline": 0.65, "Ligue 1_Moneyline": 0.65, "MLS_Moneyline": 0.65,
  "UCL_Moneyline": 0.65, "Europa_Moneyline": 0.65,
};

// ── v10.3 SHRINKAGE CALIBRATION ──
// The no-vig market price is the prior; the model earns only a fitted fraction K of its
// claimed deviation from it. K fitted on 428 graded REAL daily-run picks (prod+beta+alpha,
// Mar 19 – Jun 12 2026) by matching observed win rates to average raw model probabilities:
//   Totals:        obs 56.4% vs raw 67.5% (n=101) → K=0.30
//   Spread family: obs 65.2% vs raw 72.2% (n=23, small sample — set conservatively) → K=0.35
//   Moneyline:     obs 57.9%, raw tracks observed closely (n=38) → K=0.50
// This replaces the old hard-cap-only approach, which pinned every pick at the cap and
// destroyed grade/sizing differentiation. Caps are retained as an ultimate guard only.
const SHRINK_K = { Total: 0.30, Spread: 0.35, "Puck Line": 0.35, "Run Line": 0.35, Moneyline: 0.50 };

// Two-sided no-vig from a pair of American odds (the correct market prior). null if unavailable.
function noVigProb(myOdds, oppOdds) {
  if (myOdds == null || oppOdds == null) return null;
  const a = impliedProb(myOdds), b = impliedProb(oppOdds);
  const s = a + b;
  return s > 0 ? a / s : null;
}

function getCalibratedCoverProb(rawProb, sport, market, odds, pmSignal, noVigPrior) {
  const key = sport + "_" + market;
  const cap = COVER_PROB_CAPS[key] || 0.75;
  // Market prior: prefer the TRUE two-sided no-vig price when supplied (correct for asymmetric markets
  // like plus-money MLB dogs, where a flat haircut systematically overstates the favorite); else fall
  // back to the flat one-sided overround approximation.
  const mktProb = (typeof noVigPrior === "number" && noVigPrior > 0.01 && noVigPrior < 0.99)
    ? noVigPrior
    : Math.min(0.95, Math.max(0.05, impliedProb(odds) * 0.9783));
  const K = SHRINK_K[market] !== undefined ? SHRINK_K[market] : 0.35;
  let calibrated = mktProb + K * (rawProb - mktProb);
  calibrated = Math.min(calibrated, cap); // cap retained as guard rail

  // Blend high-quality prediction market signal into cover probability
  if (pmSignal && pmSignal.avgQuality >= 0.4 && pmSignal.marketCount >= 2) {
    const pmProb = pmSignal.marketProb;
    calibrated = calibrated * 0.80 + pmProb * 0.20;
    calibrated = Math.min(calibrated, cap); // still respect cap after blend
  }

  return calibrated;
}

// F5 probability calibration — port of the F5 function's getCalibratedProb. Distinct from the full-game
// getCalibratedCoverProb above: F5 caps at ~0.60 (no full-game prior available) and blends HARDER toward
// the market the more our model disagrees (larger gap = trust the line more). Unvalidated market discipline.
function getF5CalibratedProb(rawProb, betType, odds) {
  const cap = F5_COVER_PROB_CAPS[betType] || 0.60;
  let capped = Math.min(rawProb, cap);
  if (odds !== undefined && odds !== null) {
    const marketImpl = impliedProb(odds);
    const gap = Math.abs(capped - marketImpl);
    const marketWeight = Math.min(0.35, 0.05 + gap * 2.0);
    capped = capped * (1 - marketWeight) + marketImpl * marketWeight;
  }
  return capped;
}

function eloExpected(ratingA, ratingB) {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

function isFootballSport(sport) { return sport === "NFL" || sport === "NCAAF"; }
function sportEvFloor(sport, defaultFloor) {
  if (sport === "NFL") return Math.max(defaultFloor, 0.025);
  if (sport === "NCAAF") return Math.max(defaultFloor, 0.030);
  return defaultFloor;
}
function sportCoverFloor(sport) {
  if (sport === "NFL" || sport === "NCAAF") return 0.52;
  return 0;
}

// Canonical matchup string — candidates + published picks must share this format so
// diversification / parlay uniqueness keys never diverge (vs. vs @ vs at).
function formatMatchup(away, home) {
  return `${away} @ ${home}`;
}
function matchupKey(matchupOrAway, home) {
  if (home !== undefined) return formatMatchup(matchupOrAway, home).toLowerCase().trim();
  return String(matchupOrAway || "")
    .replace(/\s+(?:vs\.?|at)\s+/gi, " @ ")
    .toLowerCase()
    .trim();
}

// Football MAIN: when predCLV is present, require ≥ 0 (tightened from −0.02 in sharp-90). Skip if missing.
function passesPredClvGate(c) {
  if (!c || !isFootballSport(c.sport)) return true;
  if (typeof c.predCLV !== "number") return true;
  return c.predCLV >= 0;
}

// Fade soft FCS hammer seats on MAIN: NCAAF spreads |line|≥17.5 need EV≥6%.
function spreadAbsLine(c) {
  if (!c) return null;
  const mkt = String(c.market || "");
  if (!/spread|run line|puck line/i.test(mkt)) return null;
  const fromSide = String(c.side || "").match(/([+-]?\d+(?:\.\d+)?)\s*$/);
  if (fromSide) return Math.abs(parseFloat(fromSide[1]));
  if (typeof c.consensusLine === "number") return Math.abs(c.consensusLine);
  return null;
}
function passesCfbBlowoutGate(c) {
  if (!c || c.sport !== "NCAAF") return true;
  const abs = spreadAbsLine(c);
  if (abs == null || abs < 17.5) return true;
  return typeof c.ev === "number" && c.ev >= 0.06;
}

function attachPredClvFromSharp(cand, sharp, isHomeSide, marketFamily) {
  if (!cand || !sharp || sharp.pri >= 99) return;
  let ours, opp;
  if (marketFamily === "spread") {
    ours = isHomeSide ? sharp.homeSpread : sharp.awaySpread;
    opp = isHomeSide ? sharp.awaySpread : sharp.homeSpread;
  } else if (marketFamily === "total") {
    ours = isHomeSide ? sharp.over : sharp.under; // isHomeSide reused as isOver
    opp = isHomeSide ? sharp.under : sharp.over;
  } else if (marketFamily === "ml") {
    ours = isHomeSide ? sharp.homeML : sharp.awayML;
    opp = isHomeSide ? sharp.awayML : sharp.homeML;
  }
  const sharpNV = noVigProb(ours, opp);
  if (sharpNV == null || cand.odds == null) return;
  // Opp retail price unknown here — use one-sided implied as bet NV (standalone uses two-sided when available).
  const betNV = impliedProb(cand.odds);
  cand.sharpNoVig = +sharpNV.toFixed(4);
  cand.predCLV = +(sharpNV - betNV).toFixed(4);
  cand.sharpBook = sharp.book || "pinnacle";
}

function sharpBookPri(key) {
  const k = (key || "").toLowerCase();
  if (k === "pinnacle") return 0;
  if (k === "betfair" || k === "betfair_ex_eu") return 1;
  if (k === "matchbook") return 2;
  return 99;
}

// ── NFL static power-rating seed (net points vs league average) — from generate-picks-nfl-background ──
const NFL_TEAM_RATINGS = {
  "Arizona Cardinals": -0.5, "Atlanta Falcons": -0.5, "Baltimore Ravens": 5.5,
  "Buffalo Bills": 6.0, "Carolina Panthers": -3.0, "Chicago Bears": -1.0,
  "Cincinnati Bengals": 2.0, "Cleveland Browns": -5.5, "Dallas Cowboys": -1.0,
  "Denver Broncos": 3.5, "Detroit Lions": 5.5, "Green Bay Packers": 3.5,
  "Houston Texans": 1.5, "Indianapolis Colts": -1.0, "Jacksonville Jaguars": -3.0,
  "Kansas City Chiefs": 4.0, "Las Vegas Raiders": -3.5, "Los Angeles Chargers": 2.5,
  "Los Angeles Rams": 1.5, "Miami Dolphins": -0.5, "Minnesota Vikings": 3.0,
  "New England Patriots": -3.0, "New Orleans Saints": -3.5, "New York Giants": -4.0,
  "New York Jets": -2.5, "Philadelphia Eagles": 6.0, "Pittsburgh Steelers": 1.0,
  "San Francisco 49ers": 1.5, "Seattle Seahawks": 1.0, "Tampa Bay Buccaneers": 2.0,
  "Tennessee Titans": -5.0, "Washington Commanders": 3.0,
};
const FOOTBALL_INDOOR = /sofi|allegiant|at&t stadium|state farm|mercedes-benz|u\.?s\.? bank|ford field|lucas oil|caesars superdome|nrg stadium|alamodome|carrier dome|jma wireless|roof|dome/i;
const NFL_HFA_PTS = 2.5;
const CFB_HFA_PTS = 3.0;
const NFL_LEAGUE_TOTAL = 44.5;
const CFB_LEAGUE_TOTAL = 55.5;
const NFL_SIGMA_ML = 13.2;

function nflTeamRatingSeed(name) {
  if (NFL_TEAM_RATINGS[name] !== undefined) return NFL_TEAM_RATINGS[name];
  const last = (name || "").trim().split(/\s+/).pop().toLowerCase();
  for (const [team, r] of Object.entries(NFL_TEAM_RATINGS)) {
    if (team.toLowerCase().endsWith(last)) return r;
  }
  return 0;
}
function nflTeamRatingLive(name, overlay) {
  const seed = nflTeamRatingSeed(name);
  if (!overlay) return seed;
  const last = (name || "").trim().split(/\s+/).pop().toLowerCase();
  let live = overlay[name];
  if (live == null) {
    for (const [k, v] of Object.entries(overlay)) {
      if (k.toLowerCase().endsWith(last)) { live = v; break; }
    }
  }
  if (live == null || !Number.isFinite(live)) return seed;
  return seed * 0.55 + live * 0.45;
}

function normFootballTeam(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}
function cfbSchoolKey(name) {
  const parts = normFootballTeam(name).split(" ");
  return parts.length > 1 ? parts.slice(0, -1).join(" ") : (parts[0] || "");
}
function cfbTeamsMatch(a, b) {
  const na = normFootballTeam(a), nb = normFootballTeam(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  const sa = cfbSchoolKey(a), sb = cfbSchoolKey(b);
  return sa.length > 2 && sa === sb;
}
function cfbOverlayFor(name, overlay) {
  if (!overlay) return null;
  if (overlay[name]) return overlay[name];
  for (const [k, v] of Object.entries(overlay)) {
    if (cfbTeamsMatch(k, name)) return v;
  }
  return null;
}

// NFL key-number cover (3/7 heavy). Port of generate-picks-nfl-background.
function nflSpreadCoverProb(modelMargin, pointsReceived, sigma) {
  const need = -pointsReceived;
  const integer = Math.abs(pointsReceived % 1) < 1e-9;
  let pWin, pPush = 0;
  if (integer) {
    pPush = Math.max(0, normalCDF((need + 0.5 - modelMargin) / sigma) - normalCDF((need - 0.5 - modelMargin) / sigma));
    pWin = 1 - normalCDF((need + 0.5 - modelMargin) / sigma);
  } else {
    pWin = 1 - normalCDF((need - modelMargin) / sigma);
  }
  const bump = (kn, w) => {
    const L = Math.abs(pointsReceived);
    if (pointsReceived > 0 && L >= kn - 0.5 && L < kn) pWin -= w;
    if (pointsReceived > 0 && L > kn && L <= kn + 0.5) pWin += w;
    if (pointsReceived < 0 && L >= kn - 0.5 && L < kn) pWin += w;
    if (pointsReceived < 0 && L > kn && L <= kn + 0.5) pWin -= w;
  };
  bump(3, 0.022); bump(7, 0.014); bump(6, 0.006); bump(10, 0.005); bump(14, 0.004);
  pWin = Math.min(0.72, Math.max(0.28, pWin));
  return pPush > 0.002 ? pWin / (1 - pPush) : pWin;
}
function nflTotalCoverProb(modelTotal, line, isOver, sigma) {
  const integer = Math.abs(line % 1) < 1e-9;
  let pOver, pPush = 0;
  if (integer) {
    pPush = Math.max(0, normalCDF((line + 0.5 - modelTotal) / sigma) - normalCDF((line - 0.5 - modelTotal) / sigma));
    pOver = 1 - normalCDF((line + 0.5 - modelTotal) / sigma);
  } else {
    pOver = 1 - normalCDF((line - modelTotal) / sigma);
  }
  const pWin = isOver ? pOver : Math.max(0, 1 - pOver - pPush);
  const denom = 1 - pPush;
  return denom > 0 ? Math.min(0.70, Math.max(0.30, pWin / denom)) : 0.5;
}
// CFB key-number cover — empirical college curve (weaker 3/7 than NFL). Port of generate-picks-cfb-background.
function cfbSpreadCoverProb(modelMargin, pointsReceived, sigma) {
  const need = -pointsReceived;
  const integer = Math.abs(pointsReceived % 1) < 1e-9;
  let pWin, pPush = 0;
  if (integer) {
    pPush = Math.max(0, normalCDF((need + 0.5 - modelMargin) / sigma) - normalCDF((need - 0.5 - modelMargin) / sigma));
    pWin = 1 - normalCDF((need + 0.5 - modelMargin) / sigma);
  } else {
    pWin = 1 - normalCDF((need - modelMargin) / sigma);
  }
  const bump = (kn, w) => {
    const L = Math.abs(pointsReceived);
    if (pointsReceived > 0 && L >= kn - 0.5 && L < kn) pWin -= w;
    if (pointsReceived > 0 && L > kn && L <= kn + 0.5) pWin += w;
    if (pointsReceived < 0 && L >= kn - 0.5 && L < kn) pWin += w;
    if (pointsReceived < 0 && L > kn && L <= kn + 0.5) pWin -= w;
  };
  bump(3, 0.011); bump(7, 0.008); bump(10, 0.005); bump(14, 0.004); bump(4, 0.003); bump(17, 0.004); bump(21, 0.004);
  pWin = Math.min(0.72, Math.max(0.28, pWin));
  return pPush > 0.002 ? pWin / (1 - pPush) : pWin;
}
function cfbTotalCoverProb(modelTotal, line, isOver, sigma) {
  const integer = Math.abs(line % 1) < 1e-9;
  let pOver, pPush = 0;
  if (integer) {
    pPush = Math.max(0, normalCDF((line + 0.5 - modelTotal) / sigma) - normalCDF((line - 0.5 - modelTotal) / sigma));
    pOver = 1 - normalCDF((line + 0.5 - modelTotal) / sigma);
  } else {
    pOver = 1 - normalCDF((line - modelTotal) / sigma);
  }
  const pWin = isOver ? pOver : Math.max(0, 1 - pOver - pPush);
  const denom = 1 - pPush;
  return denom > 0 ? Math.min(0.70, Math.max(0.30, pWin / denom)) : 0.5;
}

function qbMarginAdj(home, away, qbAdj, matcher) {
  if (!qbAdj) return 0;
  const find = (name) => {
    if (qbAdj[name] != null) return qbAdj[name];
    for (const [k, v] of Object.entries(qbAdj)) {
      if (matcher ? matcher(k, name) : k.toLowerCase().endsWith((name || "").split(/\s+/).pop().toLowerCase())) return v;
    }
    return 0;
  };
  return (find(home) || 0) - (find(away) || 0);
}

function parseEspnQbInjuries(data, doubtfulPts, outPts) {
  const adj = {};
  const apply = (teamName, pos, status) => {
    if ((pos || "").toUpperCase() !== "QB") return;
    if (!/out|injured reserve|ir|doubtful/.test(status || "")) return;
    const mag = /doubtful/.test(status) ? doubtfulPts : outPts;
    adj[teamName] = Math.min(adj[teamName] || 0, mag);
  };
  for (const team of (data.injuries || data.teams || [])) {
    const teamName = team.displayName || team.team?.displayName || "";
    for (const inj of (team.injuries || team.athletes || [])) {
      apply(teamName, inj.athlete?.position?.abbreviation || inj.position, inj.status || inj.type);
    }
  }
  if (!Object.keys(adj).length && Array.isArray(data.items)) {
    for (const item of data.items) {
      apply(item.team?.displayName || "", item.athlete?.position?.abbreviation, item.status);
    }
  }
  return adj;
}

async function fetchNflLiveOverlay() {
  const out = {};
  try {
    const resp = await fetch("https://site.api.espn.com/apis/v2/sports/football/nfl/standings", { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) return out;
    const data = await resp.json();
    for (const conf of (data.children || [data])) {
      for (const e of (conf.standings?.entries || [])) {
        const name = e.team?.displayName || "";
        if (!name) continue;
        const stats = {};
        for (const s of (e.stats || [])) if (s.name) stats[s.name] = s.value;
        const pd = Number(stats.pointDifferential ?? stats.differential ?? 0);
        const gp = Number(stats.gamesPlayed || ((stats.wins || 0) + (stats.losses || 0)) || 1);
        out[name] = gp > 0 ? pd / gp : 0;
      }
    }
    console.log(`[v11-nfl] Live standings overlay for ${Object.keys(out).length} teams`);
  } catch (e) {
    console.log(`[v11-nfl] standings overlay skipped: ${e.message}`);
  }
  return out;
}

async function fetchCfbLiveOverlay() {
  const out = {};
  try {
    const resp = await fetch("https://site.api.espn.com/apis/v2/sports/football/college-football/standings", { signal: AbortSignal.timeout(10000) });
    if (!resp.ok) return out;
    const data = await resp.json();
    const walk = (node) => {
      if (!node) return;
      for (const e of (node.standings?.entries || [])) {
        const name = e.team?.displayName || "";
        if (!name) continue;
        const stats = {};
        for (const s of (e.stats || [])) if (s.name) stats[s.name] = s.value;
        const overall = (e.stats || []).find(s => s.name === "overall");
        const recStr = (overall && (overall.displayValue || overall.summary)) || "";
        const recM = recStr.match(/^(\d+)-(\d+)/);
        const wins = Number(stats.wins || 0), losses = Number(stats.losses || 0);
        const gp = Number(stats.gamesPlayed || 0) || (recM ? Number(recM[1]) + Number(recM[2]) : 0) || (wins + losses);
        if (gp <= 0) continue;
        const pd = Number(stats.pointDifferential ?? stats.differential ?? 0);
        const pf = Number(stats.pointsFor ?? NaN);
        const pa = Number(stats.pointsAgainst ?? NaN);
        out[name] = {
          margin: pd / gp,
          totalRate: (Number.isFinite(pf) && Number.isFinite(pa)) ? (pf + pa) / gp : null,
        };
      }
      for (const child of (node.children || [])) walk(child);
    };
    walk(data);
    if (Array.isArray(data.children)) for (const c of data.children) walk(c);
    console.log(`[v11-cfb] Live standings overlay for ${Object.keys(out).length} teams`);
  } catch (e) {
    console.log(`[v11-cfb] standings overlay skipped: ${e.message}`);
  }
  return out;
}

async function fetchFootballQbAdj(leagueSlug, doubtfulPts, outPts) {
  try {
    const resp = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/${leagueSlug}/injuries`, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) return {};
    const data = await resp.json();
    const adj = parseEspnQbInjuries(data, doubtfulPts, outPts);
    if (Object.keys(adj).length) console.log(`[v11-qb] ${leagueSlug} QB adjustments: ${JSON.stringify(adj)}`);
    return adj;
  } catch (e) {
    console.log(`[v11-qb] ${leagueSlug} injury fetch skipped: ${e.message}`);
    return {};
  }
}

async function fetchFootballContext(espnData) {
  const hasNFL = (espnData || []).some(l => l.league === "NFL");
  const hasCFB = (espnData || []).some(l => l.league === "NCAAF");
  const ctx = { nflOverlay: {}, cfbOverlay: {}, nflQbAdj: {}, cfbQbAdj: {} };
  const jobs = [];
  if (hasNFL) {
    jobs.push(fetchNflLiveOverlay().then(v => { ctx.nflOverlay = v; }));
    jobs.push(fetchFootballQbAdj("nfl", -2.0, -3.5).then(v => { ctx.nflQbAdj = v; }));
  }
  if (hasCFB) {
    jobs.push(fetchCfbLiveOverlay().then(v => { ctx.cfbOverlay = v; }));
    jobs.push(fetchFootballQbAdj("college-football", -2.5, -4.0).then(v => { ctx.cfbQbAdj = v; }));
  }
  if (jobs.length) await Promise.all(jobs);
  return ctx;
}

function footballCityFromTeam(name) {
  const OVERRIDES = {
    "New England Patriots": "Foxborough", "New York Giants": "East Rutherford",
    "New York Jets": "East Rutherford", "Washington Commanders": "Landover",
    "Las Vegas Raiders": "Las Vegas", "Green Bay Packers": "Green Bay",
    "Tampa Bay Buccaneers": "Tampa", "Arizona Cardinals": "Glendale",
    "Minnesota Vikings": "Minneapolis", "Tennessee Titans": "Nashville",
  };
  if (OVERRIDES[name]) return OVERRIDES[name];
  return mlbCityFromTeam(name);
}

function findConsensusLineCfb(lookup, homeName, awayName, gameDateISO) {
  if (!lookup) return null;
  const seen = new Set();
  const resolveTwin = (val) => {
    if (!val || !val._twins || !val._twins.length || !gameDateISO) return val;
    const gt = Date.parse(gameDateISO);
    if (!Number.isFinite(gt)) return val;
    let best = val, bestDiff = val.commenceTime ? Math.abs(Date.parse(val.commenceTime) - gt) : Infinity;
    for (const tw of val._twins) {
      const d = tw.commenceTime ? Math.abs(Date.parse(tw.commenceTime) - gt) : Infinity;
      if (d < bestDiff) { bestDiff = d; best = tw; }
    }
    return best;
  };
  for (const val of Object.values(lookup)) {
    if (!val || seen.has(val)) continue;
    seen.add(val);
    if (val.sport && val.sport !== "americanfootball_ncaaf") continue;
    if (cfbTeamsMatch(val.homeTeam, homeName) && (!awayName || cfbTeamsMatch(val.awayTeam, awayName))) {
      return resolveTwin(val);
    }
  }
  return findConsensusLine(lookup, homeName, gameDateISO);
}

// Market-anchored football projection. NEVER uses MLB FIP/park/starter logic.
function computeFootballProjection(game, leagueName, leagueConfig, homeRating, awayRating, teamStats, gameData, footballCtx) {
  const isNFL = leagueName === "NFL";
  const hfa = isNFL ? NFL_HFA_PTS : CFB_HFA_PTS;
  const leagueTotal = isNFL ? NFL_LEAGUE_TOTAL : CFB_LEAGUE_TOTAL;
  const sigmaMargin = isNFL ? (SPORT_STD_DEVS.NFL || 13.2) : (SPORT_STD_DEVS.NCAAF || 16.0);
  const sigmaTotal = isNFL ? (SPORT_TOTAL_STD_DEVS.NFL || 10.0) : (SPORT_TOTAL_STD_DEVS.NCAAF || 12.5);
  const sigmaML = isNFL ? NFL_SIGMA_ML : 14.0;
  const marketWeight = isNFL ? 0.50 : 0.70;
  const marginClamp = 4.0;
  const totalClamp = isNFL ? 6.0 : 5.0;
  const indoor = !!(game.indoor) || FOOTBALL_INDOOR.test(game.venue || "");

  const marketMargin = gameData.homeSpread != null ? -gameData.homeSpread : 0;
  let ratingMargin;
  let qbAdjPts = 0;
  let methodParts = [];

  if (isNFL) {
    const rHome = nflTeamRatingLive(game.home, footballCtx?.nflOverlay);
    const rAway = nflTeamRatingLive(game.away, footballCtx?.nflOverlay);
    qbAdjPts = qbMarginAdj(game.home, game.away, footballCtx?.nflQbAdj);
    ratingMargin = (rHome - rAway) + hfa + qbAdjPts;
    methodParts.push(`nfl-elo/epa-seed(h=${rHome.toFixed(1)},a=${rAway.toFixed(1)})`);
  } else {
    const ovHome = cfbOverlayFor(game.home, footballCtx?.cfbOverlay);
    const ovAway = cfbOverlayFor(game.away, footballCtx?.cfbOverlay);
    qbAdjPts = qbMarginAdj(game.home, game.away, footballCtx?.cfbQbAdj, cfbTeamsMatch);
    const haveOverlay = !!(ovHome && ovAway);
    ratingMargin = haveOverlay ? (ovHome.margin - ovAway.margin) + hfa : marketMargin;
    methodParts.push(haveOverlay ? "cfb-standings-overlay" : "cfb-market-prior");
  }

  const restAdj = computeRestAdjustment(
    homeRating?.daysSinceLastGame, awayRating?.daysSinceLastGame,
    game.home, game.away, leagueName
  );
  // TNF/SNF/MNF rest: Thursday NFL is a known short-week spot (soft feature, never sole reason).
  let tnfAdj = 0;
  if (isNFL && (game.date || gameData.commenceTime)) {
    const et = new Date(new Date(game.date || gameData.commenceTime).toLocaleString("en-US", { timeZone: "America/New_York" }));
    const dow = et.getDay();
    const homeRest = homeRating?.daysSinceLastGame;
    const awayRest = awayRating?.daysSinceLastGame;
    if (dow === 4) { // Thursday
      if (homeRest != null && homeRest <= 5) tnfAdj -= 0.4;
      if (awayRest != null && awayRest <= 5) tnfAdj += 0.4;
      methodParts.push("TNF-rest");
    }
  }

  let modelMargin = marketWeight * marketMargin + (1 - marketWeight) * ratingMargin + (restAdj.spreadAdj || 0) + tnfAdj;
  modelMargin = Math.max(marketMargin - marginClamp, Math.min(marketMargin + marginClamp, modelMargin));
  if (qbAdjPts) methodParts.push(`qb ${qbAdjPts > 0 ? "+" : ""}${qbAdjPts.toFixed(1)}`);
  if (restAdj.method) methodParts.push(restAdj.method.replace(/^\s*\[rest:\s*/, "").replace(/\]$/, ""));

  let modelTotal = gameData.total;
  if (gameData.total != null) {
    if (isNFL) {
      const rHome = nflTeamRatingLive(game.home, footballCtx?.nflOverlay);
      const rAway = nflTeamRatingLive(game.away, footballCtx?.nflOverlay);
      const ratingTotal = leagueTotal + (rHome + rAway) * 0.45 + (indoor ? 0.8 : 0);
      modelTotal = 0.5 * ratingTotal + 0.5 * gameData.total;
    } else {
      const ovHome = cfbOverlayFor(game.home, footballCtx?.cfbOverlay);
      const ovAway = cfbOverlayFor(game.away, footballCtx?.cfbOverlay);
      if (ovHome && ovAway && ovHome.totalRate != null && ovAway.totalRate != null) {
        const ratingTotal = (ovHome.totalRate + ovAway.totalRate) / 2 + (indoor ? 0.8 : 0);
        modelTotal = 0.5 * ratingTotal + 0.5 * gameData.total;
      } else {
        modelTotal = gameData.total + (indoor ? 0.4 : 0);
      }
    }
    modelTotal = Math.max(gameData.total - totalClamp, Math.min(gameData.total + totalClamp, modelTotal));
    modelTotal *= restAdj.homeScoreMult * 0.5 + restAdj.awayScoreMult * 0.5;
  } else {
    modelTotal = leagueTotal;
  }

  const projHomeScore = (modelTotal + modelMargin) / 2;
  const projAwayScore = (modelTotal - modelMargin) / 2;
  const projSpread = -modelMargin;
  const projTotal = projHomeScore + projAwayScore;
  const homeWinProb = normalCDF(modelMargin / sigmaML);
  const homeEloAdj = (leagueConfig?.homeAdv || hfa * 20);
  const projMethod = `ensemble(${methodParts.join("+")}+market-anchor)`;

  const totalCap = 100, spreadCap = isNFL ? 28 : 45;
  const poisoned = projTotal > totalCap || Math.abs(projSpread) > spreadCap;
  if (poisoned) {
    console.log(`[v11-fb] POISONED ${leagueName} ${game.away} @ ${game.home}: total=${projTotal.toFixed(1)} spread=${projSpread.toFixed(1)}`);
  }

  return {
    projHomeScore, projAwayScore, projSpread, projTotal, projMethod, homeWinProb, homeEloAdj,
    effectiveHomeAdv: homeEloAdj, poisoned,
    _fb: { modelMargin, modelTotal, sigmaMargin, sigmaTotal, sigmaML, indoor, qbAdjPts },
  };
}

// ── Anthropic call with timeout + 429/5xx exponential backoff. Returns the Response, or null when
// exhausted/timed-out. Callers MUST treat null as "LLM unavailable" and fall back to deterministic
// output — a rate-limit or a hung request must NEVER block or kill a pick run. (Consolidation 2026-06-25.)
async function anthropicFetch(body, { timeoutMs = 30000, retries = 3 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "prompt-caching-2024-07-31",
        },
        body: JSON.stringify(body),
      });
      clearTimeout(timer);
      if ((resp.status === 429 || resp.status === 529 || resp.status >= 500) && attempt < retries) {
        const waitMs = Math.min(8000, 800 * Math.pow(2, attempt));
        console.log(`[llm] HTTP ${resp.status} — backoff ${waitMs}ms (attempt ${attempt + 1}/${retries})`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      return resp;
    } catch (e) {
      clearTimeout(timer);
      console.log(`[llm] fetch error/timeout (attempt ${attempt + 1}/${retries}): ${e.message}`);
      if (attempt >= retries) return null;
      await new Promise(r => setTimeout(r, Math.min(8000, 800 * Math.pow(2, attempt))));
    }
  }
  return null;
}

function americanToDecimal(odds) {
  return odds > 0 ? 1 + (odds / 100) : 1 + (100 / Math.abs(odds));
}

function impliedProb(odds) {
  return odds < 0 ? Math.abs(odds) / (Math.abs(odds) + 100) : 100 / (odds + 100);
}

// ── Pure Kelly computation ──
// EV is computed for display and candidate filtering (ev > 0.08 threshold).
// Unit sizing is driven by Z-SCORE, not EV — z-score measures model confidence
// independent of payout structure, preventing plus-odds inflation.
function computeKelly(coverProb, odds, drawdownActive) {
  const decPayout = americanToDecimal(odds);
  const edge = (coverProb * decPayout) - 1;
  if (edge <= 0) return { kellyFraction: 0, units: 0, ev: edge, decPayout, edge };

  // Quarter-Kelly: conservative sizing matching production — half-Kelly was 2x too aggressive
  // for a model with ~52% accuracy. Quarter-Kelly is industry standard for sharp bettors.
  let kellyQuarter = (edge / (decPayout - 1)) * 0.25;
  if (drawdownActive) kellyQuarter *= 0.75;

  // v10.3: fraction × 50 (was ×10). The ×10 scale was sized for the old inflated probabilities;
  // with shrinkage-calibrated probs (EVs now ~3-15% instead of 12-40%), ×10 floored every pick
  // at 0.5u and killed grade differentiation. ×50 maps calibrated EV 3-5% → 0.5-1u,
  // 8-12% → 1.5-2u, 15%+ → 2.5u+ (A+ rare, as it should be). Round to 0.5u steps.
  let units = kellyQuarter * 50;
  units = Math.round(units * 2) / 2; // round to nearest 0.5u
  units = Math.max(0.5, Math.min(3.0, units));

  return { kellyFraction: kellyQuarter, units, ev: edge, decPayout, edge };
}

// ── Kelly-based unit sizing with probability gates ──
// Uses quarter-Kelly (0.5u increments) matching production sizing.
// Kelly already accounts for BOTH edge magnitude AND odds structure —
// z-score only measures edge. Kelly is the mathematically optimal sizing function.
// Z-score is still used for RANKING (cross-sport comparison), not sizing.
// coverProb gates prevent oversizing on sub-50% win probability plays.
function kellyToUnits(kellyUnits, drawdownActive, coverProb) {
  let units = Math.round(kellyUnits * 2) / 2; // round to 0.5u (matches production)
  units = Math.max(0.5, Math.min(3.0, units));

  // Sub-50% cover prob = high variance → cap exposure
  // ML dogs: you lose more often than you win, size accordingly
  if (coverProb !== undefined && coverProb < 0.50) {
    units = Math.min(units, 1.0);
  }
  // Heavy underdogs (cover < 42%) get additional cap at 0.5u
  if (coverProb !== undefined && coverProb < 0.42) {
    units = Math.min(units, 0.5);
  }

  if (drawdownActive) units = Math.max(0.5, units - 0.5);

  // Floor at 0.5u — matches production minimum
  return Math.max(0.5, units);
}

// ── Rating system: Kelly-driven ──
// Rating reflects the Kelly unit output — the math determines conviction.
// No position overrides, no artificial inflation. The edge IS the rating.
// Kelly 0.5u picks with different edges will differentiate on future days
// when the model finds genuinely stronger edges.


function ratingToConfidence(rating) {
  const map = { "A+": "aplus", "A": "a", "A-": "aminus", "B+": "bplus", "B": "b", "Lean": "lean" };
  return map[rating] || "b";
}

// Units → rating: matches production thresholds for quarter-Kelly sizing.
// A+ = 2.5u+, A = 1.5-2.0u, A- = 1.0u, B+ = 0.5u
function unitsToRating(u) {
  if (u >= 2.5) return "A+";
  if (u >= 1.5) return "A";
  if (u >= 1.0) return "A-";
  if (u >= 0.5) return "B+";
  return "B";
}

function unitsToConfidence(u) {
  if (u >= 2.5) return "aplus";
  if (u >= 1.5) return "a";
  if (u >= 1.0) return "aminus";
  if (u >= 0.5) return "bplus";
  return "b";
}

function formatStreak(streak) {
  if (streak > 0) return `W${streak}`;
  if (streak < 0) return `L${Math.abs(streak)}`;
  return "—";
}

// ── Fetch today's odds from The Odds API ──
// snapshotTime: ISO-8601 string (e.g. "2026-05-31T15:00:00Z") → use historical endpoint
// for hindsight-free simulation. When null, uses live endpoint as normal.
async function fetchOdds(dateISO, snapshotTime = null) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) {
    console.log("[v10] No ODDS_API_KEY, skipping odds fetch");
    return null;
  }

  const allOdds = [];
  for (const sport of ODDS_SPORTS) {
    try {
      let markets = "h2h,spreads,totals,alternate_spreads,alternate_totals";
      let url;
      if (snapshotTime) {
        require('./historical-odds-guard').assertHistoricalOddsAllowed(process.env, 'omega-legacy-v11');
        url = `https://api.the-odds-api.com/v4/historical/sports/${sport}/odds?regions=us,us2,eu&markets=${markets}&oddsFormat=american&apiKey=${apiKey}&date=${encodeURIComponent(snapshotTime)}`;
      } else {
        url = `https://api.the-odds-api.com/v4/sports/${sport}/odds?regions=us,us2,eu&markets=${markets}&oddsFormat=american&apiKey=${apiKey}`;
      }
      let resp = await fetch(url);
      if (!resp.ok && resp.status === 422) {
        markets = "h2h,spreads,totals";
        if (snapshotTime) {
          require('./historical-odds-guard').assertHistoricalOddsAllowed(process.env, 'omega-legacy-v11');
          url = `https://api.the-odds-api.com/v4/historical/sports/${sport}/odds?regions=us,us2,eu&markets=${markets}&oddsFormat=american&apiKey=${apiKey}&date=${encodeURIComponent(snapshotTime)}`;
        } else {
          url = `https://api.the-odds-api.com/v4/sports/${sport}/odds?regions=us,us2,eu&markets=${markets}&oddsFormat=american&apiKey=${apiKey}`;
        }
        resp = await fetch(url);
      }
      if (resp.ok) {
        const raw = await resp.json();
        // Historical endpoint wraps results: { timestamp, data: [...] }
        // Live endpoint returns array directly
        const data = snapshotTime ? (raw.data || []) : raw;
        const todayGames = data.filter(g => {
          // Compare in Eastern time (games listed on March 28 EDT may commence on March 29 UTC)
          const gameTime = new Date(g.commence_time);
          const estDate = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(gameTime);
          const [m, d, y] = estDate.split('/');
          const gameDateEST = `${y}-${m}-${d}`;
          return gameDateEST === dateISO;
        });
        if (todayGames.length > 0) {
          allOdds.push({ sport, games: todayGames });
        }
      }
    } catch (e) {
      console.log(`[v10] Odds fetch error for ${sport}: ${e.message}`);
    }
  }
  console.log(`[v10] Fetched odds for ${allOdds.length} sports`);
  return allOdds;
}

// ── Extract CONSENSUS F5 (first-five-innings) lines from a single per-event odds response ──
// MEDIAN across TOP_US_BOOKS (the tight major set), NOT best-price. Best-price published off-market
// outliers (a +155 F5 ML when the field is -120) that aren't bettable at your book; the median is
// robust to a lone outlier. `n` = number of top US books offering the market (for the bettability guard).
// Returns null when no top US book carries the event's F5 markets.
function extractF5FromEvent(ev) {
  const f5ML = {}, f5RL = {}, f5Total = {};
  const books = (ev?.bookmakers || []).filter(b => TOP_US_BOOKS.has((b.key || "").toLowerCase()));
  const mlP = {}, rlP = {}, totP = {};
  for (const bk of books) {
    for (const mkt of (bk.markets || [])) {
      if (mkt.key === "h2h_1st_5_innings") for (const o of (mkt.outcomes || [])) {
        (mlP[o.name] = mlP[o.name] || []).push(o.price);
      }
      if (mkt.key === "spreads_1st_5_innings") for (const o of (mkt.outcomes || [])) {
        if (o.point === undefined) continue;
        (rlP[o.name] = rlP[o.name] || []).push({ price: o.price, point: o.point });
      }
      if (mkt.key === "totals_1st_5_innings") for (const o of (mkt.outcomes || [])) {
        if (o.point === undefined) continue;
        (totP[o.name] = totP[o.name] || []).push({ price: o.price, point: o.point });
      }
    }
  }
  for (const name in mlP) {
    f5ML[name] = { price: medianAmerican(mlP[name]), n: mlP[name].length, book: `${mlP[name].length}-book US consensus` };
  }
  // RL/Total: anchor on the median POINT, then median the prices offered AT that point.
  for (const name in rlP) {
    const pts = rlP[name].map(x => x.point).sort((a, b) => a - b);
    const point = pts[Math.floor(pts.length / 2)];
    const atPt = rlP[name].filter(x => x.point === point).map(x => x.price);
    f5RL[name] = { price: medianAmerican(atPt), point, n: rlP[name].length, book: `${rlP[name].length}-book US consensus` };
  }
  for (const name in totP) {
    const pts = totP[name].map(x => x.point).sort((a, b) => a - b);
    const point = pts[Math.floor(pts.length / 2)];
    const atPt = totP[name].filter(x => x.point === point).map(x => x.price);
    f5Total[name] = { price: medianAmerican(atPt), point, n: totP[name].length, book: `${totP[name].length}-book US consensus` };
  }
  const has = Object.keys(f5ML).length || Object.keys(f5RL).length || Object.keys(f5Total).length;
  return has ? { f5ML, f5RL, f5Total } : null;
}

// ── Fetch F5 lines per MLB game and hang them on the consensus entry as gameData.f5 ──
// F5 markets are ONLY served by the Odds API PER-EVENT endpoint; the bulk /odds call (fetchOdds) rejects
// them. We use the event ids from the bulk MLB response, fetch F5 per game, and attach to the SHARED
// consensus entry object (same object the MLB loop reads via findConsensusLine) — zero key drift. In sim
// mode (snapshotTime) we hit the historical per-event endpoint so F5 reflects the snapshot, not now.
async function attachF5Odds(consensusLookup, oddsData, snapshotTime = null) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey || !oddsData || !consensusLookup) return 0;
  const mlb = oddsData.find(s => s.sport === "baseball_mlb");
  if (!mlb || !(mlb.games || []).length) return 0;
  let attached = 0;
  await Promise.all(mlb.games.map(async (game) => {
    try {
      if (!game.id) return;
      if (snapshotTime) require('./historical-odds-guard').assertHistoricalOddsAllowed(process.env, 'omega-legacy-v11');
      const base = snapshotTime
        ? `https://api.the-odds-api.com/v4/historical/sports/baseball_mlb/events/${game.id}/odds?regions=us,us2&markets=${F5_ODDS_MARKETS}&oddsFormat=american&apiKey=${apiKey}&date=${encodeURIComponent(snapshotTime)}`
        : `https://api.the-odds-api.com/v4/sports/baseball_mlb/events/${game.id}/odds?regions=us,us2&markets=${F5_ODDS_MARKETS}&oddsFormat=american&apiKey=${apiKey}`;
      const resp = await fetch(base, { signal: AbortSignal.timeout(8000) });
      if (!resp.ok) return;
      const raw = await resp.json();
      const ev = snapshotTime ? (raw.data || raw) : raw; // historical wraps the event in { data }
      const f5 = extractF5FromEvent(ev);
      if (!f5) return;
      let entry = consensusLookup[(game.home_team || "").toLowerCase()]
               || consensusLookup[(game.away_team || "").toLowerCase()];
      // Doubleheader: the team key resolves to the primary entry with twins chained. Attach
      // this event's F5 markets to the entry whose commence time matches THIS odds event —
      // the old code hung both games' F5 lines on one shared entry (second overwrote first).
      if (entry && entry._twins && entry._twins.length && game.commence_time) {
        const gt = Date.parse(game.commence_time);
        let best = entry, bestDiff = entry.commenceTime ? Math.abs(Date.parse(entry.commenceTime) - gt) : Infinity;
        for (const tw of entry._twins) {
          const d = tw.commenceTime ? Math.abs(Date.parse(tw.commenceTime) - gt) : Infinity;
          if (d < bestDiff) { bestDiff = d; best = tw; }
        }
        entry = best;
      }
      if (entry) { entry.f5 = f5; attached++; }
    } catch (e) { /* per-game F5 is optional — a miss just means no F5 candidate for that game */ }
  }));
  console.log(`[v10-f5] Attached real F5 lines to ${attached}/${mlb.games.length} MLB game(s)`);
  return attached;
}

// ── Fetch today's games + injuries from ESPN ──
async function fetchESPNData(dateISO) {
  const dateParam = dateISO.replace(/-/g, "");
  const results = [];

  for (const { sport, league, label } of ESPN_LEAGUES) {
    try {
      let scoreUrl = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/scoreboard?dates=${dateParam}`;
      // CFB: groups=80 = FBS; without it ESPN returns only Top-25 games and most of the slate is invisible.
      if (league === "college-football") scoreUrl += "&groups=80&limit=300";
      const scoreResp = await fetch(scoreUrl);
      if (!scoreResp.ok) continue;
      const scoreData = await scoreResp.json();
      const events = scoreData.events || [];
      if (events.length === 0) continue;

      const games = [];
      for (const event of events) {
        const competition = event.competitions?.[0];
        if (!competition) continue;
        const gameState = event.status?.type?.state || "pre";
        // Only evaluate pre-game — games already started do not qualify for picks
        // Exception: simulation mode (snapshotTime provided) treats all games as pre-game
        // since the model is running against historical lines with no knowledge of outcomes
        if (gameState !== "pre" && !_simMode) continue;

        const home = competition.competitors?.find(c => c.homeAway === "home");
        const away = competition.competitors?.find(c => c.homeAway === "away");

        const gameInfo = {
          name: event.name || event.shortName,
          date: event.date,
          status: event.status?.type?.description || "Scheduled",
          venue: competition.venue?.fullName || "",
          indoor: !!(competition.venue?.indoor) || FOOTBALL_INDOOR.test(competition.venue?.fullName || ""),
          home: home?.team?.displayName || "TBD",
          away: away?.team?.displayName || "TBD",
          homeRecord: home?.records?.[0]?.summary || "",
          awayRecord: away?.records?.[0]?.summary || "",
          homeId: home?.team?.id,
          awayId: away?.team?.id,
        };

        // CFB Saturdays can be 50+ games; per-team injury fetches would blow the timeout.
        // QB status comes from the league-wide injuries overlay in fetchFootballContext.
        const skipPerTeamInj = league === "college-football";
        for (const [side, team] of [["home", home], ["away", away]]) {
          if (!skipPerTeamInj && team?.team?.id) {
            try {
              const injUrl = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/teams/${team.team.id}/injuries`;
              const injResp = await fetch(injUrl);
              if (injResp.ok) {
                const injData = await injResp.json();
                // ESPN's MLB injuries endpoint often returns {} with no items — before this
                // the model silently believed "no injuries" (audit backlog). Log ONCE per run
                // so an empty feed is visible; adjustment behavior unchanged (measurement first).
                if (league === "mlb" && !(injData.items || []).length && !globalThis._mlbInjEmptyWarned) {
                  globalThis._mlbInjEmptyWarned = true;
                  console.log(`[v10-guard] ESPN MLB injuries endpoint returned no items — MLB injury adjustments are effectively OFF this run`);
                }
                gameInfo[`${side}Injuries`] = (injData.items || []).slice(0, 10).map(i => ({
                  name: i.athlete?.displayName || "Unknown",
                  status: i.status || "Unknown",
                  detail: i.details?.detail || "",
                }));
              }
            } catch (e) { /* skip */ }
          }
        }

        games.push(gameInfo);
      }

      if (games.length > 0) {
        results.push({ league: label, games });
      }
    } catch (e) {
      console.log(`[v10] ESPN fetch error for ${label}: ${e.message}`);
    }
  }

  console.log(`[v10] ESPN: ${results.length} leagues with games today`);
  return results;
}

// ── Fetch team statistics (ORtg, DRtg, Pace) from ESPN ──
async function fetchTeamStats(espnData) {
  const teamStats = {};

  for (const leagueData of (espnData || [])) {
    const leagueConfig = ESPN_LEAGUES.find(l => l.label === leagueData.league);
    if (!leagueConfig) continue;

    const teamIds = new Set();
    for (const game of leagueData.games) {
      if (game.homeId) teamIds.add(game.homeId);
      if (game.awayId) teamIds.add(game.awayId);
    }

    for (const teamId of teamIds) {
      try {
        const [statsResp, teamResp] = await Promise.all([
          fetch(`https://site.api.espn.com/apis/site/v2/sports/${leagueConfig.sport}/${leagueConfig.league}/teams/${teamId}/statistics`).catch(() => null),
          fetch(`https://site.api.espn.com/apis/site/v2/sports/${leagueConfig.sport}/${leagueConfig.league}/teams/${teamId}`).catch(() => null),
        ]);

        const stats = {};
        // truestats: category-scoped copy alongside the flat dict. ESPN repeats stat NAMES
        // across categories (MLB batting.runs = scored, pitching.runs = ALLOWED) and the flat
        // dict let the LAST category win — so every MLB team's "offense" was silently its runs
        // allowed. Offense reads must go through statsByCategory, never bare stats.runs.
        const statsByCategory = {};
        if (statsResp?.ok) {
          const data = await statsResp.json();
          const categories = data.results?.stats?.categories || data.splits?.categories || [];
          for (const cat of categories) {
            const catName = (cat.name || '').toLowerCase();
            if (catName && !statsByCategory[catName]) statsByCategory[catName] = {};
            for (const stat of (cat.stats || [])) {
              if (!stat.name) continue;
              stats[stat.name] = stat.value;
              if (catName) statsByCategory[catName][stat.name] = stat.value;
            }
          }
          for (const stat of (data.statistics || [])) {
            if (stat.name && stat.value !== undefined) stats[stat.name] = stat.value;
          }
        }

        let ppgFor = null, ppgAgainst = null;
        let recordTotal = null, recordHome = null, recordRoad = null;
        if (teamResp?.ok) {
          const teamData = await teamResp.json();
          const recordItems = teamData.team?.record?.items || [];
          recordTotal = (recordItems.find(i => i.type === 'total') || {}).summary || null;
          recordHome = (recordItems.find(i => i.type === 'home') || {}).summary || null;
          recordRoad = (recordItems.find(i => i.type === 'road') || {}).summary || null;
          for (const item of recordItems) {
            if (item.type === 'total') {
              for (const s of (item.stats || [])) {
                if (s.name === 'avgPointsFor') ppgFor = s.value;
                if (s.name === 'avgPointsAgainst') ppgAgainst = s.value;
                if (s.name === 'avgGoalsFor') ppgFor = s.value;
                if (s.name === 'avgGoalsAgainst') ppgAgainst = s.value;
                if (s.name === 'pointsFor' && !ppgFor && s.value && item.stats?.find(x => x.name === 'gamesPlayed')) {
                  const gp = item.stats.find(x => x.name === 'gamesPlayed')?.value;
                  if (gp > 0) ppgFor = s.value / gp;
                }
                if (s.name === 'pointsAgainst' && !ppgAgainst && s.value && item.stats?.find(x => x.name === 'gamesPlayed')) {
                  const gp = item.stats.find(x => x.name === 'gamesPlayed')?.value;
                  if (gp > 0) ppgAgainst = s.value / gp;
                }
              }
              break;
            }
          }
        }

        const pointsPerGame = stats.avgPoints || ppgFor || null;
        const pointsAllowed = ppgAgainst || null;

        let teamName = null;
        for (const game of leagueData.games) {
          if (String(game.homeId) === String(teamId)) { teamName = game.home; break; }
          if (String(game.awayId) === String(teamId)) { teamName = game.away; break; }
        }

        if (teamName) {
          const sportType = leagueConfig.sport;

          if (sportType === 'hockey') {
            const gamesPlayed = stats.games || 82;
            const shotsForTotal = stats.shotsTotal || null;
            const shotsAgainstTotal = stats.shotsAgainst || null;
            const goalsForTotal = stats.goals || null;
            const shotsFor = shotsForTotal ? shotsForTotal / gamesPlayed : null;
            const shotsAgainst = shotsAgainstTotal ? shotsAgainstTotal / gamesPlayed : null;
            const savePct = stats.savePct || null;
            const shootingPct = stats.shootingPct ? stats.shootingPct / 100 : null;
            const goalsAgainstPerGame = stats.avgGoalsAgainst || pointsAllowed;
            const goalsPerGame = goalsForTotal ? goalsForTotal / gamesPlayed : pointsPerGame;

            teamStats[teamName] = {
              sport: 'hockey', gamesPlayed,
              shotsFor: shotsFor ? Math.round(shotsFor * 10) / 10 : null,
              shotsAgainst: shotsAgainst ? Math.round(shotsAgainst * 10) / 10 : null,
              savePct: savePct ? Math.round(savePct * 1000) / 1000 : null,
              shootingPct: shootingPct ? Math.round(shootingPct * 1000) / 1000 : null,
              pointsPerGame: goalsPerGame ? Math.round(goalsPerGame * 100) / 100 : null,
              pointsAllowed: goalsAgainstPerGame ? Math.round(goalsAgainstPerGame * 100) / 100 : null,
              offensiveRating: null, defensiveRating: null, pace: null,
            };
          } else if (sportType === 'baseball') {
            const era = stats.ERA || null;
            const whip = stats.WHIP || null;
            const obp = stats.onBasePct || null;
            const slg = stats.slugAvg || null;
            const ops = (obp && slg) ? obp + slg : null;
            const gamesPlayed = stats.teamGamesPlayed || 1;
            // truestats: offense = BATTING runs only. Bare stats.runs was the pitching
            // category's runs ALLOWED (last-category overwrite, since 0c225fd 2026-06-07),
            // which inverted every MLB offense input — good teams deflated, bad inflated.
            const runsTotal = statsByCategory.batting?.runs ?? null;
            let runsPerGame = runsTotal ? runsTotal / gamesPlayed : pointsPerGame;
            // Sanity guard: MLB runs/game must be 2.5–7.5. Anything outside this range
            // means ESPN returned bad data (season totals, basketball-scale avgPoints, etc.).
            // League average is ~4.4 R/team/game. Force null → falls back to ELO historical.
            if (runsPerGame !== null && (runsPerGame < 2.5 || runsPerGame > 7.5)) {
              console.log(`[v10-guard] MLB runsPerGame=${runsPerGame?.toFixed(2)} for ${teamName} is outside [2.5, 7.5] — nulled (bad ESPN data)`);
              runsPerGame = null;
            }
            // truestats tripwire: batting runs/GP and the record's avgPointsFor are independent
            // ESPN sources for the SAME quantity. Divergence >0.5 R/G means a parse broke
            // again — log loudly and trust the record split (verified correct 2026-08-18).
            if (runsPerGame && ppgFor && Math.abs(runsPerGame - ppgFor) > 0.5) {
              console.log(`[v10-guard] MLB OFFENSE MISMATCH ${teamName}: batting ${runsPerGame.toFixed(2)} R/G vs record avgPointsFor ${ppgFor.toFixed(2)} — using record value`);
              runsPerGame = ppgFor;
            }

            teamStats[teamName] = {
              sport: 'baseball',
              era: era !== null ? Math.round(era * 100) / 100 : null,
              whip: whip !== null ? Math.round(whip * 100) / 100 : null,
              ops: ops ? Math.round(ops * 1000) / 1000 : null,
              pointsPerGame: runsPerGame ? Math.round(runsPerGame * 10) / 10 : null,
              pointsAllowed: pointsAllowed ? Math.round(pointsAllowed * 10) / 10 : null,
              offensiveRating: null, defensiveRating: null, pace: null,
            };
          } else if (sportType === 'football') {
            const gamesPlayed = stats.games || stats.teamGamesPlayed || null;
            teamStats[teamName] = {
              sport: 'football',
              pointsPerGame: pointsPerGame ? Math.round(pointsPerGame * 10) / 10 : null,
              pointsAllowed: pointsAllowed ? Math.round(pointsAllowed * 10) / 10 : null,
              gamesPlayed,
              offensiveRating: null, defensiveRating: null, pace: null,
            };
          } else if (sportType === 'soccer') {
            const shotsOnGoal = stats.shotsOnTarget || stats.shotsOnGoal || stats.avgShotsOnTarget || null;
            const goalsPerGame = pointsPerGame;
            const goalsAgainst = pointsAllowed;
            const conversionRate = (shotsOnGoal && goalsPerGame && shotsOnGoal > 0) ? goalsPerGame / shotsOnGoal : null;

            teamStats[teamName] = {
              sport: 'soccer',
              shotsOnGoal: shotsOnGoal ? Math.round(shotsOnGoal * 10) / 10 : null,
              conversionRate: conversionRate ? Math.round(conversionRate * 1000) / 1000 : null,
              pointsPerGame: goalsPerGame ? Math.round(goalsPerGame * 10) / 10 : null,
              pointsAllowed: goalsAgainst ? Math.round(goalsAgainst * 10) / 10 : null,
              offensiveRating: null, defensiveRating: null, pace: null,
            };
          } else {
            const fga = stats.avgFieldGoalsAttempted || null;
            const fta = stats.avgFreeThrowsAttempted || null;
            const to = stats.avgTurnovers || null;
            const oreb = stats.avgOffensiveRebounds || null;
            let pace = null;
            if (fga && fta && to && oreb) pace = fga + 0.44 * fta + to - oreb;

            let offensiveRating = null, defensiveRating = null;
            if (pace && pace > 0) {
              if (pointsPerGame) offensiveRating = (pointsPerGame / pace) * 100;
              if (pointsAllowed) defensiveRating = (pointsAllowed / pace) * 100;
            }

            teamStats[teamName] = {
              sport: 'basketball',
              offensiveRating: offensiveRating ? Math.round(offensiveRating * 10) / 10 : null,
              defensiveRating: defensiveRating ? Math.round(defensiveRating * 10) / 10 : null,
              pace: pace ? Math.round(pace * 10) / 10 : null,
              pointsPerGame: pointsPerGame ? Math.round(pointsPerGame * 10) / 10 : null,
              pointsAllowed: pointsAllowed ? Math.round(pointsAllowed * 10) / 10 : null,
            };
          }
          if (teamStats[teamName]) {
            teamStats[teamName].recordTotal = recordTotal;
            teamStats[teamName].recordHome = recordHome;
            teamStats[teamName].recordRoad = recordRoad;
          }
        }
      } catch (e) { /* continue */ }
    }
  }

  console.log(`[v10] Fetched team stats for ${Object.keys(teamStats).length} teams`);
  return teamStats;
}

// ── Phase-4a sharp pitching λ: FIP from free MLB StatsAPI peripherals ──────────────
// The run projection historically scaled the opposing offense by the starter's raw ERA, which is
// noise-prone (defense/luck/sequencing). FIP = (13·HR + 3·(BB+HBP) − 2·K)/IP + cFIP isolates the
// pitcher's own run-prevention skill. Hindsight-free backtest (2026-06-25,
// ~/webetai-backtest/mlb_fip_validation.py) showed FIP is better-CALIBRATED than ERA on both run
// lines and totals — but ONLY once the sample is stable (≥~30 IP); below that the FIP estimate is
// itself noise and loses to ERA. So we gate on IP and fall back to ERA when thin. Downstream is
// IDENTICAL (same regress→clamp[0.82,1.18] guardrail, same NegBinom run-distribution).
const MLB_FIP_CONST  = 3.15; // cFIP — pins league FIP ≈ league ERA (~4.20); measured 3.16 in the 2026 backtest
const MLB_FIP_MIN_IP = 30;   // require ≥30 season IP before trusting FIP over ERA (below it FIP is noise — backtest)
const MLB_FIP_IP_REG = 50;   // IP-weighted regression strength toward league FIP
const MLB_LG_RUN     = 4.20; // league run-environment anchor shared by the ERA and FIP regressions
// Market-discipline (2026-06-26): the model regresses high-scoring matchups toward the mean, so on
// high-total games it projects below the line and takes the Under — those Unders bled −11.5% ROI /
// 33.9% beat-close (n=62, z=−2.54) vs the close. Skipping MLB Under bets when the line ≥ this value
// improved realized ROI +2.6pp, stable out-of-sample in BOTH season halves (~/webetai-backtest/
// mlb_hightotal_validation.py). A −EV-bleed filter, not a profit engine. Over bets here are untouched.
const MLB_UNDER_SKIP_TOTAL = 9.5;

// StatsAPI reports innings as "6.1" = 6⅓ and "6.2" = 6⅔. Convert to a true float.
function ipToFloat(s) {
  if (s == null) return 0;
  const v = parseFloat(String(s));
  if (!isFinite(v)) return 0;
  const whole = Math.trunc(v);
  const frac = Math.round((v - whole) * 10);
  return whole + (frac === 1 ? 1 / 3 : frac === 2 ? 2 / 3 : 0);
}

// Normalize MLB team names so StatsAPI `team.name` joins to ESPN displayName keys. 29/30 are identical
// full names; "Athletics" (Oakland/Sacramento/Athletics) is the one franchise whose label drifts.
function normTeamMLB(n) {
  const s = String(n || '').toLowerCase().replace(/\./g, '').trim();
  if (s.includes('athletics')) return 'athletics';
  return s;
}

// Sharp run-suppression metric for a starting pitcher, expressed on the league run scale (~MLB_LG_RUN).
// Prefers FIP (IP-weighted regression toward league FIP) once the sample is stable (≥MLB_FIP_MIN_IP IP);
// otherwise the starter's ERA with the prior flat-50% shrink; otherwise the team ERA; otherwise null.
// In the no-FIP case this is byte-identical to the prior v10.3.1 ERA path. Returns {metric, signal}|null.
function mlbStarterRunMetric(pitcher, teamFallbackERA) {
  if (pitcher && typeof pitcher.fip === 'number' && isFinite(pitcher.fip)
      && typeof pitcher.fipIP === 'number' && pitcher.fipIP >= MLB_FIP_MIN_IP) {
    const reg = (pitcher.fip * pitcher.fipIP + MLB_LG_RUN * MLB_FIP_IP_REG) / (pitcher.fipIP + MLB_FIP_IP_REG);
    return { metric: reg, signal: 'FIP' };
  }
  const era = (pitcher && pitcher.era) || teamFallbackERA;
  if (era) return { metric: (era + MLB_LG_RUN) / 2, signal: (pitcher && pitcher.era) ? 'ERA' : 'teamERA' };
  return null;
}

// Fetch today's probable starters + their season peripherals → FIP, keyed by normalized team name.
// EVERY fetch is wrapped in AbortSignal.timeout + try/catch so a slow/missing StatsAPI response can
// NEVER hang or kill the run (Stage-1 lesson). Any failure simply omits that pitcher's FIP and the
// projection transparently falls back to ERA. Returns { [normTeam]: { fip, ip, pitcher } }.
async function fetchPitcherFIP(dateISO) {
  const fipMap = {};
  try {
    const season = (dateISO && /^\d{4}/.test(dateISO)) ? dateISO.slice(0, 4) : String(new Date().getFullYear());
    const schedURL = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${dateISO}&hydrate=probablePitcher`;
    const sresp = await fetch(schedURL, { signal: AbortSignal.timeout(6000) });
    if (!sresp.ok) { console.log(`[v10-fip] StatsAPI schedule HTTP ${sresp.status}`); return fipMap; }
    const sdata = await sresp.json();
    const games = (sdata && sdata.dates && sdata.dates[0] && sdata.dates[0].games) || [];
    const probables = [];
    for (const g of games) {
      for (const side of ['home', 'away']) {
        const t = g && g.teams && g.teams[side];
        const pp = t && t.probablePitcher;
        if (pp && pp.id && t.team && t.team.name) {
          probables.push({ team: t.team.name, id: pp.id, name: pp.fullName || 'Unknown', gameDate: g.gameDate || null });
        }
      }
    }
    await Promise.all(probables.map(async (p) => {
      try {
        const url = `https://statsapi.mlb.com/api/v1/people/${p.id}/stats?stats=season&group=pitching&season=${season}`;
        const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) return;
        const d = await r.json();
        const st = d && d.stats && d.stats[0] && d.stats[0].splits && d.stats[0].splits[0] && d.stats[0].splits[0].stat;
        if (!st) return;
        const ip = ipToFloat(st.inningsPitched);
        if (!ip || ip <= 0) return;
        const hr = Number(st.homeRuns) || 0, bb = Number(st.baseOnBalls) || 0,
              hbp = Number(st.hitByPitch) || 0, k = Number(st.strikeOuts) || 0;
        const fip = (13 * hr + 3 * (bb + hbp) - 2 * k) / ip + MLB_FIP_CONST;
        if (isFinite(fip)) {
          const rec = { fip, ip, pitcher: p.name, gameDate: p.gameDate || null };
          const nk = normTeamMLB(p.team);
          // Doubleheader-safe: plain team key keeps the FIRST game's starter; a per-game
          // dated key holds each start so pricing can resolve the right arm per game.
          if (!fipMap[nk]) fipMap[nk] = rec;
          if (p.gameDate) fipMap[`${nk}|${p.gameDate}`] = rec;
        }
      } catch (e) { /* skip this pitcher; ERA fallback applies at projection time */ }
    }));
  } catch (e) {
    console.log(`[v10-fip] StatsAPI FIP fetch failed: ${e.message}`);
  }
  console.log(`[v10-fip] Computed FIP for ${Object.keys(fipMap).length} probable starters`);
  return fipMap;
}

// ── Fetch MLB starting pitchers from ESPN scoreboard ──
async function fetchStartingPitchers(espnData) {
  const pitcherData = {};
  if (!espnData) return pitcherData;

  const mlbLeague = espnData.find(l => l.league === "MLB");
  if (!mlbLeague || mlbLeague.games.length === 0) return pitcherData;

  try {
    // ET date, not UTC: an evening-ET run under UTC "today" grabbed TOMORROW's slate,
    // attaching the wrong probable starters (audit backlog item, fixed for omega 2026-08-22).
    const etDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const dateParam = etDate.replace(/-/g, '');
    const resp = await fetch(`https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard?dates=${dateParam}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return pitcherData;
    const data = await resp.json();

    for (const event of (data.events || [])) {
      const competition = event.competitions?.[0];
      if (!competition) continue;

      for (const competitor of (competition.competitors || [])) {
        const teamName = competitor.team?.displayName || competitor.team?.name || '';
        const probables = competitor.probables || [];
        for (const p of probables) {
          if (p.abbreviation === 'SP' || p.playerId) {
            const stats = {};
            for (const s of (p.statistics || [])) {
              if (s.abbreviation === 'ERA') stats.era = parseFloat(s.displayValue) || null;
              if (s.abbreviation === 'WHIP') stats.whip = parseFloat(s.displayValue) || null;
            }
            if (teamName) {
              const entry = {
                // ESPN now returns the generic "Probable Starting Pitcher" in displayName; the real
                // name is nested under `athlete` (payload change ~2026-06). Prefer athlete.* fields.
                pitcher: p.athlete?.displayName || p.athlete?.fullName || p.displayName || p.fullName || 'Unknown',
                era: stats.era,
                whip: stats.whip,
                gameDate: event.date || null,
              };
              // Doubleheader-safe: plain team key = FIRST game's starter (was last-write-wins,
              // which priced BOTH twin-bill games with the nightcap's arm); dated key = per game.
              if (!pitcherData[teamName]) pitcherData[teamName] = entry;
              if (event.date) pitcherData[`${teamName}|${event.date}`] = entry;
            }
          }
        }
      }
    }
  } catch (e) {
    console.log(`[v10-pitcher] ESPN starting pitcher fetch failed: ${e.message}`);
  }

  console.log(`[v10-pitcher] Fetched starting pitchers for ${Object.keys(pitcherData).length} MLB teams`);
  return pitcherData;
}

// ── Fetch pre-built team ratings from Blobs ──
async function fetchRatings() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return null;
  try {
    const resp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-ratings/latest`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (resp.ok) {
      const data = await resp.json();
      console.log(`[v10] Loaded ratings from ${data.generatedAt}`);
      return data;
    }
  } catch (e) {
    console.log(`[v10] Ratings fetch failed: ${e.message}`);
  }
  return null;
}

// ── Fetch opening lines (captured at 9am ET) for stale-line detection ──
async function fetchOpeningLines(dateISO) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return null;
  try {
    const resp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks/opening-lines-${dateISO}`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (resp.ok) {
      const data = await resp.json();
      console.log(`[v10] Loaded opening lines: ${data.gameCount || 0} games from ${data.capturedAt || 'unknown'}`);
      return data.games || {};
    }
  } catch (e) {
    console.log(`[v10] Opening lines fetch failed: ${e.message}`);
  }
  return null;
}

// ── Stale line detection: compare opening line to current consensus ──
// If the line has already moved toward our model's price, the "edge" is partially captured
// by the market. Reduce confidence. If it hasn't moved, our edge is fresh.
function computeLineMovementSignal(candidate, openingLines) {
  if (!openingLines) return null;
  const key = `${candidate.awayTeam} @ ${candidate.homeTeam}`.toLowerCase();
  const opening = openingLines[key];
  if (!opening) return null;

  const isTotal = candidate.market === "Total";
  const isML = candidate.market === "Moneyline";

  if (isTotal && opening.openTotal !== null && candidate.consensusLine) {
    const openLine = opening.openTotal;
    const currentLine = candidate.consensusLine;
    const modelProj = candidate.modelProjection;
    const movement = currentLine - openLine; // positive = total moved up
    const modelDirection = modelProj > currentLine ? 1 : -1; // 1 = over, -1 = under
    const movementTowardModel = movement * modelDirection;

    if (Math.abs(movement) < 0.5) return { signal: "fresh", movement: 0, desc: "line stable" };
    if (movementTowardModel > 0) return { signal: "stale", movement: movementTowardModel, desc: `total moved ${movement > 0 ? 'up' : 'down'} ${Math.abs(movement).toFixed(1)} toward model` };
    return { signal: "contrarian", movement: movementTowardModel, desc: `total moved ${movement > 0 ? 'up' : 'down'} ${Math.abs(movement).toFixed(1)} away from model` };
  }

  if (!isTotal && !isML && opening.openSpread !== null) {
    const openSpread = opening.openSpread; // home spread
    const currentSpread = candidate.consensusLine;
    const modelSpread = candidate.modelProjection;
    const movement = currentSpread - openSpread;
    // v10.4 sign fix: model BELOW the current line means toward-model movement is DOWNWARD
    // (negative), so direction must be -1 (mirrors the totals branch above). The old inverted
    // sign penalized fresh spread edges as "stale" and boosted already-captured ones.
    const modelDirection = modelSpread < currentSpread ? -1 : 1; // which way model disagrees
    const movementTowardModel = movement * modelDirection;

    if (Math.abs(movement) < 0.5) return { signal: "fresh", movement: 0, desc: "line stable" };
    if (movementTowardModel > 0) return { signal: "stale", movement: movementTowardModel, desc: `spread moved ${Math.abs(movement).toFixed(1)} toward model` };
    return { signal: "contrarian", movement: movementTowardModel, desc: `spread moved ${Math.abs(movement).toFixed(1)} away from model` };
  }

  return null;
}

// ── Fetch self-optimization parameters (computed weekly by self-optimize.js) ──
async function fetchSelfOptimizeParams() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return null;
  try {
    const resp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/self-optimize-params`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (resp.ok) {
      const data = await resp.json();
      console.log(`[v10] Loaded self-optimize params from ${data.generatedAt} (${data.sampleSize} results)`);
      return data;
    }
  } catch (e) {
    console.log(`[v10] Self-optimize params fetch failed: ${e.message}`);
  }
  return null;
}

// ── Fetch calibration data ──
async function fetchCalibrationData() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return null;
  try {
    const resp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks/calibration`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (resp.ok) {
      const data = await resp.json();
      console.log(`[v10] Loaded calibration data`);
      return data;
    }
  } catch (e) {
    console.log(`[v10] Calibration fetch failed: ${e.message}`);
  }
  return null;
}

// ── CLV FEEDBACK LOOP ──
// Read last 14 days of CLV data. Compute per-sport and per-market CLV beat rates.
// Returns multipliers: { "NBA": 1.05, "NHL": 0.92, "market_Moneyline": 0.88, ... }
async function fetchCLVFeedback() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return {};

  try {
    const indexResp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/picks-dates`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (!indexResp.ok) return {};
    const dateIndex = await indexResp.json();
    const allDates = (Array.isArray(dateIndex) ? dateIndex : []).sort().reverse().slice(0, 14);

    const clvEntries = [];
    for (const d of allDates) {
      try {
        const resp = await fetch(
          `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/clv-${d}`,
          { headers: { "Authorization": `Bearer ${token}` } }
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data.bySport || data.byMarket) clvEntries.push(data);
        }
      } catch (e) { /* skip missing days */ }
    }

    if (clvEntries.length < 3) {
      console.log(`[v10-clv] Only ${clvEntries.length} CLV entries (need 3+), skipping feedback`);
      return {};
    }

    const agg = {};
    for (const entry of clvEntries) {
      if (entry.bySport) {
        for (const [sport, data] of Object.entries(entry.bySport)) {
          if (!agg[sport]) agg[sport] = { totalCLV: 0, count: 0, beatCount: 0 };
          agg[sport].totalCLV += data.clvSum || 0;
          agg[sport].count += data.count || 0;
          agg[sport].beatCount += data.beat || 0;
        }
      }
      if (entry.byMarket) {
        for (const [market, data] of Object.entries(entry.byMarket)) {
          const key = `market_${market}`;
          if (!agg[key]) agg[key] = { totalCLV: 0, count: 0, beatCount: 0 };
          agg[key].totalCLV += data.clvSum || 0;
          agg[key].count += data.count || 0;
          agg[key].beatCount += data.beat || 0;
        }
      }
    }

    // Beat rate → multiplier: >55% = boost (up to 1.15x), <45% = penalty (down to 0.85x)
    const multipliers = {};
    for (const [key, data] of Object.entries(agg)) {
      if (data.count < 5) continue;
      const beatRate = data.beatCount / data.count;
      let mult = 1.0;
      if (beatRate > 0.55) mult = 1.0 + Math.min(0.15, (beatRate - 0.55) * 1.0);
      else if (beatRate < 0.45) mult = 1.0 - Math.min(0.15, (0.45 - beatRate) * 1.0);
      multipliers[key] = +mult.toFixed(3);
      console.log(`[v10-clv] ${key}: ${data.count} picks, beat=${(beatRate*100).toFixed(0)}%, avgCLV=${((data.totalCLV/data.count)*100).toFixed(1)}c, mult=${mult.toFixed(3)}`);
    }

    console.log(`[v10-clv] Feedback from ${clvEntries.length} days, ${Object.keys(multipliers).length} multipliers`);
    return multipliers;
  } catch (e) {
    console.log(`[v10-clv] CLV feedback failed: ${e.message}`);
    return {};
  }
}

// ── Parse prediction market title to extract bet type, handicap, direction, sport ──
function parseMarketTitle(title, description) {
  const text = ((title || '') + ' ' + (description || '')).toLowerCase();
  let type = 'unknown', handicap = null, team = null, direction = null, sport = null;

  // Sport detection
  if (/\bnba\b|basketball/.test(text) && !/ncaa|college/.test(text)) sport = 'NBA';
  else if (/\bnhl\b|hockey/.test(text)) sport = 'NHL';
  else if (/\bmlb\b|baseball/.test(text)) sport = 'MLB';
  else if (/\bncaa\b|college basketball|march madness/.test(text)) sport = 'NCAAB';
  else if (/\bepl\b|premier league/.test(text)) sport = 'EPL';
  else if (/\bla liga\b/.test(text)) sport = 'La Liga';
  else if (/\bserie a\b/.test(text)) sport = 'Serie A';
  else if (/\bbundesliga\b/.test(text)) sport = 'Bundesliga';
  else if (/\bligue 1\b/.test(text)) sport = 'Ligue 1';
  else if (/\bmls\b/.test(text)) sport = 'MLS';
  else if (/\bucl\b|champions league/.test(text)) sport = 'UCL';
  else if (/\beuropa league\b/.test(text)) sport = 'Europa';

  // Total detection (check first — "over 225.5" is unambiguous)
  let m;
  if ((m = text.match(/over\s+([\d.]+)/))) {
    type = 'total'; handicap = parseFloat(m[1]); direction = 'over';
  } else if ((m = text.match(/under\s+([\d.]+)/))) {
    type = 'total'; handicap = parseFloat(m[1]); direction = 'under';
  } else if ((m = text.match(/total[s]?\s*(?:points?|goals?)?\s*(?:over|o\/u)?\s*([\d.]+)/))) {
    type = 'total'; handicap = parseFloat(m[1]); direction = 'over';
  }

  // Spread detection (team followed by +/- number)
  if (type === 'unknown') {
    if ((m = text.match(/(.+?)\s+([+-]\d+\.?\d*)\s*(?:spread|pts|points)?/))) {
      type = 'spread'; team = m[1].trim(); handicap = parseFloat(m[2]);
    } else if ((m = text.match(/spread\s*[:\-]?\s*(.+?)\s+([+-]?\d+\.?\d*)/))) {
      type = 'spread'; team = m[1].trim(); handicap = parseFloat(m[2]);
    } else if ((m = text.match(/cover\s+([+-]?\d+\.?\d*)/))) {
      type = 'spread'; handicap = parseFloat(m[1]);
    }
  }

  // Moneyline detection
  if (type === 'unknown') {
    if ((m = text.match(/will\s+(?:the\s+)?(.+?)\s+(?:win|beat|defeat)/))) {
      type = 'moneyline'; team = m[1].trim();
    } else if ((m = text.match(/(.+?)\s+to\s+win/))) {
      type = 'moneyline'; team = m[1].trim();
    } else if (/\bmoneyline\b|\bml\b|\bwin\b/.test(text)) {
      type = 'moneyline';
    }
  }

  return { type, handicap, team, direction, sport };
}

// ── Classify candidate bet type to canonical form ──
function classifyCandidateBetType(candidate) {
  const mkt = (candidate.market || '').toLowerCase();
  let type = 'unknown', handicap = null, direction = null;

  if (mkt === 'total') {
    type = 'total';
    const m = (candidate.side || '').match(/(over|under)\s+([\d.]+)/i);
    if (m) { direction = m[1].toLowerCase(); handicap = parseFloat(m[2]); }
  } else if (/spread|puck line|run line/.test(mkt)) {
    type = 'spread';
    const m = (candidate.side || '').match(/([+-]?\d+\.?\d*)/);
    if (m) handicap = parseFloat(m[1]);
  }

  return { type, handicap, direction };
}

// ── Compute quality weight for a prediction market signal (0.0-1.0) ──
function computeMarketQuality(market, alignmentType) {
  // Volume: continuous log scale
  const vol = Math.max(market.volume || 1, 1);
  const volumeWeight = Math.min(1.0, Math.log10(vol) / 5); // 100→0.4, 1K→0.6, 10K→0.8, 100K→1.0

  // Bid-ask spread (Kalshi only)
  let bidAskWeight = 1.0;
  if (market.bidAskSpread !== null && market.bidAskSpread !== undefined) {
    if (market.bidAskSpread < 0.03) bidAskWeight = 1.0;
    else if (market.bidAskSpread < 0.08) bidAskWeight = 0.8;
    else if (market.bidAskSpread < 0.15) bidAskWeight = 0.5;
    else bidAskWeight = 0.2;
  }

  // Alignment: exact match = 1.0, partial (ML→spread) = 0.5, none = 0.0
  let alignWeight = 0.0;
  if (alignmentType === 'exact') alignWeight = 1.0;
  else if (alignmentType === 'partial') alignWeight = 0.5;

  return volumeWeight * bidAskWeight * alignWeight;
}

// ── Convert moneyline win prob to approximate spread cover prob ──
function moneylineToSpreadCoverApprox(mlProb) {
  return 0.5 + (mlProb - 0.5) * 0.6;
}

// ── WEATHER MODELING for outdoor sports (MLB, soccer, outdoor NHL) ──
// Wind, temperature, and precipitation affect scoring. Key effects:
// - MLB: wind blowing out at >10mph → +0.5 runs total. Temp >85°F → +0.3 runs.
// - MLB: wind blowing in at >10mph → -0.5 runs total. Temp <45°F → -0.3 runs.
// - Soccer: rain → slight under bias (-0.15 goals). Cold <40°F → -0.1 goals.
const OUTDOOR_VENUES_MLB = [
  "Wrigley Field", "Fenway Park", "Dodger Stadium", "Oracle Park", "Kauffman Stadium",
  "Coors Field", "PNC Park", "Nationals Park", "Yankee Stadium", "Citi Field",
  "Citizens Bank Park", "Camden Yards", "Comerica Park", "Progressive Field",
  "Target Field", "Busch Stadium", "Great American Ball Park", "Guaranteed Rate Field",
  "Angel Stadium", "T-Mobile Park", "Oakland Coliseum", "Petco Park",
]; // Most MLB parks are outdoor — this covers the majority

async function fetchWeatherForGames(espnData) {
  // Use wttr.in (free, no API key needed) for venue weather
  const weatherData = {};
  const outdoorGames = [];

  for (const league of (espnData || [])) {
    const isSoccer = ["EPL", "La Liga", "Serie A", "Bundesliga", "Ligue 1", "MLS", "UCL", "Europa"].includes(league.league);
    const isMLB = league.league === "MLB";
    const isFootball = league.league === "NFL" || league.league === "NCAAF";
    if (!isSoccer && !isMLB && !isFootball) continue;

    for (const game of league.games) {
      if (!game.venue && !isFootball) continue;
      // MLB dome detection (skip domes)
      if (isMLB && /dome|roof|retractable|tropicana|minute maid|daikin|american family|rogers centre|loanDepot/i.test(game.venue || "")) continue;
      if (isFootball && (game.indoor || FOOTBALL_INDOOR.test(game.venue || ""))) continue;
      outdoorGames.push({ venue: game.venue || "", home: game.home, away: game.away, league: league.league });
    }
  }

  // Batch weather lookups (limit raised for football slates; wttr.in is free)
  for (const game of outdoorGames.slice(0, 15)) {
    try {
      // Use venue city name for weather lookup. Fallback derives the CITY from the home
      // team's name — the old fallback used the NICKNAME (last word, e.g. "Cubs"), which
      // geocodes garbage (audit backlog, fixed for omega 2026-08-22).
      const cityMatch = (game.venue || "").match(/,\s*([A-Za-z .]+)/);
      const city = cityMatch ? cityMatch[1].trim()
        : (game.league === "NFL" || game.league === "NCAAF") ? footballCityFromTeam(game.home) : mlbCityFromTeam(game.home);
      const resp = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, {
        headers: { "User-Agent": "WeBetAI/1.0" },
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) {
        const data = await resp.json();
        const current = data.current_condition?.[0];
        if (current) {
          const key = `${game.away} @ ${game.home}`.toLowerCase();
          weatherData[key] = {
            tempF: parseInt(current.temp_F) || 70,
            windMph: parseInt(current.windspeedMiles) || 0,
            windDir: current.winddir16Point || "",
            precipMM: parseFloat(current.precipMM) || 0,
            humidity: parseInt(current.humidity) || 50,
            desc: current.weatherDesc?.[0]?.value || "",
            venue: game.venue,
          };
        }
      }
    } catch (e) { /* timeout or error — skip */ }
  }

  console.log(`[v10-weather] Fetched weather for ${Object.keys(weatherData).length}/${outdoorGames.length} outdoor games`);
  return weatherData;
}

function computeWeatherAdjustment(candidate, weatherData) {
  if (!weatherData) return { totalAdj: 0, method: "" };
  const key = `${candidate.awayTeam} @ ${candidate.homeTeam}`.toLowerCase();
  const wx = weatherData[key];
  if (!wx) return { totalAdj: 0, method: "" };

  let totalAdj = 0;
  const parts = [];
  const isMLB = candidate.sport === "MLB";
  const isFootball = candidate.sport === "NFL" || candidate.sport === "NCAAF";

  if (isMLB) {
    // Wind effect on totals — use direction when available
    const OUTBOUND_DIRS = new Set(["S", "SW", "W", "SSW", "WSW"]);
    const INBOUND_DIRS = new Set(["N", "NE", "E", "NNE", "ENE"]);
    if (wx.windMph > 10 && wx.windDir) {
      const dir = wx.windDir.toUpperCase();
      if (OUTBOUND_DIRS.has(dir)) {
        totalAdj += 0.5;
        parts.push(`wind ${wx.windMph}mph ${dir} (out)→+0.5`);
      } else if (INBOUND_DIRS.has(dir)) {
        totalAdj -= 0.5;
        parts.push(`wind ${wx.windMph}mph ${dir} (in)→-0.5`);
      } else {
        // Crosswind or calm — no adjustment
        parts.push(`wind ${wx.windMph}mph ${dir} (cross)→0`);
      }
    } else if (wx.windMph > 10) {
      // No direction available — conservative +0.5 (legacy behavior)
      totalAdj += 0.5;
      parts.push(`wind ${wx.windMph}mph→+0.5`);
    }
    // Temperature effect
    if (wx.tempF > 85) { totalAdj += 0.3; parts.push(`hot ${wx.tempF}°F→+0.3`); }
    else if (wx.tempF < 45) { totalAdj -= 0.3; parts.push(`cold ${wx.tempF}°F→-0.3`); }
    // Coors Field altitude (always adds runs)
    if (wx.venue && /coors/i.test(wx.venue)) { totalAdj += 0.8; parts.push(`altitude→+0.8`); }
  } else if (isFootball) {
    if (wx.windMph > 20) { totalAdj -= 3.0; parts.push(`wind ${wx.windMph}mph→-3.0`); }
    else if (wx.windMph > 15) { totalAdj -= 1.5; parts.push(`wind ${wx.windMph}mph→-1.5`); }
    if (wx.tempF < 20) { totalAdj -= 2.5; parts.push(`cold ${wx.tempF}°F→-2.5`); }
    else if (wx.tempF < 32) { totalAdj -= 1.5; parts.push(`cold ${wx.tempF}°F→-1.5`); }
    if (wx.precipMM > 2) { totalAdj -= 2.0; parts.push(`precip ${wx.precipMM}mm→-2.0`); }
    else if (wx.precipMM > 0.5) { totalAdj -= 1.0; parts.push(`precip ${wx.precipMM}mm→-1.0`); }
  } else {
    // Soccer: rain/cold suppress scoring
    if (wx.precipMM > 1) { totalAdj -= 0.15; parts.push(`rain→-0.15`); }
    if (wx.tempF < 40) { totalAdj -= 0.1; parts.push(`cold ${wx.tempF}°F→-0.1`); }
  }

  return {
    totalAdj,
    method: parts.length > 0 ? ` [weather: ${parts.join(', ')}]` : "",
  };
}

// ── Fetch prediction market data (Kalshi + Polymarket) for cross-reference ──
async function fetchPredictionMarkets() {
  const markets = [];

  // Kalshi — structured sports endpoints (targeted, not generic)
  const KALSHI_SERIES = [
    "KXNBAGAME", "KXNBASPREAD", "KXNBATOTAL",
    "KXNHLGAME", "KXNHLSPREAD",
    "KXMLBGAME", "KXMLBSPREAD",
  ];
  try {
    for (const series of KALSHI_SERIES) {
      const resp = await fetch(`https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${series}&with_nested_markets=true&status=open`);
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const event of (data.events || [])) {
        for (const m of (event.markets || [])) {
          const title = m.title || m.subtitle || '';
          const lastPrice = m.last_price_dollars || m.last_price || 0;
          const yesBid = m.yes_bid_dollars || m.yes_bid || 0;
          const yesAsk = m.yes_ask_dollars || m.yes_ask || 0;
          const yesPrice = yesBid > 0 && yesAsk > 0 ? (yesBid + yesAsk) / 2 : lastPrice || 0.5;
          const parsed = parseMarketTitle(title, m.category || m.subtitle || '');
          const bidAskSpread = (yesBid > 0 && yesAsk > 0) ? (yesAsk - yesBid) : null;
          const previousPrice = m.previous_price_dollars || m.previous_price || m.last_price || 0;
          markets.push({
            source: 'Kalshi',
            title,
            yesPrice,
            noPrice: 1 - yesPrice,
            volume: parseFloat(m.volume_24h_fp || m.volume_24h) || 0,
            openInterest: parseFloat(m.open_interest) || 0,
            ticker: m.ticker || '',
            parsedType: parsed.type,
            parsedHandicap: parsed.handicap,
            parsedTeam: parsed.team,
            parsedDirection: parsed.direction,
            parsedSport: parsed.sport,
            bidAskSpread,
            priceMovement: (lastPrice || 0) - (previousPrice || lastPrice || 0),
          });
        }
      }
    }
  } catch (e) {
    console.log(`[v10] Kalshi fetch failed: ${e.message}`);
  }

  // Polymarket — sports-filtered endpoints
  try {
    for (const marketType of ['moneyline', 'spreads']) {
      const resp = await fetch(`https://gamma-api.polymarket.com/markets?closed=false&active=true&limit=100&order=volume24hr&ascending=false&sportsMarketType=${marketType}`);
      if (!resp.ok) continue;
      const data = await resp.json();
      for (const m of (data || [])) {
        const q = (m.question || m.groupItemTitle || '').toLowerCase();
        if (/nba|nhl|mlb|ncaa|nfl|soccer|over|under|spread|win|playoff|series/.test(q)) {
          const prices = m.outcomePrices ? JSON.parse(m.outcomePrices) : [];
          const parsed = parseMarketTitle(m.question || m.groupItemTitle || '', m.description || '');
          markets.push({
            source: 'Polymarket',
            title: m.question || m.groupItemTitle || '',
            yesPrice: parseFloat(prices[0]) || 0.5,
            noPrice: parseFloat(prices[1]) || 0.5,
            volume: parseFloat(m.volume24hr) || 0,
            ticker: m.slug || '',
            parsedType: parsed.type,
            parsedHandicap: parsed.handicap,
            parsedTeam: parsed.team,
            parsedDirection: parsed.direction,
            parsedSport: parsed.sport,
            bidAskSpread: null,
            bestBid: parseFloat(m.bestBid) || null,
            bestAsk: parseFloat(m.bestAsk) || null,
            oneDayPriceChange: parseFloat(m.oneDayPriceChange) || 0,
            liquidityClob: parseFloat(m.liquidityClob) || 0,
            priceMovement: parseFloat(m.oneDayPriceChange) || 0,
          });
        }
      }
    }
  } catch (e) {
    console.log(`[v10] Polymarket fetch failed: ${e.message}`);
  }

  console.log(`[v10] Prediction markets: ${markets.length} sports markets found`);
  return markets;
}

// ── Match prediction market to a candidate — multi-match, type-aligned aggregation ──
function getPredictionMarketSignal(candidate, predictionMarkets) {
  if (!predictionMarkets || predictionMarkets.length === 0) return null;

  const homeLast = candidate.homeTeam.toLowerCase().split(' ').pop();
  const awayLast = candidate.awayTeam.toLowerCase().split(' ').pop();
  const candidateBet = classifyCandidateBetType(candidate);

  // Phase A: Collect all team-matched markets
  const matched = [];
  for (const pm of predictionMarkets) {
    const title = pm.title.toLowerCase();
    const matchesHome = homeLast.length > 3 && title.includes(homeLast);
    const matchesAway = awayLast.length > 3 && title.includes(awayLast);
    if (!matchesHome && !matchesAway) continue;

    // Sport validation — skip if market sport doesn't match candidate
    if (pm.parsedSport && pm.parsedSport !== candidate.sport) continue;

    matched.push(pm);
  }

  if (matched.length === 0) return null;

  // Phase B: Type-align and compute comparable probabilities
  let weightedGapSum = 0, totalWeight = 0, totalVolume = 0, marketCount = 0;
  let weightedMarketProbSum = 0;
  let weightedMovementSum = 0;
  let bestSource = matched[0].source, bestTitle = matched[0].title;
  let hasExact = false;

  for (const pm of matched) {
    let comparableProb = null;
    let alignmentType = 'none';

    if (candidateBet.type === pm.parsedType) {
      // Exact match: total→total, spread→spread
      alignmentType = 'exact';
      hasExact = true;
      if (candidateBet.type === 'total') {
        // If candidate is "Over" and market is "over", use yesPrice
        // If candidate is "Under" and market is "over", use noPrice
        if (candidateBet.direction === pm.parsedDirection || !pm.parsedDirection) {
          comparableProb = pm.yesPrice;
        } else {
          comparableProb = pm.noPrice;
        }
      } else {
        comparableProb = pm.yesPrice;
      }
    } else if (candidateBet.type === 'spread' && pm.parsedType === 'moneyline') {
      // Partial: convert ML win prob to approximate spread cover prob
      alignmentType = 'partial';
      comparableProb = moneylineToSpreadCoverApprox(pm.yesPrice);
    } else if (candidateBet.type === 'total' && pm.parsedType === 'moneyline') {
      // No alignment: ML tells us nothing about totals — skip
      continue;
    } else {
      continue;
    }

    if (comparableProb === null || comparableProb <= 0 || comparableProb >= 1) continue;

    const quality = computeMarketQuality(pm, alignmentType);
    if (quality < 0.05) continue; // skip negligible signals

    const gap = candidate.coverProb - comparableProb; // signed: positive = model more confident
    weightedGapSum += gap * quality;
    weightedMarketProbSum += comparableProb * quality;
    weightedMovementSum += (pm.priceMovement || 0) * quality;
    totalWeight += quality;
    totalVolume += pm.volume || 0;
    marketCount++;

    // Track highest-quality source for display
    if (quality > 0.5) { bestSource = pm.source; bestTitle = pm.title; }
  }

  if (totalWeight < 0.1 || marketCount === 0) return null;

  const aggregateGap = weightedGapSum / totalWeight;
  const avgMarketProb = weightedMarketProbSum / totalWeight;
  const avgQuality = totalWeight / marketCount;

  return {
    source: bestSource,
    title: bestTitle,
    marketProb: +avgMarketProb.toFixed(3),
    modelProb: +candidate.coverProb.toFixed(3),
    gap: +Math.abs(aggregateGap).toFixed(3),
    gapSigned: +aggregateGap.toFixed(3),
    agrees: Math.abs(aggregateGap) <= 0.08,
    disagrees: Math.abs(aggregateGap) > 0.12,
    volume: totalVolume,
    marketCount,
    avgQuality: +avgQuality.toFixed(3),
    alignmentType: hasExact ? 'exact' : 'partial',
    confidence: +totalWeight.toFixed(3),
    priceMovement: totalWeight > 0 ? +(weightedMovementSum / totalWeight).toFixed(4) : 0,
  };
}

// ── Prediction market adjustment — consensus signal modifies Kelly units ──
// When prediction markets AGREE with the model (gap ≤ 8%), boost Kelly by up to 15%
// (scaled by signal quality and market count). When they DISAGREE (gap > 12%),
// reduce Kelly by up to 25%. Between 8-12% = no adjustment (ambiguous zone).
// Quality gate: need avgQuality ≥ 0.2 and at least 1 market to adjust.
function applyPredictionMarketAdjustment(candidate, signal) {
  if (!signal || signal.avgQuality < 0.2 || signal.marketCount < 1) {
    return candidate.kellyUnits;
  }

  const qualityMult = Math.min(1.0, signal.avgQuality / 0.6); // scales 0.2→0.33x up to 0.6+→1.0x
  let adjusted = candidate.kellyUnits;

  if (signal.agrees) {
    // Prediction markets confirm our model — boost up to 15%
    const boost = 1.0 + (0.15 * qualityMult);
    adjusted = Math.min(3.0, Math.round(candidate.kellyUnits * boost * 2) / 2);
    console.log(`[v10-pm] CONFIRM ${candidate.side}: PM agrees (gap=${(signal.gap*100).toFixed(1)}%, q=${signal.avgQuality}), Kelly ${candidate.kellyUnits}u → ${adjusted}u (+${((boost-1)*100).toFixed(0)}%)`);
  } else if (signal.disagrees) {
    // Prediction markets disagree — reduce up to 15%
    // Scale by how much they disagree: 12% gap = mild, 20%+ gap = full penalty
    // Reduced from 25% — PM volume on sports props is thin, shouldn't override model heavily
    const gapSeverity = Math.min(1.0, (signal.gap - 0.12) / 0.08); // 0→1 from 12%→20% gap
    const penalty = 1.0 - (0.15 * qualityMult * gapSeverity);
    adjusted = Math.max(0.5, Math.round(candidate.kellyUnits * penalty * 2) / 2);
    console.log(`[v10-pm] CAUTION ${candidate.side}: PM disagrees (gap=${(signal.gap*100).toFixed(1)}%, q=${signal.avgQuality}), Kelly ${candidate.kellyUnits}u → ${adjusted}u (-${((1-penalty)*100).toFixed(0)}%)`);
  } else {
    console.log(`[v10-pm] NEUTRAL ${candidate.side}: PM ambiguous (gap=${(signal.gap*100).toFixed(1)}%, q=${signal.avgQuality}), no adjustment`);
  }

  return adjusted;
}

// ── Fetch real-time X intelligence via Grok for top candidates ──
async function fetchXIntelligence(candidates) {
  const xaiKey = process.env.XAI_API_KEY;
  if (!xaiKey || candidates.length === 0) return {};

  // Build a single Grok call for all top candidates (efficient — one API call)
  const teamPairs = candidates.slice(0, 8).map(c => `${c.awayTeam} vs ${c.homeTeam} (${c.sport})`);

  try {
    const resp = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(20000), // X-intel is an optional enhancement — never let a slow/hung/rate-limited Grok call stall the whole run before selection (Stage-1 robustness; the try/catch can't catch a hang without this)
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${xaiKey}` },
      body: JSON.stringify({
        model: 'grok-3-mini',
        max_tokens: 1500,
        temperature: 0.1,
        messages: [{
          role: 'system',
          content: 'You are a sports intelligence analyst. Return ONLY valid JSON. No markdown, no explanation.'
        }, {
          role: 'user',
          content: `Check X/Twitter for the latest breaking news on these games happening today. Focus ONLY on: injury updates, lineup changes, goaltender confirmations (NHL), starting pitcher changes (MLB), QB status (NFL/NCAAF), weather issues, or any material news that would shift the betting line.

Games to check:
${teamPairs.map((t, i) => `${i + 1}. ${t}`).join('\n')}

Return JSON: { "alerts": [ { "game": "Team A vs Team B", "alert": "brief news", "impact": "positive|negative|neutral", "affectedTeam": "team name" } ] }
If no breaking news for a game, omit it. Only include confirmed news, not rumors.`
        }],
      }),
    });

    if (resp.ok) {
      const data = await resp.json();
      const text = data.choices?.[0]?.message?.content || '';
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const alerts = {};
        for (const a of (parsed.alerts || [])) {
          const key = (a.game || '').toLowerCase();
          alerts[key] = a;
        }
        console.log(`[v10] X Intelligence: ${Object.keys(alerts).length} alerts from Grok`);
        return alerts;
      }
    }
  } catch (e) {
    console.log(`[v10] X Intelligence fetch failed: ${e.message}`);
  }
  return {};
}

// ── Apply X intelligence alerts to candidate context ──
// GATED: Only apply alerts where the affected player name matches a player on the ESPN injury list
// for either team. This prevents Grok hallucinations (e.g., naming players on wrong teams).
function applyXIntelligence(candidates, xAlerts) {
  if (!xAlerts || Object.keys(xAlerts).length === 0) return;

  let applied = 0, rejected = 0;
  for (const c of candidates) {
    const matchKeys = [
      `${c.awayTeam} vs ${c.homeTeam}`.toLowerCase(),
      `${c.homeTeam} vs ${c.awayTeam}`.toLowerCase(),
      c.awayTeam.toLowerCase().split(' ').pop(),
      c.homeTeam.toLowerCase().split(' ').pop(),
    ];

    for (const [key, alert] of Object.entries(xAlerts)) {
      const keyLower = key.toLowerCase();
      if (matchKeys.some(mk => keyLower.includes(mk) || mk.includes(keyLower.split(' ').pop()))) {
        // GATE: Validate affected player exists on either team's ESPN roster
        const affectedPlayer = (alert.affectedTeam || alert.alert || '').toLowerCase();
        const allRosterNames = [
          ...(c.homeInjuries || []).map(i => (i.name || '').toLowerCase()),
          ...(c.awayInjuries || []).map(i => (i.name || '').toLowerCase()),
        ];
        // Also check if the alert mentions a player name (last name match)
        const alertText = (alert.alert || '').toLowerCase();
        const playerInRoster = allRosterNames.some(name => {
          if (!name) return false;
          const lastName = name.split(' ').pop();
          return lastName.length > 3 && alertText.includes(lastName);
        });

        // If alert mentions a specific player but that player isn't on either team's injury list, discard
        const mentionsPlayer = /ruled out|injured|doubtful|questionable|sidelined|absent|miss|dnp|scratched|confirmed.*start/i.test(alertText);
        if (mentionsPlayer && !playerInRoster) {
          console.log(`[v10-beta-x] REJECTED Grok alert for ${c.homeTeam}/${c.awayTeam}: "${alert.alert}" — player not found in ESPN roster`);
          rejected++;
          continue;
        }

        c.xAlert = alert;
        applied++;
        if (alert.impact === 'negative') {
          const affectedNorm = (alert.affectedTeam || '').toLowerCase();
          const pickSide = c.side.toLowerCase();
          if (pickSide.includes(affectedNorm.split(' ').pop())) {
            c.xAlertWarning = true;
            console.log(`[v10-beta-x] WARNING: ${c.side} — negative alert: ${alert.alert}`);
          }
        }
        // Wire Grok negative alerts to Kelly math: reduce units by 30% when negative news affects picked team
        if (c.xAlertWarning) {
          const old = c.kellyUnits;
          c.kellyUnits = Math.max(0.5, Math.round(c.kellyUnits * 0.70 * 2) / 2);
          c.kellyCalcStr += ` [X-ALERT: negative news, ${old}u→${c.kellyUnits}u]`;
          console.log(`[v10-beta-x] KELLY REDUCTION: ${c.side} ${old}u → ${c.kellyUnits}u (Grok negative alert)`);
        }
        break;
      }
    }
  }
  console.log(`[v10-beta-x] Grok alerts: ${applied} applied, ${rejected} rejected (failed roster validation)`);
}

// ── Refresh ratings if stale ──
async function refreshRatingsIfNeeded() {
  const siteURL = process.env.URL || "https://webetsocial.com";
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return;

  // Check age of current ratings
  let ratingsAge = Infinity;
  try {
    const resp = await fetch(
      `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-ratings/latest`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    if (resp.ok) {
      const data = await resp.json();
      if (data.generatedAt) {
        ratingsAge = Date.now() - new Date(data.generatedAt).getTime();
      }
    }
  } catch (e) { /* treat as stale */ }

  const SIX_HOURS = 6 * 60 * 60 * 1000;
  if (ratingsAge < SIX_HOURS) {
    console.log(`[v10] Ratings are fresh (${Math.round(ratingsAge / 60000)}min old), skipping refresh`);
    return;
  }

  console.log(`[v10] Ratings are stale (${Math.round(ratingsAge / 60000)}min old), triggering refresh...`);
  try {
    await fetch(`${siteURL}/.netlify/functions/build-ratings-background`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manual: true, timestamp: new Date().toISOString() }),
    });

    // Poll for freshness (max 3 minutes)
    for (let i = 0; i < 36; i++) {
      await new Promise(r => setTimeout(r, 5000));
      try {
        const checkResp = await fetch(
          `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-ratings/latest`,
          { headers: { "Authorization": `Bearer ${token}` } }
        );
        if (checkResp.ok) {
          const checkData = await checkResp.json();
          if (checkData.generatedAt) {
            const age = Date.now() - new Date(checkData.generatedAt).getTime();
            if (age < 5 * 60 * 1000) { // < 5 min old
              console.log(`[v10] Ratings refreshed successfully`);
              return;
            }
          }
        }
      } catch (e) { /* continue polling */ }
    }
    console.log(`[v10] Ratings refresh timed out, continuing with existing data`);
  } catch (e) {
    console.log(`[v10] Ratings refresh trigger failed: ${e.message}`);
  }
}

// ── Book sharpness weights for weighted consensus line ──
// Pinnacle and Betfair are the sharpest books (lowest vig, most volume, most accurate).
// US retail books (DraftKings, FanDuel, BetMGM) are softer — more noise in their lines.
// We weight sharper books 2x when computing consensus to produce a more accurate "true line."
const BOOK_SHARPNESS = {
  // Tier 1: Sharp books (weight 2.0) — used for true line price discovery only
  "pinnacle": 2.0, "betfair": 2.0, "betfair_ex_eu": 2.0, "matchbook": 1.8,
  // Tier 2: Semi-sharp (weight 1.5)
  "williamhill": 1.5, "bet365": 1.5, "unibet": 1.5, "betsson": 1.5,
  // Tier 3: US retail (weight 1.0)
  "draftkings": 1.0, "fanduel": 1.0, "betmgm": 1.0, "caesars": 1.0,
  "pointsbetus": 1.0, "wynnbet": 1.0, "betrivers": 1.0, "superbook": 1.0,
  "bovada": 1.0, "betonlineag": 1.0, "mybookieag": 1.0,
};

// Major US sportsbooks where most users can actually place bets.
// A pick must be available at 2+ of these books to be considered placeable.
// Offshore books and single-state-only books are excluded from this set.
const MAJOR_US_BOOKS = new Set([
  "draftkings", "fanduel", "betmgm", "caesars", "espnbet",
  "betrivers", "pointsbetus", "fanatics", "hardrockbet",
  "hardrock", "bet365", "wynnbet", "superbook", "barstool",
]);

function getBookWeight(bookKey) {
  return BOOK_SHARPNESS[bookKey?.toLowerCase()] || 1.0;
}

function isMajorBook(bookKey) {
  return MAJOR_US_BOOKS.has((bookKey || '').toLowerCase());
}

// ── Build consensus lines lookup from odds data (sharpness-weighted) ──
function buildConsensusLookup(oddsData) {
  const lookup = {};
  if (!oddsData) return lookup;

  for (const sportOdds of oddsData) {
    for (const game of sportOdds.games) {
      const homeTeam = game.home_team;
      const awayTeam = game.away_team;
      const entry = { homeTeam, awayTeam, sport: sportOdds.sport, commenceTime: game.commence_time || '' };

      const allSpreads = [], allTotals = [], spreadOdds = {}, totalOdds = { Over: [], Under: [] }, allH2H = {};
      const weightedSpreads = [], weightedTotals = []; // for weighted median
      let majorSpreadBooks = 0, majorTotalBooks = 0, majorMLBooks = 0;
      let sharp = { pri: 99, book: null, homeSpread: null, awaySpread: null, over: null, under: null, homeML: null, awayML: null };

      for (const book of (game.bookmakers || [])) {
        const w = getBookWeight(book.key);
        const isMajor = isMajorBook(book.key);
        const pri = sharpBookPri(book.key);
        if (pri < sharp.pri) {
          sharp = { pri, book: (book.key || "").toLowerCase(), homeSpread: null, awaySpread: null, over: null, under: null, homeML: null, awayML: null };
        }
        for (const mkt of (book.markets || [])) {
          if (mkt.key === 'spreads') {
            if (isMajor) majorSpreadBooks++;
            for (const o of mkt.outcomes) {
              if (o.point !== undefined) {
                allSpreads.push({ team: o.name, spread: o.point });
                if (o.name === homeTeam) {
                  for (let i = 0; i < Math.round(w * 2); i++) weightedSpreads.push(o.point);
                }
                // Key odds by {team, point} so we never mix prices from opposing spread directions
                if (!spreadOdds[o.name]) spreadOdds[o.name] = {};
                const ptKey = String(o.point);
                if (!spreadOdds[o.name][ptKey]) spreadOdds[o.name][ptKey] = [];
                spreadOdds[o.name][ptKey].push(o.price);
                if (pri === sharp.pri) {
                  if (o.name === homeTeam) sharp.homeSpread = o.price;
                  if (o.name === awayTeam) sharp.awaySpread = o.price;
                }
              }
            }
          }
          if (mkt.key === 'totals') {
            if (isMajor) majorTotalBooks++;
            for (const o of mkt.outcomes) {
              if (o.point !== undefined) {
                if (o.name === 'Over') {
                  allTotals.push(o.point);
                  for (let i = 0; i < Math.round(w * 2); i++) weightedTotals.push(o.point);
                  // Point-keyed: only mix Over odds from books quoting the same total line
                  const ptk = String(o.point);
                  if (!totalOdds[ptk]) totalOdds[ptk] = { Over: [], Under: [] };
                  totalOdds[ptk].Over.push(o.price);
                  if (pri === sharp.pri) sharp.over = o.price;
                }
                if (o.name === 'Under') {
                  const ptk = String(o.point);
                  if (!totalOdds[ptk]) totalOdds[ptk] = { Over: [], Under: [] };
                  totalOdds[ptk].Under.push(o.price);
                  if (pri === sharp.pri) sharp.under = o.price;
                }
              }
            }
          }
          if (mkt.key === 'h2h') {
            if (isMajor) majorMLBooks++;
            for (const o of mkt.outcomes) {
              if (!allH2H[o.name]) allH2H[o.name] = [];
              allH2H[o.name].push(o.price);
              if (pri === sharp.pri) {
                if (o.name === homeTeam) sharp.homeML = o.price;
                if (o.name === awayTeam) sharp.awayML = o.price;
              }
            }
          }
          // ── Alternate lines: store with major-book flag for placeability checks ──
          if (mkt.key === 'alternate_spreads') {
            if (!entry.altSpreads) entry.altSpreads = [];
            for (const o of mkt.outcomes) {
              if (o.point !== undefined && o.price !== undefined) {
                entry.altSpreads.push({ point: o.point, odds: o.price, team: o.name, isMajor });
              }
            }
          }
          if (mkt.key === 'alternate_totals') {
            if (!entry.altTotals) entry.altTotals = [];
            for (const o of mkt.outcomes) {
              if (o.point !== undefined && o.price !== undefined) {
                const dir = (o.name || '').toLowerCase();
                if (dir === 'over') {
                  const existing = entry.altTotals.find(t => t.point === o.point);
                  // Accumulate all prices (median later) rather than last-write-wins
                  if (existing) {
                    if (!existing.overPrices) existing.overPrices = [existing.overOdds].filter(Boolean);
                    existing.overPrices.push(o.price);
                    existing.overPrices.sort((a,b)=>a-b);
                    existing.overOdds = existing.overPrices[Math.floor(existing.overPrices.length/2)];
                    if (isMajor) existing.majorOverBooks = (existing.majorOverBooks || 0) + 1;
                  } else { entry.altTotals.push({ point: o.point, overOdds: o.price, overPrices: [o.price], underOdds: null, underPrices: [], majorOverBooks: isMajor ? 1 : 0, majorUnderBooks: 0 }); }
                } else if (dir === 'under') {
                  const existing = entry.altTotals.find(t => t.point === o.point);
                  if (existing) {
                    if (!existing.underPrices) existing.underPrices = [existing.underOdds].filter(Boolean);
                    existing.underPrices.push(o.price);
                    existing.underPrices.sort((a,b)=>a-b);
                    existing.underOdds = existing.underPrices[Math.floor(existing.underPrices.length/2)];
                    if (isMajor) existing.majorUnderBooks = (existing.majorUnderBooks || 0) + 1;
                  } else { entry.altTotals.push({ point: o.point, overOdds: null, overPrices: [], underOdds: o.price, underPrices: [o.price], majorOverBooks: 0, majorUnderBooks: isMajor ? 1 : 0 }); }
                }
              }
            }
          }
        }
      }

      // Store major-book availability counts on the entry for downstream placeability checks
      entry.majorSpreadBooks = majorSpreadBooks;
      entry.majorTotalBooks = majorTotalBooks;
      entry.majorMLBooks = majorMLBooks;
      if (sharp.pri < 99) entry.sharp = sharp;

      // Weighted median home spread (sharp books count double)
      const homeSpreads = allSpreads.filter(s => s.team === homeTeam).map(s => s.spread);
      if (homeSpreads.length > 0) {
        // Use weighted spreads for more accurate consensus (sharp books weighted 2x)
        const medianSource = weightedSpreads.length > 0 ? weightedSpreads : homeSpreads;
        medianSource.sort((a, b) => a - b);
        entry.homeSpread = medianSource[Math.floor(medianSource.length / 2)];
        entry.awaySpread = -entry.homeSpread;
        // Line consensus tightness: range of spreads across books
        entry.spreadRange = homeSpreads[homeSpreads.length - 1] - homeSpreads[0];
        entry.spreadBookCount = homeSpreads.length;
      }
      // Spread odds — only use prices that match the consensus spread direction.
      // Books disagree on which team gets +/- (e.g. some show Knights +1.5, others -1.5).
      // Mixing both directions produces a nonsensical median (e.g. avg of -285 and +215 = ~-100).
      if (entry.homeSpread != null) {
        const homeOddsAtConsensus = (spreadOdds[homeTeam] || {})[String(entry.homeSpread)] || [];
        const awayOddsAtConsensus = (spreadOdds[awayTeam] || {})[String(entry.awaySpread)] || [];
        if (homeOddsAtConsensus.length > 0) {
          homeOddsAtConsensus.sort((a, b) => a - b);
          entry.homeSpreadOdds = homeOddsAtConsensus[Math.floor(homeOddsAtConsensus.length / 2)];
        }
        if (awayOddsAtConsensus.length > 0) {
          awayOddsAtConsensus.sort((a, b) => a - b);
          entry.awaySpreadOdds = awayOddsAtConsensus[Math.floor(awayOddsAtConsensus.length / 2)];
        }
      }

      // Weighted median total + odds + consensus tightness
      // Odds are point-keyed: only use prices from books quoting the consensus total line.
      if (allTotals.length > 0) {
        const totalSource = weightedTotals.length > 0 ? weightedTotals : allTotals;
        totalSource.sort((a, b) => a - b);
        entry.total = totalSource[Math.floor(totalSource.length / 2)];
        entry.totalRange = allTotals[allTotals.length - 1] - allTotals[0];
        entry.totalBookCount = allTotals.length;
        const consensusTotalKey = String(entry.total);
        const oddsAtConsensus = totalOdds[consensusTotalKey] || { Over: [], Under: [] };
        if (oddsAtConsensus.Over.length > 0) {
          oddsAtConsensus.Over.sort((a, b) => a - b);
          entry.overOdds = oddsAtConsensus.Over[Math.floor(oddsAtConsensus.Over.length / 2)];
          // v10.3.1 line-shop: bet the best-paying price across books (highest American = best
          // payout). Drop the single top price when ≥4 books, so a stale/outlier quote can't set it.
          const ov = oddsAtConsensus.Over;
          entry.overOddsBest = ov.length >= 4 ? ov[ov.length - 2] : ov[ov.length - 1];
        }
        if (oddsAtConsensus.Under.length > 0) {
          oddsAtConsensus.Under.sort((a, b) => a - b);
          entry.underOdds = oddsAtConsensus.Under[Math.floor(oddsAtConsensus.Under.length / 2)];
          const un = oddsAtConsensus.Under;
          entry.underOddsBest = un.length >= 4 ? un[un.length - 2] : un[un.length - 1];
        }
      }

      // Median ML
      for (const [team, prices] of Object.entries(allH2H)) {
        prices.sort((a, b) => a - b);
        const median = prices[Math.floor(prices.length / 2)];
        if (team === homeTeam) entry.homeML = median;
        else if (team === awayTeam) entry.awayML = median;
      }

      // ════════════════════════════════════════════════════════════════
      // DATA INTEGRITY CHECKS — fire before this entry enters the lookup
      // ════════════════════════════════════════════════════════════════

      // CHECK #1 — Standard spread odds vs ML anchor
      // A cushion spread (underdog getting points) must cost MORE than the ML.
      // A negative spread (favorite giving points) must pay MORE than the ML.
      // Violations mean the median spread odds are from bad/stale data.
      if (entry.homeML != null && entry.awayML != null && entry.homeSpread != null) {
        const homeMLDec = americanToDecimal(entry.homeML);
        const awayMLDec = americanToDecimal(entry.awayML);
        if (entry.homeSpreadOdds != null) {
          const homeSoDec = americanToDecimal(entry.homeSpreadOdds);
          // Home is underdog (positive spread): cushion line must cost more (lower decimal) than ML
          if (entry.homeSpread > 0 && homeSoDec > homeMLDec) {
            console.log(`[v10-integrity] NULL spread odds: ${homeTeam} +${entry.homeSpread} @ ${entry.homeSpreadOdds} pays more than ML ${entry.homeML} — stale`);
            entry.homeSpreadOdds = null; entry.awaySpreadOdds = null;
          }
          // Home is favorite (negative spread): giving points must pay more (higher decimal) than ML.
          // Only run this branch if awaySpreadOdds is actually available — never assume -110.
          else if (entry.homeSpread < 0 && entry.awaySpreadOdds != null) {
            const homeSoDec2 = americanToDecimal(entry.awaySpreadOdds);
            if (homeSoDec2 < awayMLDec) {
              console.log(`[v10-integrity] NULL spread odds: ${awayTeam} +${-entry.homeSpread} @ ${entry.awaySpreadOdds} pays less than ML ${entry.awayML} — stale`);
              entry.homeSpreadOdds = null; entry.awaySpreadOdds = null;
            }
          }
        }
      }

      // CHECK #2 — Vig reasonableness gate
      // Both sides of each market must sum to 1.02–1.20 implied probability.
      // Outside this range = data integrity failure (stale, phantom, or mismatched market).
      const VIG_MIN = 1.02, VIG_MAX = 1.20;
      if (entry.homeML != null && entry.awayML != null) {
        const vigML = impliedProb(entry.homeML) + impliedProb(entry.awayML);
        if (vigML < VIG_MIN || vigML > VIG_MAX) {
          console.log(`[v10-integrity] NULL ML: vig ${((vigML-1)*100).toFixed(1)}% out of range [2%–20%] for ${homeTeam} vs ${awayTeam}`);
          entry.homeML = null; entry.awayML = null;
        }
      }
      if (entry.homeSpreadOdds != null && entry.awaySpreadOdds != null) {
        const vigSpread = impliedProb(entry.homeSpreadOdds) + impliedProb(entry.awaySpreadOdds);
        if (vigSpread < VIG_MIN || vigSpread > VIG_MAX) {
          console.log(`[v10-integrity] NULL spread odds: vig ${((vigSpread-1)*100).toFixed(1)}% out of range for ${homeTeam} vs ${awayTeam}`);
          entry.homeSpreadOdds = null; entry.awaySpreadOdds = null;
        }
      }
      if (entry.overOdds != null && entry.underOdds != null) {
        const vigTotal = impliedProb(entry.overOdds) + impliedProb(entry.underOdds);
        if (vigTotal < VIG_MIN || vigTotal > VIG_MAX) {
          console.log(`[v10-integrity] NULL total odds: vig ${((vigTotal-1)*100).toFixed(1)}% out of range for ${homeTeam} vs ${awayTeam}`);
          entry.overOdds = null; entry.underOdds = null;
        }
      }

      // CHECK #3 — Alt spread monotone price ladder
      // More cushion (higher point) = easier to cover = must cost MORE (lower decimal odds).
      // If the price ladder inverts, mark violating entries as invalid.
      if (entry.altSpreads && entry.altSpreads.length > 1) {
        const teamNames = [...new Set(entry.altSpreads.map(a => a.team))];
        for (const team of teamNames) {
          const teamAlts = entry.altSpreads
            .filter(a => a.team === team)
            .sort((a, b) => a.point - b.point);
          for (let i = 1; i < teamAlts.length; i++) {
            const prev = teamAlts[i - 1], cur = teamAlts[i];
            // Higher point = more cushion = should cost more (lower decimal)
            if (americanToDecimal(cur.odds) > americanToDecimal(prev.odds)) {
              console.log(`[v10-integrity] ALT LADDER: ${team} ${cur.point > 0 ? '+' : ''}${cur.point}@${cur.odds} (dec ${americanToDecimal(cur.odds).toFixed(3)}) > ${prev.point > 0 ? '+' : ''}${prev.point}@${prev.odds} (dec ${americanToDecimal(prev.odds).toFixed(3)}) — ladder inverted, marking invalid`);
              cur._ladderInvalid = true;
            }
          }
        }
        // Remove ladder-invalid entries so they can't be selected
        entry.altSpreads = entry.altSpreads.filter(a => !a._ladderInvalid);
      }

      // CHECK #4 — Spread-ML implied win probability consistency
      // The spread line encodes an implied win probability (via logistic function).
      // If it diverges from the ML implied win probability by >18 points, one market is stale.
      if (entry.homeML != null && entry.awayML != null && entry.homeSpread != null) {
        // Spread-implied home win probability (standard 14-point scale for US sports)
        const spreadImpliedHomeWin = 1 / (1 + Math.pow(10, entry.homeSpread / 14));
        const homeRaw = impliedProb(entry.homeML);
        const awayRaw = impliedProb(entry.awayML);
        const mlImpliedHomeWin = homeRaw / (homeRaw + awayRaw); // vig-free
        const divergence = Math.abs(spreadImpliedHomeWin - mlImpliedHomeWin);
        if (divergence > 0.18) {
          console.log(`[v10-integrity] MISALIGN: ${homeTeam} spread ${entry.homeSpread} implies ${(spreadImpliedHomeWin*100).toFixed(0)}% home win but ML implies ${(mlImpliedHomeWin*100).toFixed(0)}% — divergence ${(divergence*100).toFixed(0)}pts, flagging`);
          entry._marketMisalignment = true; // downstream edge discount applied in computeEdgeTable
        }
      }

      // Doubleheader-safe key insert: the old unconditional overwrite collapsed a twin bill
      // into ONE odds entry, so one of the two games was priced against the other's lines and
      // inherited the other's commenceTime. Keep the first entry primary and chain twins;
      // findConsensusLine resolves by the ESPN game's start time.
      const putKey = (key, e) => {
        const prev = lookup[key];
        if (!prev) { lookup[key] = e; return; }
        if (prev === e) return;
        if (prev.commenceTime && e.commenceTime && prev.commenceTime !== e.commenceTime) {
          prev._twins = prev._twins || [];
          if (!prev._twins.includes(e)) prev._twins.push(e);
        }
      };
      putKey(homeTeam.toLowerCase(), entry);
      putKey(awayTeam.toLowerCase(), entry);
      const homeLast = homeTeam.toLowerCase().split(/\s+/).pop();
      const awayLast = awayTeam.toLowerCase().split(/\s+/).pop();
      // CFB nicknames collide (Tigers/Bulldogs) — key on school, never the nickname alone.
      if (sportOdds.sport === "americanfootball_ncaaf") {
        const hs = cfbSchoolKey(homeTeam), as = cfbSchoolKey(awayTeam);
        if (hs.length > 2) putKey(hs, entry);
        if (as.length > 2) putKey(as, entry);
      } else {
        if (homeLast.length > 3) putKey(homeLast, entry);
        if (awayLast.length > 3) putKey(awayLast, entry);
      }
    }
  }
  return lookup;
}

function normalizeTeamName(name) {
  // Strip accents (é→e, ñ→n, etc.) and normalize punctuation
  return name.toLowerCase().trim()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\./g, "")
    .replace(/\s+/g, " ");
}

function findConsensusLine(lookup, teamName, gameDateISO) {
  if (!teamName || !lookup) return null;
  // Doubleheader resolution: when an entry carries twins (same team pair, two games), return
  // whichever game's commence time is nearest the ESPN game date we're pricing.
  const resolveTwin = (val) => {
    if (!val || !val._twins || !val._twins.length || !gameDateISO) return val;
    const gt = Date.parse(gameDateISO);
    if (!Number.isFinite(gt)) return val;
    let best = val, bestDiff = val.commenceTime ? Math.abs(Date.parse(val.commenceTime) - gt) : Infinity;
    for (const tw of val._twins) {
      const d = tw.commenceTime ? Math.abs(Date.parse(tw.commenceTime) - gt) : Infinity;
      if (d < bestDiff) { bestDiff = d; best = tw; }
    }
    return best;
  };
  const lower = normalizeTeamName(teamName);
  // Direct match
  if (lookup[lower]) return resolveTwin(lookup[lower]);
  // Try normalized against all keys
  for (const [key, val] of Object.entries(lookup)) {
    const normKey = normalizeTeamName(key);
    if (normKey === lower) return resolveTwin(val);
  }
  // Last word match
  const lastWord = lower.split(/\s+/).pop();
  if (lastWord.length > 3) {
    for (const [key, val] of Object.entries(lookup)) {
      const keyLast = normalizeTeamName(key).split(/\s+/).pop();
      if (keyLast === lastWord) return resolveTwin(val);
    }
  }
  // Partial match
  for (const [key, val] of Object.entries(lookup)) {
    const normKey = normalizeTeamName(key);
    if (normKey.includes(lower) || lower.includes(normKey)) return resolveTwin(val);
  }
  return null;
}

function findTeam(teams, name) {
  if (!name || !teams) return null;
  if (teams[name]) return teams[name];
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(teams)) {
    if (key.toLowerCase() === lower) return val;
    if (key.toLowerCase().includes(lower) || lower.includes(key.toLowerCase())) return val;
    const lastWord = lower.split(/\s+/).pop();
    const keyLast = key.toLowerCase().split(/\s+/).pop();
    if (lastWord === keyLast && lastWord.length > 3) return val;
    if (val.abbr && val.abbr.toLowerCase() === lower) return val;
  }
  return null;
}

// ══════════════════════════════════════════════════════════════
// PHASE 1: DETERMINISTIC COMPUTATION PIPELINE
// All projections, edges, and Kelly sizing computed in JS.
// Ensemble projection: averages multiple methods per sport.
// ══════════════════════════════════════════════════════��═══════

// ── Star player injury impact (points/goals per game shift when OUT) ──
// Positive = team scores fewer points without this player
const INJURY_IMPACT = {
  // NBA — top impact players (estimated PPG swing when out)
  "Nikola Jokic": 8.5, "Luka Doncic": 7.5, "Shai Gilgeous-Alexander": 7.0,
  "Giannis Antetokounmpo": 7.5, "Joel Embiid": 7.0, "Jayson Tatum": 6.5,
  "Stephen Curry": 6.5, "Kevin Durant": 6.5, "LeBron James": 6.0,
  "Anthony Davis": 5.5, "Donovan Mitchell": 5.5, "Ja Morant": 5.5,
  "Jimmy Butler": 5.0, "Damian Lillard": 5.0, "Trae Young": 5.0,
  "Anthony Edwards": 5.5, "De'Aaron Fox": 5.0, "Tyrese Haliburton": 5.0,
  "Paolo Banchero": 4.5, "Cade Cunningham": 4.5, "Scottie Barnes": 4.5,
  "Devin Booker": 5.0, "Karl-Anthony Towns": 4.5, "Zion Williamson": 4.5,
  "Jalen Brunson": 5.0, "Darius Garland": 4.0, "Lauri Markkanen": 4.0,
  // NHL — top impact players (estimated goals/game swing when out)
  "Connor McDavid": 0.4, "Auston Matthews": 0.35, "Nathan MacKinnon": 0.35,
  "Nikita Kucherov": 0.3, "Leon Draisaitl": 0.3, "David Pastrnak": 0.3,
  "Cale Makar": 0.25, "Kirill Kaprizov": 0.3, "Jack Hughes": 0.25,
  "Mika Zibanejad": 0.2, "Matthew Tkachuk": 0.25, "Sidney Crosby": 0.25,
  "Artemi Panarin": 0.25, "Tage Thompson": 0.25, "Alex Ovechkin": 0.2,
  // NCAAB — top impact players (estimated PPG swing)
  "Cooper Flagg": 5.0, "Dylan Harper": 4.5, "Ace Bailey": 4.5,
  "Kasparas Jakucionis": 4.0, "Johni Broome": 4.5, "Mark Sears": 4.0,
  "RJ Davis": 4.0, "Hunter Dickinson": 4.0, "Caleb Love": 3.5,
};

function computeInjuryAdjustment(injuries, sport) {
  if (!injuries || injuries.length === 0) return 0;
  let totalImpact = 0;
  for (const inj of injuries) {
    // Only count players who are OUT or Doubtful
    const status = (inj.status || '').toLowerCase();
    if (status === 'out' || status === 'doubtful' || status.includes('out for season')) {
      const impact = INJURY_IMPACT[inj.name] || 0;
      // Doubtful = 70% chance out, Out = 100%
      const factor = status === 'doubtful' ? 0.7 : 1.0;
      totalImpact += impact * factor;
    }
  }
  return totalImpact;
}

// ── Dynamic injury impact: uses player stats when available, falls back to INJURY_IMPACT then sport defaults ──
function computeDynamicInjuryImpact(injuries, teamStats, sport) {
  if (!injuries || injuries.length === 0) return 0;

  // Sport-specific defaults for unknown players
  const SPORT_DEFAULTS = {
    basketball: 1.5, // NBA/NCAAB: generic role player ~1.5 PPG impact
    hockey: 0.08,    // NHL: generic forward ~0.08 goals/game impact
    baseball: 0.3,   // MLB: generic lineup spot ~0.3 runs impact
    football: 1.2,   // NFL/CFB: generic skill-player PPG impact (QB handled separately)
  };

  let totalImpact = 0;
  for (const inj of injuries) {
    const status = (inj.status || '').toLowerCase();
    if (status !== 'out' && status !== 'doubtful' && !status.includes('out for season')) continue;

    const factor = status === 'doubtful' ? 0.7 : 1.0;
    let impact = 0;

    // Priority 1: Compute from player stats if available (ESPN injury data may include PPG)
    if (inj.ppg || inj.avgPoints || inj.statistics) {
      const playerPPG = inj.ppg || inj.avgPoints || 0;
      const minutesShare = inj.minutesShare || inj.avgMinutes ? (inj.avgMinutes / 48) : 0.5;
      if (playerPPG > 0) {
        impact = playerPPG * minutesShare;
      }
    }

    // Priority 2: Fall back to hardcoded star player dictionary
    if (impact === 0 && INJURY_IMPACT[inj.name]) {
      impact = INJURY_IMPACT[inj.name];
    }

    // Priority 3: Sport-specific default for unknown players
    if (impact === 0) {
      impact = SPORT_DEFAULTS[sport] || 1.0;
    }

    totalImpact += impact * factor;
  }
  return totalImpact;
}

// ── Ensemble projection: runs multiple methods and averages ──
// DH-aware pitcher lookup: `team|<eventISO>` keys hold each game's starter on doubleheader
// days; the plain team key is the first game's. Resolve by nearest start time to this game.
function pitcherForGame(pitcherData, team, gameDateISO) {
  if (!pitcherData || !team) return undefined;
  const base = pitcherData[team];
  if (!gameDateISO) return base;
  const gt = Date.parse(gameDateISO);
  if (!Number.isFinite(gt)) return base;
  let best = base, bestDiff = base && base.gameDate ? Math.abs(Date.parse(base.gameDate) - gt) : Infinity;
  const prefix = `${team}|`;
  for (const k of Object.keys(pitcherData)) {
    if (!k.startsWith(prefix)) continue;
    const e = pitcherData[k];
    const d = e && e.gameDate ? Math.abs(Date.parse(e.gameDate) - gt) : Infinity;
    if (d < bestDiff) { bestDiff = d; best = e; }
  }
  return best;
}

function computeProjection(game, leagueName, leagueConfig, homeRating, awayRating, teamStats, pitcherData) {
  const homeStats = teamStats?.[game.home];
  const awayStats = teamStats?.[game.away];
  const sportType = leagueConfig ? leagueConfig.sport : null;

  // Collect all available projection methods
  const projections = []; // Array of { home, away, weight, method }

  // Football uses computeFootballProjection (market-anchored Elo/EPA + QB/rest). Never apply
  // default-100 basketball-scale Elo scores or MLB FIP/park/starter logic to NFL/CFB.
  if (sportType === "football" || leagueName === "NFL" || leagueName === "NCAAF") {
    return {
      projHomeScore: 24, projAwayScore: 21, projSpread: -3, projTotal: 45,
      projMethod: "football-placeholder-use-computeFootballProjection",
      homeWinProb: 0.5, homeEloAdj: leagueConfig?.homeAdv || 50, effectiveHomeAdv: leagueConfig?.homeAdv || 50,
      poisoned: true,
    };
  }

  // ── METHOD 1: Elo-based historical averages (always available) ──
  // Uses home/away splits from ratings blob
  const eloHomeScore = ((homeRating.homeAvgScored || homeRating.avgScored10 || 100) + (awayRating.awayAvgAllowed || awayRating.avgAllowed10 || 100)) / 2;
  const eloAwayScore = ((awayRating.awayAvgScored || awayRating.avgScored10 || 100) + (homeRating.homeAvgAllowed || homeRating.avgAllowed10 || 100)) / 2;
  if (eloHomeScore > 0 && eloAwayScore > 0) {
    projections.push({ home: eloHomeScore, away: eloAwayScore, weight: 1.0, method: "elo-historical" });
  }

  // ── METHOD 2: Sport-specific efficiency model (when ESPN stats available) ──
  if (sportType === 'hockey' && homeStats?.sport === 'hockey' && awayStats?.sport === 'hockey'
      && homeStats.shotsFor && awayStats.shotsFor && homeStats.savePct && awayStats.savePct) {
    const homeExpShots = (homeStats.shotsFor + (awayStats.shotsAgainst || homeStats.shotsFor)) / 2;
    const awayExpShots = (awayStats.shotsFor + (homeStats.shotsAgainst || awayStats.shotsFor)) / 2;
    const lgAvgSavePct = 0.905;
    const homeSaveFactor = awayStats.savePct ? (1 - awayStats.savePct) / (1 - lgAvgSavePct) : 1.0;
    const awaySaveFactor = homeStats.savePct ? (1 - homeStats.savePct) / (1 - lgAvgSavePct) : 1.0;
    const effHome = Math.max(homeExpShots * (homeStats.shootingPct || 0.10) * homeSaveFactor, 1.0);
    const effAway = Math.max(awayExpShots * (awayStats.shootingPct || 0.10) * awaySaveFactor, 1.0);
    projections.push({ home: effHome, away: effAway, weight: 1.5, method: "nhl-shot-efficiency" });

  } else if (sportType === 'baseball' && homeStats?.sport === 'baseball' && awayStats?.sport === 'baseball'
             && homeStats.pointsPerGame && awayStats.pointsPerGame) {
    let effHome, effAway, method;
    // Use starting pitcher signal when available (sharp FIP if the sample is stable, else ERA),
    // falling back to team ERA, then to a runs-average. Phase-4a (2026-06-25): mlbStarterRunMetric
    // prefers regressed FIP over raw ERA per the hindsight-free backtest; the no-FIP path is
    // unchanged from v10.3.1 (regress 50% toward league, clamp the multiplier to ±18%).
    const homePitcher = pitcherForGame(pitcherData, game.home, game.date);
    const awayPitcher = pitcherForGame(pitcherData, game.away, game.date);
    const homeMetric = mlbStarterRunMetric(homePitcher, homeStats.era);
    const awayMetric = mlbStarterRunMetric(awayPitcher, awayStats.era);
    if (homeMetric && awayMetric) {
      const clampMult = (m) => Math.min(1.18, Math.max(0.82, m)); // one starter swings runs <=18%
      // The home offense is suppressed by the AWAY starter (and vice-versa); both metrics are already
      // regressed onto the league run scale, so divide by MLB_LG_RUN for the same multiplier as before.
      effHome = homeStats.pointsPerGame * clampMult(awayMetric.metric / MLB_LG_RUN);
      effAway = awayStats.pointsPerGame * clampMult(homeMetric.metric / MLB_LG_RUN);
      method = `mlb-starter-adjusted(${homePitcher?.pitcher || 'team'}:${homeMetric.signal}/${awayPitcher?.pitcher || 'team'}:${awayMetric.signal})`;
    } else {
      effHome = (homeStats.pointsPerGame + (awayStats.pointsAllowed || homeStats.pointsPerGame)) / 2;
      effAway = (awayStats.pointsPerGame + (homeStats.pointsAllowed || awayStats.pointsPerGame)) / 2;
      method = "mlb-runs-average";
    }
    projections.push({ home: Math.max(effHome, 1.5), away: Math.max(effAway, 1.5), weight: 1.5, method });

  } else if (sportType === 'soccer' && homeStats?.sport === 'soccer' && awayStats?.sport === 'soccer'
             && homeStats.pointsPerGame && awayStats.pointsPerGame) {
    let effHome, effAway, method;
    if (homeStats.shotsOnGoal && awayStats.shotsOnGoal && homeStats.conversionRate && awayStats.conversionRate) {
      const homeExpSOT = (homeStats.shotsOnGoal + awayStats.shotsOnGoal) / 2;
      effHome = homeExpSOT * homeStats.conversionRate;
      effAway = homeExpSOT * awayStats.conversionRate;
      method = "soccer-shot-efficiency";
    } else {
      effHome = (homeStats.pointsPerGame + (awayStats.pointsAllowed || homeStats.pointsPerGame)) / 2;
      effAway = (awayStats.pointsPerGame + (homeStats.pointsAllowed || awayStats.pointsPerGame)) / 2;
      method = "soccer-goal-average";
    }
    projections.push({ home: Math.max(effHome, 0.3), away: Math.max(effAway, 0.3), weight: 1.5, method });

  } else if (homeStats?.offensiveRating && homeStats?.defensiveRating && homeStats?.pace &&
      awayStats?.offensiveRating && awayStats?.defensiveRating && awayStats?.pace) {
    // Basketball: pace-adjusted efficiency
    const avgPace = (homeStats.pace + awayStats.pace) / 2;
    const lgAvgDRtg = LEAGUE_AVG_DRTG[leagueName] || 110;
    const effHome = avgPace * (homeStats.offensiveRating / 100) * (awayStats.defensiveRating / lgAvgDRtg);
    const effAway = avgPace * (awayStats.offensiveRating / 100) * (homeStats.defensiveRating / lgAvgDRtg);
    projections.push({ home: effHome, away: effAway, weight: 1.5, method: "pace-adjusted-efficiency" });
  }

  // ── METHOD 3: PPG/PPG-allowed average (when available but efficiency isn't) ──
  if (homeStats?.pointsPerGame && homeStats?.pointsAllowed &&
      awayStats?.pointsPerGame && awayStats?.pointsAllowed &&
      // truestats: MLB methods were renamed 'pitching-*' → 'mlb-*' in ff1a534 without
      // updating this guard, so a crude ppg-average member was ALWAYS ensembled at ~32%
      // weight alongside the sharp MLB projection. Skip it when an mlb-* method exists.
      !projections.find(p => p.method.includes('efficiency') || p.method.includes('pitching') || p.method.includes('pace') || p.method.startsWith('mlb-'))) {
    const ppgHome = (homeStats.pointsPerGame + awayStats.pointsAllowed) / 2;
    const ppgAway = (awayStats.pointsPerGame + homeStats.pointsAllowed) / 2;
    projections.push({ home: ppgHome, away: ppgAway, weight: 1.2, method: "ppg-average" });
  }

  // ── ENSEMBLE: weighted average of all available methods ──
  let projHomeScore, projAwayScore, projMethod;
  if (projections.length === 1) {
    projHomeScore = projections[0].home;
    projAwayScore = projections[0].away;
    projMethod = projections[0].method;
  } else if (projections.length >= 2) {
    const totalWeight = projections.reduce((s, p) => s + p.weight, 0);
    projHomeScore = projections.reduce((s, p) => s + p.home * p.weight, 0) / totalWeight;
    projAwayScore = projections.reduce((s, p) => s + p.away * p.weight, 0) / totalWeight;
    projMethod = "ensemble(" + projections.map(p => p.method).join("+") + ")";
  } else {
    projHomeScore = 100;
    projAwayScore = 100;
    projMethod = "fallback";
  }

  // ── OPPONENT-ADJUSTED EFFICIENCY ──
  // Adjust projections based on opponent defensive tier.
  // If a team's recent scoring was against weak defenses, discount it.
  // If against strong defenses, their projection is more reliable.
  // Uses sosRating as proxy for opponent quality faced.
  const LEAGUE_AVG_ELO_OPP = 1500;
  if (homeRating.sosRating && awayRating.sosRating) {
    // Teams that faced harder schedules (high SOS) had their scoring suppressed
    // → their true offensive ability is HIGHER than raw averages suggest
    const homeSosDeviation = (homeRating.sosRating - LEAGUE_AVG_ELO_OPP) / 200; // normalized: 0 = average, +0.5 = very hard
    const awaySosDeviation = (awayRating.sosRating - LEAGUE_AVG_ELO_OPP) / 200;
    // Boost teams that scored against tough opponents, discount teams that scored against weak ones
    // Effect size: 2% per 200 Elo of SOS deviation (subtle but meaningful over many picks)
    const homeOppAdj = 1.0 + (homeSosDeviation * 0.02);
    const awayOppAdj = 1.0 + (awaySosDeviation * 0.02);
    projHomeScore *= homeOppAdj;
    projAwayScore *= awayOppAdj;
    if (Math.abs(homeSosDeviation) > 0.15 || Math.abs(awaySosDeviation) > 0.15) {
      projMethod += ` [opp-adj: home ${(homeOppAdj * 100 - 100).toFixed(1)}%, away ${(awayOppAdj * 100 - 100).toFixed(1)}%]`;
    }
  }

  // ── H2H MATCHUP HISTORY ──
  // Check if either team has a documented recent matchup edge against the other.
  // Uses coverRate differential as a proxy: if home team covers at 70% but away covers at 40%,
  // there's a 30% directional matchup skew worth a small projection adjustment.
  if (homeRating.coverRate !== undefined && awayRating.coverRate !== undefined) {
    const coverDiff = (homeRating.coverRate - awayRating.coverRate) / 100; // normalized to 0-1 range
    // Only apply if meaningful gap (>15% cover rate difference)
    if (Math.abs(coverDiff) > 0.15) {
      // Small adjustment: 1% scoring shift per 10% cover rate advantage
      const h2hAdj = coverDiff * 0.10;
      projHomeScore *= (1 + h2hAdj);
      projAwayScore *= (1 - h2hAdj);
      projMethod += ` [cover-rate-adj: ${(h2hAdj * 100).toFixed(1)}%]`;
    }
  }

  // ── RECENCY BLEND: 70% ensemble / 30% last-5 game averages ──
  // Teams on hot/cold streaks should shift projections toward recent form.
  const RECENCY_WEIGHT = 0.30;
  if (homeRating.avgScored5 && homeRating.avgAllowed5 && awayRating.avgScored5 && awayRating.avgAllowed5) {
    const recentHome = (homeRating.avgScored5 + awayRating.avgAllowed5) / 2;
    const recentAway = (awayRating.avgScored5 + homeRating.avgAllowed5) / 2;
    projHomeScore = projHomeScore * (1 - RECENCY_WEIGHT) + recentHome * RECENCY_WEIGHT;
    projAwayScore = projAwayScore * (1 - RECENCY_WEIGHT) + recentAway * RECENCY_WEIGHT;
    projMethod += ` [recency-30%]`;
  }

  // ── INJURY ADJUSTMENT: shift projections based on star player absence ──
  // Uses dynamic computation (player stats → star dict → sport defaults)
  const homeInjImpact = computeDynamicInjuryImpact(game.homeInjuries, teamStats, sportType);
  const awayInjImpact = computeDynamicInjuryImpact(game.awayInjuries, teamStats, sportType);
  if (homeInjImpact > 0 || awayInjImpact > 0) {
    projHomeScore -= homeInjImpact;
    projAwayScore -= awayInjImpact;
    if (homeInjImpact > 0 || awayInjImpact > 0) {
      projMethod += ` [inj: home-${homeInjImpact.toFixed(1)}, away-${awayInjImpact.toFixed(1)}]`;
    }
  }

  // ── REST DIFFERENTIAL SYSTEM: B2B penalties + rest advantage + time zone fatigue ──
  const sportKey = sportType === 'hockey' ? 'NHL' : sportType === 'basketball' ? (leagueName === 'NCAAB' ? 'NCAAB' : 'NBA') : sportType === 'football' ? (leagueName === 'NCAAF' ? 'NCAAF' : 'NFL') : 'MLB';
  const restAdj = computeRestAdjustment(
    homeRating.daysSinceLastGame, awayRating.daysSinceLastGame,
    game.home, game.away, sportKey
  );
  projHomeScore *= restAdj.homeScoreMult;
  projAwayScore *= restAdj.awayScoreMult;
  if (restAdj.method) projMethod += restAdj.method;

  // NCAAB neutral site detection
  let effectiveHomeAdv = leagueConfig?.homeAdv || 80;
  if (leagueName === 'NCAAB' && game.venue) {
    const now = new Date();
    const month = now.getMonth() + 1;
    if ((month === 3 && now.getDate() >= 15) || month === 4) effectiveHomeAdv = 0;
  }

  // SOS-adjusted Elo: teams with harder schedules have more reliable Elos
  // If SOS > league avg (1500), their Elo is "battle-tested" — bump it slightly
  // If SOS < league avg, their Elo was built against weak opponents — discount it
  const LEAGUE_AVG_ELO = 1500;
  const SOS_WEIGHT = 0.03; // 3% of SOS deviation added to Elo (conservative)
  let homeSosAdj = 0, awaySosAdj = 0;
  if (homeRating.sosRating) {
    homeSosAdj = Math.round((homeRating.sosRating - LEAGUE_AVG_ELO) * SOS_WEIGHT);
  }
  if (awayRating.sosRating) {
    awaySosAdj = Math.round((awayRating.sosRating - LEAGUE_AVG_ELO) * SOS_WEIGHT);
  }

  // Playoff month detection — NBA/NHL playoffs run Apr-Jun, MLB Oct
  // Regular-season streaks are less predictive in playoffs (opponents are pre-filtered),
  // and Elo gaps overstate edges when both teams earned their way to the same round.
  const etNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const etMonth = etNow.getMonth() + 1; // 1-12
  const isPlayoffMonth = (
    (['NBA', 'NHL'].includes(leagueName) && etMonth >= 4 && etMonth <= 6) ||
    (leagueName === 'MLB' && etMonth === 10)
  );

  // Streak-adjusted Elo: temporarily shift Elo to reflect current form.
  // In playoff months dampen by 50% — playoff opponents are pre-filtered so
  // regular-season momentum is less reliable and the raw boost is too large.
  let homeStreakAdj = getStreakEloAdjustment(homeRating.streak || 0, leagueName);
  let awayStreakAdj = getStreakEloAdjustment(awayRating.streak || 0, leagueName);
  if (isPlayoffMonth) {
    homeStreakAdj = Math.round(homeStreakAdj * 0.5);
    awayStreakAdj = Math.round(awayStreakAdj * 0.5);
    projMethod += ' [playoff-streak-damp]';
  }
  const homeEloEffective = homeRating.elo + homeStreakAdj + homeSosAdj;
  const awayEloEffective = awayRating.elo + awayStreakAdj + awaySosAdj;
  if (homeStreakAdj !== 0) projMethod += ` [streak-elo: home ${homeStreakAdj > 0 ? '+' : ''}${homeStreakAdj}]`;
  if (awayStreakAdj !== 0) projMethod += ` [streak-elo: away ${awayStreakAdj > 0 ? '+' : ''}${awayStreakAdj}]`;
  if (homeSosAdj !== 0 || awaySosAdj !== 0) projMethod += ` [SOS: home ${homeSosAdj > 0 ? '+' : ''}${homeSosAdj}, away ${awaySosAdj > 0 ? '+' : ''}${awaySosAdj}]`;

  const homeEloAdj = homeEloEffective + effectiveHomeAdv;
  let homeWinProb = eloExpected(homeEloAdj, awayEloEffective);

  // Playoff regression: pull win probability 20% toward 0.5.
  // Both teams qualified for this round — the raw Elo gap overstates the true edge.
  if (isPlayoffMonth) {
    homeWinProb = 0.5 + (homeWinProb - 0.5) * 0.80;
    projMethod += ' [playoff-elo-regress-20%]';
  }
  // Rest differential adjusts spread (positive spreadAdj = favors home = more negative projected spread)
  // ── PARK FACTOR: stadium run environment (Coors +, Petco/Oracle -). Dampened x0.5 — a team's R/G
  // already partly reflects its home park, so full pf would double-count and re-tilt toward Overs.
  if (sportType === 'baseball' && game.venue && MLB_PARK_FACTORS[game.venue]) {
    const parkMult = 1 + (MLB_PARK_FACTORS[game.venue] / 100 - 1) * 0.5;
    projHomeScore *= parkMult;
    projAwayScore *= parkMult;
    projMethod += ` [park ${MLB_PARK_FACTORS[game.venue]}→x${parkMult.toFixed(3)}]`;
  }
  let projTotal = projHomeScore + projAwayScore;

  // ── PROJECTION SANITY CAPS — exclude games with garbage projections ──
  // Total sanity caps: anything above these values is a poisoned projection (bad input data).
  // Baseball max is 14 — real MLB games rarely exceed 20 runs total; 14 catches bad PPG data.
  // Historical record is 49 runs (1922), but betting context is current-era games (7.5-10.5 lines).
  const TOTAL_CAPS = { soccer: 7, hockey: 12, basketball: 300, baseball: 14, football: 100 };
  const SPREAD_CAPS = { soccer: 4, hockey: 6, basketball: 40, baseball: 10, football: 45 };
  const totalCap = TOTAL_CAPS[sportType] || 300;
  const spreadCap = SPREAD_CAPS[sportType] || 40;
  let projSpread = -(projHomeScore - projAwayScore) - (restAdj.spreadAdj || 0);
  let poisoned = false;

  if (projTotal > totalCap) {
    console.log(`[v10-cap] POISONED: projTotal ${projTotal.toFixed(1)} exceeds ${totalCap} for ${sportType} (${game.away} @ ${game.home}) — excluding game`);
    poisoned = true;
  }
  if (Math.abs(projSpread) > spreadCap) {
    console.log(`[v10-cap] POISONED: projSpread ${projSpread.toFixed(1)} exceeds ${spreadCap} for ${sportType} (${game.away} @ ${game.home}) — excluding game`);
    poisoned = true;
  }

  return { projHomeScore, projAwayScore, projSpread, projTotal, projMethod, homeWinProb, homeEloAdj, effectiveHomeAdv, poisoned };
}

// ── F5 (first-five-innings) candidates for one MLB game ──────────────────────────────────────
// Port of the F5 function's computeF5Edge (mlb:669), reading from THIS generator's data sources and
// emitting alpha-shape candidates (so they flow through the same selection/sizing/de-corr/QA). The
// projection is sign-fixed: a low-ERA starter SUPPRESSES the opposing offense (oppERA/leagueERA, ratio
// <1), regressed 50% to league + clamped — the inverted multiplier was why F5 used to love aces' opponents.
// F5 is unvalidated → every emitted candidate carries the ×0.5 EV discount + 1u cap (finalizeF5).
function computeF5Candidates(game, gameData, teamStats, pitcherData, weatherData, baseCandidate, drawdownActive, evFloor) {
  const f5 = gameData.f5;
  if (!f5) return [];
  const home = game.home, away = game.away;
  const homeStats = teamStats?.[home] || {};
  const awayStats = teamStats?.[away] || {};

  // Run rate (alpha stores baseball runs/game as pointsPerGame) + starter ERA (season, from scoreboard).
  const awayRPG = (typeof awayStats.pointsPerGame === "number" ? awayStats.pointsPerGame : null) || 4.5;
  const homeRPG = (typeof homeStats.pointsPerGame === "number" ? homeStats.pointsPerGame : null) || 4.5;
  // Same dampened park factor as full-game (x0.5). Undampened Coors (114→1.14) was double-counting
  // home-park offense already baked into R/G and systematically floated Rockies/Coors F5 spots.
  const _pf = MLB_PARK_FACTORS[game.venue] || 100;
  const parkMult = 1 + (_pf / 100 - 1) * 0.5;
  const f5Clamp = (m) => Math.min(1.25, Math.max(0.75, m));
  // F5 pitching now uses the SAME sharp signal as the full game (Phase-4a): mlbStarterRunMetric prefers
  // regressed FIP (≥30 IP) over raw ERA, then team ERA. It returns a metric on the MLB_LG_RUN (~4.20)
  // scale, so divide by that to center a league-average starter at 1.0. F5's wider clamp [0.75,1.25] +
  // the 0.55 half-game factor are unchanged. Applying our sharpest pitching signal to the softest MLB
  // market (F5); forward-CLV only (F5 can't be backtested).
  const homeMetric = mlbStarterRunMetric(pitcherForGame(pitcherData, home, game.date), homeStats.era); // home starter
  const awayMetric = mlbStarterRunMetric(pitcherForGame(pitcherData, away, game.date), awayStats.era); // away starter
  const homeSPMult = homeMetric ? f5Clamp(homeMetric.metric / MLB_LG_RUN) : 1.0;
  const awaySPMult = awayMetric ? f5Clamp(awayMetric.metric / MLB_LG_RUN) : 1.0;
  let awayF5 = awayRPG * homeSPMult * parkMult * 0.55; // away offense faces the HOME starter
  let homeF5 = homeRPG * awaySPMult * parkMult * 0.55; // home offense faces the AWAY starter

  // Temperature scales BOTH offenses (cancels in the margin → totals only).
  const tempF = weatherData?.[`${away} @ ${home}`.toLowerCase()]?.tempF;
  let tempMult = 1.0;
  if (typeof tempF === "number") {
    if (tempF < 50) tempMult = 0.92;
    else if (tempF < 60) tempMult = 0.96;
    else if (tempF > 90) tempMult = 1.08;
    else if (tempF > 80) tempMult = 1.05;
  }
  awayF5 *= tempMult; homeF5 *= tempMult;
  const projF5Total = awayF5 + homeF5;
  const projF5Margin = homeF5 - awayF5; // positive = home favored
  const MLB_STD = 2.5; // retained for the zScore display only — probabilities now come from the run-dist
  // F5 prices off the SAME discrete run-distribution as the full game (most discrete/skewed market —
  // first-5 run counts are low, so the symmetric normalCDF is worst here). Built from the per-team
  // F5 run projections; F5 discipline (×0.5 EV + 1u cap in finalizeF5) is unchanged.
  const f5dist = mlbRunDist(homeF5, awayF5);

  const out = [];
  // Apply the F5 discipline (×0.5 EV discount for ranking/floor + 1u sizing cap) and emit alpha shape.
  const finalizeF5 = (partial, coverProb, odds) => {
    if (odds == null || odds < -250) return; // mirror full-game: never chase heavy juice
    const kelly = computeKelly(coverProb, odds, drawdownActive);
    const discEv = kelly.ev * F5_EV_DISCOUNT;
    if (discEv <= evFloor) return; // discounted EV must clear the same floor as full-game
    let units = Math.round(kelly.units * 2) / 2;
    units = Math.max(0.5, Math.min(F5_UNIT_CAP, units));
    out.push({
      ...baseCandidate,
      ...partial,
      source: "F5",
      odds,
      coverProb: +coverProb.toFixed(4),
      impliedProb: +impliedProb(odds).toFixed(4),
      ev: +discEv.toFixed(4),
      kellyFraction: +kelly.kellyFraction.toFixed(4),
      kellyUnits: units,
      decimalPayout: +kelly.decPayout.toFixed(3),
      _rawKellyUnits: units,
      kellyCalcStr: `[F5 ×${F5_EV_DISCOUNT} disc + ${F5_UNIT_CAP}u cap] coverProb=${coverProb.toFixed(3)}, decPayout=${kelly.decPayout.toFixed(3)}, rawEdge=${kelly.ev.toFixed(3)}, discEV=${discEv.toFixed(3)}, units=${units}u`,
    });
  };

  // Sox/Rockies-safe home detection: exact full name first, then exact last-token equality.
  // Never use bare substring includes() — "sox" / shared city tokens caused home/away flips
  // (Boston Red Sox vs Chicago White Sox; Colorado Rockies nickname collisions).
  // Ambiguous (Sox-vs-Sox, non-exact name) resolves to away — never guess home.
  const f5IsHomeTeam = (team) => {
    const t = String(team || "").toLowerCase().trim();
    const h = String(home || "").toLowerCase().trim();
    const a = String(away || "").toLowerCase().trim();
    if (!t) return false;
    if (t === h) return true;
    if (t === a) return false;
    const tTok = t.split(/\s+/).pop();
    const hTok = h.split(/\s+/).pop();
    const aTok = a.split(/\s+/).pop();
    if (tTok && tTok === hTok && tTok !== aTok) return true;
    if (tTok && tTok === aTok && tTok !== hTok) return false;
    // Unique containment of the FULL name only (not nickname fragments)
    const inH = (h.includes(t) || t.includes(h)) && t.length >= 4;
    const inA = (a.includes(t) || t.includes(a)) && t.length >= 4;
    if (inH !== inA) return inH;
    console.warn(`[v11.2-f5] Ambiguous F5 home/away for "${team}" in ${away} @ ${home} — treating as away (no home guess)`);
    return false;
  };

  // ── F5 Moneyline ── (real F5 ML lines only — no full-game proxy)
  for (const [team, data] of Object.entries(f5.f5ML)) {
    if ((data.n || 0) < 3) continue; // bettability guard: F5 ML must be offered by >=3 top US books
    if (F5_SKIP_ML_UNDERDOG && (data.price || 0) > 0) continue; // skip plus-money F5 ML dogs — proven −21% bleed
    const isHome = f5IsHomeTeam(team);
    const teamLabel = isHome ? home : away;
    const rawMargin = isHome ? projF5Margin : -projF5Margin;
    const discMargin = applyEdgeDiscount(Math.abs(rawMargin), MLB_STD) * Math.sign(rawMargin);
    const rawProb = runDistWinProb(f5dist, isHome); // P(team wins F5 | no tie) — F5 ML pushes on a tie
    const coverProb = getF5CalibratedProb(rawProb, "F5 Moneyline", data.price);
    finalizeF5({
      market: "F5 Moneyline",
      side: `${teamLabel} F5 ML`,
      modelProjection: +(rawProb * 100).toFixed(1),
      consensusLine: +(impliedProb(data.price) * 100).toFixed(1),
      edge: +((coverProb - impliedProb(data.price)) * 100).toFixed(1),
      zScore: +(Math.abs(discMargin) / MLB_STD).toFixed(3),
      book: data.book ? `${data.book} (F5)` : "F5",
    }, coverProb, data.price);
  }

  // ── F5 Total ── (real F5 total line; emit whichever side clears the floor)
  if (f5.f5Total.Over && f5.f5Total.Under && (f5.f5Total.Over.n || 0) >= 3) {  // bettability: F5 total offered by >=3 top US books
    const line = f5.f5Total.Over.point;
    const rawDiff = projF5Total - line;
    const discDiff = applyEdgeDiscount(Math.abs(rawDiff), 2.0) * Math.sign(rawDiff);
    const rawOver = runDistTotalCover(f5dist, line, true); // push-aware P(Over | decision); Under uses 1-rawOver
    const z = +(Math.abs(discDiff) / 2.0).toFixed(3);
    const edgeRuns = +Math.abs(projF5Total - line).toFixed(1);
    finalizeF5({
      market: "F5 Total", side: `F5 Over ${line}`,
      modelProjection: +projF5Total.toFixed(1), consensusLine: line, edge: edgeRuns, zScore: z,
      book: f5.f5Total.Over.book ? `${f5.f5Total.Over.book} (F5)` : "F5",
    }, getF5CalibratedProb(rawOver, "F5 Total", f5.f5Total.Over.price), f5.f5Total.Over.price);
    finalizeF5({
      market: "F5 Total", side: `F5 Under ${line}`,
      modelProjection: +projF5Total.toFixed(1), consensusLine: line, edge: edgeRuns, zScore: z,
      book: f5.f5Total.Under.book ? `${f5.f5Total.Under.book} (F5)` : "F5",
    }, getF5CalibratedProb(1 - rawOver, "F5 Total", f5.f5Total.Under.price), f5.f5Total.Under.price);
  }

  // ── F5 Run Line ── (rarely offered at US books; emit when present)
  for (const [team, data] of Object.entries(f5.f5RL)) {
    if ((data.n || 0) < 3) continue; // bettability guard: F5 run line must be offered by >=3 top US books
    const isHome = f5IsHomeTeam(team);
    const teamLabel = isHome ? home : away;
    const spread = data.point;
    const rawMargin = (isHome ? projF5Margin : -projF5Margin) + spread;
    const discMargin = applyEdgeDiscount(Math.abs(rawMargin), MLB_STD) * Math.sign(rawMargin);
    const rawProb = runDistSpreadCover(f5dist, spread, isHome); // P(team covers F5 run line) from the run-dist
    const coverProb = getF5CalibratedProb(rawProb, "F5 Run Line", data.price);
    finalizeF5({
      market: "F5 Run Line",
      side: `${teamLabel} ${spread > 0 ? "+" : ""}${spread} (F5)`,
      modelProjection: +(isHome ? -projF5Margin : projF5Margin).toFixed(1),
      consensusLine: spread,
      edge: +Math.abs(rawMargin).toFixed(1),
      zScore: +(Math.abs(discMargin) / MLB_STD).toFixed(3),
      book: data.book ? `${data.book} (F5)` : "F5",
    }, coverProb, data.price);
  }

  return out;
}

// evFloor: minimum Kelly EV a candidate must clear to be retained.
// v10.3: default lowered 0.08 → 0.03. The old 8% bar was tuned to inflated probabilities;
// with shrinkage calibration, +3% CALIBRATED EV is a genuinely sharp threshold (real edge after
// vig, comparable to professional sides). Conviction picks require this +3% default; the lean
// backfill re-runs at the lower LEAN_EV_FLOOR (0.25u, separately tracked) to fill thin slates.
function computeEdgeTable(espnData, ratingsData, teamStats, consensusLookup, drawdownActive, calibrationData, pitcherData, evFloor = 0.03, weatherData = null, footballCtx = null) {
  const candidates = [];
  const f5Pool = []; // F5 candidates collected across MLB games; capped to F5_MAX_SLOTS before ranking
  if (!espnData) return candidates;
  // ratingsData can be null (stale/missing blob) — fall back to default Elo so ESPN stats still drive edges.
  // Root cause fix: previously bailing out here produced zero candidates, killing even the 3% lean tier.

  // Default rating used when no pre-built Elo data exists for a team
  const DEFAULT_RATING = {
    elo: 1500, coverRate: 50, streak: 0, daysSinceLastGame: 1, last5: [],
    homeAvgScored: null, awayAvgScored: null, avgScored10: null, avgAllowed10: null,
    homeAvgAllowed: null, awayAvgAllowed: null, avgScored5: null, avgAllowed5: null,
    sosRating: 1500,
  };

  // v10.3: soccer candidate generation disabled — real daily-run record across all 6 leagues
  // (Mar 19 – Jun 12): 15-24-5, 38.5% win rate, -21.4% ROI. The normal-CDF goal model is wrong
  // for draw-heavy low-scoring soccer. Re-enable only behind a Poisson engine (testing in /mvp).
  const SOCCER_DISABLED = ["EPL", "La Liga", "Serie A", "Bundesliga", "Ligue 1", "MLS", "UCL", "Europa"];

  for (const league of espnData) {
    const leagueConfig = ESPN_LEAGUES.find(l => l.label === league.league);
    if (!leagueConfig) continue;
    if (SOCCER_DISABLED.includes(league.league)) continue;
    const leagueRatings = ratingsData?.leagues?.[league.league];
    // Don't skip leagues with no ratings — use defaults so ESPN stats still produce candidates

    for (const game of league.games) {
      const homeRating = (leagueRatings?.teams ? findTeam(leagueRatings.teams, game.home) : null) || DEFAULT_RATING;
      const awayRating = (leagueRatings?.teams ? findTeam(leagueRatings.teams, game.away) : null) || DEFAULT_RATING;

      const isFootball = league.league === "NFL" || league.league === "NCAAF";
      const gameData = isFootball && league.league === "NCAAF"
        ? findConsensusLineCfb(consensusLookup, game.home, game.away, game.date)
        : findConsensusLine(consensusLookup, game.home, game.date);
      if (!gameData || gameData.homeSpread === undefined) {
        console.log(`[v10-edge] SKIP ${game.away} @ ${game.home} (${league.league}) — no consensus line found for "${game.home}"`);
        continue;
      }

      let proj;
      try {
        if (isFootball) {
          proj = computeFootballProjection(game, league.league, leagueConfig, homeRating, awayRating, teamStats, gameData, footballCtx);
        } else {
          proj = computeProjection(game, league.league, leagueConfig, homeRating, awayRating, teamStats, pitcherData);
        }
      } catch (projErr) {
        console.error(`[v10-edge] PROJECTION ERROR for ${game.away} @ ${game.home} (${league.league}): ${projErr.message}`);
        console.error(projErr.stack?.split('\n').slice(0, 3).join('\n'));
        continue;
      }
      // v10.2 fix: don't skip the ENTIRE game on a poisoned projection.
      // A poisoned total (e.g. DEFAULT_RATING produces 200 runs for baseball) should
      // only block the total candidate — not the spread/ML candidates, which use
      // projSpread and homeWinProb that are still valid even with fallback ratings.
      // Football placeholders from computeProjection are fully skipped (no market-anchor).
      const skipTotal = proj.poisoned;
      if (proj.poisoned) {
        if (isFootball) {
          console.log(`[v11-edge] POISON football ${league.league} (${game.away} @ ${game.home}) — skipping game`);
          continue;
        }
        console.log(`[v10-edge] POISON: projTotal=${proj.projTotal.toFixed(1)} for ${league.league} (${game.away} @ ${game.home}) — skipping total candidates only, spread/ML still evaluated`);
      }
      const spreadEdgeDbg = Math.abs(proj.projSpread - gameData.homeSpread);
      const totalEdgeDbg = gameData.total ? Math.abs(proj.projTotal - gameData.total) : 0;
      console.log(`[v10-edge] ${game.away} @ ${game.home} (${league.league}) — projSpread=${proj.projSpread.toFixed(1)}, consSpread=${gameData.homeSpread}, spreadEdge=${spreadEdgeDbg.toFixed(1)}, projTotal=${proj.projTotal.toFixed(1)}, consTotal=${gameData.total || '?'}, totalEdge=${totalEdgeDbg.toFixed(1)}, method=${proj.projMethod}`);

      const std = SPORT_STD_DEVS[league.league] || 12;
      const minEdge = SPORT_MIN_EDGE[league.league] || 2.0;
      const homeStats = teamStats?.[game.home];
      const awayStats = teamStats?.[game.away];

      // Situational flags: eliminated teams get a Kelly penalty, contending teams get a boost
      const homeFlag = getSituationalFlag(game.homeRecord, league.league);
      const awayFlag = getSituationalFlag(game.awayRecord, league.league);
      if (homeFlag !== "neutral" || awayFlag !== "neutral") {
        console.log(`[v10-sit] ${game.away} (${awayFlag}) @ ${game.home} (${homeFlag}) — ${game.homeRecord} vs ${game.awayRecord}`);
      }

      let qbNote = "";
      if (isFootball) {
        const adjMap = league.league === "NFL" ? footballCtx?.nflQbAdj : footballCtx?.cfbQbAdj;
        if (adjMap && Object.keys(adjMap).length) {
          const matcher = league.league === "NCAAF"
            ? cfbTeamsMatch
            : (a, b) => a === b || (a || "").toLowerCase().endsWith((b || "").split(/\s+/).pop().toLowerCase());
          const bits = [];
          for (const [team, mag] of Object.entries(adjMap)) {
            if (matcher(team, game.home) || matcher(team, game.away)) {
              bits.push(`${team} QB ${mag <= -3 ? "OUT" : "doubtful"} (${mag} pts margin)`);
            }
          }
          qbNote = bits.join("; ");
        }
      }

      const mlbHomeSP = league.league === "MLB" ? (pitcherForGame(pitcherData, game.home, game.date)?.pitcher || "") : "";
      const mlbAwaySP = league.league === "MLB" ? (pitcherForGame(pitcherData, game.away, game.date)?.pitcher || "") : "";
      const baseCandidate = {
        matchup: `${game.away} @ ${game.home}`,
        sport: league.league,
        homeTeam: game.home,
        awayTeam: game.away,
        homeSP: mlbHomeSP,
        awaySP: mlbAwaySP,
        venue: game.venue || "",
        commenceTime: gameData.commenceTime || "",
        homeFlag,
        awayFlag,
        homeElo: homeRating.elo,
        awayElo: awayRating.elo,
        homeWinProb: +(proj.homeWinProb * 100).toFixed(1),
        projHomeScore: +proj.projHomeScore.toFixed(1),
        projAwayScore: +proj.projAwayScore.toFixed(1),
        projMethod: proj.projMethod,
        homeStreak: homeRating.streak || 0,
        awayStreak: awayRating.streak || 0,
        homeRest: homeRating.daysSinceLastGame,
        awayRest: awayRating.daysSinceLastGame,
        homeCoverRate: homeRating.coverRate,
        awayCoverRate: awayRating.coverRate,
        homeRecord: game.homeRecord,
        awayRecord: game.awayRecord,
        homeLast5: homeRating.last5 ? homeRating.last5.map(g => g.result).join("") : "",
        awayLast5: awayRating.last5 ? awayRating.last5.map(g => g.result).join("") : "",
        homeAvgScored5: homeRating.avgScored5,
        homeAvgAllowed5: homeRating.avgAllowed5,
        awayAvgScored5: awayRating.avgScored5,
        awayAvgAllowed5: awayRating.avgAllowed5,
        homeInjuries: game.homeInjuries || [],
        awayInjuries: game.awayInjuries || [],
        homeStats: homeStats || null,
        awayStats: awayStats || null,
        qbNote,
      };

      // ── PLACEABILITY GATE ──
      // A pick is only generated if the market is offered at 2+ major US sportsbooks.
      // This ensures every pick can be physically placed by users at common books.
      const MAJOR_BOOK_MIN = 2; // v10.3: enforce the documented "2+ major US books" promise (was 1)
      const spreadPlaceable = (gameData.majorSpreadBooks || 0) >= MAJOR_BOOK_MIN;
      const totalPlaceable  = (gameData.majorTotalBooks  || 0) >= MAJOR_BOOK_MIN;
      const mlPlaceable     = (gameData.majorMLBooks     || 0) >= MAJOR_BOOK_MIN;
      if (!spreadPlaceable && !totalPlaceable && !mlPlaceable) {
        console.log(`[v10-placeable] SKIP ${game.away} @ ${game.home} — no markets at 2+ major books (spread:${gameData.majorSpreadBooks} total:${gameData.majorTotalBooks} ml:${gameData.majorMLBooks})`);
        continue;
      }

      // ── SPREAD CANDIDATE ──
      const actualSpread = gameData.homeSpread;
      // Filter out Asian handicap lines (.25/.75) — not available at US sportsbooks
      const spreadFrac = Math.abs(actualSpread) % 1;
      if (spreadFrac === 0.25 || spreadFrac === 0.75) {
        console.log(`[v10-filter] SKIP Asian handicap ${actualSpread} for ${game.away} @ ${game.home}`);
      }
      const rawSpreadEdge = (spreadFrac !== 0.25 && spreadFrac !== 0.75) ? Math.abs(proj.projSpread - actualSpread) : 0;
      let spreadEdge = applyEdgeDiscount(rawSpreadEdge, std);
      // Market misalignment discount: spread and ML imply contradictory win probabilities
      if (gameData._marketMisalignment) {
        spreadEdge *= 0.80;
        console.log(`[v10-misalign] 20% edge discount on ${game.away} @ ${game.home} — spread/ML markets misaligned`);
      }
      // Consensus tightness: if books agree tightly, discount our edge (market is confident)
      // If books are spread out (range > 2), our edge is more plausible (soft line)
      if (gameData.spreadRange !== undefined && gameData.spreadBookCount >= 3) {
        if (gameData.spreadRange <= 0.5) {
          spreadEdge *= 0.90; // tight consensus — 10% discount, market is sharp
        } else if (gameData.spreadRange <= 1.0) {
          spreadEdge *= 0.95; // moderate consensus — 5% discount
        }
        // spreadRange > 2.0 = soft line, no discount (keep full edge)
      }
      if (spreadEdge >= minEdge && spreadPlaceable) {
        const spreadZ = spreadEdge / std;
        // Determine bet type for calibration cap lookup
        let betType = "Spread";
        if (league.league === "NHL") betType = "Puck Line";
        else if (league.league === "MLB") betType = "Run Line";
        let rawCoverProb = normalCDF(spreadZ);
        // Determine pick side + odds first so we can pass odds to calibration
        const isHomeCover = proj.projSpread < actualSpread;
        const pickedSpread = isHomeCover ? actualSpread : gameData.awaySpread;
        // Football: key-number cover at the SHOPPED point (NFL 3/7 heavy; CFB weaker 3/7).
        if (isFootball && proj._fb) {
          const mm = isHomeCover ? proj._fb.modelMargin : -proj._fb.modelMargin;
          rawCoverProb = league.league === "NFL"
            ? nflSpreadCoverProb(mm, pickedSpread, proj._fb.sigmaMargin)
            : cfbSpreadCoverProb(mm, pickedSpread, proj._fb.sigmaMargin);
        }
        // MLB run line: price off the discrete run-distribution (overdispersed NegBinom) instead of the
        // symmetric normalCDF — the ±1.5 mass (1-run games) is exactly what the Normal mis-prices. The
        // result flows through the IDENTICAL getCalibratedCoverProb shrink → Kelly → caps below.
        if (league.league === "MLB" && proj.projHomeScore > 0 && proj.projAwayScore > 0 && pickedSpread !== 0) {
          const dist = mlbRunDist(proj.projHomeScore, proj.projAwayScore);
          rawCoverProb = runDistSpreadCover(dist, pickedSpread, isHomeCover);
        }
        // A 0-point spread has no push in playoff context — display as ML
        const sideLabel = pickedSpread === 0
          ? (isHomeCover ? `${game.home} ML` : `${game.away} ML`)
          : (isHomeCover
              ? `${game.home} ${actualSpread > 0 ? '+' : ''}${actualSpread}`
              : `${game.away} ${gameData.awaySpread > 0 ? '+' : ''}${gameData.awaySpread}`);
        if (pickedSpread === 0) betType = "Moneyline";
        const side = sideLabel;
        const odds = isHomeCover ? gameData.homeSpreadOdds : gameData.awaySpreadOdds;
        // Null odds = integrity check nulled them (stale/phantom price). Never fall back to -110.
        if (odds == null) {
          console.log(`[v10-skip] No valid spread odds for ${game.away} @ ${game.home} — skipping spread candidate`);
        } else {
        const spreadNoVig = noVigProb(odds, isHomeCover ? gameData.awaySpreadOdds : gameData.homeSpreadOdds);
        const coverProb = getCalibratedCoverProb(rawCoverProb, league.league, betType, odds, undefined, spreadNoVig);

        // Skip large NBA/NCAAB spreads — model accuracy degrades at extremes, sharp consensus is these are -EV
        const MAX_SPREAD = { NBA: 10, NCAAB: 14, NFL: 14, NCAAF: 21 };
        const spreadLimit = MAX_SPREAD[league.league];
        if (spreadLimit && Math.abs(isHomeCover ? actualSpread : gameData.awaySpread) > spreadLimit) {
          console.log(`[v10-beta] Skipping ${side} — spread ${Math.abs(isHomeCover ? actualSpread : gameData.awaySpread)} exceeds ${league.league} max ${spreadLimit}`);
        }
        // Skip if odds worse than -250
        else if (odds >= -250) {
          const kelly = computeKelly(coverProb, odds, drawdownActive);
          const floor = sportEvFloor(league.league, evFloor);
          const cpFloor = sportCoverFloor(league.league);
          const absLine = Math.abs(isHomeCover ? actualSpread : gameData.awaySpread);
          // CFB blowout filter: |spread|≥17.5 needs EV≥6% (fade soft FCS hammer seats on MAIN).
          if (league.league === "NCAAF" && absLine >= 17.5 && kelly.ev < 0.06) {
            console.log(`[v11-blowout] Reject NCAAF ${side} |line|=${absLine} EV=${(kelly.ev * 100).toFixed(1)}% < 6%`);
          } else if (kelly.ev > floor && coverProb >= cpFloor) {
            // Apply sport-specific Kelly multiplier
            const sportMult = SPORT_KELLY_MULT[league.league] || 1.0;
            let adjUnits = Math.round(kelly.units * sportMult * 2) / 2; // round to 0.5u
            adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
            const spreadCand = {
              ...baseCandidate,
              market: betType,
              side,
              odds,
              modelProjection: +proj.projSpread.toFixed(1),
              consensusLine: actualSpread,
              edge: +spreadEdge.toFixed(1),
              zScore: +spreadZ.toFixed(3),
              coverProb: +coverProb.toFixed(4),
              impliedProb: +impliedProb(odds).toFixed(4),
              ev: +kelly.ev.toFixed(4),
              kellyFraction: +kelly.kellyFraction.toFixed(4),
              kellyUnits: adjUnits,
              decimalPayout: +kelly.decPayout.toFixed(3),
              _rawKellyUnits: adjUnits,
              kellyCalcStr: `coverProb=${coverProb.toFixed(3)}, decPayout=${kelly.decPayout.toFixed(3)}, edge=${kelly.ev.toFixed(3)}, kelly_half=${kelly.kellyFraction.toFixed(4)}, units=${adjUnits}u${sportMult !== 1.0 ? ` [${league.league} ${sportMult}x]` : ''}`,
            };
            if (isFootball) attachPredClvFromSharp(spreadCand, gameData.sharp, isHomeCover, "spread");
            if (!passesPredClvGate(spreadCand)) {
              console.log(`[v11-predCLV] Reject ${spreadCand.side} predCLV=${spreadCand.predCLV}`);
            } else {
              candidates.push(spreadCand);
            }
          }
        }
        } // end: odds != null spread candidate block
      }

      // ── TOTAL CANDIDATE ──
      const actualTotal = gameData.total;
      if (actualTotal && !skipTotal) {
        // Filter out Asian handicap totals (.25/.75) — not available at US sportsbooks
        const totalFrac = Math.abs(actualTotal) % 1;
        if (totalFrac === 0.25 || totalFrac === 0.75) {
          console.log(`[v10-filter] SKIP Asian total ${actualTotal} for ${game.away} @ ${game.home}`);
        }
        const rawTotalEdge = (totalFrac !== 0.25 && totalFrac !== 0.75) ? Math.abs(proj.projTotal - actualTotal) : 0;
        const totalStd = SPORT_TOTAL_STD_DEVS[league.league] || std * 1.5; // v10.3: totals use total σ
        let totalEdge = applyEdgeDiscount(rawTotalEdge, totalStd);
        // Consensus tightness for totals
        if (gameData.totalRange !== undefined && gameData.totalBookCount >= 3) {
          if (gameData.totalRange <= 0.5) {
            totalEdge *= 0.90; // tight consensus — 10% discount
          } else if (gameData.totalRange <= 1.0) {
            totalEdge *= 0.95; // moderate consensus — 5% discount
          }
        }
        // v10.2: MLB total min edge 0.8→0.4, NHL 0.5→0.3. EV floor (3%/8%) is the real quality gate.
        const totalMinEdge = league.league === "NHL" ? 0.3 : league.league === "MLB" ? 0.4 : league.league === "NFL" ? 1.5 : league.league === "NCAAF" ? 2.0 : 2.5;
        if (totalEdge >= totalMinEdge && totalPlaceable) {
          const totalZ = totalEdge / totalStd;
          let rawTotalCoverProb = normalCDF(totalZ);
          const isOver = proj.projTotal > actualTotal;
          // F3 market-discipline: skip MLB Under bets on high totals (line ≥ MLB_UNDER_SKIP_TOTAL) —
          // a proven, out-of-sample-stable −EV bleed (the model under-projects high-scoring matchups).
          const skipHighUnder = (league.league === "MLB" && !isOver && actualTotal >= MLB_UNDER_SKIP_TOTAL);
          // MLB total: price off the discrete run-distribution (push-aware on integer lines, which the
          // symmetric normalCDF ignores). Flows through the IDENTICAL calibration → Kelly → caps below.
          if (league.league === "MLB" && proj.projHomeScore > 0 && proj.projAwayScore > 0) {
            const dist = mlbRunDist(proj.projHomeScore, proj.projAwayScore);
            rawTotalCoverProb = runDistTotalCover(dist, actualTotal, isOver);
          } else if (isFootball && proj._fb) {
            rawTotalCoverProb = league.league === "NFL"
              ? nflTotalCoverProb(proj._fb.modelTotal, actualTotal, isOver, proj._fb.sigmaTotal)
              : cfbTotalCoverProb(proj._fb.modelTotal, actualTotal, isOver, proj._fb.sigmaTotal);
          }
          const totalSide = `${isOver ? "Over" : "Under"} ${actualTotal}`;
          // v10.3.1 line-shop: bet the best price for our side, but only if the integrity-checked
          // median is valid (null median = phantom/stale line → skip, never line-shop a bad number).
          const totalOdds = isOver
            ? (gameData.overOdds == null ? null : (gameData.overOddsBest ?? gameData.overOdds))
            : (gameData.underOdds == null ? null : (gameData.underOddsBest ?? gameData.underOdds));
          // Null total odds = integrity check nulled them (phantom/stale). Never fall back to -110.
          if (totalOdds == null) {
            console.log(`[v10-skip] No valid total odds for ${game.away} @ ${game.home} — skipping total candidate`);
          } else {
          const totalNoVig = noVigProb(isOver ? gameData.overOdds : gameData.underOdds, isOver ? gameData.underOdds : gameData.overOdds);
          const totalCoverProb = getCalibratedCoverProb(rawTotalCoverProb, league.league, "Total", totalOdds, undefined, totalNoVig);

          if (totalOdds >= -250) {
            const kelly = computeKelly(totalCoverProb, totalOdds, drawdownActive);
            const totFloor = sportEvFloor(league.league, evFloor);
            const totCpFloor = sportCoverFloor(league.league);
            if (kelly.ev > totFloor && skipHighUnder) {
              console.log(`[v10-disc] F3 suppressed MLB Under ${actualTotal} (${game.away} @ ${game.home}) — proven high-total under-bleed`);
            }
            if (kelly.ev > totFloor && totalCoverProb >= totCpFloor && !skipHighUnder) {
              const sportMult = SPORT_KELLY_MULT[league.league] || 1.0;
              let adjUnits = Math.round(kelly.units * sportMult * 2) / 2;
              adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
              const totCand = {
                ...baseCandidate,
                market: "Total",
                side: totalSide,
                odds: totalOdds,
                modelProjection: +proj.projTotal.toFixed(1),
                consensusLine: actualTotal,
                edge: +totalEdge.toFixed(1),
                zScore: +totalZ.toFixed(3),
                coverProb: +totalCoverProb.toFixed(4),
                impliedProb: +impliedProb(totalOdds).toFixed(4),
                ev: +kelly.ev.toFixed(4),
                kellyFraction: +kelly.kellyFraction.toFixed(4),
                kellyUnits: adjUnits,
                decimalPayout: +kelly.decPayout.toFixed(3),
                _rawKellyUnits: adjUnits,
              kellyCalcStr: `coverProb=${totalCoverProb.toFixed(3)}, decPayout=${kelly.decPayout.toFixed(3)}, edge=${kelly.ev.toFixed(3)}, kelly_half=${kelly.kellyFraction.toFixed(4)}, units=${adjUnits}u${sportMult !== 1.0 ? ` [${league.league} ${sportMult}x]` : ''}`,
              };
              if (isFootball) attachPredClvFromSharp(totCand, gameData.sharp, isOver, "total");
              if (!passesPredClvGate(totCand)) {
                console.log(`[v11-predCLV] Reject ${totCand.side} predCLV=${totCand.predCLV}`);
              } else {
                candidates.push(totCand);
              }
            }
          }
          } // end: totalOdds != null block
        }
      }
      // ── MONEYLINE CANDIDATE ──
      // Use Elo win probability vs implied odds probability to find ML edge
      // Soccer excluded: Elo model not calibrated for draw-heavy, low-scoring matches
      const SOCCER_LEAGUES = ["EPL", "La Liga", "Serie A", "Bundesliga", "Ligue 1", "MLS", "UCL", "Europa"];
      if (SOCCER_LEAGUES.includes(league.league)) {
        // Skip ML for soccer — Elo overestimates underdog win probability
      }
      const homeML = (!SOCCER_LEAGUES.includes(league.league) && mlPlaceable) ? gameData.homeML : null;
      const awayML = !SOCCER_LEAGUES.includes(league.league) ? gameData.awayML : null;
      if (homeML && awayML) {
        let homeWinProb = proj.homeWinProb;
        // MLB: blend Elo with a Pythagorean expectation from PROJECTED RUNS (which already fold in the
        // regressed starter ERA + park factor) so ML win prob is pitcher-aware, not team-Elo-only —
        // the single biggest gap in MLB ML pricing. Off-day starters move the line; team Elo doesn't.
        if (league.league === "MLB" && proj.projHomeScore > 0 && proj.projAwayScore > 0) {
          const EX = 1.83; // baseball Pythagorean exponent (empirical)
          const ph = Math.pow(proj.projHomeScore, EX), pa = Math.pow(proj.projAwayScore, EX);
          const pythagHome = ph / (ph + pa);
          homeWinProb = 0.5 * proj.homeWinProb + 0.5 * pythagHome;
        }
        const awayWinProb = 1 - homeWinProb;

        // Check both sides for ML value
        // Sport-specific ML odds limits
        const ML_MAX_FAV = { NBA: -250, NHL: -300, NCAAB: -250, MLB: -200, NFL: -250, NCAAF: -250 };
        // v10.3: dog cap tightened to +160 — real-run record on +161 or longer: 6-14 (30%, -3.6% ROI)
        const ML_MAX_DOG = { NBA: 160, NHL: 160, NCAAB: 160, MLB: 160, NFL: 160, NCAAF: 160 };
        const maxFav = ML_MAX_FAV[league.league] || -300;
        const maxDog = ML_MAX_DOG[league.league] || 200;

        for (const [side, winProb, ml, teamName] of [
          ["home", homeWinProb, homeML, game.home],
          ["away", awayWinProb, awayML, game.away],
        ]) {
          if (ml < maxFav) continue; // skip heavy favorites — juice destroys value
          if (ml > maxDog) continue; // skip extreme longshots — Elo can't reliably price these
          // Vig-free implied probability: normalise using both sides so the vig
          // doesn't inflate the apparent edge on underdogs.
          const homeRawProb = impliedProb(homeML);
          const awayRawProb = impliedProb(awayML);
          const vigSum = homeRawProb + awayRawProb;
          const implProbNoVig = side === 'home' ? homeRawProb / vigSum : awayRawProb / vigSum;
          const implProb_ = implProbNoVig;
          const mlEdge = winProb - implProb_;
          // Football: prefer ATS/totals; ML only when EV clears the sport floor (raw 4% vs 8% for other sports).
          const minMlRaw = isFootball ? 0.04 : 0.08;
          if (mlEdge < minMlRaw) continue; // need at least 8% edge for ML — tighter than spreads/totals due to higher variance
          // Hard cap on max credible ML edge: 15% for underdogs, 10% for favorites.
          // Larger gaps almost always indicate a model calibration issue, not a real edge.
          const maxCredibleEdge = implProb_ < 0.50 ? 0.15 : 0.10;
          if (mlEdge > maxCredibleEdge) {
            console.log(`[v10-ml] SKIP ${teamName} ML: edge ${(mlEdge*100).toFixed(1)}% exceeds max credible ${(maxCredibleEdge*100).toFixed(0)}% (winProb ${(winProb*100).toFixed(1)}% vs implied ${(implProb_*100).toFixed(1)}%)`);
            continue;
          }
          // Sanity check: if model says >40% but books say <25%, model is likely wrong
          if (implProb_ < 0.25 && winProb > 0.40) continue;
          const implProb = implProb_;

          const rawCoverProb = winProb;
          const coverProb = getCalibratedCoverProb(rawCoverProb, league.league, "Moneyline", ml, undefined, implProbNoVig);
          const kelly = computeKelly(coverProb, ml, drawdownActive);

          if (kelly.ev > sportEvFloor(league.league, evFloor) && coverProb >= sportCoverFloor(league.league)) {
            const sportMult = SPORT_KELLY_MULT[league.league] || 1.0;
            let adjUnits = Math.round(kelly.units * sportMult * 2) / 2;
            adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
            // z-score for ML: normalize to be comparable to spread/total z-scores
            // Use 0.25 denominator so a 5% ML edge ≈ 0.20 z-score (similar to 2.5pt NBA spread edge)
            const mlZ = mlEdge / 0.25;
            const mlCand = {
              ...baseCandidate,
              market: "Moneyline",
              side: `${teamName} ML`,
              odds: ml,
              modelProjection: +(winProb * 100).toFixed(1),
              consensusLine: +(implProb * 100).toFixed(1),
              edge: +(mlEdge * 100).toFixed(1),
              zScore: +mlZ.toFixed(3),
              coverProb: +coverProb.toFixed(4),
              impliedProb: +implProb.toFixed(4),
              ev: +kelly.ev.toFixed(4),
              kellyFraction: +kelly.kellyFraction.toFixed(4),
              kellyUnits: adjUnits,
              decimalPayout: +kelly.decPayout.toFixed(3),
              _rawKellyUnits: adjUnits,
              kellyCalcStr: `coverProb=${coverProb.toFixed(3)}, decPayout=${kelly.decPayout.toFixed(3)}, edge=${kelly.ev.toFixed(3)}, kelly_half=${kelly.kellyFraction.toFixed(4)}, units=${adjUnits}u${sportMult !== 1.0 ? ` [${league.league} ${sportMult}x]` : ''}`,
            };
            if (isFootball) attachPredClvFromSharp(mlCand, gameData.sharp, side === "home", "ml");
            if (!passesPredClvGate(mlCand)) {
              console.log(`[v11-predCLV] Reject ${mlCand.side} predCLV=${mlCand.predCLV}`);
            } else {
              candidates.push(mlCand);
            }
          }
        }
      }

      // ── F5 (first-five-innings) candidates ── MLB only; no-ops when gameData.f5 is absent.
      // Collected into f5Pool, then capped to F5_MAX_SLOTS and merged just before the z-score ranking.
      if (league.league === "MLB" && gameData && gameData.f5) {
        try {
          for (const fc of computeF5Candidates(game, gameData, teamStats, pitcherData, weatherData, baseCandidate, drawdownActive, evFloor)) {
            f5Pool.push(fc);
          }
        } catch (f5Err) {
          console.error(`[v10-f5] F5 candidate generation failed for ${game.away} @ ${game.home}: ${f5Err.message}`);
        }
      }
    }
  }

  // ── ALTERNATE LINE EV CHECK ──
  // For each candidate, check if an alternate line within 3 points of the standard line offers better EV.
  // If so, replace the candidate's line/odds with the superior alt line.
  for (const c of candidates) {
    const gameData = findConsensusLine(consensusLookup, c.homeTeam, c.commenceTime);
    if (!gameData) continue;

    const std = SPORT_STD_DEVS[c.sport] || 12;

    if (c.market === "Spread" || c.market === "Puck Line" || c.market === "Run Line") {
      if (!gameData.altSpreads || gameData.altSpreads.length === 0) continue;
      const isHomeCover = c.side.includes(c.homeTeam);
      const pickTeam = isHomeCover ? c.homeTeam : c.awayTeam;
      // v10.4 scale fix: consensusLine is the HOME spread while alt points are in the PICKED
      // team's scale. For away picks the old window centered on the wrong sign — natural
      // same-direction alts were excluded and OPPOSITE-direction lines slipped in.
      const lineTeamScale = isHomeCover ? c.consensusLine : -c.consensusLine;
      const relevantAlts = gameData.altSpreads.filter(a =>
        a.team === pickTeam && Math.abs(a.point - lineTeamScale) <= 3 && a.odds >= -300
      );

      for (const alt of relevantAlts) {
        // ── GUARD 1: ML price anchor ──
        // The pick team's ML price anchors what any spread line must cost:
        //   alt.point > 0 (cushion — easier than ML): must cost MORE (lower decimal odds than ML)
        //   alt.point < 0 (giving runs — harder than ML): must pay MORE (higher decimal odds than ML)
        // Any alt violating this is a stale/erroneous single-book quote.
        const pickTeamML = isHomeCover ? gameData.homeML : gameData.awayML;
        if (pickTeamML != null && alt.point !== 0) {
          const mlDecimal = americanToDecimal(pickTeamML);
          const altDecimal = americanToDecimal(alt.odds);
          if (alt.point > 0 && altDecimal >= mlDecimal) {
            console.log(`[v10-alt] SKIP impossible alt: ${pickTeam} +${alt.point} @ ${alt.odds} — cushion line cannot pay MORE than ML (ML ${pickTeamML})`);
            continue;
          }
          if (alt.point < 0 && altDecimal <= mlDecimal) {
            console.log(`[v10-alt] SKIP impossible alt: ${pickTeam} ${alt.point} @ ${alt.odds} — giving runs must pay MORE than ML (ML ${pickTeamML})`);
            continue;
          }
        }

        // ── GUARD 2: Require alt line at 2+ major US sportsbooks ──
        // An alt line only available at offshore or obscure books cannot be placed by most users.
        const majorAltCount = (gameData.altSpreads || []).filter(a =>
          a.team === pickTeam && a.point === alt.point && a.isMajor
        ).length;
        if (majorAltCount < 2) {
          console.log(`[v10-alt] SKIP non-placeable alt: ${pickTeam} ${alt.point > 0 ? '+' : ''}${alt.point} @ ${alt.odds} — only ${majorAltCount} major book(s), need 2+`);
          continue;
        }

        // v10.4 scale fix: modelProjection is home-scale; convert the alt point before differencing.
        const altHomeScale = isHomeCover ? alt.point : -alt.point;
        const altSpreadEdge = Math.abs(c.modelProjection - altHomeScale);
        const discountedEdge = applyEdgeDiscount(altSpreadEdge, std);
        const altZ = discountedEdge / std;
        let altRawProb = normalCDF(altZ);
        // MLB alt run line: price off the run-dist so the alt-line optimizer is coherent with the main line.
        if (c.sport === "MLB" && c.projHomeScore > 0 && c.projAwayScore > 0 && alt.point !== 0) {
          altRawProb = runDistSpreadCover(mlbRunDist(c.projHomeScore, c.projAwayScore), alt.point, isHomeCover);
        } else if ((c.sport === "NFL" || c.sport === "NCAAF") && Number.isFinite(c.modelProjection)) {
          const modelMargin = isHomeCover ? -c.modelProjection : c.modelProjection;
          const sigma = SPORT_STD_DEVS[c.sport] || 13.2;
          altRawProb = c.sport === "NFL"
            ? nflSpreadCoverProb(modelMargin, alt.point, sigma)
            : cfbSpreadCoverProb(modelMargin, alt.point, sigma);
        }
        // v10.4 prior fix: calibrate against the alt line's own two-sided no-vig price when the
        // opposite side is quoted — the flat-haircut fallback inflated alt EV ~+1.7pp and made
        // the alt-vs-mainline comparison apples-vs-oranges (mainline uses the true prior).
        const oppAlt = (gameData.altSpreads || []).find(a => a.team !== pickTeam && a.point === -alt.point);
        const altPrior = oppAlt ? noVigProb(alt.odds, oppAlt.odds) : null;
        const altCoverProb = getCalibratedCoverProb(altRawProb, c.sport, c.market, alt.odds, null, altPrior);
        const altKelly = computeKelly(altCoverProb, alt.odds, drawdownActive);

        if (altKelly.ev > c.ev) {
          console.log(`[v10-alt] ALT LINE: ${c.side} @ ${alt.odds} (EV ${(altKelly.ev * 100).toFixed(1)}%) beats standard (EV ${(c.ev * 100).toFixed(1)}%)`);
          const sportMult = SPORT_KELLY_MULT[c.sport] || 1.0;
          let adjUnits = Math.round(altKelly.units * sportMult * 2) / 2;
          adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
          // A 0-point spread = no push possible in playoff context = display as ML
          c.side = alt.point === 0 ? `${pickTeam} ML` : `${pickTeam} ${alt.point > 0 ? '+' : ''}${alt.point}`;
          if (alt.point === 0) c.market = 'Moneyline';
          c.odds = alt.odds;
          c.consensusLine = altHomeScale; // keep home-scale like every other consumer (v10.4)
          c.edge = +discountedEdge.toFixed(1);
          c.zScore = +altZ.toFixed(3);
          c.coverProb = +altCoverProb.toFixed(4);
          c.impliedProb = +impliedProb(alt.odds).toFixed(4);
          c.ev = +altKelly.ev.toFixed(4);
          c.kellyFraction = +altKelly.kellyFraction.toFixed(4);
          c.kellyUnits = adjUnits;
          c._rawKellyUnits = adjUnits;
          c.kellyCalcStr += ` [ALT-LINE: ${alt.point}@${alt.odds}]`;
        }
      }
    }

    if (c.market === "Total") {
      if (!gameData.altTotals || gameData.altTotals.length === 0) continue;
      const isOver = c.side.startsWith("Over");
      const relevantAlts = gameData.altTotals.filter(a =>
        Math.abs(a.point - c.consensusLine) <= 3 && (isOver ? a.overOdds : a.underOdds) !== null
      );

      for (const alt of relevantAlts) {
        const altOdds = isOver ? alt.overOdds : alt.underOdds;
        if (!altOdds || altOdds < -300) continue;

        // ── GUARD: Total direction sanity check ──
        // A harder alt line must pay BETTER odds than the standard line (higher decimal).
        // A harder Over = higher point. A harder Under = lower point.
        // If a harder line pays worse odds, it's a data error — reject it.
        const altIsHarder = isOver ? (alt.point > c.consensusLine) : (alt.point < c.consensusLine);
        const altDecimal = americanToDecimal(altOdds);
        const stdDecimal = americanToDecimal(c.odds);
        if (altIsHarder && altDecimal < stdDecimal) {
          console.log(`[v10-alt-total] SKIP: ${isOver ? 'Over' : 'Under'} ${alt.point} @ ${altOdds} — harder line must pay better than standard ${c.odds}`);
          continue;
        }
        if (!altIsHarder && alt.point !== c.consensusLine && altDecimal > stdDecimal) {
          console.log(`[v10-alt-total] SKIP: ${isOver ? 'Over' : 'Under'} ${alt.point} @ ${altOdds} — easier line cannot pay better than standard ${c.odds}`);
          continue;
        }

        // ── GUARD: Alt total must be available at 2+ major books ──
        // Require at least one major book on each side, confirming it's a real placeable market.
        const majorOver = alt.majorOverBooks || 0;
        const majorUnder = alt.majorUnderBooks || 0;
        if (majorOver < 1 || majorUnder < 1) {
          console.log(`[v10-alt-total] SKIP non-placeable alt: ${isOver ? 'Over' : 'Under'} ${alt.point} — major books: over=${majorOver} under=${majorUnder}, need 1+ each side`);
          continue;
        }

        const altTotalEdge = Math.abs(c.modelProjection - alt.point);
        const altTotalStd = SPORT_TOTAL_STD_DEVS[c.sport] || std * 1.5; // v10.3: total σ for alt totals
        const discountedEdge = applyEdgeDiscount(altTotalEdge, altTotalStd);
        const altZ = discountedEdge / altTotalStd;
        let altRawProb = normalCDF(altZ);
        // MLB alt total: price off the run-dist (push-aware) to stay coherent with the main line.
        if (c.sport === "MLB" && c.projHomeScore > 0 && c.projAwayScore > 0) {
          altRawProb = runDistTotalCover(mlbRunDist(c.projHomeScore, c.projAwayScore), alt.point, isOver);
        } else if (c.sport === "NFL" || c.sport === "NCAAF") {
          const sigmaT = SPORT_TOTAL_STD_DEVS[c.sport] || 10;
          altRawProb = c.sport === "NFL"
            ? nflTotalCoverProb(c.modelProjection, alt.point, isOver, sigmaT)
            : cfbTotalCoverProb(c.modelProjection, alt.point, isOver, sigmaT);
        }
        // v10.4 prior fix: the alt total has BOTH sides quoted — use the true two-sided no-vig
        // prior instead of the flat haircut (which inflated alt-total EV ~+1.7pp).
        const altOppOdds = isOver ? alt.underOdds : alt.overOdds;
        const altTotPrior = noVigProb(altOdds, altOppOdds);
        const altCoverProb = getCalibratedCoverProb(altRawProb, c.sport, "Total", altOdds, null, altTotPrior);
        const altKelly = computeKelly(altCoverProb, altOdds, drawdownActive);

        if (altKelly.ev > c.ev) {
          console.log(`[v10-alt] ALT LINE: ${isOver ? 'Over' : 'Under'} ${alt.point} @ ${altOdds} (EV ${(altKelly.ev * 100).toFixed(1)}%) beats standard (EV ${(c.ev * 100).toFixed(1)}%)`);
          const sportMult = SPORT_KELLY_MULT[c.sport] || 1.0;
          let adjUnits = Math.round(altKelly.units * sportMult * 2) / 2;
          adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
          c.side = `${isOver ? 'Over' : 'Under'} ${alt.point}`;
          c.odds = altOdds;
          c.consensusLine = alt.point;
          c.edge = +discountedEdge.toFixed(1);
          c.zScore = +altZ.toFixed(3);
          c.coverProb = +altCoverProb.toFixed(4);
          c.impliedProb = +impliedProb(altOdds).toFixed(4);
          c.ev = +altKelly.ev.toFixed(4);
          c.kellyFraction = +altKelly.kellyFraction.toFixed(4);
          c.kellyUnits = adjUnits;
          c._rawKellyUnits = adjUnits;
          c.kellyCalcStr += ` [ALT-LINE: ${isOver ? 'O' : 'U'}${alt.point}@${altOdds}]`;
        }
      }
    }
  }

  // ── SITUATIONAL ADJUSTMENTS ──
  // Apply Kelly penalties/boosts based on elimination/contending status.
  // Betting ON an eliminated team = reduce units (they're not trying to win).
  // Betting AGAINST an eliminated team = no boost (market already prices this).
  // Betting ON a contending team in a must-win = slight boost.
  for (const c of candidates) {
    // Determine which team we're betting on
    const isBettingHome = c.side?.includes(c.homeTeam) || (c.market === "Moneyline" && c.side?.includes("home"));
    const isBettingAway = c.side?.includes(c.awayTeam) || (c.market === "Moneyline" && c.side?.includes("away"));
    const pickedFlag = isBettingHome ? c.homeFlag : isBettingAway ? c.awayFlag : "neutral";
    const opponentFlag = isBettingHome ? c.awayFlag : isBettingAway ? c.homeFlag : "neutral";

    // For totals: if one team is eliminated, they may play looser (over) or stop competing (under)
    // This is ambiguous, so only apply to ML and spread picks
    if (c.market !== "Total") {
      if (pickedFlag === "eliminated") {
        // Betting on an eliminated team — reduce Kelly by 25%
        // They have no motivation, may rest players, play developmental lineups
        // Reduced from 40% — the market already prices some of this in
        const oldUnits = c.kellyUnits;
        c.kellyUnits = Math.max(0.5, Math.round(c.kellyUnits * 0.75 * 2) / 2);
        c.kellyCalcStr += ` [SIT: picked team eliminated, ${oldUnits}u → ${c.kellyUnits}u]`;
        console.log(`[v10-sit] PENALTY ${c.side}: eliminated team, Kelly ${oldUnits}u → ${c.kellyUnits}u`);
      } else if (pickedFlag === "contending" && opponentFlag === "eliminated") {
        // Contending team vs eliminated team — slight boost (must-win vs don't-care)
        const oldUnits = c.kellyUnits;
        c.kellyUnits = Math.min(3.0, Math.round(c.kellyUnits * 1.15 * 2) / 2);
        c.kellyCalcStr += ` [SIT: contending vs eliminated, ${oldUnits}u → ${c.kellyUnits}u]`;
        console.log(`[v10-sit] BOOST ${c.side}: contending vs eliminated, Kelly ${oldUnits}u → ${c.kellyUnits}u`);
      }
    }

    // Recalculate EV after situational adjustment (units changed but EV is edge-based, stays same)
    // The situational flag doesn't change the edge, it changes how much we bet on it
  }

  // ── PENALTY STACK FLOOR: no candidate should be reduced below 50% of its raw Kelly ──
  // Multiple penalties (eliminated, consensus tightness, edge discount, CLV) can stack
  // multiplicatively, crushing units on plays that still have genuine edge. This floor
  // prevents "paralysis sizing" where a good edge gets bet at dust-level units.
  for (const c of candidates) {
    if (c._rawKellyUnits && c.kellyUnits < c._rawKellyUnits * 0.50) {
      const floored = Math.max(0.5, Math.round(c._rawKellyUnits * 0.50 * 2) / 2);
      console.log(`[v10-floor] PENALTY FLOOR ${c.side}: ${c.kellyUnits}u → ${floored}u (50% of raw ${c._rawKellyUnits}u)`);
      c.kellyCalcStr += ` [FLOOR: min 50% of raw ${c._rawKellyUnits}u]`;
      c.kellyUnits = floored;
    }
  }

  // ── FLUSH F5 POOL ── F5 candidates are already disciplined (×0.5 EV discount + 1u cap applied in
  // computeF5Candidates) so they bypass the alt-line / situational / floor passes above and join the
  // ranking directly. First collapse to the best F5 per game (a game often offers both an F5 ML and an
  // F5 total — only one can survive same-game de-corr anyway), then keep the top F5_MAX_SLOTS by
  // discounted EV across DIFFERENT games. Mirrors the old aggregateIntoAlpha cap+de-corr discipline.
  if (f5Pool.length > 0) {
    const bestPerGame = new Map();
    for (const c of f5Pool) {
      const k = (c.matchup || "").toLowerCase().trim();
      const prev = bestPerGame.get(k);
      if (!prev || (c.ev ?? 0) > (prev.ev ?? 0)) bestPerGame.set(k, c);
    }
    const f5Kept = [...bestPerGame.values()].sort((a, b) => (b.ev ?? 0) - (a.ev ?? 0)).slice(0, F5_MAX_SLOTS);
    for (const c of f5Kept) candidates.push(c);
    console.log(`[v10-f5] ${f5Pool.length} F5 candidate(s) over ${bestPerGame.size} game(s) cleared the discounted EV floor → kept top ${f5Kept.length} (cap ${F5_MAX_SLOTS}, 1/game): ${f5Kept.map(c => `${c.side} ${c.odds > 0 ? "+" : ""}${c.odds} (EV ${(c.ev * 100).toFixed(1)}%, ${c.kellyUnits}u)`).join(" | ")}`);
  }

  // ── Bettability guard (Ben-confirmed 2026-06-27) — never publish an off-market / unbettable price ──
  // For moneylines (full-game + F5), the displayed odds may not be more than ODDS_RANGE_MAX_DEV implied
  // (~20¢) more generous than the top-US CONSENSUS (consensusLine = median/no-vig implied % for an ML).
  // Catches a best-price/stale outlier like +155 when the field is ~-120 (the exact case that shipped
  // 6/27). Layered with: F5 thin-market availability (markets offered by <3 TOP_US_BOOKS are dropped at
  // source in computeF5Candidates) and the F5 median-consensus fix (extractF5FromEvent). Full-game
  // spreads/totals sit at the consensus line at standard juice, so they carry no off-market-odds risk.
  const ODDS_RANGE_MAX_DEV = 0.07; // implied-prob (~20 cents)
  const bettable = candidates.filter(c => {
    if ((c.market || "").toLowerCase().includes("moneyline") && c.consensusLine != null && c.odds != null) {
      const dev = (c.consensusLine / 100) - impliedProb(c.odds); // >0 ⇒ our price is more generous than consensus
      if (dev > ODDS_RANGE_MAX_DEV) {
        console.log(`[v10-bettability] DROP ${c.side} ${c.odds > 0 ? "+" : ""}${c.odds}: ${(impliedProb(c.odds) * 100).toFixed(1)}% implied vs ${c.consensusLine}% consensus = ${(dev * 100).toFixed(1)}% too generous (cap ${(ODDS_RANGE_MAX_DEV * 100).toFixed(0)}%) — not bettable at top US books`);
        return false;
      }
    }
    return true;
  });
  if (bettable.length < candidates.length) console.log(`[v10-bettability] dropped ${candidates.length - bettable.length} off-market candidate(s) of ${candidates.length}`);

  // v10.4: rank by calibrated EV (z-score is not comparable across markets — ML z runs 2-5×
  // totals z, which systematically floated ML/F5 to the top). z kept as tiebreak/diagnostic.
  bettable.sort((a, b) => ((b.ev ?? 0) - (a.ev ?? 0)) || ((b.zScore ?? 0) - (a.zScore ?? 0)));

  // Assign ranks
  bettable.forEach((c, i) => { c.rank = i + 1; });

  return bettable;
}

// ── Format candidate table for Claude prompt ──
function formatCandidateTable(candidates, dateISO, dateFormatted) {
  const top = candidates.slice(0, 15);
  let prompt = `TODAY: ${dateFormatted} (${dateISO})\n\n`;
  prompt += `${candidates.length} total edge candidates found across all sports. Here are the top ${top.length} ranked by calibrated EV.\n`;
  prompt += `Sports in the table: ${[...new Set(candidates.map(c => c.sport))].join(", ") || "none"}.\n`;
  prompt += `Verify injuries/news/QB/weather via web search. If these are JS-locked picks, ACCEPT or REJECT only — do not invent replacements. If this is a full candidate table, prefer the locked-card instructions in the system prompt.\n\n`;

  for (const c of top) {
    prompt += `━━━ #${c.rank} | ${c.sport} ${c.market} | z=${c.zScore.toFixed(2)} ━━━\n`;
    prompt += `  ${c.matchup}\n`;
    prompt += `  PICK: ${c.side} | Odds: ${c.odds > 0 ? '+' : ''}${c.odds} | Edge: ${c.edge}${c.market === 'Total' ? (c.sport === 'NHL' ? ' goals' : c.sport === 'MLB' ? ' runs' : ' pts') : (c.sport === 'NHL' ? ' goals' : ' pts')}\n`;
    if ((c.market || '').startsWith('F5')) {
      prompt += `  ⚾ F5 = FIRST FIVE INNINGS — resolves on the score after 5 complete innings, decided by the STARTING PITCHERS (bullpens excluded). Ground the narrative in the starters, not the full game. Unvalidated market (capped 1u).\n`;
    }
    // Explicit narrative direction so Claude knows which side to argue for
    const isTotal = /total/.test((c.market || '').toLowerCase());
    if (isTotal) {
      const overUnder = (c.side || '').match(/(over|under)/i);
      prompt += `  👉 NARRATIVE DIRECTION: Write narrative supporting ${overUnder ? overUnder[1] : c.side} hitting\n`;
    } else {
      const pickedTeam = (c.side || '').replace(/[+-][\d.]+/g, '').trim();
      const handicap = (c.side || '').match(/([+-][\d.]+)/);
      prompt += `  👉 NARRATIVE DIRECTION: Write narrative supporting ${pickedTeam} covering ${handicap ? handicap[1] : 'the spread'}\n`;
    }
    prompt += `  Cover%: ${(c.coverProb * 100).toFixed(1)}% | Kelly: ${c.kellyUnits}u | EV: ${(c.ev * 100).toFixed(1)}%\n`;
    prompt += `  Model: ${c.modelProjection}, Line: ${c.consensusLine}, Edge: ${c.edge}\n`;
    prompt += `  Elo: ${c.homeTeam} ${c.homeElo} / ${c.awayTeam} ${c.awayElo} | WinProb: ${c.homeTeam} ${c.homeWinProb}%\n`;
    prompt += `  Score Proj: ${c.homeTeam} ${c.projHomeScore} - ${c.awayTeam} ${c.projAwayScore} [${c.projMethod}]\n`;
    prompt += `  Rest: ${c.homeTeam} ${c.homeRest !== undefined ? c.homeRest + 'd' : '?'} / ${c.awayTeam} ${c.awayRest !== undefined ? c.awayRest + 'd' : '?'}`;
    if (c.homeRest !== undefined && c.homeRest <= 1) prompt += ` (${c.homeTeam} B2B)`;
    if (c.awayRest !== undefined && c.awayRest <= 1) prompt += ` (${c.awayTeam} B2B)`;
    prompt += `\n`;
    prompt += `  Streaks: ${c.homeTeam} ${formatStreak(c.homeStreak)} / ${c.awayTeam} ${formatStreak(c.awayStreak)}\n`;
    if (c.homeLast5) prompt += `  Last 5: ${c.homeTeam} ${c.homeLast5} (${c.homeAvgScored5 || '?'}/${c.homeAvgAllowed5 || '?'}) | ${c.awayTeam} ${c.awayLast5} (${c.awayAvgScored5 || '?'}/${c.awayAvgAllowed5 || '?'})\n`;
    if (c.homeCoverRate !== undefined) prompt += `  Cover Rate: ${c.homeTeam} ${c.homeCoverRate}% / ${c.awayTeam} ${c.awayCoverRate || '?'}%\n`;
    {
      const hRec = c.homeStats?.recordTotal || c.homeRecord;
      const aRec = c.awayStats?.recordTotal || c.awayRecord;
      if (hRec || aRec) {
        prompt += `  Records (ESPN, authoritative): ${c.homeTeam} ${hRec || '?'}`;
        if (c.homeStats?.recordHome) prompt += ` [home ${c.homeStats.recordHome}]`;
        prompt += ` / ${c.awayTeam} ${aRec || '?'}`;
        if (c.awayStats?.recordRoad) prompt += ` [road ${c.awayStats.recordRoad}]`;
        prompt += `\n`;
      }
    }

    // Key injuries
    const homeInj = (c.homeInjuries || []).filter(i => i.status !== 'Active').slice(0, 3);
    const awayInj = (c.awayInjuries || []).filter(i => i.status !== 'Active').slice(0, 3);
    if (homeInj.length > 0) prompt += `  ${c.homeTeam} injuries: ${homeInj.map(i => `${i.name} (${i.status})`).join(', ')}\n`;
    if (awayInj.length > 0) prompt += `  ${c.awayTeam} injuries: ${awayInj.map(i => `${i.name} (${i.status})`).join(', ')}\n`;

    // Sport-specific stats
    if (c.homeStats?.sport === 'hockey') {
      if (c.homeStats.savePct) prompt += `  Save%: ${c.homeTeam} ${(c.homeStats.savePct * 100).toFixed(1)}% / ${c.awayTeam} ${c.awayStats?.savePct ? (c.awayStats.savePct * 100).toFixed(1) + '%' : '?'}\n`;
      if (c.homeStats.shootingPct) prompt += `  Shooting%: ${c.homeTeam} ${(c.homeStats.shootingPct * 100).toFixed(1)}% / ${c.awayTeam} ${c.awayStats?.shootingPct ? (c.awayStats.shootingPct * 100).toFixed(1) + '%' : '?'}\n`;
    } else if (c.homeStats?.sport === 'basketball') {
      if (c.homeStats.offensiveRating) prompt += `  ORtg: ${c.homeTeam} ${c.homeStats.offensiveRating} / ${c.awayTeam} ${c.awayStats?.offensiveRating || '?'} | DRtg: ${c.homeTeam} ${c.homeStats.defensiveRating} / ${c.awayTeam} ${c.awayStats?.defensiveRating || '?'}\n`;
      if (c.homeStats.pace) prompt += `  Pace: ${c.homeTeam} ${c.homeStats.pace} / ${c.awayTeam} ${c.awayStats?.pace || '?'}\n`;
    } else if (c.homeStats?.sport === 'football' || c.sport === 'NFL' || c.sport === 'NCAAF') {
      if (c.homeStats?.pointsPerGame != null) prompt += `  PPG: ${c.homeTeam} ${c.homeStats.pointsPerGame} (PA ${c.homeStats.pointsAllowed ?? '?'}) / ${c.awayTeam} ${c.awayStats?.pointsPerGame ?? '?'} (PA ${c.awayStats?.pointsAllowed ?? '?'})\n`;
      if (c.qbNote) prompt += `  ⚠️ QB STATUS: ${c.qbNote}\n`;
    }
    // X/Grok intelligence alert
    if (c.xAlert) {
      prompt += `  ⚡ X ALERT: ${c.xAlert.alert} (impact: ${c.xAlert.impact}, team: ${c.xAlert.affectedTeam || '?'})\n`;
      if (c.xAlertWarning) prompt += `  ⚠️ WARNING: This alert affects the team in our pick — verify before selecting.\n`;
    }

    // Prediction market signal
    if (c.predictionMarket) {
      const pm = c.predictionMarket;
      const status = pm.agrees ? 'CONFIRMS' : pm.disagrees ? 'DISAGREES' : 'NEUTRAL';
      prompt += `  PM: ${pm.marketCount}x ${pm.alignmentType} markets ${status} (market=${(pm.marketProb*100).toFixed(0)}% vs model=${(pm.modelProb*100).toFixed(0)}%, quality=${pm.avgQuality})\n`;
    }

    prompt += `\n`;
  }

  return prompt;
}

// ── Enforce JS-computed math in narrative: prepend projection sentence, strip any Claude math ──
function fixNarrativeEdge(narrative, candidate) {
  if (!narrative || !candidate) return narrative;
  const c = candidate;
  const edgeVal = Math.abs(c.edge);
  const unit = c.sport === 'NHL' ? 'goal' : c.sport === 'MLB' ? 'run' : 'point';
  const isTotal = (c.market || '').toLowerCase().includes('total');   // matches "Total" + "F5 Total"

  // Build the JS-computed opening sentence.
  // v10.3: the headline % must be the CALIBRATED edge (coverProb − implied) so the prose
  // matches the Edge badge. The raw model view stays as context — quoting the raw gap as
  // "the edge" overstated it ~3x vs what calibration credits.
  const isML = (c.market || '').toLowerCase().includes('moneyline');   // matches "moneyline" + "F5 Moneyline" → win-% sentence, not run-margin
  const truePct = (c.coverProb != null && c.odds != null)
    ? ((c.coverProb - impliedProb(c.odds)) * 100).toFixed(1)
    : null;
  const calClause = truePct != null ? ` — a ${truePct}% calibrated edge at the price` : '';
  let jsSentence;
  if (isTotal) {
    jsSentence = `WeBetAI projects ${c.modelProjection} total ${c.sport === 'NHL' ? 'goals' : c.sport === 'MLB' ? 'runs' : 'points'} vs the ${c.consensusLine} line, a ${edgeVal}-${unit} model edge${calClause}.`;
  } else if (isML) {
    // Moneyline: modelProjection is raw win probability %, consensusLine is no-vig implied %
    jsSentence = truePct != null
      ? `WeBetAI's model puts this team at ${c.modelProjection}% to win vs the market's ${c.consensusLine}% — calibrated to a ${truePct}% true edge at the price.`
      : `WeBetAI's model puts this team at ${c.modelProjection}% to win vs the market's ${c.consensusLine}%.`;
  } else {
    // Spread: modelProjection is projected margin
    const projMargin = Math.abs(c.modelProjection);
    jsSentence = `WeBetAI projects a ${projMargin}-${unit} margin vs the ${c.consensusLine} line, a ${edgeVal}-${unit} model edge${calClause}.`;
  }

  // Strip any Claude sentence that restates projections/edges (starts with "WeBetAI projects" or mentions "[X]-point/goal edge")
  let cleaned = narrative
    .replace(/WeBetAI projects[^.]*\./i, '')
    .replace(/[^.]*\d+\.?\d*-(point|goal) edge[^.]*\./g, '')
    .trim();

  // Pick-direction sanity check: for spreads, warn if narrative mentions opponent more than picked team
  if (!isTotal && c.homeTeam && c.awayTeam) {
    const pickedTeam = (c.side || '').replace(/[+-][\d.]+/g, '').trim().toLowerCase();
    const opponent = (c.homeTeam.toLowerCase() === pickedTeam || c.homeTeam.toLowerCase().includes(pickedTeam.split(' ').pop()))
      ? c.awayTeam : c.homeTeam;
    const lowerNarrative = cleaned.toLowerCase();
    const pickedMentions = (lowerNarrative.match(new RegExp(pickedTeam.split(' ').pop(), 'g')) || []).length;
    const opponentMentions = (lowerNarrative.match(new RegExp(opponent.split(' ').pop().toLowerCase(), 'g')) || []).length;
    if (opponentMentions > pickedMentions + 1) {
      console.log(`[v10-beta] ⚠️ NARRATIVE DIRECTION WARNING: "${c.side}" narrative mentions opponent "${opponent}" ${opponentMentions}x vs picked team ${pickedMentions}x — may be arguing against the pick`);
    }
  }

  return jsSentence + ' ' + cleaned;
}

// ── v10.4 per-market unit caps (MLB six-week discipline, 2026-08-03) ──
// Current-era measured results (Jun 26–Aug 2, independent ESPN grading): Totals +31.1% ROI
// with POSITIVE CLV (+0.52c, beats close 55%); full-game ML +3.4% ROI with NEGATIVE CLV
// (-0.42c, beats close 33%); F5 ML -6.6% ROI. Sizing follows the measured edge: totals may
// carry conviction units; ML and F5 are capped at 0.5u until they show positive trailing
// 30-day CLV in the weekly review. Raise caps deliberately — never from a live feedback loop.
const MARKET_UNIT_CAPS = {
  "Moneyline": 0.5, "F5 Moneyline": 0.5, "F5 Total": 0.5, "F5 Run Line": 0.5,
  "Total": 1.5, "Spread": 1.0, "Run Line": 1.0, "Puck Line": 1.0,
};

// ── Operator-tunable config (v10.4.5) ──
// These two levers are the ones the weekly Discord observer proposes changing (parlay stake,
// full-game ML cap). They live in the edge-picks-omega/alpha-config blob so an approved change is a
// safe, reversible, no-deploy config write — never arbitrary code. loadAlphaConfig() overwrites
// the defaults at runtime; if the blob is absent, the shipped defaults stand.
let ALPHA_CONFIG = { parlayStakeUnits: 0.5, parlayStakeUnitsLean: 0.25, mlUnitCap: 0.5 };
async function loadAlphaConfig() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return;
  try {
    const r = await fetch(`https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega/alpha-config`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return;
    const c = await r.json();
    // Bounded sanitization — a config write can never push sizing outside sane rails.
    if (typeof c.parlayStakeUnits === 'number' && c.parlayStakeUnits >= 0.25 && c.parlayStakeUnits <= 2) ALPHA_CONFIG.parlayStakeUnits = c.parlayStakeUnits;
    if (typeof c.parlayStakeUnitsLean === 'number' && c.parlayStakeUnitsLean >= 0.25 && c.parlayStakeUnitsLean <= 1) ALPHA_CONFIG.parlayStakeUnitsLean = c.parlayStakeUnitsLean;
    if (typeof c.mlUnitCap === 'number' && c.mlUnitCap >= 0.5 && c.mlUnitCap <= 2) ALPHA_CONFIG.mlUnitCap = c.mlUnitCap;
    console.log(`[v10-config] alpha-config: parlay ${ALPHA_CONFIG.parlayStakeUnits}u (lean ${ALPHA_CONFIG.parlayStakeUnitsLean}u), ML cap ${ALPHA_CONFIG.mlUnitCap}u${c.updatedBy ? ` (last set by ${c.updatedBy})` : ''}`);
  } catch (e) { console.log(`[v10-config] alpha-config load failed (using defaults): ${e.message}`); }
}

function applyMarketUnitCaps(picks) {
  for (const p of (picks || [])) {
    // Full-game ML cap is operator-tunable (the observer proposes raising it once ML CLV turns
    // positive); everything else uses the static discipline caps.
    const cap = /^Moneyline$/i.test(p.betType || '') ? ALPHA_CONFIG.mlUnitCap : MARKET_UNIT_CAPS[p.betType];
    if (!cap) continue;
    const u = parseFloat(p.units);
    if (isFinite(u) && u > cap) {
      console.log(`[v10-caps] ${p.pick} (${p.betType}): ${u}u → ${cap}u (per-market cap)`);
      p.units = `${cap}u`;
      p.rating = unitsToRating(cap);
      p.confidence = ratingToConfidence(p.rating);
    }
  }
  return picks;
}

// ── Build final picks from Claude's SELECTIONS (matches production pattern) ──
function buildFinalPicks(candidateTable, claudeSelections, allCandidates, drawdownActive) {
  const picks = [];
  for (const sel of claudeSelections) {
    const c = candidateTable.find(x => x.rank === sel.candidateRank);
    if (!c) {
      console.log(`[v10-beta] WARNING: Claude selected rank ${sel.candidateRank} which is not in candidate table — skipping`);
      continue;
    }
    if (!allowOnPublishedCard(c)) {
      console.log(`[v11.4] SKIP rank ${c.rank} ${c.side}: ${publishedCardRejectionReason(c)}`);
      continue;
    }

    // ── EV INVARIANT (single serialization choke-point) ──
    // EV is DEFINED as the Kelly edge of the CURRENT coverProb at the CURRENT price. Any upstream
    // adjustment that mutates coverProb (PM-blend, weather; the old self-opt shrink, removed v10.4)
    // must re-derive EV; if one ever forgets, the EV badge silently desyncs from the win-prob badge.
    // Every pick passes through here, so re-deriving EV at this point makes that class of bug
    // impossible to ship. EV is drawdown-independent, so pass false. F5 keeps its EV discount.
    {
      const evK = computeKelly(c.coverProb, c.odds, false);
      const trueEV = c.source === "F5" ? evK.ev * F5_EV_DISCOUNT : evK.ev;
      if (Math.abs(trueEV - c.ev) > 0.0005) {
        console.log(`[v10-ev-invariant] rank ${c.rank} ${c.side}: EV ${(c.ev * 100).toFixed(1)}% → ${(trueEV * 100).toFixed(1)}% (coverProb ${(c.coverProb * 100).toFixed(1)}%)`);
      }
      c.ev = +trueEV.toFixed(4);
    }

    // Enforce: Claude can reduce units by up to 50% but never increase
    let finalUnits = kellyToUnits(c.kellyUnits, drawdownActive, c.coverProb);
    if (sel.adjustedUnits) {
      const claudeUnits = parseFloat(String(sel.adjustedUnits).replace(/[^0-9.]/g, ''));
      if (!isNaN(claudeUnits) && claudeUnits < finalUnits) {
        finalUnits = Math.max(0.5, Math.round(claudeUnits * 2) / 2); // round to 0.5u
        console.log(`[v10-beta] Claude reduced units for rank ${c.rank}: ${c.kellyUnits}u → ${finalUnits}u (reason: ${sel.unitAdjustmentReason || 'none given'})`);
      }
    }

    const kellyRating = unitsToRating(finalUnits);
    const kellyConfidence = ratingToConfidence(kellyRating);

    // Fix model edge display — use calibrated coverProb (not raw modelProjection).
    // F5 Moneyline displays like a moneyline (percent win prob), not a runs-based line.
    const isML = c.market === "Moneyline" || c.market === "F5 Moneyline";
    const calibratedPct = (c.coverProb * 100).toFixed(1);
    const implPct = (impliedProb(c.odds) * 100).toFixed(1);
    const edgePctVal = ((c.coverProb - impliedProb(c.odds)) * 100).toFixed(1);
    const modelEdgeStr = isML
      ? `Model Win Prob: ${calibratedPct}%, Implied: ${implPct}%, Edge: ${edgePctVal}%`
      : `Model: ${c.modelProjection}, Line: ${c.consensusLine}, Edge: ${c.edge} ${c.sport === 'NHL' ? 'goals' : c.sport === 'MLB' ? 'runs' : 'pts'}`;

    picks.push({
      sport: c.sport,
      matchup: formatMatchup(c.awayTeam, c.homeTeam),
      pick: c.side,
      betType: c.market,
      odds: `${c.odds > 0 ? '+' : ''}${c.odds}`,
      rating: kellyRating,
      confidence: kellyConfidence,
      units: `${finalUnits}u`,
      ev: `${(c.ev * 100).toFixed(1)}%`,
      evRaw: c.ev,
      edgePct: `${edgePctVal}%`,
      edgePoints: c.edge,
      coverProb: `${(c.coverProb * 100).toFixed(0)}%`,
      zScore: c.zScore,
      kellyCalc: c.kellyCalcStr,
      winProbability: `${(c.coverProb * 100).toFixed(0)}%`,
      coreReasoning: fixNarrativeEdge(sel.coreReasoning || "", c),
      whatLoses: sel.whatLoses || "",
      dataVerified: sel.dataVerified || "",
      clvExpectation: sel.clvExpectation || "",
      modelEdge: modelEdgeStr,
      commenceTime: c.commenceTime || "",
      homeSP: c.homeSP || "",
      awaySP: c.awaySP || "",
      homeTeam: c.homeTeam,
      awayTeam: c.awayTeam,
      source: c.source || "full-game", // 'F5' flows from computeF5Candidates → distinguishes F5 legs on the card
    });
    console.log(`[v10-beta] SELECTED rank ${c.rank}: ${c.side} (EV: ${(c.ev * 100).toFixed(1)}%, units: ${finalUnits}u, rating: ${kellyRating}${c.source === "F5" ? " [F5]" : ""})`);
  }

  // ── DAILY CAP: 4.0u maximum ──
  let totalUnits = picks.reduce((s, p) => s + parseFloat(p.units), 0);
  if (totalUnits > 4.0) {
    console.log(`[v10-beta] Daily cap: ${totalUnits}u > 4.0u, reducing smallest-edge picks`);
    const indices = picks.map((_, i) => i);
    indices.sort((a, b) => parseFloat(picks[a].units) - parseFloat(picks[b].units));
    while (totalUnits > 4.0) {
      let reduced = false;
      for (const idx of indices) {
        const u = parseFloat(picks[idx].units);
        if (u > 0.5) {
          picks[idx].units = `${u - 0.5}u`;
          totalUnits -= 0.5;
          reduced = true;
          break;
        }
      }
      if (!reduced) break;
    }
    // Re-assign ratings after cap adjustment
    for (const p of picks) {
      const u = parseFloat(p.units);
      p.rating = unitsToRating(u);
      p.confidence = ratingToConfidence(p.rating);
    }
  }

  // ── SAME-GAME DEDUP: max 1 pick per matchup ──
  // Standard sportsbooks don't allow multiple legs from the same game in a straight-pick
  // card (and it creates correlated risk). Keep only the highest-EV pick per matchup;
  // replace any dropped picks with the next best available candidate from a different game.
  const seenMatchups = new Map(); // matchup → kept pick
  for (const p of picks) {
    const key = p.matchup;
    if (!seenMatchups.has(key)) {
      seenMatchups.set(key, p);
    } else {
      const existing = seenMatchups.get(key);
      const keepNew = (parseFloat(p.evRaw || p.ev) || 0) > (parseFloat(existing.evRaw || existing.ev) || 0);
      console.log(`[v10-dedup] SAME GAME "${key}": dropping ${keepNew ? existing.pick : p.pick} in favour of ${keepNew ? p.pick : existing.pick} (higher EV)`);
      if (keepNew) seenMatchups.set(key, p);
    }
  }

  const deduped = [...seenMatchups.values()];
  const droppedCount = picks.length - deduped.length;
  picks.length = 0;
  deduped.forEach(p => picks.push(p));

  if (droppedCount > 0 && allCandidates && allCandidates.length > 0) {
    const usedMatchups = new Set(picks.map(p => p.matchup));
    const usedSides   = new Set(picks.map(p => p.pick));

    const replacementCandidates = allCandidates
      .filter(c => {
        const cMatchup = formatMatchup(c.awayTeam, c.homeTeam);
        if (usedMatchups.has(cMatchup)) return false;
        if (usedSides.has(c.side)) return false;
        if ((c.ev || 0) <= 0.03) return false;
        if ((c.coverProb || 0) < 0.45) return false;
        if (!c.odds || c.odds < -300 || c.odds > 300) return false;
        return true;
      })
      .sort((a, b) => (b.ev || 0) - (a.ev || 0));

    for (let i = 0; i < droppedCount && i < replacementCandidates.length; i++) {
      const c = replacementCandidates[i];
      const finalUnits = kellyToUnits(c.kellyUnits, drawdownActive, c.coverProb);
      const kellyRating = unitsToRating(finalUnits);
      const isML = c.market === 'Moneyline';
      const calibratedPct = (c.coverProb * 100).toFixed(1);
      const implPct = (impliedProb(c.odds) * 100).toFixed(1);
      const edgePctVal = ((c.coverProb - impliedProb(c.odds)) * 100).toFixed(1);
      const modelEdgeStr = isML
        ? `Model Win Prob: ${calibratedPct}%, Implied: ${implPct}%, Edge: ${edgePctVal}%`
        : `Model: ${c.modelProjection}, Line: ${c.consensusLine}, Edge: ${c.edge} ${c.sport === 'NHL' ? 'goals' : c.sport === 'MLB' ? 'runs' : 'pts'}`;
      const cMatchup = formatMatchup(c.awayTeam, c.homeTeam);
      console.log(`[v10-dedup] REPLACEMENT pick: ${c.side} (${cMatchup}) EV:${(c.ev*100).toFixed(1)}% units:${finalUnits}u`);
      picks.push({
        sport: c.sport,
        matchup: cMatchup,
        pick: c.side,
        betType: c.market,
        odds: `${c.odds > 0 ? '+' : ''}${c.odds}`,
        rating: kellyRating,
        confidence: ratingToConfidence(kellyRating),
        units: `${finalUnits}u`,
        ev: `${(c.ev * 100).toFixed(1)}%`,
        evRaw: c.ev,
        edgePct: `${edgePctVal}%`,
        edgePoints: c.edge,
        coverProb: `${(c.coverProb * 100).toFixed(0)}%`,
        zScore: c.zScore,
        kellyCalc: c.kellyCalcStr,
        winProbability: `${(c.coverProb * 100).toFixed(0)}%`,
        coreReasoning: `Model edge: ${edgePctVal}% positive EV. Cover probability ${calibratedPct}% vs implied ${implPct}%. ${modelEdgeStr}. Auto-substituted — diversification rule (max 1 pick per game).`,
        whatLoses: `Line move against us or model projection off by more than margin.`,
        dataVerified: 'system-substituted',
        clvExpectation: '',
        modelEdge: modelEdgeStr,
        commenceTime: c.commenceTime || '',
      });
      usedMatchups.add(cMatchup);
      usedSides.add(c.side);
    }

    if (droppedCount > replacementCandidates.length) {
      console.log(`[v10-dedup] Only ${replacementCandidates.length}/${droppedCount} replacements found — fewer picks today`);
    }
  }

  // ── DAILY CAP RE-ENFORCEMENT (post-dedup) ──
  // Same-game dedup may have added a replacement pick after the first cap pass.
  // Re-run the cap to ensure total units never exceed 4.0u regardless.
  let totalUnitsPost = picks.reduce((s, p) => s + parseFloat(p.units), 0);
  if (totalUnitsPost > 4.0) {
    console.log(`[v10-cap2] Post-dedup total ${totalUnitsPost}u > 4.0u, re-enforcing cap`);
    const indices2 = picks.map((_, i) => i);
    indices2.sort((a, b) => parseFloat(picks[a].units) - parseFloat(picks[b].units));
    while (totalUnitsPost > 4.0) {
      let reduced = false;
      for (const idx of indices2) {
        const u = parseFloat(picks[idx].units);
        if (u > 0.5) {
          picks[idx].units = `${u - 0.5}u`;
          totalUnitsPost -= 0.5;
          reduced = true;
          break;
        }
      }
      if (!reduced) break;
    }
    for (const p of picks) {
      const u = parseFloat(p.units);
      p.rating = unitsToRating(u);
      p.confidence = ratingToConfidence(p.rating);
    }
  }

  // ── PICK VALIDATION LAYER ──
  // Every pick must pass sanity checks. Elite models don't ship picks with broken math.
  const validated = [];
  for (const p of picks) {
    const u = parseFloat(p.units);
    const cp = parseFloat(p.coverProb) / 100;
    const ev = parseFloat(p.ev) / 100;
    const odds = parseInt(p.odds);
    const warnings = [];

    // 1. EV must be positive — never ship a negative EV pick
    if (ev <= 0) {
      warnings.push(`REJECTED: negative EV (${(ev * 100).toFixed(1)}%)`);
      console.log(`[v10-validate] REJECT ${p.pick}: ${warnings[0]}`);
      continue;
    }

    // 2. Cover prob sanity: ML dogs must have coverProb > breakeven implied prob
    const breakeven = odds < 0 ? Math.abs(odds) / (Math.abs(odds) + 100) : 100 / (odds + 100);
    if (cp <= breakeven) {
      warnings.push(`REJECTED: coverProb ${(cp*100).toFixed(1)}% <= breakeven ${(breakeven*100).toFixed(1)}%`);
      console.log(`[v10-validate] REJECT ${p.pick}: ${warnings[0]}`);
      continue;
    }

    // 2b. Full-game MLB underdog ML/RL (and F5-off-card) published-card gates
    {
      const gateReason = publishedCardRejectionReason({
        sport: p.sport, market: p.betType, betType: p.betType, odds: p.odds,
        coverProb: p.coverProb, side: p.pick, pick: p.pick, source: p.source,
      });
      if (gateReason) {
        console.log(`[v10-validate] REJECT ${p.pick}: ${gateReason}`);
        continue;
      }
    }

    // 3. Unit sizing must match cover prob reality
    //    Sub-50% coverProb = max 1.0u, sub-42% = max 0.5u
    if (cp < 0.50 && u > 1.0) {
      console.log(`[v10-validate] DOWNSIZE ${p.pick}: ${u}u → 1.0u (coverProb ${(cp*100).toFixed(0)}% < 50%)`);
      p.units = "1.0u";
      p.rating = unitsToRating(1.0);
      p.confidence = ratingToConfidence(p.rating);
    }
    if (cp < 0.42 && parseFloat(p.units) > 0.5) {
      console.log(`[v10-validate] DOWNSIZE ${p.pick}: → 0.5u (coverProb ${(cp*100).toFixed(0)}% < 42%)`);
      p.units = "0.5u";
      p.rating = unitsToRating(0.5);
      p.confidence = ratingToConfidence(p.rating);
    }

    // 4. EV-to-unit proportionality: don't oversize low-EV picks.
    //    v10.3 thresholds rescaled for calibrated EVs (typical range is now 3-15%):
    //    under 5% calibrated EV → max 1.0u; under 8% → max 1.5u.
    if (ev < 0.05 && parseFloat(p.units) > 1.0) {
      console.log(`[v10-validate] DOWNSIZE ${p.pick}: → 1.0u (EV ${(ev*100).toFixed(1)}% < 5%)`);
      p.units = "1.0u";
      p.rating = unitsToRating(1.0);
      p.confidence = ratingToConfidence(p.rating);
    } else if (ev < 0.08 && parseFloat(p.units) > 1.5) {
      console.log(`[v10-validate] DOWNSIZE ${p.pick}: → 1.5u (EV ${(ev*100).toFixed(1)}% < 8%)`);
      p.units = "1.5u";
      p.rating = unitsToRating(1.5);
      p.confidence = ratingToConfidence(p.rating);
    }

    // 5. Edge-to-odds coherence: the displayed edge % must be positive
    const edgePct = parseFloat(p.edgePct);
    if (edgePct <= 0) {
      warnings.push(`REJECTED: edge ${edgePct}% is not positive`);
      console.log(`[v10-validate] REJECT ${p.pick}: ${warnings[0]}`);
      continue;
    }

    validated.push(p);
    console.log(`[v10-validate] PASS ${p.pick}: ${p.units} @ ${p.odds}, coverProb=${(cp*100).toFixed(0)}%, EV=${(ev*100).toFixed(1)}%`);
  }

  // v10.4 per-market unit caps, then sort by calibrated EV (was z-score — not cross-market comparable)
  applyMarketUnitCaps(validated);
  validated.sort((a, b) => ((b.evRaw ?? 0) - (a.evRaw ?? 0)) || ((b.zScore || 0) - (a.zScore || 0)));

  return validated;
}

// ── Compute bankroll context + drawdown detection ──
async function computeBankrollContext() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) return { drawdownActive: false, context: "BANKROLL: $15,000 starting, unit value $150." };

  const startingBankroll = 15000;
  let totalProfit = 0;
  let recentResults = [];

  try {
    const storeUrl = `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega`;
    const authHeaders = { Authorization: `Bearer ${token}` };
    const datesResp = await fetch(`${storeUrl}/picks-dates`, { headers: authHeaders });
    if (datesResp.ok) {
      const datesArr = await datesResp.json();
      for (const d of datesArr.slice(-10)) {
        try {
          const pResp = await fetch(`${storeUrl}/picks-${d}`, { headers: authHeaders });
          if (pResp.ok) {
            const pData = await pResp.json();
            for (const p of (pData.picks || [])) {
              if (p.result === 'win' || p.result === 'loss') {
                recentResults.push(p.result);
                totalProfit += (p.profit || 0);
              }
            }
          }
        } catch(e) {}
      }
    }
  } catch(e) {
    console.error(`[v10] Bankroll calc error: ${e.message}`);
  }

  const last5 = recentResults.slice(-5);
  let consecutiveLosses = 0;
  for (let i = last5.length - 1; i >= 0; i--) {
    if (last5[i] === 'loss') consecutiveLosses++;
    else break;
  }
  const drawdownActive = consecutiveLosses >= 3;

  const currentBankroll = startingBankroll + totalProfit;
  console.log(`[v10] Bankroll: $${currentBankroll}, Drawdown: ${drawdownActive}, Losses: ${consecutiveLosses}`);

  return { drawdownActive, currentBankroll, totalProfit, consecutiveLosses };
}

// ── INDEPENDENT PARLAY OPTIMIZER ──
// Scans ALL qualifying candidates (not just the 3 straight picks) to find the
// 3-leg combination with the highest parlay EV. Optimizes for:
// 1. Combined probability × combined payout (true parlay EV)
// 2. Game diversification (penalizes same-game legs for correlation)
// 3. Minimum individual cover probability per leg (no sub-45% legs)
//
// The parlay can include legs that AREN'T on the straight card — a candidate
// ranked #5 with 60% cover at -130 might be a better parlay leg than the #1
// straight pick with 55% cover at +190 (higher hit rate = better combo prob).

// Parlay stake rule (Ben, 2026-07-06, now actually enforced): 0.5u standard, 0.25u whenever
// a lean-tier pick is on the card. Applied in BOTH parlay builders; verify-picks must not
// override it (it used to hardcode 0.5u daily at 10:30).
function parlayUnitsFor(picks) {
  const hasLean = (picks || []).some(p => p.thinSlate || p.dataVerified === 'lean-tier' || (p.rating || '').toLowerCase() === 'lean');
  // Stake is operator-tunable (the observer proposes raising it once parlay-leg CLV crosses +).
  return hasLean ? `${ALPHA_CONFIG.parlayStakeUnitsLean}u` : `${ALPHA_CONFIG.parlayStakeUnits}u`;
}

// ── Parlay leg quality (v10.4.3) ──
// Grounded in the self-optimize parlay-leg CLV finding (2026-08-04): Total legs beat the close
// 54% (+0.51c) while full-game Moneyline legs manage only 33% (-0.42c) — the ML legs are what
// turned the parlay's real edge into variance. So parlays are now built TOTALS-FIRST, drop the
// -CLV full-game ML legs whenever >=2 non-ML legs are available (a clean 2-leg parlay beats a
// 3-leg forced to carry an ML), exclude F5 entirely, and stay de-correlated (one leg per game,
// at most two same-direction totals).
function parlayMarketRank(market) {
  const m = (market || '').toLowerCase();
  if (m.includes('f5')) return -1;                                     // exclude F5 (unvalidated)
  if (m.includes('total')) return 3;                                   // totals — proven +CLV
  if (m.includes('run line') || m.includes('spread') || m.includes('puck')) return 2;
  return 1;                                                            // full-game ML — the -CLV drag
}
function legDirection(side) {
  const s = (side || '').toLowerCase();
  return s.includes('over') ? 'over' : s.includes('under') ? 'under' : 'other';
}

const PARLAY_EV_TIE_BAND = 0.02;     // 2pp adjusted-EV "close enough"
const PARLAY_HIT_RATE_EDGE = 0.08;   // 8pp combined-prob "meaningfully higher"

function parlayComboStats(cands) {
  let combinedDecimal = 1.0, combinedProb = 1.0;
  for (const c of cands || []) {
    const odds = c.oddsNum;
    if (!Number.isFinite(odds) || !Number.isFinite(c.coverProbNum)) continue;
    combinedDecimal *= odds > 0 ? 1 + odds / 100 : 1 + 100 / Math.abs(odds);
    combinedProb *= c.coverProbNum;
  }
  const ev = combinedProb * combinedDecimal - 1;
  const uniqueSports = new Set((cands || []).map(c => c.sport).filter(Boolean)).size;
  const dirs = (cands || []).map(c => legDirection(c.side));
  const allSameTotalsDir = dirs.length >= 3 && (dirs.every(d => d === 'over') || dirs.every(d => d === 'under'));
  const adjustedEV = ev + Math.max(0, uniqueSports - 1) * 0.02 - (allSameTotalsDir ? 0.08 : 0);
  return { combinedDecimal, combinedProb, ev, adjustedEV };
}

function chooseParlay2or3(legs2, legs3) {
  const two = (legs2 && legs2.length >= 2) ? legs2 : null;
  const three = (legs3 && legs3.length >= 3) ? legs3 : null;
  if (three && !two) return three;
  if (two && !three) return two;
  if (!two && !three) return [];
  const s2 = parlayComboStats(two);
  const s3 = parlayComboStats(three);
  // Prefer 2-leg when its adjusted EV is strictly better.
  if (s2.adjustedEV > s3.adjustedEV) return two;
  // Prefer 2-leg when EV is close and combined hit-rate is meaningfully higher.
  if ((s3.adjustedEV - s2.adjustedEV) <= PARLAY_EV_TIE_BAND
      && s2.combinedProb >= s3.combinedProb + PARLAY_HIT_RATE_EDGE) {
    return two;
  }
  return three;
}

function parlayCombinations(arr, k) {
  const out = [];
  const rec = (start, acc) => {
    if (acc.length === k) { out.push(acc.slice()); return; }
    for (let i = start; i <= arr.length - (k - acc.length); i++) {
      acc.push(arr[i]);
      rec(i + 1, acc);
      acc.pop();
    }
  };
  rec(0, []);
  return out;
}

function bestParlayComboOfSize(pool, k) {
  if (!pool || pool.length < k) return null;
  let best = null;
  let bestAdj = -Infinity;
  for (const combo of parlayCombinations(pool, k)) {
    const games = new Set(combo.map(c => (c.matchup || '').toLowerCase().trim()));
    if (games.size < k) continue;
    const overs = combo.filter(c => legDirection(c.side) === 'over').length;
    const unders = combo.filter(c => legDirection(c.side) === 'under').length;
    if (overs > 2 || unders > 2) continue;
    const s = parlayComboStats(combo);
    if (s.adjustedEV > bestAdj) {
      bestAdj = s.adjustedEV;
      best = combo;
    }
  }
  return best;
}

// Select 2-3 de-correlated, totals-first legs from a normalized candidate pool.
// v11.7: compare best-2 vs best-3 (adjusted EV, then hit-rate when EV is close).
// Each cand: { side, market, oddsNum, coverProbNum, evNum, matchup, commenceTime, sport }
function selectParlayLegs(cands, maxLegs = 3) {
  const pool = (cands || []).filter(c =>
    parlayMarketRank(c.market) >= 0 &&                                 // no F5
    Number.isFinite(c.oddsNum) && c.oddsNum >= -300 && c.oddsNum <= 300 &&
    typeof c.coverProbNum === 'number' && c.coverProbNum >= 0.45);
  // One leg per game — keep the highest market rank, then highest coverProb, per matchup.
  const better = (a, b) => (parlayMarketRank(a.market) - parlayMarketRank(b.market)) || (a.coverProbNum - b.coverProbNum);
  const byGame = new Map();
  for (const c of pool) {
    const g = (c.matchup || '').toLowerCase().trim();
    if (!g) continue;
    const prev = byGame.get(g);
    if (!prev || better(c, prev) > 0) byGame.set(g, c);
  }
  let ranked = [...byGame.values()].sort((a, b) => better(b, a));
  // Drop the -CLV full-game ML legs when >=2 non-ML (totals/RL) legs exist.
  const nonML = ranked.filter(c => parlayMarketRank(c.market) >= 2);
  if (nonML.length >= 2) ranked = nonML;
  const scan = ranked.slice(0, 12);
  const best2 = bestParlayComboOfSize(scan, 2);
  const best3 = maxLegs >= 3 ? bestParlayComboOfSize(scan, 3) : null;
  const chosen = chooseParlay2or3(best2, best3);
  if (chosen && chosen.length >= 2) return chosen;
  // Last resort: greedy prefix (relax same-dir) to still reach a 2-leg ticket.
  const legs = [];
  for (const c of ranked) {
    if (legs.length >= Math.min(maxLegs, 3)) break;
    if (!legs.includes(c)) legs.push(c);
  }
  return legs.length >= 2 ? legs : [];
}
// Prefer ≥1 non-MLB (NFL/CFB) parlay leg when football YES exists and EV loss ≤ 2%.
function preferMultiSportParlay(legs, pool) {
  if (!legs || legs.length < 2) return legs;
  const sports = new Set(legs.map(l => l.sport));
  const footballPool = (pool || []).filter(c => isFootballSport(c.sport)
    && c.evNum > sportEvFloor(c.sport, 0.03)
    && c.coverProbNum >= sportCoverFloor(c.sport));
  if (sports.size >= 2 || footballPool.length === 0) return legs;
  const usedGames = new Set(legs.map(l => (l.matchup || "").toLowerCase().trim()));
  const baseline = assembleParlay(legs, "0.5u", true);
  const baseEV = baseline._parlayEV || 0;
  for (let i = legs.length - 1; i >= 0; i--) {
    if (isFootballSport(legs[i].sport)) continue;
    for (const alt of footballPool) {
      const g = (alt.matchup || "").toLowerCase().trim();
      if (!g || usedGames.has(g)) continue;
      if (legs.some(l => l.side === alt.side)) continue;
      const trial = legs.slice();
      trial[i] = alt;
      const trialGames = new Set(trial.map(l => (l.matchup || "").toLowerCase().trim()));
      if (trialGames.size < trial.length) continue;
      const ev = assembleParlay(trial, "0.5u", true)._parlayEV || 0;
      if (ev > 0 && baseEV - ev <= 0.02) {
        console.log(`[v11-parlay] Multi-sport swap: ${legs[i].side} → ${alt.side} (EV ${(baseEV * 100).toFixed(1)}→${(ev * 100).toFixed(1)})`);
        return trial;
      }
    }
  }
  return legs;
}

function selectDiversifiedStraights(cands, maxPicks = 3, defaultFloor = 0.03) {
  const pool = (cands || []).filter(c => {
    if (!allowOnPublishedCard(c)) return false; // v11.4: F5 off MAIN + underdog ML/RL coverProb ≥ 0.50
    if (typeof c.ev !== "number" || c.ev <= 0) return false;
    if (c.ev < sportEvFloor(c.sport, defaultFloor)) return false;
    if ((c.coverProb || 0) < sportCoverFloor(c.sport)) return false;
    if (typeof c.coverProb === "number" && c.odds != null && (c.coverProb - impliedProb(c.odds)) <= 0) return false;
    if (!passesPredClvGate(c)) return false;
    if (!passesCfbBlowoutGate(c)) return false;
    return true;
  });
  const unique = dedupeCandidatesByGame(pool);
  const selected = [];
  const usedGames = new Set();
  const sportCount = {};
  const remainingYes = (sport) => unique.some(c => c.sport === sport && !usedGames.has(matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam))));

  const tryAdd = (c) => {
    if (selected.length >= maxPicks) return false;
    const g = matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam));
    if (!g || usedGames.has(g)) return false;
    const sc = sportCount[c.sport] || 0;
    if (isFootballSport(c.sport) && ((sportCount.NFL || 0) + (sportCount.NCAAF || 0)) >= FOOTBALL_MAIN_MAX_SLOTS) return false;
    if (sc >= 2) {
      const otherHas = unique.some(x => x.sport !== c.sport && remainingYes(x.sport));
      if (otherHas) return false;
    }
    selected.push(c);
    usedGames.add(g);
    sportCount[c.sport] = sc + 1;
    return true;
  };

  // Pass 1: take best picks, but defer same-direction MLB totals after the first of that direction
  // so sides / opposite totals can win a slot when they clear gates.
  const deferredSameDir = [];
  for (const c of unique) {
    if (selected.length >= maxPicks) break;
    const totDir = SOFT_DIVERSIFY_MLB_TOTALS ? mlbTotalDirection(c) : null;
    if (totDir && countSameDirMlbTotals(selected, totDir) >= 1) {
      deferredSameDir.push(c);
      continue;
    }
    tryAdd(c);
  }
  // Pass 2: fill to maxPicks with deferred same-dir totals (ALWAYS fill when product wants 3).
  for (const c of deferredSameDir) {
    if (selected.length >= maxPicks) break;
    if (tryAdd(c)) {
      console.log(`[v11.9-always-3] Filled with ${c.side} after soft diversity pass (card → ${selected.length})`);
    }
  }

  if (selected.length >= 2) {
    const sports = new Set(selected.map(c => c.sport));
    if (sports.size === 1) {
      const weakest = selected[selected.length - 1];
      const mono = selected[0].sport;
      const alt = unique.find(c => c.sport !== mono
        && !usedGames.has(matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam)))
        && !(isFootballSport(c.sport) && ((sportCount.NFL || 0) + (sportCount.NCAAF || 0)) >= FOOTBALL_MAIN_MAX_SLOTS && !isFootballSport(weakest.sport))
        && (weakest.ev - c.ev) <= 0.015);
      if (alt) {
        console.log(`[v11-div] Swapped ${weakest.side} for multi-sport ${alt.side} (EV ${(weakest.ev * 100).toFixed(1)}→${(alt.ev * 100).toFixed(1)})`);
        selected[selected.length - 1] = alt;
      }
    }
  }
  return selected.slice(0, maxPicks);
}

// Binding card builder: diversified YES slots are authoritative; Claude narratives/unit cuts map onto them.
function buildBindingDiversifiedPicks(allCandidates, claudeSelections, candidateTable, genuineRejectedSides, drawdownActive) {
  const rejected = genuineRejectedSides || new Set();
  const yesPool = (allCandidates || []).filter(c => {
    if (!allowOnPublishedCard(c)) return false;
    if (rejected.has((c.side || "").toLowerCase().trim())) return false;
    if (!hasPositiveEdge(c)) return false;
    if (c.ev < sportEvFloor(c.sport, 0.03)) return false;
    if ((c.coverProb || 0) < sportCoverFloor(c.sport)) return false;
    if (!passesPredClvGate(c)) return false;
    if (!passesCfbBlowoutGate(c)) return false;
    return true;
  });
  // Prefer Claude-selected sides when EV-competitive (stable sort: Claude flag then EV).
  const claudeSides = new Set();
  for (const sel of (claudeSelections || [])) {
    const c = (candidateTable || []).find(x => x.rank === sel.candidateRank);
    if (c && c.side) claudeSides.add(c.side);
  }
  const preferred = yesPool.slice().sort((a, b) => {
    const aC = claudeSides.has(a.side) ? 1 : 0;
    const bC = claudeSides.has(b.side) ? 1 : 0;
    if (aC !== bC) return bC - aC;
    return ((b.ev ?? 0) - (a.ev ?? 0)) || ((b.zScore ?? 0) - (a.zScore ?? 0));
  });
  const diversified = selectDiversifiedStraights(preferred, 3, 0.03);
  console.log(`[v11-div-bind] Binding card from ${diversified.length} diversified slot(s) (YES pool ${yesPool.length}, Claude sides ${claudeSides.size})`);

  const bySide = new Map();
  for (const sel of (claudeSelections || [])) {
    const c = (candidateTable || []).find(x => x.rank === sel.candidateRank);
    if (c) bySide.set(c.side, sel);
  }
  const mapped = diversified.map((c, i) => {
    // Ensure findable by rank inside buildFinalPicks
    if (c.rank == null) c.rank = 9000 + i;
    const sel = bySide.get(c.side);
    if (sel) return { ...sel, candidateRank: c.rank };
    return {
      candidateRank: c.rank,
      adjustedUnits: null,
      unitAdjustmentReason: "",
      coreReasoning: "",
      whatLoses: "",
      dataVerified: "diversified-slot — Claude did not select; JS binding card",
      clvExpectation: "",
    };
  });
  return buildFinalPicks(diversified, mapped, allCandidates, drawdownActive);
}

function applyDiversificationToPicks(picks, allCandidates, drawdownActive) {
  if (!picks || picks.length < 2 || !allCandidates) return picks;
  const sportCount = {};
  for (const p of picks) sportCount[p.sport] = (sportCount[p.sport] || 0) + 1;
  const over = Object.entries(sportCount).find(([, n]) => n >= 3);
  if (!over) {
    // Still prefer multi-sport when all picks are one sport and a cross-sport YES is within 1.5%
    const sports = new Set(picks.map(p => p.sport));
    if (sports.size >= 2) return picks;
  }
  const usedGames = new Set(picks.map(p => (p.matchup || "").toLowerCase().trim()));
  const usedSides = new Set(picks.map(p => p.pick));
  const weakestIdx = picks.reduce((wi, p, i) => ((p.evRaw || 0) < (picks[wi].evRaw || 0) ? i : wi), 0);
  const weakest = picks[weakestIdx];
  const alt = allCandidates.find(c => {
    if (c.sport === weakest.sport && !over) return false;
    if (over && c.sport === over[0] && Object.keys(sportCount).length > 1) return false;
    if (c.sport === weakest.sport && over && c.sport === over[0]) return false;
    if (c.ev < sportEvFloor(c.sport, 0.03)) return false;
    if ((c.coverProb || 0) < sportCoverFloor(c.sport)) return false;
    if (typeof c.ev !== "number" || c.ev <= 0) return false;
    if (!allowOnPublishedCard(c)) return false;
    const g = matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam));
    if (usedGames.has(g) || usedSides.has(c.side)) return false;
    return ((weakest.evRaw || 0) - c.ev) <= 0.015;
  });
  if (!alt) return picks;
  const built = buildFinalPicks([{ ...alt, rank: alt.rank || 99 }], [{ candidateRank: alt.rank || 99, coreReasoning: "", dataVerified: "diversification-swap", whatLoses: "" }], allCandidates, drawdownActive);
  if (built[0]) {
    console.log(`[v11-div] Replaced ${weakest.pick} (${weakest.sport}) with ${built[0].pick} (${alt.sport})`);
    picks[weakestIdx] = built[0];
  }
  return picks;
}
function assembleParlay(cands, stakeUnits, isIndependent) {
  const legs = cands.map(c => {
    const leg = {
      pick: c.side, sport: c.sport, matchup: c.matchup, betType: c.market,
      odds: `${c.oddsNum > 0 ? '+' : ''}${c.oddsNum}`,
      commenceTime: c.commenceTime || '',                              // DH-safe settlement
      coverProb: `${(c.coverProbNum * 100).toFixed(0)}%`,
    };
    if (typeof c.evNum === 'number') leg.ev = `${(c.evNum * 100).toFixed(1)}%`;
    return leg;
  });
  let combinedDecimal = 1.0, combinedProb = 1.0;
  for (const c of cands) {
    combinedDecimal *= c.oddsNum > 0 ? 1 + c.oddsNum / 100 : 1 + 100 / Math.abs(c.oddsNum);
    combinedProb *= c.coverProbNum;
  }
  const parlayEV = combinedProb * combinedDecimal - 1;
  const combinedOdds = combinedDecimal >= 2
    ? `+${Math.round((combinedDecimal - 1) * 100)}`
    : `${Math.round(-100 / (combinedDecimal - 1))}`;
  const uniqueGames = new Set(cands.map(c => (c.matchup || '').toLowerCase().trim())).size;
  const uniqueSports = new Set(cands.map(c => c.sport)).size;
  return {
    type: `${legs.length}-leg-parlay-${isIndependent ? 'optimized' : 'straight'}`,
    legs, units: stakeUnits,
    combinedOdds, combinedDecimal: +combinedDecimal.toFixed(2),
    combinedProb: `${(combinedProb * 100).toFixed(1)}%`,
    ev: `${(parlayEV * 100).toFixed(1)}%`,
    uniqueGames, uniqueSports,
    independent: !!isIndependent,
    legMarkets: cands.map(c => c.market),
    correlationNote: `Totals-first, de-correlated — ${legs.length} legs across ${uniqueGames} game(s) (${cands.map(c => parlayMarketRank(c.market) === 3 ? 'T' : parlayMarketRank(c.market) === 2 ? 'RL' : 'ML').join('/')})`,
    candidatesScanned: cands.length,
    _parlayEV: parlayEV,
  };
}

function buildCorrelatedParlay(picks, allCandidates, rejections) {
  const stake = parlayUnitsFor(picks);
  // Only REAL rejections veto the pool — the handler files every non-selected top-15 candidate
  // as a bookkeeping "rejection", which must NOT veto. Genuine rejections (Claude's news-based
  // disqualifiers) stay out of parlays too: they carry model-blind info (starter changes, IL
  // returns, pitch-count caps) that makes those legs bad in any bet.
  const realRejections = (rejections || []).filter(r => {
    const reason = String(r.reason || '');
    return !reason.startsWith('Not selected') && !reason.startsWith('Lower edge priority') && !reason.startsWith('Below lean priority');
  });
  const rejectedSides = new Set(realRejections.map(r => (r.side || '').toLowerCase().trim()));

  const pool = (allCandidates || []).filter(c => {
    if (!allowOnPublishedCard(c)) return false; // v11.4: no F5 / sub-50% MLB underdog ML or RL parlay legs
    if (rejectedSides.has((c.side || '').toLowerCase().trim())) return false;
    const cp = typeof c.coverProb === 'number' ? c.coverProb : parseFloat(c.coverProb) || 0;
    const odds = typeof c.odds === 'number' ? c.odds : parseInt(c.odds);
    const floor = sportEvFloor(c.sport, 0.03);
    const cpFloor = Math.max(0.45, sportCoverFloor(c.sport));
    if (cp < cpFloor || !(c.ev > floor) || !odds || odds < -300 || odds > 300) return false;
    if ((cp - impliedProb(odds)) <= 0) return false;                   // require positive calibrated edge
    return true;
  }).map(c => ({
    side: c.side, market: c.market,
    oddsNum: typeof c.odds === 'number' ? c.odds : parseInt(c.odds),
    coverProbNum: typeof c.coverProb === 'number' ? c.coverProb : parseFloat(c.coverProb),
    evNum: c.ev,
    matchup: c.matchup || formatMatchup(c.awayTeam, c.homeTeam),
    commenceTime: c.commenceTime || '', sport: c.sport,
  }));

  const legs = preferMultiSportParlay(selectParlayLegs(pool, 3), pool);
  if (legs.length >= 2 && new Set(legs.map(l => (l.matchup || '').toLowerCase().trim())).size >= 2) {
    const straightSides = new Set((picks || []).map(p => p.pick));
    const isIndependent = !legs.every(l => straightSides.has(l.side));
    const p = assembleParlay(legs, stake, isIndependent);
    if (p._parlayEV > 0) {
      console.log(`[v10-parlay] ${p.type}: ${legs.map(l => l.side).join(' + ')} | EV ${p.ev} | ${p.correlationNote}`);
      delete p._parlayEV;
      return [p];
    }
  }
  return buildFallbackParlay(picks);
}

// Fallback: build the parlay from the straight card, but still totals-first / no-F5 / drop-ML
// (via selectParlayLegs). Used when the candidate pool can't produce a cleaner independent ticket.
function buildFallbackParlay(picks) {
  if (!picks || picks.length < 2) return [];
  const stake = parlayUnitsFor(picks);
  const cands = (picks || []).map(p => ({
    side: p.pick, market: p.betType,
    oddsNum: parseInt(p.odds),
    coverProbNum: (typeof p.coverProb === 'string' ? parseFloat(p.coverProb) / 100
      : typeof p.coverProb === 'number' ? p.coverProb
      : parseFloat(p.winProbability) / 100) || 0.5,
    evNum: (typeof p.evRaw === 'number') ? p.evRaw : (parseFloat(p.ev) / 100 || undefined),
    matchup: p.matchup, commenceTime: p.commenceTime || '', sport: p.sport,
  }));
  const legs = selectParlayLegs(cands, 3);
  const games = new Set(legs.map(l => (l.matchup || '').toLowerCase().trim()));
  if (legs.length < 2 || games.size < 2) return [];
  const p = assembleParlay(legs, stake, false);
  delete p._parlayEV;
  return [p];
}

// ══════════════════════════════════════════════════════════════
// HANDLER
// ══════════════════════════════════════════════════════════════

exports.handler = async (event) => {
  console.log("[v10] Background function started — Deterministic Edge Architecture");

  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (!ANTHROPIC_API_KEY) {
    console.error("[v10] ANTHROPIC_API_KEY not set");
    return { statusCode: 500, body: "Missing API key" };
  }

  const now = new Date();
  let dateISO, dateFormatted, snapshotTime = null, simMode = false;

  try {
    const body = JSON.parse(event.body || '{}');
    if (body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
      dateISO = body.date;
      const d = new Date(body.date + 'T12:00:00-05:00');
      dateFormatted = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York", weekday: "long", year: "numeric", month: "long", day: "numeric",
      }).format(d);
    }
    // snapshotTime: ISO-8601 string for hindsight-free historical simulation
    // e.g. "2026-05-31T15:00:00Z" = lines as-of 10am ET on May 31
    if (body.snapshotTime && typeof body.snapshotTime === 'string') {
      snapshotTime = body.snapshotTime;
      simMode = true;
      setSimMode(true);
      console.log(`[v10-sim] SIMULATION MODE — lines as-of ${snapshotTime} (no hindsight bias)`);
    }
    // force:true → allow overwriting an existing non-empty card for the day (storePicks guard).
    // Settled results are still carried forward on a forced rewrite.
    if (body.force === true) {
      setForceMode(true);
      console.log('[v10-guard] FORCE MODE — existing card for this date may be overwritten');
    }
    // Refresh ratings if requested or stale
    if (body.refreshRatings || body.scheduled) {
      await refreshRatingsIfNeeded();
    }
  } catch (e) { /* ignore */ }

  if (!dateISO) {
    const estFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    });
    const estParts = estFormatter.formatToParts(now);
    dateISO = `${estParts.find(p => p.type === "year").value}-${estParts.find(p => p.type === "month").value}-${estParts.find(p => p.type === "day").value}`;
    dateFormatted = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", weekday: "long", year: "numeric", month: "long", day: "numeric",
    }).format(now);
  }

  console.log(`[v10] Generating picks for ${dateISO}`);

  // ── PHASE 1: DETERMINISTIC DATA ASSEMBLY ──
  const [oddsData, espnData, ratingsData, calibrationData, bankrollCtx, predictionMarkets, clvMultipliers, openingLines, selfOptParams] = await Promise.all([
    fetchOdds(dateISO, snapshotTime),
    fetchESPNData(dateISO),
    fetchRatings(),
    fetchCalibrationData(),
    computeBankrollContext(),
    fetchPredictionMarkets(),
    fetchCLVFeedback(),
    fetchOpeningLines(dateISO),
    fetchSelfOptimizeParams(),
  ]);

  const [teamStats, weatherData, pitcherData, fipMap, footballCtx] = await Promise.all([
    fetchTeamStats(espnData),
    fetchWeatherForGames(espnData),
    fetchStartingPitchers(espnData),
    fetchPitcherFIP(dateISO),
    fetchFootballContext(espnData),
  ]);
  // Phase-4a: merge sharp FIP onto the ESPN-keyed pitcherData (join via normalized team name).
  // Best-effort — teams without a usable FIP keep ERA-only and project exactly as before. The ≥IP
  // stability gate is applied later in mlbStarterRunMetric, so we attach whatever FIP we have here.
  try {
    let merged = 0;
    for (const key of Object.keys(pitcherData)) {
      // Keys are "Team" or "Team|<eventISO>" (doubleheader per-game entries). Match dated
      // entries to the FIP record from the SAME game (nearest StatsAPI gameDate), so a twin
      // bill doesn't merge game 1's FIP onto game 2's starter.
      const [teamPart, datePart] = key.split('|');
      const nk = normTeamMLB(teamPart);
      let f = fipMap[nk];
      if (datePart) {
        const gt = Date.parse(datePart);
        let bestDiff = Infinity;
        for (const fk of Object.keys(fipMap)) {
          if (!fk.startsWith(`${nk}|`)) continue;
          const cand = fipMap[fk];
          const d = cand && cand.gameDate ? Math.abs(Date.parse(cand.gameDate) - gt) : Infinity;
          if (d < bestDiff) { bestDiff = d; f = cand; }
        }
      }
      if (f && typeof f.fip === 'number') { pitcherData[key].fip = f.fip; pitcherData[key].fipIP = f.ip; merged++; }
    }
    console.log(`[v10-fip] Merged FIP onto ${merged}/${Object.keys(pitcherData).length} pitcherData teams`);
  } catch (e) { console.log(`[v10-fip] FIP merge skipped: ${e.message}`); }
  const consensusLookup = buildConsensusLookup(oddsData);
  // Fetch F5 (first-five-innings) lines per MLB game and hang them on the consensus entries so the MLB
  // loop can emit F5 candidates into the same pool. Best-effort: a failure leaves the card F5-free, never
  // blocks the run. (Sim mode passes snapshotTime → historical F5, matching the snapshot's lines.)
  await attachF5Odds(consensusLookup, oddsData, snapshotTime);

  // Debug: log data availability
  console.log(`[v10] ESPN leagues: ${(espnData||[]).map(l => l.league + '(' + l.games.length + ')').join(', ')}`);
  console.log(`[v10] Odds sports: ${(oddsData||[]).map(s => s.sport + '(' + s.games.length + ')').join(', ')}`);
  console.log(`[v10] Ratings leagues: ${ratingsData ? Object.keys(ratingsData.leagues || {}).join(', ') : 'NONE'}`);
  console.log(`[v10] Team stats: ${Object.keys(teamStats).length} teams`);
  console.log(`[v10] Consensus lookup keys (sample): ${Object.keys(consensusLookup).slice(0, 8).join(', ')}`);

  // Load operator-tunable sizing config (parlay stake, ML cap) before any sizing happens.
  await loadAlphaConfig();

  // ── PHASE 1B: COMPUTE ALL EDGES DETERMINISTICALLY ──
  let allCandidates;
  try {
    allCandidates = computeEdgeTable(espnData, ratingsData, teamStats, consensusLookup, bankrollCtx.drawdownActive, calibrationData, pitcherData, 0.03, weatherData, footballCtx);
    console.log(`[v10] Computed ${allCandidates.length} edge candidates across all sports`);

    // ── PHASE 1B2: CLV FEEDBACK ADJUSTMENT — REMOVED (v10.4) ──
    // The trailing-CLV unit multiplier was a second momentum loop stacked on self-optimize,
    // consuming stored results that the settlement bugs had corrupted, and its adjustments
    // mostly evaporated in 0.5u rounding anyway. Sizing discipline now lives in the static
    // per-market caps (applyMarketUnitCaps); CLV remains a WEEKLY REVIEW metric, not a live
    // pick-time mutator. (Concept-check 2026-06-26 already showed trailing CLV can't gate.)

    // ── PHASE 1C: PREDICTION MARKET CROSS-REFERENCE ──
    if (predictionMarkets.length > 0) {
      let confirms = 0, cautions = 0;
      for (const c of allCandidates) {
        const signal = getPredictionMarketSignal(c, predictionMarkets);
        if (signal) {
          c.predictionMarket = signal;
          const adjusted = applyPredictionMarketAdjustment(c, signal);
          if (adjusted !== c.kellyUnits) {
            c.kellyUnits = adjusted;
            c.kellyCalcStr += ` [PM ${signal.agrees ? 'CONFIRM' : 'CAUTION'}: ${signal.marketCount}x ${signal.alignmentType} ${signal.source} q=${signal.avgQuality}]`;
            if (signal.agrees) confirms++;
            else cautions++;
          }
        }
      }
      // ── PM ENSEMBLE BLEND: recalibrate coverProb for high-quality PM matches ──
      // When a candidate has a strong PM signal (avgQuality >= 0.4, marketCount >= 2),
      // blend the market probability into coverProb at 20% weight and recompute Kelly/EV.
      let pmBlended = 0;
      for (const c of allCandidates) {
        const signal = c.predictionMarket;
        if (!signal || signal.avgQuality < 0.4 || signal.marketCount < 2) continue;
        const oldCoverProb = c.coverProb;
        const cap = COVER_PROB_CAPS[c.sport + "_" + c.market] || 0.60;
        let blended = oldCoverProb * 0.80 + signal.marketProb * 0.20;
        blended = Math.min(blended, cap);
        if (Math.abs(blended - oldCoverProb) > 0.005) {
          c.coverProb = +blended.toFixed(4);
          // Recompute Kelly with blended coverProb. EV/kellyFraction always follow the
          // blended probability — keeping the old EV when the blend turns it negative
          // leaves a stale +EV on a candidate that no longer clears breakeven.
          const reKelly = computeKelly(c.coverProb, c.odds, bankrollCtx.drawdownActive);
          c.ev = +reKelly.ev.toFixed(4);
          c.kellyFraction = +reKelly.kellyFraction.toFixed(4);
          if (reKelly.ev > 0) {
            const sportMult = SPORT_KELLY_MULT[c.sport] || 1.0;
            let adjUnits = Math.round(reKelly.units * sportMult * 2) / 2;
            adjUnits = Math.max(0.5, Math.min(3.0, adjUnits));
            c.kellyUnits = adjUnits;
            c._rawKellyUnits = adjUnits;
          }
          c.kellyCalcStr += ` [PM-BLEND: coverProb ${oldCoverProb.toFixed(3)}→${c.coverProb.toFixed(3)}, EV ${(c.ev * 100).toFixed(1)}%]`;
          pmBlended++;
        }
      }
      if (pmBlended > 0) console.log(`[v10-pm] PM ensemble blend applied to ${pmBlended} candidates`);

      // Re-sort after adjustments (units changed → re-rank by EV)
      allCandidates.sort((a, b) => b.ev - a.ev);
      allCandidates.forEach((c, i) => { c.rank = i + 1; });
      const pmSignals = allCandidates.filter(c => c.predictionMarket).length;
      console.log(`[v10] Prediction market: ${pmSignals} candidates matched, ${confirms} confirmed, ${cautions} cautioned (type-aligned)`);
    }

    // ── PHASE 1C2: SELF-OPTIMIZATION PARAMETER APPLICATION — REMOVED (v10.4) ──
    // Self-optimize is now an OBSERVER (analytics + alarms), never a steerer. The old
    // application inflated coverProb (×(1+adj)) for whatever segment ran hot in the trailing
    // 45 days — pure momentum-chasing that manufactured phantom EV and stuffed regressing
    // segments into the A-/1u tier (the post-ASB moneyline collapse). Its unit multipliers
    // mostly vanished in 0.5u rounding. Sizing policy = applyMarketUnitCaps; probabilities
    // come from the pricing model + calibration only.
    if (selfOptParams) {
      console.log(`[v10-selfopt] Params loaded (sample: ${selfOptParams.sampleSize}) — observational only as of v10.4, no candidate mutation`);
    }

    // ── PHASE 1D: OPENING LINE / STALE LINE DETECTION ──
    // If the line has moved toward our model since opening, the edge is partially priced in.
    // Stale edges get a 15% Kelly reduction. Contrarian edges (line moved away) get a 10% boost.
    if (openingLines) {
      let staleCount = 0, freshCount = 0, contrarianCount = 0;
      for (const c of allCandidates) {
        const signal = computeLineMovementSignal(c, openingLines);
        if (!signal) continue;
        c.lineMovement = signal;
        if (signal.signal === "stale" && Math.abs(signal.movement) >= 1.0) {
          const old = c.kellyUnits;
          c.kellyUnits = Math.max(0.5, Math.round(c.kellyUnits * 0.85 * 2) / 2);
          c.kellyCalcStr += ` [LINE-STALE: ${signal.desc}, ${old}u→${c.kellyUnits}u]`;
          staleCount++;
        } else if (signal.signal === "contrarian" && Math.abs(signal.movement) >= 1.0) {
          const old = c.kellyUnits;
          c.kellyUnits = Math.min(3.0, Math.round(c.kellyUnits * 1.10 * 2) / 2);
          c.kellyCalcStr += ` [LINE-FRESH: ${signal.desc}, ${old}u→${c.kellyUnits}u]`;
          contrarianCount++;
        } else {
          freshCount++;
        }
      }
      console.log(`[v10-lines] Line movement: ${staleCount} stale, ${contrarianCount} contrarian, ${freshCount} fresh/neutral`);
    }

    // ── PHASE 1D2: WEATHER ADJUSTMENTS ──
    // Apply weather-based total adjustments for outdoor sports
    if (weatherData && Object.keys(weatherData).length > 0) {
      let wxAdj = 0;
      for (const c of allCandidates) {
        if (c.market !== "Total") continue;
        const wx = computeWeatherAdjustment(c, weatherData);
        if (wx.totalAdj !== 0) {
          // Weather shifts projected total, which changes the edge
          c.modelProjection = +(c.modelProjection + wx.totalAdj).toFixed(1);
          const newEdge = Math.abs(c.modelProjection - c.consensusLine);
          c.edge = +newEdge.toFixed(1);
          // v10.3: recompute the full probability → EV → units chain. Previously the edge
          // changed but coverProb/EV/units stayed stale, so weather had no effect on sizing.
          const wxTotalStd = SPORT_TOTAL_STD_DEVS[c.sport] || 18;
          const wxZ = newEdge / wxTotalStd;
          let wxRaw = normalCDF(wxZ);
          // MLB: re-price the weather-shifted total off the run-dist (scale both team means to the new
          // total) so weather stays coherent with the main run-dist pricing — otherwise this recompute
          // would silently revert weather-affected MLB totals to normalCDF.
          if (c.sport === "MLB" && c.projHomeScore > 0 && c.projAwayScore > 0) {
            const base = c.projHomeScore + c.projAwayScore;
            const scale = base > 0 ? c.modelProjection / base : 1;
            const lamH = Math.max(0.4, c.projHomeScore * scale);
            const lamA = Math.max(0.4, c.projAwayScore * scale);
            wxRaw = runDistTotalCover(mlbRunDist(lamH, lamA), c.consensusLine, c.side.startsWith("Over"));
          } else if (c.sport === "NFL") {
            wxRaw = nflTotalCoverProb(c.modelProjection, c.consensusLine, c.side.startsWith("Over"), SPORT_TOTAL_STD_DEVS.NFL || 10);
          } else if (c.sport === "NCAAF") {
            wxRaw = cfbTotalCoverProb(c.modelProjection, c.consensusLine, c.side.startsWith("Over"), SPORT_TOTAL_STD_DEVS.NCAAF || 12.5);
          }
          // v10.4 prior fix: pass the market's two-sided no-vig prior — the 4-arg call fell
          // back to a flat vig haircut, inflating every weather-touched summer total ~+1.7pp EV.
          const wxGameData = findConsensusLine(consensusLookup, c.homeTeam, c.commenceTime);
          const wxIsOver = (c.side || "").startsWith("Over");
          const wxPrior = wxGameData
            ? noVigProb(wxIsOver ? wxGameData.overOdds : wxGameData.underOdds,
                        wxIsOver ? wxGameData.underOdds : wxGameData.overOdds)
            : null;
          const wxCal = getCalibratedCoverProb(wxRaw, c.sport, "Total", c.odds, null, wxPrior);
          const wxKelly = computeKelly(wxCal, c.odds, bankrollCtx.drawdownActive);
          c.zScore = +wxZ.toFixed(3);
          c.coverProb = +wxCal.toFixed(4);
          c.ev = +wxKelly.ev.toFixed(4);
          c.kellyFraction = +wxKelly.kellyFraction.toFixed(4);
          const wxMult = SPORT_KELLY_MULT[c.sport] || 1.0;
          let wxUnits = Math.round(wxKelly.units * wxMult * 2) / 2;
          wxUnits = Math.max(0.5, Math.min(3.0, wxUnits));
          c.kellyUnits = wxUnits;
          c._rawKellyUnits = wxUnits;
          c.kellyCalcStr += wx.method;
          wxAdj++;
        }
      }
      if (wxAdj > 0) console.log(`[v10-weather] Applied weather adjustments to ${wxAdj} total candidates`);
      // Weather can erase a thin football edge — re-apply sport floors so we never ship a now-below-floor leg.
      const before = allCandidates.length;
      allCandidates = allCandidates.filter(c => {
        if (!isFootballSport(c.sport)) return true;
        if (c.ev < sportEvFloor(c.sport, 0.03)) return false;
        if ((c.coverProb || 0) < sportCoverFloor(c.sport)) return false;
        return true;
      });
      if (allCandidates.length < before) console.log(`[v11-weather] Dropped ${before - allCandidates.length} football candidate(s) below sport floors after weather`);
    }

    // ── PHASE 1E: BETTOREDGE EXCHANGE INTEGRATION ──
    // Vig-free P2P exchange probabilities are the sharpest available odds.
    // When the exchange agrees with the model, boost Kelly. When it disagrees, reduce.
    try {
      // ── v10.4: BettorEdge REMOVED from the decision path ──
      // The adjustment compared candidates against the wrong market entirely (it read
      // c.betType, which doesn't exist on candidates — so totals were judged against
      // moneyline exchange flow, ±20% random unit noise), and thin P2P recreational prices
      // are sentiment, not sharp signal. Re-add only as a LOGGED shadow signal once it
      // demonstrates predictive value on tracked picks. Throw routes to the existing
      // non-fatal catch; the canonical EV re-sort now runs unconditionally after this block.
      throw new Error("BettorEdge decision-path disabled (v10.4) — shadow-mode candidate only");
      // eslint-disable-next-line no-unreachable
      console.log("[v10-beta] Fetching BettorEdge exchange data...");
      const BE_EVENTS = "https://api.events.bettoredge.com/v1";
      const BE_MARKETS = "https://api.markets.bettoredge.com/v1";

      const [beLeaguesResp, beEventsResp] = await Promise.all([
        bettoredgeFetch(`${BE_EVENTS}/leagues?status=active`),
        bettoredgeFetch(`${BE_EVENTS}/events/active?expanded=true`),
      ]);

      const beLeagues = beLeaguesResp.ok ? (await beLeaguesResp.json()).leagues || [] : [];
      const beEventsRaw = beEventsResp.ok ? (await beEventsResp.json()).events || [] : [];
      console.log(`[v10-beta-BE] ${beLeagues.length} leagues, ${beEventsRaw.length} active events`);

      // Fetch prices + trades per event in batches of 10
      const beEventData = {};
      for (let i = 0; i < beEventsRaw.length; i += 10) {
        const batch = beEventsRaw.slice(i, i + 10);
        const results = await Promise.allSettled(batch.map(async (evt) => {
          const [pricesResp, tradesResp] = await Promise.all([
            bettoredgeFetch(`${BE_EVENTS}/prices/latest/${evt.event_id}/team`).catch(() => null),
            bettoredgeFetch(`${BE_MARKETS}/trades/event/latest/${evt.event_id}/team`).catch(() => null),
          ]);
          const prices = pricesResp?.ok ? (await pricesResp.json()).prices || [] : [];
          const trades = tradesResp?.ok ? (await tradesResp.json()).trades || [] : [];
          return { evt, prices, trades };
        }));
        for (const r of results) {
          if (r.status === "fulfilled") {
            const { evt, prices, trades } = r.value;
            const homeKey = (evt.home?.name || "").toLowerCase().replace(/[^a-z]/g, "");
            const awayKey = (evt.away?.name || "").toLowerCase().replace(/[^a-z]/g, "");
            beEventData[`${awayKey}_${homeKey}`] = { prices, trades, home: evt.home?.name, away: evt.away?.name, eventId: evt.event_id };
          }
        }
      }
      console.log(`[v10-beta-BE] Event data for ${Object.keys(beEventData).length} matchups`);

      // Match candidates to BE events and apply exchange probability signal
      function beNorm(name) { return (name || "").toLowerCase().replace(/[^a-z]/g, ""); }
      let beMatches = 0, beBoosts = 0, beCautions = 0;

      for (const c of allCandidates) {
        const parts = (c.matchup || "").split(/\s+(?:vs\.?|@|at)\s+/i);
        if (parts.length < 2) continue;
        const t1 = beNorm(parts[0]), t2 = beNorm(parts[1]);

        let beMatch = null;
        for (const [key, data] of Object.entries(beEventData)) {
          const h = beNorm(data.home), a = beNorm(data.away);
          if ((t1.includes(h) || h.includes(t1) || t2.includes(h) || h.includes(t2)) &&
              (t1.includes(a) || a.includes(t1) || t2.includes(a) || a.includes(t2))) {
            beMatch = data; break;
          }
        }
        if (!beMatch) continue;
        beMatches++;

        // Extract vig-free exchange probability
        const exchangeTrades = beMatch.trades.filter(t => {
          const isST = c.betType === "Spread" || c.betType === "Puck Line" || c.betType === "Run Line";
          return isST ? (t.var_1 != null && t.var_1 !== 0)
            : c.betType === "Total" ? (t.side === "over" || t.side === "under")
            : (t.side === "home" || t.side === "away") && (!t.var_1 || t.var_1 === 0);
        });

        let exchangeProb = null;
        if (exchangeTrades.length > 0) {
          const probs = exchangeTrades.map(t => t.probability).filter(p => p > 0 && p < 1);
          if (probs.length > 0) exchangeProb = probs.reduce((a, b) => a + b, 0) / probs.length;
        }

        // Get sharpest external line (lowest vig)
        const relevantPrices = beMatch.prices.filter(p => {
          if (c.betType === "Spread" || c.betType === "Puck Line" || c.betType === "Run Line") return p.market === "Spread" && p.var_1 != null;
          if (c.betType === "Total") return p.market === "Total";
          return p.market === "Winner";
        });
        const sharpestLine = relevantPrices.filter(p => p.vig_pct > 0 && p.vig_pct < 20).sort((a, b) => a.vig_pct - b.vig_pct)[0];

        c.bettorEdge = {
          matched: true,
          exchangeProb: exchangeProb ? +exchangeProb.toFixed(3) : null,
          probDelta: exchangeProb ? +(c.coverProb - exchangeProb).toFixed(3) : null,
          sharpestBook: sharpestLine?.external_name || null,
          sharpestVig: sharpestLine ? +(sharpestLine.vig_pct).toFixed(2) : null,
          tradeCount: exchangeTrades.length,
        };

        // Apply exchange signal to Kelly units (same logic as BE pipeline)
        if (exchangeProb) {
          const gap = Math.abs(c.coverProb - exchangeProb);
          if (gap <= 0.05) {
            // Exchange agrees — boost Kelly by 0.25u (gentler than BE pipeline's 0.5u)
            const old = c.kellyUnits;
            c.kellyUnits = Math.min(3.0, Math.round((c.kellyUnits * 1.15) * 2) / 2);
            c.bettorEdge.signal = "AGREE";
            c.kellyCalcStr += ` [BE AGREE: exchange=${(exchangeProb*100).toFixed(0)}% vs model=${(c.coverProb*100).toFixed(0)}%]`;
            beBoosts++;
            console.log(`[v10-beta-BE] AGREE ${c.side}: exchange=${(exchangeProb*100).toFixed(0)}% model=${(c.coverProb*100).toFixed(0)}%, Kelly ${old}u → ${c.kellyUnits}u`);
          } else if (gap > 0.10) {
            // Exchange disagrees — reduce Kelly by 20%
            const old = c.kellyUnits;
            c.kellyUnits = Math.max(0.5, Math.round((c.kellyUnits * 0.80) * 2) / 2);
            c.bettorEdge.signal = "DISAGREE";
            c.kellyCalcStr += ` [BE DISAGREE: exchange=${(exchangeProb*100).toFixed(0)}% vs model=${(c.coverProb*100).toFixed(0)}%]`;
            beCautions++;
            console.log(`[v10-beta-BE] DISAGREE ${c.side}: exchange=${(exchangeProb*100).toFixed(0)}% model=${(c.coverProb*100).toFixed(0)}%, Kelly ${old}u → ${c.kellyUnits}u`);
          } else {
            c.bettorEdge.signal = "NEUTRAL";
            console.log(`[v10-beta-BE] NEUTRAL ${c.side}: exchange=${(exchangeProb*100).toFixed(0)}% model=${(c.coverProb*100).toFixed(0)}%`);
          }
        }
      }

      // ── PHASE 1E2: BETTOREDGE F5 + PLAYER PROPS ──
      // F5 (First Five Innings) — market_id 70. Use as additional MLB candidates.
      // Player props — validate star player impact with market-priced props.
      try {
        // Enumerate available market types for reference logging
        const beMarketsResp = await bettoredgeFetch(`${BE_MARKETS}/markets/all`);
        if (beMarketsResp.ok) {
          const mkts = (await beMarketsResp.json()).markets || [];
          const sportMarkets = mkts.filter(m => m.level === 'team' || m.level === 'player');
          const f5Market = mkts.find(m => m.market_id === 70 || (m.description || '').toLowerCase().includes('first 5'));
          const firstHalfMarket = mkts.find(m => (m.description || '').toLowerCase().includes('first half') || (m.description || '').toLowerCase().includes('1st half'));
          console.log(`[v10-beta-BE] Market types: ${mkts.length} total, F5=${f5Market ? f5Market.market_id : 'not found'}, 1H=${firstHalfMarket ? firstHalfMarket.market_id + ' (' + firstHalfMarket.description + ')' : 'not found'}`);
          // Store discovered market IDs for future use
          if (firstHalfMarket) console.log(`[v10-beta-BE] DISCOVERED: First Half market_id=${firstHalfMarket.market_id} — "${firstHalfMarket.description}" (type=${firstHalfMarket.type}, stat=${firstHalfMarket.stat})`);
          const playerMarkets = mkts.filter(m => m.level === 'player');
          if (playerMarkets.length > 0) console.log(`[v10-beta-BE] DISCOVERED: ${playerMarkets.length} player-level markets: ${playerMarkets.slice(0, 5).map(m => `${m.market_id}="${m.description}"`).join(', ')}`);
        }

        // F5 lines for MLB candidates — add as additional candidate if edge exists
        const mlbCandidates = allCandidates.filter(c => c.sport === 'MLB');
        if (mlbCandidates.length > 0) {
          let f5Added = 0;
          for (const [key, data] of Object.entries(beEventData)) {
            // Check if this event has F5 prices
            const f5Prices = data.prices.filter(p => String(p.market_id) === '70');
            if (f5Prices.length === 0) continue;

            const f5Home = f5Prices.filter(p => p.side === 'home').sort((a, b) => (a.vig_pct || 100) - (b.vig_pct || 100))[0];
            const f5Away = f5Prices.filter(p => p.side === 'away').sort((a, b) => (a.vig_pct || 100) - (b.vig_pct || 100))[0];
            if (!f5Home || !f5Away) continue;

            // Log F5 lines for reference — these could become candidates in a future F5 sub-model
            console.log(`[v10-beta-BE-F5] ${data.away} @ ${data.home}: F5 ML home=${f5Home.odds} (${f5Home.external_name}), away=${f5Away.odds} (${f5Away.external_name})`);
            f5Added++;

            // Cross-reference: if we have a full-game MLB candidate for this matchup,
            // attach the F5 line as additional context
            const matchingCandidate = mlbCandidates.find(c =>
              beNorm(c.homeTeam).includes(beNorm(data.home)) || beNorm(data.home).includes(beNorm(c.homeTeam))
            );
            if (matchingCandidate) {
              matchingCandidate.f5Data = {
                homeML: f5Home.odds,
                awayML: f5Away.odds,
                homeProb: f5Home.probability,
                awayProb: f5Away.probability,
                source: f5Home.external_name,
              };
            }
          }
          console.log(`[v10-beta-BE-F5] Found F5 lines for ${f5Added} MLB games`);
        }

        // Player props — fetch for events with player-level pricing
        // This validates star player impact (e.g., if Jokic points prop is 28.5,
        // that confirms he's playing and his expected contribution)
        let playerPropsFound = 0;
        for (const [key, data] of Object.entries(beEventData)) {
          try {
            const ppResp = await bettoredgeFetch(`${BE_EVENTS}/prices/latest/${data.eventId}/player`);
            if (ppResp.ok) {
              const ppData = await ppResp.json();
              const props = ppData.prices || [];
              if (props.length > 0) {
                playerPropsFound++;
                // Attach top props to matching candidates for context
                const matchingCandidate = allCandidates.find(c =>
                  beNorm(c.homeTeam).includes(beNorm(data.home)) || beNorm(data.home).includes(beNorm(c.homeTeam))
                );
                if (matchingCandidate) {
                  matchingCandidate.playerProps = props.slice(0, 10).map(p => ({
                    name: p.participant_name || p.participant_id,
                    market: p.market,
                    line: p.var_1,
                    odds: p.odds,
                    source: p.external_name,
                  }));
                }
              }
            }
          } catch (e) { /* player props endpoint may not exist for all events */ }
          // Limit to 10 events to avoid rate limits
          if (playerPropsFound >= 10) break;
        }
        console.log(`[v10-beta-BE] Player props found for ${playerPropsFound} events`);

      } catch (beExtraErr) {
        console.log(`[v10-beta-BE] F5/props fetch failed (non-fatal): ${beExtraErr.message}`);
      }

      // Re-sort after BE adjustments
      allCandidates.sort((a, b) => b.ev - a.ev);
      allCandidates.forEach((c, i) => { c.rank = i + 1; });
      console.log(`[v10-beta-BE] BettorEdge: ${beMatches} matched, ${beBoosts} boosted, ${beCautions} cautioned`);
    } catch (beErr) {
      console.error(`[v10-beta-BE] BettorEdge failed (non-fatal): ${beErr.message}`);
      // Pipeline continues without BE data
    }

    // ── PHASE 1F: X/GROK REAL-TIME INTELLIGENCE ──
    const xAlerts = await fetchXIntelligence(allCandidates);
    applyXIntelligence(allCandidates, xAlerts);
  } catch (edgeErr) {
    console.error(`[v10] EDGE TABLE COMPUTATION FAILED: ${edgeErr.message}`);
    console.error(edgeErr.stack);
    allCandidates = [];
    // Crash-vs-quiet disambiguation: a thrown edge table must NOT masquerade as a no-play day.
    // (v11.0-mvp shipped with a fatal scope bug and stored "no edges" for 2 days undetected.)
    allCandidates._pipelineError = `${edgeErr.message} | ${(edgeErr.stack || '').split('\n')[1] || ''}`.trim();
  }

  if (allCandidates.length === 0) {
    // ── THIN-SLATE FALLBACK (Option B) ──
    // No candidate cleared the +8% conviction bar (common on thin summer slates).
    // Re-run the edge table at a disciplined +3% EV floor; if anything qualifies,
    // publish the best 1-3 as low-stake "Lean" plays (0.25u) flagged thinSlate so
    // they're tracked separately and never inflate the conviction-book ROI.
    // If nothing clears the lean floor, fall through to a true no-play — never force a -EV pick.
    let leanCandidates = [];
    try {
      // v10.4.1: whole-card lean fallback (0 conviction edges) uses the LEAN_EV_FLOOR tier so a
      // thin slate still surfaces a card instead of going dark. These are 0.25u, separately tracked.
      leanCandidates = computeEdgeTable(espnData, ratingsData, teamStats, consensusLookup, bankrollCtx.drawdownActive, calibrationData, pitcherData, LEAN_EV_FLOOR, weatherData, footballCtx);
      leanCandidates.sort((a, b) => b.ev - a.ev);
      leanCandidates.forEach((c, i) => { c.rank = i + 1; });
    } catch (leanErr) {
      console.error(`[v10-lean] Thin-slate re-run failed: ${leanErr.message}`);
      if (!allCandidates._pipelineError) allCandidates._pipelineError = leanErr.message;
    }
    if (leanCandidates.length > 0) {
      console.log(`[v10-lean] Thin slate — ${leanCandidates.length} lean candidate(s) cleared +3% EV; publishing as Lean plays`);
      return await buildThinSlatePicks(dateISO, dateFormatted, leanCandidates, now, pitcherData, teamStats);
    }
    const pipelineError = allCandidates._pipelineError || null;
    if (pipelineError) console.error(`[v10-health] STORING CRASH MARKER — this was NOT a quiet slate: ${pipelineError}`);
    else console.log("[v10] No edge candidates found (even at +3% floor) — storing no-plays result");
    await storePicks(dateISO, {
      date: dateISO, dateFormatted, model: MODEL_VERSION,
      pipelineError,
      picks: [], rejections: [{ matchup: "All games", side: "All markets", reason: pipelineError
        ? `⚠️ PIPELINE ERROR — edge computation crashed (${pipelineError}). This is a system failure, not a quiet slate. Check function logs.`
        : `No statistical edges exceeded minimum thresholds. ESPN: ${(espnData||[]).reduce((s,l)=>s+l.games.length,0)} games/${(espnData||[]).length} leagues. Odds: ${(oddsData||[]).reduce((s,l)=>s+l.games.length,0)} games. Ratings: ${ratingsData ? Object.keys(ratingsData.leagues||{}).length : 0} leagues. TeamStats: ${Object.keys(teamStats).length}. Consensus: ${Object.keys(consensusLookup).length} keys.` }],
      summary: { totalPicks: 0, totalStraightBets: 0, totalUnits: "0u", aplusLocks: 0, sportsCovered: [], modelVersion: MODEL_VERSION },
      edgeSummary: pipelineError
        ? "Pick generation hit a system error today — no card published. The team has been flagged."
        : "No plays today — WeBetAI found no edges exceeding minimum thresholds across all sports.",
      generatedAt: now.toISOString(),
    });
    return { statusCode: 200, body: pipelineError ? "PIPELINE ERROR (stored crash marker)" : "No edge candidates" };
  }

  // ── CANONICAL RANKING (v10.4): calibrated EV, unconditionally ──
  // Previously the EV re-sort only ran when PM/BettorEdge data happened to load, so on quiet
  // days the table stayed z-ordered — and z-scores are NOT comparable across markets (ML z
  // ≈ 0.3–0.6 vs totals z ≈ 0.1–0.3), which floated ML/F5 into the top slots. Rank on EV
  // every run; z stays a display diagnostic.
  allCandidates.sort((a, b) => ((b.ev ?? 0) - (a.ev ?? 0)) || ((b.zScore ?? 0) - (a.zScore ?? 0)));
  allCandidates.forEach((c, i) => { c.rank = i + 1; });

  // ── PHASE 2: JS LOCKS ≤3, THEN CLAUDE VERIFIES + NARRATES (v11.2) ──
  // Old path sent top-15 to Claude as primary selector (web_search max_uses 20, retry storms).
  // New path: selectDiversifiedStraights / binding YES locks FIRST in JS; Claude only sees those
  // ≤3 picks for news veto + narrative (max_uses 5, one ~180s attempt, retries 1).
  // On Claude fail: KEEP the JS-locked sides + Haiku narrate; set claudeVerified:false.
  // Do NOT call fallbackToTopCandidates (that rewrote sides).
  const candidateTable = allCandidates.slice(0, 15); // analytics / stored table (may include F5)
  const cardPool = allCandidates.filter(c => allowOnPublishedCard(c) && hasPositiveEdge(c));
  let lockedCands = selectDiversifiedStraights(cardPool, 3, 0.03);
  // Ensure locked picks have stable ranks for Claude mapping (prefer existing EV ranks)
  lockedCands.forEach((c, i) => {
    if (c.rank == null) c.rank = 9000 + i;
  });
  console.log(`[v11.2-js-lock] Locked ${lockedCands.length} diversified straight(s): ${lockedCands.map(c => `#${c.rank} ${c.side} (${c.sport}, EV ${((c.ev || 0) * 100).toFixed(1)}%)`).join(" | ") || "(none)"}`);

  function formatLockedPicksForVerify(locked, dateISO, dateFormatted) {
    let prompt = `TODAY: ${dateFormatted} (${dateISO})\n\n`;
    prompt += `JS has ALREADY locked the straight card below (${locked.length} pick(s)). Your job is VERIFY + NARRATE only.\n`;
    prompt += `Use web search sparingly to check injuries/news/starters/QB/weather. ACCEPT by default; REJECT only with material verified news.\n`;
    prompt += `If you reject a pick, do NOT invent a replacement — JS will fill the next diversified YES.\n`;
    prompt += `Return JSON with selections (accepted) and rejections (vetoed locked ranks only).\n\n`;
    // Reuse the rich per-candidate formatting by temporarily ranking locked as the table.
    prompt += formatCandidateTable(locked, dateISO, dateFormatted);
    return prompt;
  }

  async function invokeClaudeVerifier(locked, { timeoutMs, retries, label }) {
    const userMessage = formatLockedPicksForVerify(locked, dateISO, dateFormatted);
    console.log(`[v11.2-claude] ${label}: verifying ${locked.length} locked pick(s) (${userMessage.length} chars, timeout=${timeoutMs}ms, retries=${retries}, max_uses=5)`);
    const response = await anthropicFetch({
      model: "claude-sonnet-4-6",
      max_tokens: 6000,
      temperature: 0.2,
      system: [{ type: "text", text: THE_LOCK_V10_SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
      messages: [{ role: "user", content: userMessage }],
    }, { timeoutMs, retries });
    if (!response || !response.ok) {
      console.error(`[v11.2-claude] ${label} unavailable (${response ? "HTTP " + response.status : "no response after retries"})`);
      return { ok: false, reason: response ? `HTTP ${response.status}` : "timeout/abort" };
    }
    const result = await response.json();
    console.log(`[v11.2-claude] ${label} response received, stop_reason:`, result.stop_reason);
    let rawText = "";
    for (const block of result.content) {
      if (block.type === "text") rawText += block.text;
    }
    try {
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error("No JSON in Claude response");
      let claudeOutput;
      try { claudeOutput = JSON.parse(jsonMatch[0]); }
      catch (e) {
        const fixed = jsonMatch[0].replace(/,\s*}/g, "}").replace(/,\s*]/g, "]").replace(/[\x00-\x1F\x7F]/g, " ");
        claudeOutput = JSON.parse(fixed);
      }
      return { ok: true, claudeOutput, rawText };
    } catch (parseErr) {
      console.error(`[v11.2-claude] ${label} JSON parse failed: ${parseErr.message}`);
      return { ok: false, reason: `parse: ${parseErr.message}`, rawText };
    }
  }

  function mapSelectionsOntoLocked(locked, claudeSelections) {
    const byRank = new Map();
    const bySide = new Map();
    for (const sel of (claudeSelections || [])) {
      if (sel && sel.candidateRank != null) byRank.set(sel.candidateRank, sel);
    }
    // Also index by side via locked ranks present in selections
    for (const c of locked) {
      const sel = byRank.get(c.rank);
      if (sel) bySide.set(c.side, sel);
    }
    return locked.map((c, i) => {
      const sel = byRank.get(c.rank) || bySide.get(c.side);
      if (sel) return { ...sel, candidateRank: c.rank };
      return {
        candidateRank: c.rank,
        adjustedUnits: null,
        unitAdjustmentReason: "",
        coreReasoning: "",
        whatLoses: "",
        dataVerified: "js-locked — Claude did not return a selection row; Haiku/fact narrate may fill",
        clvExpectation: "",
      };
    });
  }

  let claudeVerified = false;
  let claudeOutput = { selections: [], rejections: [], edgeSummary: "" };
  let rawText = "";
  const genuineRejectedSides = new Set();

  try {
    if (lockedCands.length === 0) {
      console.log("[v11.2-js-lock] No card-eligible diversified YES after F5 gate / floors — continuing to lean/no-play paths via empty picks");
    } else {
      const verifier = await invokeClaudeVerifier(lockedCands, { timeoutMs: 180000, retries: 1, label: "verify(locked≤3)" });
      if (verifier.ok) {
        claudeVerified = true;
        claudeOutput = verifier.claudeOutput || claudeOutput;
        rawText = verifier.rawText || "";
        for (const r of (claudeOutput.rejections || [])) {
          const reason = String(r.reason || "");
          if (/^not selected|^lower edge|^below lean/i.test(reason)) continue;
          const c = lockedCands.find(x => x.rank === r.candidateRank)
            || candidateTable.find(x => x.rank === r.candidateRank);
          if (c && c.side) {
            genuineRejectedSides.add((c.side || "").toLowerCase().trim());
            console.log(`[v11.2-claude] News veto: ${c.side} — ${reason}`);
          }
        }
        if (genuineRejectedSides.size > 0) {
          const refillPool = cardPool.filter(c => !genuineRejectedSides.has((c.side || "").toLowerCase().trim()));
          const refilled = selectDiversifiedStraights(refillPool, 3, 0.03);
          refilled.forEach((c, i) => { if (c.rank == null) c.rank = 9100 + i; });
          console.log(`[v11.2-js-lock] After ${genuineRejectedSides.size} veto(es), refilled to ${refilled.length}: ${refilled.map(c => c.side).join(" | ")}`);
          lockedCands = refilled;
        }
      } else {
        console.error(`[v11.2-claude] Verifier aborted (${verifier.reason}) — keeping JS-locked sides + Haiku narrate (claudeVerified:false)`);
        rawText = verifier.rawText || "";
      }
    }

    // Build picks from JS-locked sides; map Claude narratives/unit cuts when verified.
    const selections = mapSelectionsOntoLocked(lockedCands, claudeOutput.selections || []);
    let picks = lockedCands.length
      ? buildFinalPicks(lockedCands, selections, allCandidates, bankrollCtx.drawdownActive)
      : [];

    if (!claudeVerified && picks.length > 0) {
      // Ensure Haiku path sees empty/placeholder narratives as needing regen
      for (const p of picks) {
        if (!p.coreReasoning) {
          p.coreReasoning = "Auto-generated from deterministic model — Claude narrative unavailable.";
          p.dataVerified = "js-locked; claudeVerified:false";
        }
      }
      await validateAndEnhanceNarratives(picks, process.env.ANTHROPIC_API_KEY);
    }

    // Build rejections from Claude vetoes + non-selected analytics candidates
    const selectedSides = new Set(picks.map(p => p.pick));
    const selectedRanks = new Set(lockedCands.map(c => c.rank));

    const rejections = [];
    for (const r of (claudeOutput.rejections || [])) {
      const c = lockedCands.find(x => x.rank === r.candidateRank)
        || candidateTable.find(x => x.rank === r.candidateRank);
      rejections.push({
        matchup: c ? c.matchup : `Candidate #${r.candidateRank}`,
        side: c ? c.side : "N/A",
        reason: r.reason || "No reason given",
      });
    }
    for (const c of allCandidates.slice(0, 15)) {
      const gateReason = publishedCardRejectionReason(c);
      if (gateReason) {
        if (!rejections.find(r => r.side === c.side)) {
          rejections.push({ matchup: c.matchup, side: c.side, reason: gateReason });
        }
        continue;
      }
      if (!selectedSides.has(c.side) && !rejections.find(r => r.side === c.side)) {
        rejections.push({ matchup: c.matchup, side: c.side, reason: "Not selected — lower edge priority / diversification." });
      }
    }

    // ── LEAN TIER TOP-UP (v11.9 — ALWAYS fill to 3 straights; parlays need a full card) ──
    if (shouldLeanPadToThree(picks.length)) {
      const needed = 3 - picks.length;
      const pickedGames = new Set(picks.map(p => matchupKey(p.matchup)));
      const rejectedSides = new Set(
        (claudeOutput.rejections || []).map(r => {
          const c = candidateTable.find(x => x.rank === r.candidateRank);
          return c ? (c.side || '').toLowerCase().trim() : '';
        }).filter(Boolean)
      );
      for (const s of genuineRejectedSides) rejectedSides.add(s);
      try {
        const leanAll = computeEdgeTable(espnData, ratingsData, teamStats, consensusLookup, bankrollCtx.drawdownActive, calibrationData, pitcherData, LEAN_EV_FLOOR, weatherData, footballCtx);
        leanAll.sort((a, b) => b.ev - a.ev);
        const leanFloorFor = (c) => {
          if (isFootballSport(c.sport)) return sportEvFloor(c.sport, 0.03); // never below sport floor
          if (c.sport === "MLB") return Math.max(LEAN_EV_FLOOR, MLB_LEAN_EV_FLOOR);
          return LEAN_EV_FLOOR;
        };
        const leanSelected = [];
        const leanDeferred = [];
        for (const c of leanAll) {
          if (!allowOnPublishedCard(c) || !hasPositiveEdge(c)) continue;
          // v11.9.1: allow football/NBA/NHL leans to fill thin MLB midweeks
          if (c.ev < leanFloorFor(c)) continue;
          if ((c.coverProb || 0) < sportCoverFloor(c.sport)) continue;
          if (!passesPredClvGate(c) || !passesCfbBlowoutGate(c)) continue;
          if (rejectedSides.has((c.side || '').toLowerCase().trim())) continue;
          if (pickedGames.has(matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam)))) continue;
          if (picks.find(p => p.pick === c.side) || leanSelected.find(x => x.side === c.side)) continue;
          const dir = mlbTotalDirection(c);
          const already = picks.concat(leanSelected).map(x => ({
            sport: x.sport || c.sport, market: x.betType || x.market, side: x.pick || x.side,
          }));
          if (SOFT_DIVERSIFY_MLB_TOTALS && dir && countSameDirMlbTotals(already, dir) >= 1) {
            leanDeferred.push(c);
            continue;
          }
          leanSelected.push(c);
          if (leanSelected.length >= needed) break;
        }
        for (const c of leanDeferred) {
          if (leanSelected.length >= needed) break;
          leanSelected.push(c);
        }
        const topUps = leanSelected.slice(0, needed);
        if (topUps.length > 0) {
          console.log(`[v11.6-lean-topup] Adding ${topUps.length} lean pick(s) — card had only ${picks.length} conviction YES`);
          for (const c of topUps) {
            const oddsStr = c.odds > 0 ? `+${c.odds}` : `${c.odds}`;
            const u = LEAN_UNITS;
            picks.push({
              pick: c.side, sport: c.sport, matchup: c.matchup || formatMatchup(c.awayTeam, c.homeTeam),
              betType: c.market, odds: oddsStr, units: `${u}u`,
              rating: 'Lean', confidence: 'lean', thinSlate: true,
              coverProb: `${(typeof c.coverProb === 'number' ? c.coverProb * 100 : parseFloat(c.coverProb) * 100 || 50).toFixed(0)}%`,
              evRaw: typeof c.ev === 'number' ? c.ev : null,
              winProbability: `${(typeof c.coverProb === 'number' ? c.coverProb * 100 : parseFloat(c.coverProb) * 100 || 50).toFixed(0)}%`,
              edgePct: `${(c.ev * 100).toFixed(1)}%`,
              modelEdge: `Model edge: ${c.edge.toFixed(1)} pts. EV: +${(c.ev * 100).toFixed(1)}%.`,
              coreReasoning: 'Lean play — statistical edge below conviction threshold. Claude verified no disqualifying news.',
              dataVerified: 'lean-tier',
              clvExpectation: 'Minimal line movement expected.',
              zScore: c.zScore || 0, homeTeam: c.homeTeam, awayTeam: c.awayTeam,
              commenceTime: c.commenceTime || '',
            });
            pickedGames.add(matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam)));
          }
        } else {
          console.log(`[v11.6-lean-topup] No lean candidates available to fill ${needed} slot(s)`);
        }
      } catch (leanErr) {
        console.error(`[v11.6-lean-topup] Failed: ${leanErr.message}`);
      }
    }

    // ── FINAL SAME-GAME DE-CORRELATION ──
    // The lean top-up + thin-slate paths run AFTER the in-selection dedup, so they can reintroduce a
    // second pick from a game already on the card (e.g. Team ML + that game's Over — positively
    // correlated). Never publish two picks from the same matchup: keep the first (higher-conviction).
    {
      const seenM = new Set();
      for (let i = 0; i < picks.length; i++) {
        const m = matchupKey(picks[i].matchup);
        if (!m) continue;
        if (seenM.has(m)) { console.log(`[v10-decorr] Dropping same-game pick "${picks[i].pick}" — ${m} already on card`); picks.splice(i, 1); i--; continue; }
        seenM.add(m);
        // Canonicalize published matchup
        if (picks[i].awayTeam && picks[i].homeTeam) picks[i].matchup = formatMatchup(picks[i].awayTeam, picks[i].homeTeam);
        else if (picks[i].matchup) picks[i].matchup = picks[i].matchup.replace(/\s+(?:vs\.?|at)\s+/gi, " @ ");
      }
    }

    if (picks.length < 3) {
      rejections.push({
        matchup: "Card fill",
        side: "noFill",
        reason: `Only ${picks.length} candidate(s) cleared sport EV/coverProb floors after verification — not padding weak legs.`,
      });
    }

    // ── NARRATIVE FACT-GATE (v10.4.6) ──
    // The pick NUMBERS are unhallucinatable (all from the deterministic candidate). This closes the
    // remaining gap: the conviction PROSE is Claude's live web-search text. Verify its checkable
    // claims (starter ERAs) against the ESPN/StatsAPI values the pipeline already holds; a claim
    // matching neither starter is flagged so its narrative is regenerated from the verified fact
    // sheet (no web search). Deterministic detection against MEASURED data — never an LLM judging
    // an LLM. A false flag is harmless (the pick just gets the fact-grounded narrative instead).
    for (const p of picks) {
      if (p.thinSlate) continue; // leans are already fact-grounded below
      const chk = verifyNarrativeFacts(p, pitcherData, teamStats);
      const wrongDir = narrativeArguesAgainstPick(p);
      if (!chk.ok || wrongDir) {
        p._factFlag = true;
        const reason = [!chk.ok ? `fact mismatch (${chk.issues.join('; ')})` : '', wrongDir ? 'narrative argues against the pick' : ''].filter(Boolean).join(' + ');
        console.log(`[v10-factgate] ${p.pick}: ${reason} — regenerating from verified facts`);
      }
    }

    // ── FACT-GROUNDED NARRATION + FULL-CARD SUMMARIES (shared helper) ──
    // Leans AND any fact-flagged conviction picks are (re)narrated here from the model's own
    // ESPN/StatsAPI facts (no web_search). Overwrites the full-card edgeSummary + adds insights.
    let insightsText = "";
    {
      const s = await narrateAndSummarize(picks, pitcherData, teamStats, dateFormatted, { narrateAll: false });
      if (s.edgeSummary) claudeOutput.edgeSummary = s.edgeSummary;
      if (s.insights) insightsText = s.insights;
    }

    // Belt-and-suspenders: if regeneration didn't clear a flagged narrative (e.g. the narration
    // call failed), never publish the unverified claim — replace it with an honest model-edge line.
    for (const p of picks) {
      if (!p._factFlag) continue;
      if (!verifyNarrativeFacts(p, pitcherData, teamStats).ok) {
        p.coreReasoning = `WeBetAI's model rates ${p.pick} at a ${p.edgePct} calibrated edge (${p.modelEdge}). Sized by expected value. A supporting detail could not be verified against the model's data feed and was withheld.`;
        p.dataVerified = 'Model-computed edge; narrative auto-verified against ESPN/StatsAPI.';
        console.log(`[v10-factgate] ${p.pick}: regen did not clear the mismatch — replaced with a verified model-edge narrative`);
      }
    }

    // Build model projections snapshot
    const modelProjections = {};
    for (const c of allCandidates) {
      const key = c.matchup;
      if (!modelProjections[key]) {
        modelProjections[key] = {
          homeWinProb: c.homeWinProb,
          projSpread: c.market === "Total" ? undefined : c.modelProjection,
          projTotal: c.market === "Total" ? c.modelProjection : undefined,
          projMethod: c.projMethod,
          homeElo: c.homeElo, awayElo: c.awayElo,
          homeRest: c.homeRest, awayRest: c.awayRest,
        };
      }
      if (c.market === "Total") modelProjections[key].projTotal = c.modelProjection;
      else modelProjections[key].projSpread = c.modelProjection;
    }

    // ── Narrative quality gate: ensure every pick has proper journalistic context ──
    await validateAndEnhanceNarratives(picks, process.env.ANTHROPIC_API_KEY);

    // Final card order: calibrated EV descending (v10.4 — z is not cross-market comparable)
    picks.sort((a, b) => ((b.evRaw ?? 0) - (a.evRaw ?? 0)) || ((b.zScore || 0) - (a.zScore || 0)));

    const finalTotalUnits = picks.reduce((s, p) => s + parseFloat(p.units), 0);
    const sportsCovered = [...new Set(picks.map(p => p.sport))];

    const picksData = {
      date: dateISO,
      dateFormatted,
      model: MODEL_VERSION,
      picks,
      rejections,
      edgeSummary: claudeOutput.edgeSummary || "",
      insights: insightsText || "",
      summary: {
        totalPicks: picks.length,
        totalStraightBets: picks.length,
        totalUnits: `${finalTotalUnits.toFixed(1)}u`,
        aplusLocks: picks.filter(p => p.rating === "A+").length,
        sportsCovered,
        modelVersion: MODEL_VERSION,
      },
      generatedAt: now.toISOString(),
      parlayLegs: buildCorrelatedParlay(picks, allCandidates, rejections),
      sgps: [],
      modelProjections,
      edgeCandidatesCount: allCandidates.length,
      claudeVerified,
      fallback: false,
      candidateTable: candidateTable.map(c => ({
        rank: c.rank,
        sport: c.sport,
        side: c.side,
        market: c.market,
        odds: c.odds,
        modelProjection: c.modelProjection,
        consensusLine: c.consensusLine,
        edge: c.edge,
        coverProb: c.coverProb,
        ev: c.ev,
        kellyUnits: c.kellyUnits,
        matchup: c.matchup,
        commenceTime: c.commenceTime,
        zScore: c.zScore,
        qbNote: c.qbNote || "",
        projMethod: c.projMethod || "",
        selected: selectedRanks.has(c.rank),
      })),
    };

    // Store thinking text if present
    const jsonStart = rawText.indexOf('{');
    if (jsonStart > 50) {
      picksData.thinkingText = rawText.substring(0, jsonStart).trim();
    }

    await storePicks(dateISO, picksData);
    console.log(`[v10] SUCCESS: ${picks.length} picks for ${dateISO}`);
    return { statusCode: 200, body: "OK" };

  } catch (err) {
    console.error(`[v11.2-claude] Fatal verifier error: ${err.message} — attempting to keep JS-locked card with claudeVerified:false`);
    try {
      const emergencyPool = (allCandidates || []).filter(c => allowOnPublishedCard(c) && hasPositiveEdge(c));
      const emergencyLocked = selectDiversifiedStraights(emergencyPool, 3, 0.03);
      emergencyLocked.forEach((c, i) => { if (c.rank == null) c.rank = 9200 + i; });
      const emergencySels = emergencyLocked.map(c => ({
        candidateRank: c.rank, coreReasoning: "Auto-generated from deterministic model — Claude narrative unavailable.",
        whatLoses: "", dataVerified: "js-locked; claudeVerified:false (fatal verifier error)", clvExpectation: "",
      }));
      let emergencyPicks = emergencyLocked.length
        ? buildFinalPicks(emergencyLocked, emergencySels, allCandidates, false)
        : [];
      if (emergencyPicks.length) await validateAndEnhanceNarratives(emergencyPicks, process.env.ANTHROPIC_API_KEY);
      const summaries = await narrateAndSummarize(emergencyPicks, pitcherData, teamStats, dateFormatted, { narrateAll: true });
      const totalUnits = emergencyPicks.reduce((s, p) => s + parseFloat(p.units), 0);
      await storePicks(dateISO, {
        date: dateISO, dateFormatted, model: MODEL_VERSION,
        picks: emergencyPicks,
        rejections: [{ matchup: "Claude", side: "verifier", reason: `Verifier fatal: ${err.message}` }],
        edgeSummary: summaries.edgeSummary || "WeBetAI locked today's card from the statistical model; live news verification was unavailable.",
        insights: summaries.insights || "",
        summary: { totalPicks: emergencyPicks.length, totalStraightBets: emergencyPicks.length, totalUnits: `${totalUnits.toFixed(1)}u`, aplusLocks: 0, sportsCovered: [...new Set(emergencyPicks.map(p => p.sport))], modelVersion: MODEL_VERSION },
        generatedAt: now.toISOString(),
        parlayLegs: buildCorrelatedParlay(emergencyPicks, allCandidates, []),
        sgps: [],
        claudeVerified: false,
        fallback: false,
      });
      return { statusCode: 200, body: "JS-lock OK (claudeVerified:false)" };
    } catch (e2) {
      console.error(`[v11.2-claude] Emergency JS-lock store failed: ${e2.message}`);
      return await fallbackToTopCandidates(dateISO, dateFormatted, (allCandidates || []).filter(allowOnPublishedCard).slice(0, 15), allCandidates, now, pitcherData, teamStats);
    }
  }
};

// ── Fallback: if Claude fails, use top 3 candidates with auto-generated narrative ──
// ── THIN-SLATE LEAN PICKS (Option B) ──
// Builds low-stake "Lean" plays from candidates that cleared the +3% EV floor but
// not the +8% conviction bar. Lean picks publish at 0.25u, graded "Lean", flagged
// thinSlate:true so the results tracker scores them separately from the conviction
// book. The parlay (if any) is also sized at the lean amount, per spec.
const LEAN_UNITS = 0.25;
// Two-tier EV floor: conviction = sport floors via computeEdgeTable(0.03+). Lean backfill uses
// LEAN_EV_FLOOR for non-MLB/non-football; MLB leans require MLB_LEAN_EV_FLOOR (1.5%); football
// leans never go below sportEvFloor. Skip lean fill when a football YES is already on the card.
const LEAN_EV_FLOOR = 0.015;
const MLB_LEAN_EV_FLOOR = 0.015; // align with Alpha lean contract 1.5%
// Keep at most one candidate per matchup (game): prefer a validated full-game pick over an F5 leg, then
// higher EV. The deterministic fallback paths select top-N directly (no in-selection dedup), so without
// this they could publish a full-game + F5 pick from the same game (positively correlated).
// Publishable only if BOTH the EV and the calibrated edge (coverProb − implied) are positive.
// The deterministic paths (fallback, thin-slate, lean top-up) skip buildFinalPicks' validation
// layer, so without this pre-filter a post-adjustment negative-edge candidate can ship
// (2026-07-29: Athletics +1.5 published at -0.0% edge with a stale +3.0% EV).
function hasPositiveEdge(c) {
  return typeof c.ev === "number" && c.ev > 0 &&
    typeof c.coverProb === "number" && c.odds != null &&
    (c.coverProb - impliedProb(c.odds)) > 0;
}

function dedupeCandidatesByGame(cands) {
  const byGame = new Map();
  const score = (c) => (c.source === "F5" ? 0 : 1e6) + (typeof c.ev === "number" ? c.ev : 0);
  for (const c of (cands || [])) {
    const key = matchupKey(c.matchup || formatMatchup(c.awayTeam, c.homeTeam));
    if (!key) continue;
    // Keep canonical Away @ Home on the candidate for downstream uniqueness.
    if (c.awayTeam && c.homeTeam) c.matchup = formatMatchup(c.awayTeam, c.homeTeam);
    const prev = byGame.get(key);
    if (!prev || score(c) > score(prev)) byGame.set(key, c);
  }
  // v10.4: deterministic selection ranks on calibrated EV (z is not cross-market comparable)
  return [...byGame.values()].sort((a, b) => ((b.ev ?? 0) - (a.ev ?? 0)) || ((b.zScore || 0) - (a.zScore || 0)));
}

// ── Shared: fact-grounded narration + full-card summaries (DISPLAY-ONLY) ──
// Narrates picks from the model's OWN already-fetched ESPN/StatsAPI facts (starter ERA/FIP,
// records) via a fast no-web_search Claude call, and returns a full-card {edgeSummary, insights}.
// narrateAll=false → only thinSlate leans (main path; conviction picks are already web-searched);
// narrateAll=true → every pick (fallback + thin-slate paths, where nothing was web-searched).
// Never mutates selection or sizing — only writes text fields. Returns {'',''} on any failure.
// ── Narrative fact verification (v10.4.6) ──
// Returns {ok, issues}. Deterministically checks the checkable claims in a conviction narrative
// against the pipeline's authoritative data. Currently: MLB starter ERAs — an "X.XX ERA" figure
// in the prose must be within tolerance of one of the two starters' real ERA or FIP; otherwise it
// is a fabricated/mis-attributed stat. Extend with more checks over time; kept conservative so a
// false positive only swaps in the (still-good) fact-grounded narrative.
function verifyNarrativeFacts(pick, pitcherData, teamStats) {
  if (!pick) return { ok: true, issues: [] };
  if (isFootballSport(pick.sport)) {
    const text = `${pick.coreReasoning || ''} ${pick.dataVerified || ''} ${pick.whatLoses || ''}`;
    const issues = [];
    if (/\bFIP\b|\bERA\b|starting pitcher|run line/i.test(text)) {
      issues.push("Football narrative used baseball starter/FIP language");
    }
    return { ok: issues.length === 0, issues };
  }
  if (pick.sport !== 'MLB') return { ok: true, issues: [] };
  const issues = [];
  const text = `${pick.coreReasoning || ''} ${pick.dataVerified || ''} ${pick.whatLoses || ''}`;
  let away = pick.awayTeam, home = pick.homeTeam;
  if (!away || !home) {
    const parts = (pick.matchup || '').split(/\s+(?:@|vs\.?|at)\s+/i).map(s => s.trim());
    if (parts.length >= 2) { away = parts[0]; home = parts[1]; }
  }
  const authEras = [];
  for (const t of [away, home]) {
    if (!t || !pitcherData) continue;
    const pd = pitcherData[t] || (typeof pitcherForGame === 'function' ? pitcherForGame(pitcherData, t, pick.commenceTime) : null);
    if (pd) { if (typeof pd.era === 'number') authEras.push(pd.era); if (typeof pd.fip === 'number') authEras.push(pd.fip); }
  }
  if (authEras.length) {
    for (const m of text.matchAll(/(\d\.\d{2})\s*ERA/gi)) {
      const claimed = parseFloat(m[1]);
      if (!authEras.some(a => Math.abs(a - claimed) <= 0.25)) {
        issues.push(`ERA ${claimed} matches no starter (auth: ${authEras.map(a => a.toFixed(2)).join(', ')})`);
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

// v10.4.7: does the conviction narrative argue for the OPPONENT's side? Same heuristic as
// fixNarrativeEdge (opponent last-name mentioned meaningfully more than the picked team) but this
// one ACTS: a true result flags the pick so its narrative is regenerated from the fact sheet.
// Team-based picks only (ML / spread / run line / puck line); totals direction isn't mention-based.
function narrativeArguesAgainstPick(pick) {
  const side = pick.pick || '';
  if (/(Over|Under)/i.test(side)) return false;
  let away = pick.awayTeam, home = pick.homeTeam;
  if (!away || !home) { const parts = (pick.matchup || '').split(/\s+(?:@|vs\.?|at)\s+/i).map(s => s.trim()); if (parts.length >= 2) { away = parts[0]; home = parts[1]; } }
  if (!away || !home) return false;
  const homeLast = (home.split(' ').pop() || '').toLowerCase();
  const awayLast = (away.split(' ').pop() || '').toLowerCase();
  const sideLower = side.toLowerCase();
  const picked = sideLower.includes(homeLast) ? home : sideLower.includes(awayLast) ? away : null;
  if (!picked) return false;
  const opponent = picked === home ? away : home;
  const text = (pick.coreReasoning || '').toLowerCase();
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cnt = (name) => { const last = (name.split(' ').pop() || '').toLowerCase(); return last ? (text.match(new RegExp('\\b' + esc(last) + '\\b', 'g')) || []).length : 0; };
  return cnt(opponent) > cnt(picked) + 1;
}

async function narrateAndSummarize(picks, pitcherData, teamStats, dateFormatted, { narrateAll = false } = {}) {
  const out = { edgeSummary: "", insights: "" };
  try {
    if (!Array.isArray(picks) || picks.length === 0 || !process.env.ANTHROPIC_API_KEY) return out;
    pitcherData = pitcherData || {}; teamStats = teamStats || {};
    const shouldNarrate = (p) => narrateAll || p.thinSlate || p._factFlag;
    const toNarrate = picks.filter(shouldNarrate).length;
    if (toNarrate === 0) return out;
    const teamsOf = (p) => {
      if (p.awayTeam && p.homeTeam) return [p.awayTeam, p.homeTeam];
      const parts = (p.matchup || '').split(/\s+(?:@|vs\.?)\s+/i).map(s => s.trim());
      return parts.length >= 2 ? [parts[0], parts[1]] : [null, null];
    };
    const factSheet = picks.map((p, i) => {
      const write = shouldNarrate(p);
      const head = `Pick ${i + 1}${write ? ' [WRITE NARRATIVE]' : ' [already narrated — summarize only]'}: ${p.pick} ${p.odds} | ${p.units} | ${p.sport} ${p.betType || ''} | ${p.matchup}`;
      if (!write) return `${head}\n   Thesis: ${(p.coreReasoning || '').slice(0, 220)}`;
      const [away, home] = teamsOf(p);
      const facts = [];
      if (p.sport === 'MLB') {
        const ap = pitcherData[away], hp = pitcherData[home];
        if (ap && ap.pitcher && ap.pitcher !== 'Unknown') facts.push(`${away} SP ${ap.pitcher} (${ap.era != null ? ap.era + ' ERA' : 'ERA n/a'}${ap.fip != null ? ', ' + ap.fip + ' FIP' : ''})`);
        if (hp && hp.pitcher && hp.pitcher !== 'Unknown') facts.push(`${home} SP ${hp.pitcher} (${hp.era != null ? hp.era + ' ERA' : 'ERA n/a'}${hp.fip != null ? ', ' + hp.fip + ' FIP' : ''})`);
      }
      if (isFootballSport(p.sport) && p.qbNote) facts.push(`QB: ${p.qbNote}`);
      const as = teamStats[away], hs = teamStats[home];
      const runLabel = p.sport === 'MLB' ? 'R/G' : 'PPG';
      if (as) facts.push(`${away} ${as.recordTotal || ''}${as.pointsPerGame != null ? ', ' + as.pointsPerGame + ' ' + runLabel : ''}`.trim());
      if (hs) facts.push(`${home} ${hs.recordTotal || ''}${hs.pointsPerGame != null ? ', ' + hs.pointsPerGame + ' ' + runLabel : ''}`.trim());
      if (p.modelEdge) facts.push(p.modelEdge);
      if (p.venue) facts.push(`venue ${p.venue}`);
      return `${head}${facts.length ? '\n   Facts: ' + facts.join(' | ') : ''}`;
    }).join('\n');

    const narrSys = `You are WeBetAI's sharp sports-betting analyst. Use ONLY the verified facts provided below — do NOT invent player names, stats, injuries, records, or venues beyond what is given. For each pick marked [WRITE NARRATIVE] return:
- coreReasoning: 3-4 specific sentences citing the provided starters/records/edge, explaining WHY WeBetAI favors this exact side. Plain English, no stat abbreviations (ORtg/DVOA/ATS). Never restate the odds or EV numbers (shown separately). Say "WeBetAI", never "the model".
- whatLoses: one sentence — the concrete scenario that beats this pick.
- dataVerified: one sentence naming the specific facts used (starters, records).
- clvExpectation: one sentence on expected line movement.
Do NOT rewrite [already narrated] picks; only use their thesis for the summaries.
ALSO return two card-level summaries covering ALL picks (NEVER say "lone edge" when there is more than one pick):
- edgeSummary: 2-3 confident, specific sentences on the strongest theme tying the card together, referencing the actual games.
- insights: 2-3 analytical sentences — why these markets/sides, how the slate shaped the card, and the sizing logic (full-unit conviction vs 0.25u leans).
Return ONLY valid JSON: { "narratives": [{ "pickIndex": 1, "coreReasoning": "...", "whatLoses": "...", "dataVerified": "...", "clvExpectation": "..." }], "edgeSummary": "...", "insights": "..." }`;

    const nr = await anthropicFetch({
      model: "claude-sonnet-4-6", max_tokens: 3000, temperature: 0.3,
      system: [{ type: "text", text: narrSys, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: `Today's final card (${dateFormatted}):\n${factSheet}\n\nReturn the JSON.` }],
    }, { timeoutMs: 45000, retries: 2 });

    if (nr && nr.ok) {
      const nd = await nr.json();
      let ntext = "";
      for (const b of (nd.content || [])) { if (b.type === "text") ntext += b.text; }
      const jm = ntext.match(/\{[\s\S]*\}/);
      if (jm) {
        let parsed;
        try { parsed = JSON.parse(jm[0]); }
        catch (e2) { parsed = JSON.parse(jm[0].replace(/,\s*}/g, '}').replace(/,\s*]/g, ']').replace(/[\x00-\x1F\x7F]/g, ' ')); }
        for (const n of (parsed.narratives || [])) {
          const idx = (n.pickIndex || 1) - 1;
          if (idx >= 0 && idx < picks.length && shouldNarrate(picks[idx])) {
            if (n.coreReasoning && n.coreReasoning.length > 30) picks[idx].coreReasoning = n.coreReasoning;
            if (n.whatLoses && n.whatLoses.length > 10) picks[idx].whatLoses = n.whatLoses;
            if (n.dataVerified && n.dataVerified.length > 10) picks[idx].dataVerified = n.dataVerified;
            if (n.clvExpectation && n.clvExpectation.length > 5) picks[idx].clvExpectation = n.clvExpectation;
          }
        }
        if (parsed.edgeSummary && parsed.edgeSummary.length > 20) out.edgeSummary = parsed.edgeSummary;
        if (parsed.insights && parsed.insights.length > 20) out.insights = parsed.insights;
        console.log(`[v10-narr] Fact-grounded narratives for ${toNarrate} pick(s) + summaries (narrateAll=${narrateAll})`);
      }
    } else {
      console.log('[v10-narr] narration call failed — keeping existing narratives/summary');
    }
  } catch (e) {
    console.error(`[v10-narr] non-fatal: ${e.message}`);
  }
  return out;
}

async function buildThinSlatePicks(dateISO, dateFormatted, leanCandidates, now, pitcherData, teamStats) {
  console.log(`[v10-lean] Building thin-slate Lean card from ${leanCandidates.length} candidate(s)`);
  const top = selectDiversifiedStraights((leanCandidates || []).filter(c => {
    if (!hasPositiveEdge(c)) return false;
    if (c.sport === "MLB" && c.ev < MLB_LEAN_EV_FLOOR) return false;
    if (isFootballSport(c.sport) && c.ev < sportEvFloor(c.sport, 0.03)) return false;
    return true;
  }), 3, LEAN_EV_FLOOR);
  const picks = top.map(c => {
    const isF5 = (c.market || '').startsWith('F5');
    const isF5Total = c.market === 'F5 Total';
    const isML = (c.market || '').toLowerCase().includes('moneyline');   // matches "moneyline" + "F5 Moneyline" → win-% sentence, not run-margin
    const isTotal = (c.market || '').toLowerCase().includes('total');   // matches "Total" + "F5 Total"
    const edgePctVal = ((c.coverProb - impliedProb(c.odds)) * 100).toFixed(1);
    const scoreUnit = c.sport === 'NHL' ? 'goal' : c.sport === 'MLB' ? 'run' : 'point';

    let reasoning;
    if (isF5) {
      reasoning = `Thin slate — no conviction edge today. WeBetAI's first-five-innings model finds a ${edgePctVal}% edge on ${c.side}, the starter-vs-starter window before the bullpens enter. Unvalidated market, so it's capped and sized down to a small Lean play.`;
    } else if (isML) {
      reasoning = `Thin slate — no conviction edge today. WeBetAI's model gives ${c.side.replace(' ML', '')} a ${c.modelProjection}% win probability vs the market's implied ${c.consensusLine}% (a ${edgePctVal}% edge) — enough to clear the +3% lean threshold but below the conviction bar, so it's sized down to a small Lean play.`;
    } else if (isTotal) {
      reasoning = `Thin slate — no conviction edge today. WeBetAI projects ${c.modelProjection} total ${scoreUnit}s, ${c.edge} ${scoreUnit}s ${c.side.includes('Over') ? 'above' : 'below'} the line of ${c.consensusLine} (a ${edgePctVal}% edge). Clears the +3% lean threshold but below conviction — published as a small Lean play.`;
    } else {
      reasoning = `Thin slate — no conviction edge today. WeBetAI projects a ${Math.abs(c.modelProjection)}-${scoreUnit} margin vs the line of ${c.consensusLine} (a ${c.edge}-${scoreUnit}, ${edgePctVal}% edge). Clears the +3% lean threshold but below conviction — published as a small Lean play.`;
    }

    const modelEdgeStr = isF5
      ? `F5 model edge: ${edgePctVal}% (first five innings, starter-driven)`
      : isML
      ? `Model Win Prob: ${c.modelProjection}%, Implied: ${c.consensusLine}%, Edge: ${edgePctVal}%`
      : `Model: ${c.modelProjection}, Line: ${c.consensusLine}, Edge: ${c.edge} ${scoreUnit}s`;

    return {
      sport: c.sport,
      matchup: formatMatchup(c.awayTeam, c.homeTeam),
      pick: c.side,
      betType: c.market,
      odds: `${c.odds > 0 ? '+' : ''}${c.odds}`,
      rating: "Lean",
      confidence: ratingToConfidence("Lean"),
      units: `${LEAN_UNITS}u`,
      thinSlate: true,
      ev: `${(c.ev * 100).toFixed(1)}%`,
      evRaw: c.ev,
      edgePct: `${edgePctVal}%`,
      edgePoints: c.edge,
      coverProb: `${(c.coverProb * 100).toFixed(0)}%`,
      zScore: c.zScore,
      kellyCalc: c.kellyCalcStr,
      winProbability: `${(c.coverProb * 100).toFixed(0)}%`,
      coreReasoning: reasoning,
      whatLoses: isF5
        ? (isF5Total
            ? `The first five innings ${c.side.includes('Over') ? 'stay under' : 'go over'} the posted run total.`
            : `${c.side.replace(/ F5 ML$/, '').replace(/ [+-][\d.]+ \(F5\)$/, '')} trails after five innings.`)
        : isML
        ? `${c.side.replace(' ML', '')} loses the game outright.`
        : isTotal
        ? `The game ${c.side.includes('Over') ? 'stays under' : 'goes over'} the total.`
        : `The opponent covers the spread.`,
      dataVerified: "Thin-slate Lean play — auto-generated from the deterministic model at the +3% EV floor.",
      clvExpectation: "Lower-conviction edge; monitor for line movement.",
      modelEdge: modelEdgeStr,
      commenceTime: c.commenceTime || "",
      source: c.source || "full-game",
    };
  });

  await validateAndEnhanceNarratives(picks, process.env.ANTHROPIC_API_KEY);
  picks.sort((a, b) => (b.zScore || 0) - (a.zScore || 0));

  // Fact-grounded narratives + full-card summaries (all picks are leans here → narrateAll)
  const summaries = await narrateAndSummarize(picks, pitcherData, teamStats, dateFormatted, { narrateAll: true });

  // Lean parlay — sized at the lean amount (0.25u) per spec
  let parlayLegs = [];
  if (leanCandidates.length >= 3) {
    parlayLegs = buildCorrelatedParlay(picks, leanCandidates, []).map(p => ({ ...p, units: `${LEAN_UNITS}u`, thinSlate: true }));
  }

  const totalUnits = picks.reduce((s, p) => s + parseFloat(p.units), 0);
  const picksData = {
    date: dateISO, dateFormatted, model: MODEL_VERSION,
    picks,
    rejections: [
      ...leanCandidates.filter(c => publishedCardRejectionReason(c)).slice(0, 8).map(c => ({ matchup: c.matchup, side: c.side, reason: publishedCardRejectionReason(c) })),
      ...leanCandidates.filter(allowOnPublishedCard).slice(picks.length, picks.length + 7).map(c => ({ matchup: c.matchup, side: c.side, reason: "Below lean priority." })),
    ],
    edgeSummary: summaries.edgeSummary || "Thin slate — no conviction edges today. WeBetAI published its best low-risk Lean plays (0.25u) from candidates clearing the +3% EV floor. These are tracked separately from conviction picks.",
    insights: summaries.insights || "",
    summary: { totalPicks: picks.length, totalStraightBets: picks.length, totalUnits: `${totalUnits.toFixed(2)}u`, aplusLocks: 0, sportsCovered: [...new Set(picks.map(p => p.sport))], modelVersion: MODEL_VERSION },
    generatedAt: now.toISOString(), parlayLegs, sgps: [],
    thinSlate: true,
    fallback: true,
  };

  await storePicks(dateISO, picksData);
  return { statusCode: 200, body: "Thin-slate Lean OK" };
}

async function fallbackToTopCandidates(dateISO, dateFormatted, candidateTable, allCandidates, now, pitcherData, teamStats) {
  console.log("[v11-claude] JS fallback: diversified top candidates (fallback:true) — Claude selector unavailable after retries");
  const top3 = selectDiversifiedStraights(candidateTable.filter(c => allowOnPublishedCard(c) && hasPositiveEdge(c)), 3, 0.03);
  const picks = top3.map(c => {
    const isF5 = (c.market || '').startsWith('F5');
    const isF5Total = c.market === 'F5 Total';
    const isML = (c.market || '').toLowerCase().includes('moneyline');   // matches "moneyline" + "F5 Moneyline" → win-% sentence, not run-margin
    const isTotal = (c.market || '').toLowerCase().includes('total');   // matches "Total" + "F5 Total"
    const zUnits = kellyToUnits(c.kellyUnits, false, c.coverProb);
    const edgePctVal = ((c.coverProb - impliedProb(c.odds)) * 100).toFixed(1);

    // Build proper narrative based on bet type
    let reasoning;
    if (isF5) {
      reasoning = `WeBetAI's first-five-innings model finds a ${edgePctVal}% edge on ${c.side} — the matchup decided over the first five innings by the starting pitchers, before either bullpen enters. Value at ${c.odds > 0 ? '+' : ''}${c.odds} on the starter-vs-starter spot; sized conservatively as an unvalidated market.`;
    } else if (isML) {
      reasoning = `WeBetAI's model gives ${c.side.replace(' ML', '')} a ${c.modelProjection}% win probability vs the market's implied ${c.consensusLine}%, creating a ${edgePctVal}% edge. The ${c.homeTeam} and ${c.awayTeam} matchup presents value at ${c.odds > 0 ? '+' : ''}${c.odds} odds based on Elo ratings, recent form, and injury analysis.`;
    } else if (isTotal) {
      const unit = c.sport === 'NHL' ? 'goals' : c.sport === 'MLB' ? 'runs' : 'points';
      reasoning = `WeBetAI projects ${c.modelProjection} total ${unit}, ${c.edge} ${unit} ${c.side.includes('Over') ? 'above' : 'below'} the line of ${c.consensusLine}. This ${edgePctVal}% edge is driven by the matchup's pace, recent scoring trends, and confirmed lineup data.`;
    } else {
      const unit = c.sport === 'NHL' ? 'goal' : c.sport === 'MLB' ? 'run' : 'point';
      reasoning = `WeBetAI projects a ${Math.abs(c.modelProjection)}-${unit} margin vs the line of ${c.consensusLine}, creating a ${c.edge}-${unit} edge. This ${edgePctVal}% edge reflects the gap between the model's power rating projection and the consensus sportsbook line.`;
    }

    const modelEdgeStr = isF5
      ? `F5 model edge: ${edgePctVal}% (first five innings, starter-driven)`
      : isML
      ? `Model Win Prob: ${c.modelProjection}%, Implied: ${c.consensusLine}%, Edge: ${edgePctVal}%`
      : `Model: ${c.modelProjection}, Line: ${c.consensusLine}, Edge: ${c.edge} ${c.sport === 'NHL' ? 'goals' : c.sport === 'MLB' ? 'runs' : 'pts'}`;

    return {
      sport: c.sport,
      matchup: formatMatchup(c.awayTeam, c.homeTeam),
      pick: c.side,
      betType: c.market,
      odds: `${c.odds > 0 ? '+' : ''}${c.odds}`,
      rating: unitsToRating(zUnits),
      confidence: ratingToConfidence(unitsToRating(zUnits)),
      units: `${zUnits}u`,
      ev: `${(c.ev * 100).toFixed(1)}%`,
      evRaw: c.ev,
      edgePct: `${edgePctVal}%`,
      edgePoints: c.edge,
      coverProb: `${(c.coverProb * 100).toFixed(0)}%`,
      zScore: c.zScore,
      kellyCalc: c.kellyCalcStr,
      winProbability: `${(c.coverProb * 100).toFixed(0)}%`,
      coreReasoning: reasoning,
      whatLoses: isF5
        ? (isF5Total
            ? `The first five innings ${c.side.includes('Over') ? 'stay under' : 'go over'} the posted run total.`
            : `${c.side.replace(/ F5 ML$/, '').replace(/ [+-][\d.]+ \(F5\)$/, '')} trails after five innings.`)
        : isML
        ? `${c.side.replace(' ML', '')} loses the game outright despite the model's edge.`
        : isTotal
        ? `The game ${c.side.includes('Over') ? 'stays under' : 'goes over'} the total due to unexpected pace or scoring changes.`
        : `The opponent covers the spread through late-game momentum or a blowout.`,
      dataVerified: "Auto-generated from deterministic model — Claude narrative unavailable.",
      clvExpectation: "Line may move toward pick as sharp money arrives.",
      modelEdge: modelEdgeStr,
      commenceTime: c.commenceTime || "",
      source: c.source || "full-game",
    };
  });

  // Narrative quality gate on fallback picks too
  await validateAndEnhanceNarratives(picks, process.env.ANTHROPIC_API_KEY);

  // v10.4: per-market caps + EV ordering on the deterministic path too
  applyMarketUnitCaps(picks);
  picks.sort((a, b) => ((b.evRaw ?? 0) - (a.evRaw ?? 0)) || ((b.zScore || 0) - (a.zScore || 0)));

  // Fact-grounded narratives + full-card summaries (no pick was web-searched → narrateAll)
  const summaries = await narrateAndSummarize(picks, pitcherData, teamStats, dateFormatted, { narrateAll: true });

  const totalUnits = picks.reduce((s, p) => s + parseFloat(p.units), 0);
  const picksData = {
    date: dateISO, dateFormatted, model: MODEL_VERSION,
    picks,
    rejections: [
      ...allCandidates.slice(0, 15).filter(c => publishedCardRejectionReason(c)).map(c => ({ matchup: c.matchup, side: c.side, reason: publishedCardRejectionReason(c) })),
      ...allCandidates.filter(allowOnPublishedCard).slice(3, 10).map(c => ({ matchup: c.matchup, side: c.side, reason: "Lower edge priority." })),
    ],
    edgeSummary: summaries.edgeSummary || "WeBetAI's deterministic model found today's top edges across all sports. Picks ranked by calibrated EV.",
    insights: summaries.insights || "",
    summary: { totalPicks: picks.length, totalStraightBets: picks.length, totalUnits: `${totalUnits.toFixed(1)}u`, aplusLocks: 0, sportsCovered: [...new Set(picks.map(p => p.sport))], modelVersion: MODEL_VERSION },
    generatedAt: now.toISOString(), parlayLegs: buildCorrelatedParlay(picks, allCandidates, []), sgps: [],
    fallback: true,
    claudeVerified: false,
  };

  await storePicks(dateISO, picksData);
  return { statusCode: 200, body: "Fallback OK" };
}

// ── Store picks to "edge-picks-omega" blob store ──
// simMode flag: when true, stores to picks-sim-{date} key — never overwrites real picks
let _simMode = false;
function setSimMode(v) { _simMode = v; }
let _forceMode = false;
function setForceMode(v) { _forceMode = v; }

async function storePicks(dateISO, picksData) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) {
    console.error("[v10-alpha] NETLIFY_AUTH_TOKEN not set, cannot store picks");
    return;
  }

  const storeUrl = `https://api.netlify.com/api/v1/blobs/${SITE_ID}/edge-picks-omega`;
  // Sim mode: write to isolated key, never clobber real picks or latest-date pointer
  const pickKey = _simMode ? `picks-sim-${dateISO}` : `picks-${dateISO}`;

  // ── v10.4 overwrite guard ──
  // "Manual runs must NOT overwrite the 9am scheduled picks" is now enforced in code, not
  // just policy: if a non-empty card already exists for this date, refuse unless the run was
  // started with force:true. Forced rewrites carry settled results forward so a re-run can
  // never wipe grading (the drawdown/CLV feedback loops read those fields).
  if (!_simMode) {
    try {
      const existResp = await fetch(`${storeUrl}/picks-${dateISO}`, { headers: { "Authorization": `Bearer ${token}` } });
      if (existResp.ok) {
        const existing = await existResp.json();
        const existingPicks = (existing && Array.isArray(existing.picks)) ? existing.picks : [];
        if (existingPicks.length > 0 && !_forceMode) {
          console.error(`[v10-guard] REFUSING overwrite: picks-${dateISO} already holds ${existingPicks.length} picks (generated ${existing.generatedAt || '?'}). POST with {"force":true} to override.`);
          return;
        }
        if (existingPicks.length > 0) {
          const resMap = new Map(existingPicks.filter(p => p.result && p.result !== 'pending').map(p => [`${p.pick}||${p.matchup}`, p]));
          let carried = 0;
          for (const p of (picksData.picks || [])) {
            const prev = resMap.get(`${p.pick}||${p.matchup}`);
            if (prev && (!p.result || p.result === 'pending')) {
              p.result = prev.result; p.profit = prev.profit;
              p.finalScore = prev.finalScore || null; p.settledAt = prev.settledAt || null;
              carried++;
            }
          }
          if (carried) console.log(`[v10-guard] Forced rewrite: carried ${carried} settled result(s) forward`);
        }
      }
    } catch (guardErr) {
      console.log(`[v10-guard] Existence check failed (${guardErr.message}) — proceeding with write`);
    }
  }

  if (!_simMode) {
    try {
      const { refuseLockedOverwrite } = require('./omega-v2/process_lock');
      const auth = { Authorization: `Bearer ${token}` };
      const gate = await refuseLockedOverwrite(dateISO, picksData, {
        now: new Date(),
        readSnapshot: async (key) => {
          const resp = await fetch(`${storeUrl}/${key}`, { headers: auth });
          if (!resp.ok) return null;
          return resp.json();
        },
        readCurrent: async () => {
          const resp = await fetch(`${storeUrl}/picks-${dateISO}`, { headers: auth });
          if (!resp.ok) return null;
          return resp.json();
        },
      });
      if (gate.refused) return;
    } catch (lockErr) {
      if (lockErr && lockErr.code === 'PROCESS_LOCK') return;
      console.error(`[process-lock] legacy storePicks ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
    }
  }

  let bodyToStore = picksData;
  if (!_simMode) {
    try {
      const { guardCardWrite } = require('./omega-vnext/card_lock');
      const auth = { Authorization: `Bearer ${token}` };
      bodyToStore = await guardCardWrite(dateISO, picksData, {
        now: new Date(),
        log: (msg) => console.error(msg),
        readSnapshot: async (key) => {
          const resp = await fetch(`${storeUrl}/${key}`, { headers: auth });
          if (!resp.ok) return null;
          return resp.json();
        },
        writeSnapshot: async (key, value) => {
          const resp = await fetch(`${storeUrl}/${key}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(value),
          });
          if (!resp.ok) throw new Error(`blob PUT ${key} → ${resp.status}`);
        },
        readCurrent: async () => {
          const resp = await fetch(`${storeUrl}/picks-${dateISO}`, { headers: auth });
          if (!resp.ok) return null;
          return resp.json();
        },
      });
    } catch (lockErr) {
      console.error(`[card-lock] legacy storePicks ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
      bodyToStore = picksData;
    }
  }

  try {
    const putPicks = await fetch(`${storeUrl}/${pickKey}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(bodyToStore),
    });
    if (!putPicks.ok) {
      const errBody = await putPicks.text();
      console.error(`[v10] Blob PUT failed ${putPicks.status}: ${errBody.substring(0, 200)}`);
    } else {
      console.log("[v10] Picks stored via blob API");
    }

    // Only update latest-date pointer for real runs — sim runs are isolated
    if (!_simMode) {
      await fetch(`${storeUrl}/latest-date`, {
        method: "PUT",
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": "text/plain" },
        body: dateISO,
      });
    } else {
      console.log(`[v10-sim] Simulation stored to ${pickKey} — latest-date pointer unchanged`);
    }

    // Only update picks-dates index for real runs — sim dates must not pollute the live index
    if (!_simMode) {
      try {
        let datesArr = [];
        const getDates = await fetch(`${storeUrl}/picks-dates`, { headers: { "Authorization": `Bearer ${token}` } });
        if (getDates.ok) datesArr = await getDates.json();
        if (!Array.isArray(datesArr)) datesArr = [];
        if (!datesArr.includes(dateISO)) {
          datesArr.push(dateISO);
          datesArr.sort();
          await fetch(`${storeUrl}/picks-dates`, {
            method: "PUT",
            headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(datesArr),
          });
          console.log(`[v10] Added ${dateISO} to picks-dates index (${datesArr.length} total)`);
        }
      } catch (e) {
        console.error(`[v10] picks-dates index update error: ${e.message}`);
      }
    }
  } catch (err) {
    console.error(`[v10] Blob store error: ${err.message}`);
  }

  // Kalshi auto-execution PAUSED — paper trading mode active
  // Re-enable once /prediction-markets KPI targets verified
  // try {
  //   const siteURL = process.env.URL || 'https://webetsocial.com';
  //   const picksKey = process.env.PICKS_SECRET_KEY || '';
  //   const kalshiResp = await fetch(`${siteURL}/.netlify/functions/run-kalshi?key=${picksKey}`, { method: 'POST' });
  //   console.log(`[v10-beta] Kalshi execution triggered: ${kalshiResp.status}`);
  // } catch (e) {
  //   console.error(`[v10-beta] Kalshi trigger failed: ${e.message}`);
  // }
}

// ── Testability hooks ── Netlify only invokes exports.handler at runtime; these extra exports let an
// offline harness exercise the F5 candidate logic (projection math + discount/cap discipline) and the
// per-event F5 odds extraction without any network. No effect on the deployed function's behavior.
module.exports.computeF5Candidates = computeF5Candidates;
module.exports.extractF5FromEvent = extractF5FromEvent;
module.exports.medianAmerican = medianAmerican;
module.exports.impliedProb = impliedProb;
module.exports.getF5CalibratedProb = getF5CalibratedProb;
// Stage-3 discrete run-distribution (NegBinom) hooks — let the offline harness exercise the new MLB
// run-line/total/F5 pricing and the full computeEdgeTable wiring without any network.
module.exports.computeEdgeTable = computeEdgeTable;
module.exports.mlbRunDist = mlbRunDist;
module.exports.nbRunPmf = nbRunPmf;
module.exports.runDistSpreadCover = runDistSpreadCover;
module.exports.runDistTotalCover = runDistTotalCover;
module.exports.runDistWinProb = runDistWinProb;
// Phase-4a sharp pitching (FIP) hooks — offline-testable: the IP→float parser, the FIP/ERA run metric.
module.exports.mlbStarterRunMetric = mlbStarterRunMetric;
module.exports.ipToFloat = ipToFloat;
module.exports.normTeamMLB = normTeamMLB;
module.exports.fetchPitcherFIP = fetchPitcherFIP;
// v10.4 test-only exports (offline validation; no effect on the deployed handler)
module.exports._testV104 = { pitcherForGame, parlayUnitsFor, applyMarketUnitCaps, findConsensusLine, buildConsensusLookup, computeLineMovementSignal, getCalibratedCoverProb, noVigProb, buildCorrelatedParlay, buildFallbackParlay, selectParlayLegs, assembleParlay, parlayMarketRank, chooseParlay2or3, parlayComboStats, bestParlayComboOfSize };
module.exports.MODEL_VERSION = MODEL_VERSION;
module.exports.ENABLE_NBA_NHL = ENABLE_NBA_NHL;
module.exports.ODDS_SPORTS = ODDS_SPORTS;
module.exports.ESPN_LEAGUES = ESPN_LEAGUES;
module.exports.SPORT_STD_DEVS = SPORT_STD_DEVS;
module.exports.SPORT_TOTAL_STD_DEVS = SPORT_TOTAL_STD_DEVS;
module.exports.SPORT_MIN_EDGE = SPORT_MIN_EDGE;
module.exports.COVER_PROB_CAPS = COVER_PROB_CAPS;
module.exports.nflSpreadCoverProb = nflSpreadCoverProb;
module.exports.nflTotalCoverProb = nflTotalCoverProb;
module.exports.cfbSpreadCoverProb = cfbSpreadCoverProb;
module.exports.cfbTotalCoverProb = cfbTotalCoverProb;
module.exports.computeFootballProjection = computeFootballProjection;
module.exports.sportEvFloor = sportEvFloor;
module.exports.sportCoverFloor = sportCoverFloor;
module.exports.ALLOW_F5_ON_CARD = ALLOW_F5_ON_CARD;
module.exports.F5_SKIP_ML_UNDERDOG = F5_SKIP_ML_UNDERDOG;
module.exports.isF5Candidate = isF5Candidate;
module.exports.allowOnOmegaCard = allowOnOmegaCard;
module.exports.UNDERDOG_ML_MIN_COVER_PROB = UNDERDOG_ML_MIN_COVER_PROB;
module.exports.UNDERDOG_ML_COVER_REJECT_REASON = UNDERDOG_ML_COVER_REJECT_REASON;
module.exports.isFullGameUnderdogML = isFullGameUnderdogML;
module.exports.passesUnderdogMlCoverGate = passesUnderdogMlCoverGate;
module.exports.UNDERDOG_RL_MIN_COVER_PROB = UNDERDOG_RL_MIN_COVER_PROB;
module.exports.UNDERDOG_RL_COVER_REJECT_REASON = UNDERDOG_RL_COVER_REJECT_REASON;
module.exports.UNDERDOG_RL_MIN_WIN_PROB = UNDERDOG_RL_MIN_WIN_PROB;
module.exports.UNDERDOG_RL_WIN_REJECT_REASON = UNDERDOG_RL_WIN_REJECT_REASON;
module.exports.isFullGameUnderdogRL = isFullGameUnderdogRL;
module.exports.passesUnderdogRlCoverGate = passesUnderdogRlCoverGate;
module.exports.passesUnderdogRlWinGate = passesUnderdogRlWinGate;
module.exports.publishedCardRejectionReason = publishedCardRejectionReason;
module.exports.allowOnPublishedCard = allowOnPublishedCard;
module.exports.UNDERDOG_RL_WIN_MISSING_REASON = UNDERDOG_RL_WIN_MISSING_REASON;
module.exports.MLB_BOTTOM_CLUB_REJECT_REASON = MLB_BOTTOM_CLUB_REJECT_REASON;
module.exports.passesBottomClubBan = passesBottomClubBan;
module.exports.isMlbBottomClubName = isMlbBottomClubName;
module.exports.LEAN_PAD_TO_THREE = LEAN_PAD_TO_THREE;
module.exports.SOFT_DIVERSIFY_MLB_TOTALS = SOFT_DIVERSIFY_MLB_TOTALS;
module.exports.shouldLeanPadToThree = shouldLeanPadToThree;
module.exports.mlbTotalDirection = mlbTotalDirection;
module.exports.countSameDirMlbTotals = countSameDirMlbTotals;
module.exports.FOOTBALL_MAIN_MAX_SLOTS = FOOTBALL_MAIN_MAX_SLOTS;
module.exports.selectDiversifiedStraights = selectDiversifiedStraights;
module.exports.buildBindingDiversifiedPicks = buildBindingDiversifiedPicks;
module.exports.formatMatchup = formatMatchup;
module.exports.matchupKey = matchupKey;
module.exports.passesPredClvGate = passesPredClvGate;
module.exports.passesCfbBlowoutGate = passesCfbBlowoutGate;
module.exports.preferMultiSportParlay = preferMultiSportParlay;
module.exports.chooseParlay2or3 = chooseParlay2or3;
module.exports.selectParlayLegs = selectParlayLegs;
module.exports.PARLAY_EV_TIE_BAND = PARLAY_EV_TIE_BAND;
module.exports.PARLAY_HIT_RATE_EDGE = PARLAY_HIT_RATE_EDGE;
module.exports.cfbTeamsMatch = cfbTeamsMatch;
module.exports.isFootballSport = isFootballSport;
