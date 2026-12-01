
// v12.0.1: preserve omega-vnext bet-time fields + realized close-grade aliases
const {
  attachRealizedAliases,
  summarizeBySportMarket,
  etIsoWeekKey,
  isSundayET,
  gradePowerClv,
} = require('./lib/omega-vnext/clv_grade');
const { CLV_KPI_FLOOR } = require('./lib/omega-vnext/config');
const { defaultOnFlag, closesAt3amEnabled, pullSlotLockEnabled, dailyResultsResyncEnabled, savedClvAttachEnabled } = require('./lib/default_on_flag');
const { forceOverride, trackLockKey, guardDateLock, releaseHeldLock } = require('./lib/slot-lock');
const { loadStoredEventsForSport } = require('./lib/closes-3am');
const {
  resolveSavedClose,
  loadSavedBundle,
  parseBackfillRequest,
  rowHasClose,
} = require('./lib/clv-saved-attach');
const { ncaamTeamsMatch, collegeHoopsMatchEnabled, ncaamMatchingGames, ncaamPickedSide } = require('./lib/ncaam-names');
const { pickClvFillEnabled } = require('./lib/omega-v2/constants');
const { applyToRecord, enforceLineMatch } = require('./lib/clv-line-adj');

function trueCloseOn(env) {
  return defaultOnFlag('OMEGA_CLV_TRUE_CLOSE', env);
}

// Hard cap so a slow Supabase read cannot block the clv-{date} write.
const TRUE_CLOSE_TIMEOUT_MS = 4000;

function withTimeout(promise, ms) {
  let timer;
  let settled = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      settled = true;
      reject(new Error('true-close timeout'));
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const work = Promise.resolve(promise).then(
    (value) => value,
    (err) => {
      if (settled) return undefined;
      throw err;
    },
  );
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function attachModelClvFields(rec, pick) {
  if (!rec || !pick) return rec;
  if (pick.modelVersion != null) rec.modelVersion = pick.modelVersion;
  if (pick.p_model != null) rec.p_model = pick.p_model;
  if (pick.fair_sharp_p != null) rec.fair_sharp_p = pick.fair_sharp_p;
  if (pick.predictedClv != null) rec.predictedClv = pick.predictedClv;
  if (pick.pickId != null) rec.pickId = pick.pickId;
  if (pick.timestamp != null) rec.timestamp = pick.timestamp;
  if (pick.timestampET != null) rec.timestampET = pick.timestampET;
  if (pick.book != null) rec.book = pick.book;
  if (pick.line != null) rec.line = pick.line;
  if (pick.lockSnapshot != null) rec.lockSnapshot = pick.lockSnapshot;
  if (pick.openPrint != null) rec.openPrint = pick.openPrint;
  else if (pick.lockSnapshot && pick.lockSnapshot.openPrint) rec.openPrint = pick.lockSnapshot.openPrint;
  if (pick.predictedResidualClv != null) rec.predictedResidualClv = pick.predictedResidualClv;
  if (pick.steamToward != null) rec.steamToward = !!pick.steamToward;
  if (pick.steamAgainst != null) rec.steamAgainst = !!pick.steamAgainst;
  if (pick.lineMove != null) rec.lineMove = pick.lineMove;
  if (pick.date != null) rec.date = pick.date;
  return attachRealizedAliases(rec);
}

async function writeWeeklyObserver(store, dateISO, forceWeekly) {
  const sunday = isSundayET();
  if (!sunday && !forceWeekly) return null;
  const weekKey = etIsoWeekKey();
  // Aggregate recent clv blobs from KPI floor
  let dates = [];
  try {
    dates = await store.get('picks-dates', { type: 'json' }) || [];
  } catch (_) { dates = []; }
  if (!Array.isArray(dates)) dates = [];
  const floor = CLV_KPI_FLOOR || '2026-09-22';
  const window = dates.filter(d => d >= floor).slice(-21);
  const allPicks = [];
  for (const d of window) {
    try {
      const blob = await store.get(`clv-${d}`, { type: 'json' });
      if (!blob || !Array.isArray(blob.picks)) continue;
      for (const p of blob.picks) allPicks.push({ ...p, date: p.date || d });
    } catch (_) { /* skip */ }
  }
  const summary = summarizeBySportMarket(allPicks, { floorDate: floor });
  const artifact = {
    banner: 'OBSERVER ONLY — no auto-steer.',
    observerOnly: true,
    autoSteer: false,
    weekKey,
    generatedAt: new Date().toISOString(),
    floorDate: floor,
    daysIncluded: window,
    ...summary,
  };
  try {
    await store.setJSON(`omega-clv-weekly-${weekKey}`, artifact);
    await store.setJSON('omega-clv-weekly-latest', artifact);
    console.log(`[track-clv] Wrote weekly observer omega-clv-weekly-${weekKey} n=${summary.n}`);
  } catch (e) {
    console.error(`[track-clv] weekly observer write failed: ${e.message}`);
  }
  return artifact;
}
// track-clv.js
// API endpoint: GET/POST /.netlify/functions/track-clv
//
// Captures the TRUE closing line for each of today's picks and computes a real,
// two-sided no-vig Closing Line Value (CLV) — the north-star KPI for a sharp model.
//
// What "true close" means here (upgraded 2026-06-25):
//   1. SHARP ANCHOR, not soft-book median. We prefer Pinnacle, then a sharp-book
//      consensus (Betfair Exchange / Matchbook / Circa), and only fall back to an
//      all-book median when no sharp book is present. Regions us,us2,eu surface them.
//   2. AS CLOSE TO FIRST PITCH AS POSSIBLE. For games that have already started
//      (e.g. a past/graded date, or the morning settle pass) we pull the Odds API
//      HISTORICAL snapshot at the game's commence_time — the actual close. For
//      upcoming games we use the current line and let a later run (closer to first
//      pitch, or the next-morning historical pass) overwrite it via captureScore.
//   3. TWO-SIDED NO-VIG, not a flat haircut. CLV = noVig(closing) − noVig(bet),
//      where the no-vig probability is the side's raw implied divided by the market
//      overround (sum of both/all sides' raw implied) from the sharp anchor.
//
// Positive CLV = the fair (de-vigged) closing probability for our side is higher
// than the fair probability we bet at → the line moved toward us → we beat the close.
//
// CONTRACT (do NOT break — consumed by other functions):
//   • generate-picks-alpha-background.js fetchCLVFeedback() reads clv-{date}.bySport
//     and .byMarket, each entry having { count, clvSum, beat }. We keep those exactly
//     and only ADD fields (beatRate, bySource, byGameType, byCohort, ...).
//   • get-analytics.js reads clvData.picks[i].clv positionally aligned to the picks
//     blob. We keep clv numeric and the picks array in picks-blob order, 1:1.
//   • Results grading (win/loss/push + profit, written back to the picks blob) is
//     preserved unchanged.
//
// Saved Pinnacle attach (OMEGA_CLV_SAVED_ATTACH, default on). When the odds
// feed no longer has the game, closing odds, closing line, and CLV are filled
// from clv.odds_snapshots (source odds-master-board:capture-closes-3am) or the
// card pick's saved quote. OMEGA_CLV_MOVED_LINE (default on) keeps a
// different spread or total: record that closing line and price, then
// score CLV by shifting the close no-vig onto the bet number. A side
// flip or a move past the sport cap leaves CLV null. =off requires an
// exact point while OMEGA_CLV_LINE_MATCH is on.
// Backfill rewrites only null closes. It does not call the Odds API.
//   POST /.netlify/functions/track-clv-omega?backfill=2026-11-18..2026-11-29
//   POST /.netlify/functions/track-clv-omega?days=7
//   POST body {"backfill":"2026-11-18..2026-11-29"} or {"days":7}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// ── Sport label → Odds API key mapping ──
// (MLB was missing — the now-MLB-primary alpha pipeline produced zero CLV because
//  fetch mapped 'MLB' → undefined and dropped it. Added baseball_mlb.)
const ODDS_SPORTS_MAP = {
  'MLB': 'baseball_mlb',
  'NFL': 'americanfootball_nfl',
  'NCAAF': 'americanfootball_ncaaf',
  'CFB': 'americanfootball_ncaaf',
  'NBA': 'basketball_nba',
  'NHL': 'icehockey_nhl',
  'NCAAB': 'basketball_ncaab',
  'NCAAM': 'basketball_ncaab',
  'EPL': 'soccer_epl',
  'La Liga': 'soccer_spain_la_liga',
  'Serie A': 'soccer_italy_serie_a',
  'Bundesliga': 'soccer_germany_bundesliga',
  'Ligue 1': 'soccer_france_ligue_one',
  'MLS': 'soccer_usa_mls',
  'UCL': 'soccer_uefa_champs_league',
  'UEL': 'soccer_uefa_europa_league',
  'Europa': 'soccer_uefa_europa_league',
};

// ── Sharp-book anchor priority (the-odds-api book keys) ──
// Pinnacle first, then Circa / Bookmaker (the US closing-line books), then the
// reduced-juice sharps. Exchanges stay a labeled fallback when no US sharp
// posts both sides. Order is the priority: the first book with a two-way
// price wins. Regions us,us2,eu. If none are present, all-book median.
const SHARP_BOOKS = [
  'pinnacle',
  'circa', 'circasports',
  'bookmaker', 'betonlineag', 'lowvig',
  'betfair_ex_eu', 'betfair_ex_uk', 'betfair', 'matchbook',
];

// Full-game vs first-five-innings (F5) market keys. F5 is ONLY served by the per-event
// odds endpoint (the bulk /odds call rejects it), so F5 closes are fetched per game.
const FULL_MARKETS = 'h2h,spreads,totals';
const F5_MARKETS = 'h2h_1st_5_innings,spreads_1st_5_innings,totals_1st_5_innings';
const ODDS_REGIONS = 'us,us2,eu';

// Treat a capture taken within this many minutes BEFORE first pitch as "at the close".
const PRE_PITCH_BUFFER_MIN = 3;

// ── Normalize team name for fuzzy matching ──
function normalizeTeam(name) {
  if (!name) return '';
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Extract the last word (usually the mascot/club name) for matching
function lastWord(name) {
  const parts = normalizeTeam(name).split(' ');
  return parts[parts.length - 1] || '';
}

// Check if two team names are a fuzzy match
function teamsMatch(a, b) {
  if (!a || !b) return false;
  const na = normalizeTeam(a);
  const nb = normalizeTeam(b);
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  if (lastWord(a) === lastWord(b)) return true;
  const fa = na.split(' ')[0];
  const fb = nb.split(' ')[0];
  if (fa.length > 3 && fa === fb) return true;
  return false;
}

// ── Convert American odds to implied probability (raw, with vig) ──
function impliedProbability(americanOdds) {
  const odds = parseInt(americanOdds, 10);
  if (isNaN(odds)) return null;
  if (odds < 0) {
    return Math.abs(odds) / (Math.abs(odds) + 100);
  } else {
    return 100 / (odds + 100);
  }
}

// ── Small numeric helpers ──
function median(arr) {
  const xs = (arr || []).filter(v => typeof v === 'number' && !isNaN(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 === 0 ? (xs[mid - 1] + xs[mid]) / 2 : xs[mid];
}
function medianOdds(arr) {
  const m = median(arr);
  return m === null ? null : Math.round(m);
}

// ET calendar date (America/New_York) for an ISO timestamp — the product runs on ET.
function etDate(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    return new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }))
      .toISOString().split('T')[0];
  } catch (e) { return null; }
}

// ── Describe which side/market a pick is on ──
function pickSideInfo(pick) {
  const pickLower = (pick.pick || '').toLowerCase();
  const bt = (pick.betType || pick.market || '').toLowerCase();
  const src = (pick.source || '').toLowerCase();
  const isF5 = bt.startsWith('f5') || /\bf5\b/.test(pickLower) || src === 'f5';

  let marketBase = 'h2h';
  if (bt.includes('total')) marketBase = 'totals';
  else if (bt.includes('spread') || bt.includes('puck') || bt.includes('run line')) marketBase = 'spreads';
  else if (bt.includes('moneyline') || bt === 'ml' || bt.includes('draw')) marketBase = 'h2h';
  // No explicit betType but pick text carries over/under → total
  else if (/\b(over|under)\b/.test(pickLower)) marketBase = 'totals';
  // A bare +/- number with no over/under → spread
  else if (/[+-]\d+(\.\d+)?/.test(pickLower) && !/\b(over|under)\b/.test(pickLower)) marketBase = 'spreads';

  const marketKey = isF5
    ? (marketBase === 'h2h' ? 'h2h_1st_5_innings'
      : marketBase === 'spreads' ? 'spreads_1st_5_innings'
        : 'totals_1st_5_innings')
    : marketBase;

  return {
    isF5,
    marketBase,
    marketKey,
    isOver: pickLower.includes('over'),
    isUnder: pickLower.includes('under'),
    isDraw: /\bdraw\b/.test(pickLower) || bt.includes('draw'),
  };
}

// Strip odds/line tokens from pick text to get the team-ish portion (ML/spread side)
function stripLine(text) {
  return (text || '')
    .replace(/\bF5\b/gi, '')
    .replace(/[+-]?\d+(\.\d+)?/g, '')
    .replace(/\bML\b/gi, '')
    .replace(/\b(over|under|moneyline|run line|puck line|spread|total|draw)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// The bet's own line (total number or spread number) parsed from the pick text
function parseBetLine(pick, sideInfo) {
  const t = pick.pick || '';
  if (sideInfo.marketBase === 'totals') {
    const m = t.match(/(over|under)\s*([\d.]+)/i);
    return m ? parseFloat(m[2]) : null;
  }
  if (sideInfo.marketBase === 'spreads') {
    const m = t.match(/([+-]\d+(\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  }
  return null;
}

// Full-game vs F5 segment, and a normalized "source" bucket for per-source beat-rate.
function segmentOf(pick) {
  const bt = (pick.betType || pick.market || '').toLowerCase();
  const src = (pick.source || '').toLowerCase();
  return (src === 'f5' || bt.startsWith('f5')) ? 'f5' : 'fullgame';
}
function sourceKey(pick) {
  if (segmentOf(pick) === 'f5') return 'F5';
  const s = (pick.source || '').trim().toLowerCase();
  if (s === 'kalshi') return 'Kalshi';
  if (s === 'polymarket') return 'Polymarket';
  return 'full-game';
}

function pointsClose(a, b) {
  if (a == null || b == null) return false;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 1e-6;
}

function outcomeIsSide(o, sideInfo, gameObj, pick) {
  const n = (o.name || '').toLowerCase();
  if (sideInfo.marketBase === 'totals') {
    return (sideInfo.isOver && n === 'over') || (sideInfo.isUnder && n === 'under');
  }
  if (sideInfo.isDraw) return n === 'draw';
  const teamText = stripLine(pick.pick || '');
  const pickedHome = teamsMatch(teamText, gameObj.home_team);
  const pickedAway = teamsMatch(teamText, gameObj.away_team);
  return (pickedHome && teamsMatch(o.name, gameObj.home_team))
    || (pickedAway && teamsMatch(o.name, gameObj.away_team));
}

function altMarketKeys(sideInfo) {
  if (!sideInfo) return [];
  if (sideInfo.marketBase === 'spreads') {
    return [sideInfo.marketKey, sideInfo.isF5 ? 'alternate_spreads_1st_5_innings' : 'alternate_spreads'];
  }
  if (sideInfo.marketBase === 'totals') {
    return [sideInfo.marketKey, sideInfo.isF5 ? 'alternate_totals_1st_5_innings' : 'alternate_totals'];
  }
  return [];
}

// Two-sided price at the bet's own number on this book, when the main line moved.
function altQuoteOnBook(gameObj, bookKey, sideInfo, pick, mainLine) {
  const betLine = parseBetLine(pick, sideInfo);
  if (betLine == null || mainLine == null || pointsClose(betLine, mainLine)) return null;
  if (!gameObj || !bookKey) return null;
  const book = (gameObj.bookmakers || []).find((b) => (b.key || '').toLowerCase() === bookKey);
  if (!book) return null;
  const keys = new Set(altMarketKeys(sideInfo));
  const outcomes = [];
  for (const m of book.markets || []) {
    if (!keys.has(m.key)) continue;
    for (const o of m.outcomes || []) outcomes.push(o);
  }
  let side = null;
  let opp = null;
  for (const o of outcomes) {
    const point = o.point !== undefined ? o.point : null;
    if (outcomeIsSide(o, sideInfo, gameObj, pick)) {
      if (!side && pointsClose(point, betLine)) side = o;
    } else if (sideInfo.marketBase === 'totals') {
      if (!opp && pointsClose(point, betLine)) opp = o;
    } else if (sideInfo.marketBase === 'spreads') {
      if (!opp && pointsClose(point, -Number(betLine))) opp = o;
    }
  }
  if (!side || !opp || side.price == null || opp.price == null) return null;
  if (impliedProbability(side.price) == null || impliedProbability(opp.price) == null) return null;
  return { sideOdds: side.price, oppOdds: opp.price };
}

// ── Extract the sharp-anchor closing price + market overround for a pick's side ──
// gameObj may be a full-game bulk game object OR a per-event (F5) object — both carry
// { home_team, away_team, bookmakers:[{ key, title, markets:[{ key, outcomes:[{name, price, point}] }] }] }.
// Returns { sideOdds, sideRaw, overround, closingLine, anchor, anchorBook, altQuote } or null.
// altQuote is the anchor book's two-sided price at the bet's own number, when that
// number is posted and the main line is somewhere else. Consensus anchors have none.
function extractClose(gameObj, sideInfo, pick, env) {
  if (!gameObj || !gameObj.bookmakers) return null;
  const teamText = stripLine(pick.pick || '');
  const isTeamMarket = sideInfo.marketBase !== 'totals' && !sideInfo.isDraw;
  const savedClose = require('./lib/default_on_flag').savedPickCloseEnabled(env);
  const sportLabel = String((pick && pick.sport) || '').toUpperCase();
  let pickedHome = isTeamMarket && teamsMatch(teamText, gameObj.home_team);
  let pickedAway = isTeamMarket && teamsMatch(teamText, gameObj.away_team);
  if (savedClose && isTeamMarket && (sportLabel === 'NCAAM' || sportLabel === 'NCAAB')) {
    const side = ncaamPickedSide(teamText, pick.matchup, {
      awayTeam: gameObj.away_team,
      homeTeam: gameObj.home_team,
    });
    if (side === 'home' || side === 'away') {
      pickedHome = side === 'home';
      pickedAway = side === 'away';
    }
  }
  const betLine = savedClose ? parseBetLine(pick, sideInfo) : null;
  const wantExact = savedClose && betLine != null && sideInfo.marketBase !== 'h2h';

  // Per-book view of the target market's outcomes
  const perBook = [];
  for (const b of gameObj.bookmakers) {
    const mkt = (b.markets || []).find(m => m.key === sideInfo.marketKey);
    if (!mkt || !mkt.outcomes || mkt.outcomes.length < 2) continue;
    perBook.push({ key: (b.key || '').toLowerCase(), title: b.title || b.key, outcomes: mkt.outcomes });
  }
  if (!perBook.length) return null;

  // From one book's outcomes: our side's price/line + the overround across all sides.
  const selectFrom = (outcomes) => {
    const allRaw = [];
    for (const o of outcomes) {
      const r = impliedProbability(o.price);
      if (r != null) allRaw.push(r);
    }
    if (allRaw.length < 2) return null; // need both/all sides for a real overround
    const hitOutcome = (o) => {
      const n = (o.name || '').toLowerCase();
      if (sideInfo.marketBase === 'totals') return (sideInfo.isOver && n === 'over') || (sideInfo.isUnder && n === 'under');
      if (sideInfo.isDraw) return n === 'draw';
      return (pickedHome && teamsMatch(o.name, gameObj.home_team)) || (pickedAway && teamsMatch(o.name, gameObj.away_team));
    };
    let sidePrice = null, line = null, closeFallback = null;
    if (wantExact) {
      const hits = [];
      for (const o of outcomes) if (hitOutcome(o)) hits.push(o);
      if (!hits.length) return null;
      const exact = hits.find((o) => pointsClose(o.point, betLine));
      const chosen = exact || hits[0];
      if (!exact) closeFallback = 'posted-line';
      sidePrice = chosen.price;
      line = chosen.point !== undefined ? chosen.point : null;
    } else {
      for (const o of outcomes) {
        if (!hitOutcome(o)) continue;
        sidePrice = o.price;
        line = (o.point !== undefined ? o.point : null);
        break;
      }
    }
    if (sidePrice == null) return null;
    const sideRaw = impliedProbability(sidePrice);
    if (sideRaw == null) return null;
    const others = outcomes.filter((o) => o.price !== sidePrice || (o.point !== undefined ? o.point : null) !== line);
    // Price+line can collide. Fall back to "not the matched name" when the
    // filter kept every row or dropped none of the other side.
    let oppRows = others;
    if (outcomes.length === 2) {
      oppRows = outcomes.filter((o) => {
        const n = (o.name || '').toLowerCase();
        if (sideInfo.marketBase === 'totals') {
          const hit = (sideInfo.isOver && n === 'over') || (sideInfo.isUnder && n === 'under');
          return !hit;
        }
        if (sideInfo.isDraw) return n !== 'draw';
        const hit = (pickedHome && teamsMatch(o.name, gameObj.home_team)) || (pickedAway && teamsMatch(o.name, gameObj.away_team));
        return !hit;
      });
    }
    const selected = {
      sidePrice,
      sideRaw,
      line,
      overround: allRaw.reduce((a, c) => a + c, 0),
      oppPrice: oppRows.length === 1 ? oppRows[0].price : null,
    };
    if (closeFallback) selected.closeFallback = closeFallback;
    return selected;
  };

  // 1) Single sharp book by priority (Pinnacle first)
  for (const sb of SHARP_BOOKS) {
    const b = perBook.find(x => x.key === sb);
    if (!b) continue;
    const s = selectFrom(b.outcomes);
    if (s) {
      const out = {
        sideOdds: s.sidePrice, sideRaw: s.sideRaw, overround: s.overround, closingLine: s.line,
        oppOdds: s.oppPrice != null ? s.oppPrice : null,
        anchor: sb === 'pinnacle' ? 'pinnacle' : 'sharp', anchorBook: b.title,
        altQuote: altQuoteOnBook(gameObj, b.key, sideInfo, pick, s.line),
      };
      if (s.closeFallback) out.closeFallback = s.closeFallback;
      return out;
    }
  }

  // 2) Sharp consensus (median across 2+ present sharp books)
  const sharps = perBook.filter(x => SHARP_BOOKS.includes(x.key)).map(x => selectFrom(x.outcomes)).filter(Boolean);
  if (sharps.length >= 2) {
    return {
      sideOdds: medianOdds(sharps.map(s => s.sidePrice)),
      sideRaw: median(sharps.map(s => s.sideRaw)),
      overround: median(sharps.map(s => s.overround)),
      closingLine: median(sharps.map(s => s.line).filter(v => v != null)),
      anchor: 'sharp-consensus', anchorBook: `${sharps.length} sharp books`,
      altQuote: null,
    };
  }

  // 3) All-book soft median (last resort — flagged so gating can discount it)
  const all = perBook.map(x => selectFrom(x.outcomes)).filter(Boolean);
  if (all.length) {
    return {
      sideOdds: medianOdds(all.map(s => s.sidePrice)),
      sideRaw: median(all.map(s => s.sideRaw)),
      overround: median(all.map(s => s.overround)),
      closingLine: median(all.map(s => s.line).filter(v => v != null)),
      anchor: 'soft-median', anchorBook: `${all.length}-book median`,
      altQuote: null,
    };
  }
  return null;
}

// ── Find matching game in an odds-feed array for a pick ──
function findMatchingGame(pick, oddsData, env) {
  const sport = String((pick && pick.sport) || '').toUpperCase();
  if ((sport === 'NCAAM' || sport === 'NCAAB')
      && require('./lib/default_on_flag').savedPickCloseEnabled(env)
      && Array.isArray(oddsData) && oddsData.length) {
    const wrapped = oddsData.map((game) => {
      if (!game) return game;
      return Object.assign({}, game, {
        awayTeam: game.awayTeam || game.away_team,
        homeTeam: game.homeTeam || game.home_team,
      });
    });
    const hits = ncaamMatchingGames(pick && pick.matchup, wrapped);
    if (hits.length) return hits[0];
  }
  const matchup = (pick.matchup || '').toLowerCase();
  const pickText = (pick.pick || '').toLowerCase();

  for (const game of oddsData) {
    const homeInMatchup = teamsMatch(game.home_team, matchup) || matchup.includes(lastWord(game.home_team));
    const awayInMatchup = teamsMatch(game.away_team, matchup) || matchup.includes(lastWord(game.away_team));
    if (homeInMatchup && awayInMatchup) return game;

    const homeInPick = teamsMatch(game.home_team, pickText) || pickText.includes(lastWord(game.home_team));
    const awayInPick = teamsMatch(game.away_team, pickText) || pickText.includes(lastWord(game.away_team));
    if ((homeInMatchup || homeInPick) && (awayInMatchup || awayInPick)) return game;
  }
  return null;
}

// ── Odds API fetchers (live or historical-at-timestamp), with in-run caching ──
function oddsBase(historical, env) {
  if (!historical) return 'https://api.the-odds-api.com/v4';
  require('./lib/historical-odds-guard').assertHistoricalOddsAllowed(env, 'track-clv-omega');
  return 'https://api.the-odds-api.com/v4/historical';
}

// Bulk full-game odds for a sport. atISO=null → current line; atISO set → historical snapshot.
async function fetchBulk(sportKey, atISO) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) { console.log('[track-clv] ODDS_API_KEY missing — skipping odds fetch'); return []; }
  const dateParam = atISO ? `&date=${encodeURIComponent(atISO)}` : '';
  try {
    const url = `${oddsBase(!!atISO)}/sports/${sportKey}/odds?regions=${ODDS_REGIONS}&markets=${FULL_MARKETS}&oddsFormat=american&apiKey=${apiKey}${dateParam}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) { console.log(`[track-clv] bulk ${sportKey} (${atISO || 'live'}): API ${resp.status}`); return []; }
    const json = await resp.json();
    return Array.isArray(json) ? json : (json.data || []); // historical wraps games in .data
  } catch (e) {
    console.log(`[track-clv] bulk ${sportKey} fetch failed: ${e.message}`);
    return [];
  }
}

// Per-event F5 odds for one MLB game. atISO=null → current; atISO set → historical at that time.
async function fetchEventF5(sportKey, eventId, atISO) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return null;
  const dateParam = atISO ? `&date=${encodeURIComponent(atISO)}` : '';
  try {
    const url = `${oddsBase(!!atISO)}/sports/${sportKey}/events/${eventId}/odds?regions=${ODDS_REGIONS}&markets=${F5_MARKETS}&oddsFormat=american&apiKey=${apiKey}${dateParam}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) return null;
    const json = await resp.json();
    return json && json.data ? json.data : json; // historical wraps event in .data; live is the event
  } catch (e) { return null; }
}

// ESPN finals for settlement. Men's college basketball uses the shared D1
// board when OMEGA_NCAAM_GRADE is on (NCAAM and NCAAB). That path is
// basketball/mens-college-basketball. NCAAM is not a local key here: the
// generic matcher would run while the grade flag is off.
const ESPN_ENDPOINTS = {
  'NBA': 'basketball/nba', 'NHL': 'hockey/nhl', 'NCAAB': 'basketball/mens-college-basketball',
  'NFL': 'football/nfl', 'NCAAF': 'football/college-football',
  'MLB': 'baseball/mlb', 'EPL': 'soccer/eng.1', 'La Liga': 'soccer/esp.1',
  'Serie A': 'soccer/ita.1', 'Bundesliga': 'soccer/ger.1', 'Ligue 1': 'soccer/fra.1',
  'MLS': 'soccer/usa.1', 'UCL': 'soccer/uefa.champions', 'UEL': 'soccer/uefa.europa',
  'Europa': 'soccer/uefa.europa',
};

async function fetchESPNScores(dateISO, sport) {
  if (collegeHoopsMatchEnabled(sport)) {
    const shared = require('./lib/espn-scoreboard');
    const games = await shared.fetchESPNScores(dateISO, sport);
    return (games || []).map((g) => ({
      awayTeam: g.awayTeam,
      awayAbbr: g.awayAbbr,
      awayScore: g.awayScore,
      homeTeam: g.homeTeam,
      homeAbbr: g.homeAbbr,
      homeScore: g.homeScore,
      state: g.state,
      statusName: g.statusName || '',
      completed: g.completed,
      startISO: g.startISO || null,
      awayScoreF5: null,
      homeScoreF5: null,
      awayInnings: 0,
      homeInnings: 0,
      f5Complete: false,
    }));
  }
  const endpoint = ESPN_ENDPOINTS[sport];
  if (!endpoint) return [];
  try {
    const dateParam = dateISO.replace(/-/g, '');
    const resp = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${endpoint}/scoreboard?dates=${dateParam}`, { signal: AbortSignal.timeout(6000) });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.events || []).map(ev => {
      const comp = ev.competitions?.[0];
      if (!comp) return null;
      const away = comp.competitors?.find(c => c.homeAway === 'away');
      const home = comp.competitors?.find(c => c.homeAway === 'home');
      if (!away || !home) return null;
      const status = comp.status || ev.status || {};
      // First-5-innings (F5) score from per-inning linescores (MLB only). An F5 bet settles on the
      // score THROUGH 5 innings and is locked once the bottom of the 5th is complete (we've advanced
      // past the 5th, or the game is final with >=5 innings on both sides).
      const isMLB = sport === 'MLB';
      const parseLS = (c) => Array.isArray(c?.linescores) ? c.linescores.map(l => Number(l.value ?? l.displayValue ?? 0) || 0) : [];
      const awayLS = isMLB ? parseLS(away) : [];
      const homeLS = isMLB ? parseLS(home) : [];
      const sum5 = (a) => a.slice(0, 5).reduce((s, v) => s + v, 0);
      const period = status.period || 0;
      const st = status.type?.state || 'pre';
      const f5Complete = isMLB && ((period > 5) || (st === 'post' && awayLS.length >= 5 && homeLS.length >= 5));
      return {
        awayTeam: away.team?.displayName || '', awayAbbr: away.team?.abbreviation || '',
        awayScore: parseInt(away.score) || 0,
        homeTeam: home.team?.displayName || '', homeAbbr: home.team?.abbreviation || '',
        homeScore: parseInt(home.score) || 0,
        state: st,
        statusName: status.type?.name || '',
        completed: status.type?.completed === undefined ? null : !!status.type.completed,
        startISO: ev.date || comp.date || null,
        awayScoreF5: isMLB ? sum5(awayLS) : null,
        homeScoreF5: isMLB ? sum5(homeLS) : null,
        awayInnings: awayLS.length,
        homeInnings: homeLS.length,
        f5Complete: !!f5Complete,
      };
    }).filter(Boolean);
  } catch (e) { return []; }
}

function gradeSideMatch(pickSide, espnTeam, espnAbbr, sport) {
  if (collegeHoopsMatchEnabled(sport)) return ncaamTeamsMatch(pickSide, espnTeam, espnAbbr);
  return teamsMatch(pickSide, espnTeam);
}

function findGameForGrading(pick, games) {
  const sport = pick.sport || '';
  const college = collegeHoopsMatchEnabled(sport);
  const matchup = (pick.matchup || '').toLowerCase();
  const parts = matchup.split(/\s+(?:@|vs\.?|at|v)\s+/i).map(s => s.trim()).filter(Boolean);
  const matches = [];
  if (college) {
    matches.push(...ncaamMatchingGames(pick.matchup, games));
  } else {
    for (const g of games) {
      const awayLast = normalizeTeam(g.awayTeam).split(' ').pop();
      const homeLast = normalizeTeam(g.homeTeam).split(' ').pop();
      const awayMatch = parts.some(p => gradeSideMatch(p, g.awayTeam, g.awayAbbr, sport))
        || (awayLast.length > 3 && matchup.includes(awayLast));
      const homeMatch = parts.some(p => gradeSideMatch(p, g.homeTeam, g.homeAbbr, sport))
        || (homeLast.length > 3 && matchup.includes(homeLast));
      if (awayMatch && homeMatch) matches.push(g);
    }
  }
  if (matches.length <= 1) return matches[0] || null;
  // Day-night doubleheader: both games match by team name. Settle against the game whose
  // start is nearest the pick's commenceTime (ported from get-results-alpha) — the first
  // match is the opener, and grading the nightcap against it wrote false losses.
  const ct = pick.commenceTime ? Date.parse(pick.commenceTime) : NaN;
  if (isNaN(ct)) return matches[0];
  let best = matches[0], bestDiff = Infinity;
  for (const g of matches) {
    const gt = g.startISO ? Date.parse(g.startISO) : NaN;
    if (isNaN(gt)) continue;
    const diff = Math.abs(gt - ct);
    if (diff < bestDiff) { bestDiff = diff; best = g; }
  }
  return best;
}

function gradePick(pick, game) {
  if (!game || game.state !== 'post') return 'pending';
  // Postponed / canceled / suspended games are voided by every major US book (no action).
  // ESPN marks them state:'post' with completed:false — catch BEFORE score-based grading,
  // or a PPD game settles as a real 0-0 final (false Under win / RL loss / ML push).
  if (/POSTPONED|CANCELL?ED|SUSPENDED/i.test(game.statusName || '') ||
      (game.state === 'post' && game.completed === false)) return 'push';
  const pickStr = (pick.pick || '').trim();
  const betType = (pick.betType || pick.market || '').toLowerCase();
  const src = (pick.source || '').toLowerCase();
  const isF5 = src === 'f5' || betType.startsWith('f5') || /\bf5\b/.test(pickStr.toLowerCase());
  // F5 bets settle on the score THROUGH 5 innings. Require >=5 recorded innings per side —
  // a final game missing linescores must stay pending (retried next run), never settle as
  // a phantom 0-0 F5 final or a false void.
  if (isF5 && ((game.awayInnings || 0) < 5 || (game.homeInnings || 0) < 5)) return 'pending';
  const awayScore = isF5 ? (game.awayScoreF5 ?? 0) : game.awayScore;
  const homeScore = isF5 ? (game.homeScoreF5 ?? 0) : game.homeScore;
  const pickTeamRaw = pickStr.replace(/[+-]\d+(\.\d+)?/g, '').replace(/ML$/i, '').replace(/\bF5\b/gi, '').replace(/\b(Over|Under)\b/gi, '').trim();
  let pickedAway = gradeSideMatch(pickTeamRaw, game.awayTeam, game.awayAbbr, pick.sport);
  let pickedHome = gradeSideMatch(pickTeamRaw, game.homeTeam, game.homeAbbr, pick.sport);
  if (collegeHoopsMatchEnabled(pick.sport)) {
    const side = ncaamPickedSide(pickTeamRaw, pick.matchup, game);
    pickedAway = side === 'away';
    pickedHome = side === 'home';
  }

  if (betType === 'total' || betType === 'f5 total' || /over|under/i.test(pickStr)) {
    const lineMatch = pickStr.match(/(over|under)\s*([\d.]+)/i);
    if (lineMatch) {
      const ou = lineMatch[1].toLowerCase(), line = parseFloat(lineMatch[2]), total = awayScore + homeScore;
      if (total === line) return 'push';
      return (ou === 'over' && total > line) || (ou === 'under' && total < line) ? 'win' : 'loss';
    }
  }
  if (/spread|puck|run line/.test(betType) || /[+-]\d+(\.\d+)?/.test(pickStr)) {
    const spreadMatch = pickStr.match(/([+-]\d+(\.\d+)?)/);
    if (spreadMatch && (pickedAway || pickedHome)) {
      const spread = parseFloat(spreadMatch[1]);
      const pickedScore = pickedAway ? awayScore : homeScore;
      const oppScore = pickedAway ? homeScore : awayScore;
      const adj = pickedScore + spread;
      if (adj === oppScore) return 'push';
      return adj > oppScore ? 'win' : 'loss';
    }
  }
  if (pickedAway || pickedHome) {
    const pickedScore = pickedAway ? awayScore : homeScore;
    const oppScore = pickedAway ? homeScore : awayScore;
    if (pickedScore === oppScore) return 'push';
    return pickedScore > oppScore ? 'win' : 'loss';
  }
  if (/draw/i.test(pickStr)) return awayScore === homeScore ? 'win' : 'loss';
  return 'pending';
}

function calcProfit(result, units, oddsStr) {
  if (result === 'pending' || result === 'push') return 0;
  const u = parseFloat((units || '1u').toString().replace(/u$/i, '')) || 1;
  const dollarPerUnit = 150;
  const risk = u * dollarPerUnit;
  const odds = parseInt((oddsStr || '-110').replace(/[^0-9+-]/g, ''));
  if (result === 'loss') return -risk;
  const win = odds > 0 ? risk * (odds / 100) : risk * (100 / Math.abs(odds));
  return Math.round(win);
}

// Aggregation bucket helper — keeps the {count, clvSum, beat} contract shape.
// Closer-to-pitch still wins. An explicit line exclusion replaces a stored
// number from the same or a worse snapshot, so a side flip does not stick.
function chooseCapture(prev, rec) {
  const prevScore = (prev && prev.clv != null && typeof prev.captureScore === 'number') ? prev.captureScore : Infinity;
  const excluded = rec && (rec.clvMethod === 'side-flip' || rec.clvMethod === 'over-cap');
  if (excluded && typeof rec.captureScore === 'number' && rec.captureScore <= prevScore) return rec;
  if (rec && rec.clv != null && rec.captureScore <= prevScore) return rec;
  if (prev && prev.clv != null) {
    return { ...prev, betType: rec.betType, market: rec.market, segment: rec.segment, source: rec.source };
  }
  return rec;
}

function bump(map, key, clv, beat) {
  if (!map[key]) map[key] = { count: 0, clvSum: 0, beat: 0 };
  map[key].count++;
  map[key].clvSum = +(map[key].clvSum + clv).toFixed(4);
  if (beat) map[key].beat++;
}
function finalizeBuckets(map) {
  for (const k of Object.keys(map)) {
    const d = map[k];
    d.beatRate = d.count ? +(d.beat / d.count).toFixed(4) : 0;
    d.avgCLV = d.count ? +(d.clvSum / d.count).toFixed(4) : 0;
  }
  return map;
}

// Day aggregates written on clv-{date}. Same math the handler used inline.
function summarizeTrackedPicks(clvPicks) {
  const validClvPicks = (clvPicks || []).filter(p => p && p.clv !== null && p.clv !== undefined);
  const avgCLV = validClvPicks.length > 0
    ? parseFloat((validClvPicks.reduce((sum, p) => sum + p.clv, 0) / validClvPicks.length).toFixed(4))
    : 0;
  const picksBeatClosing = validClvPicks.filter(p => p.beatClosing).length;

  const bySport = {}, byMarket = {}, bySource = {}, byGameType = {}, byCohort = {};
  const anchorBreakdown = {};
  for (const p of validClvPicks) {
    const s = p.sport || 'unknown';
    const m = p.market || 'unknown';
    const seg = p.segment || 'fullgame';
    const src = p.source || 'full-game';
    bump(bySport, s, p.clv, p.beatClosing);
    bump(byMarket, m, p.clv, p.beatClosing);
    bump(bySource, src, p.clv, p.beatClosing);
    bump(byGameType, seg, p.clv, p.beatClosing);
    bump(byCohort, `${seg}|${s}|${m}`, p.clv, p.beatClosing);
    const a = p.anchor || 'none';
    anchorBreakdown[a] = (anchorBreakdown[a] || 0) + 1;
  }
  finalizeBuckets(bySport); finalizeBuckets(byMarket); finalizeBuckets(bySource);
  finalizeBuckets(byGameType); finalizeBuckets(byCohort);

  const sharpAnchored = validClvPicks.filter(p => p.anchor && p.anchor !== 'soft-median' && p.anchor !== 'none').length;
  return {
    avgCLV,
    avgCLVCents: parseFloat((avgCLV * 100).toFixed(2)),
    picksBeatClosing,
    totalTracked: validClvPicks.length,
    sharpAnchoredCount: sharpAnchored,
    sharpAnchorPct: validClvPicks.length ? +((sharpAnchored / validClvPicks.length) * 100).toFixed(1) : 0,
    anchorBreakdown,
    bySport,
    byMarket,
    bySource,
    byGameType,
    byCohort,
  };
}

// ── Picks blob I/O + ESPN-only settlement ──
// Used by the early settle (Step 1.5) and the awaited morning sweep. Grading runs on cheap
// ESPN scoreboard calls and writes results back IMMEDIATELY — it must never wait behind the
// slow per-pick historical close capture (that ordering is how whole days stayed unsettled).
async function loadBlobJson(key, storeImpl) {
  if (storeImpl && typeof storeImpl.get === 'function') {
    try {
      const data = await storeImpl.get(key, { type: 'json' });
      return data || null;
    } catch (e) { return null; }
  }
  try {
    const { getStore } = await import('@netlify/blobs');
    const store = getStore('edge-picks-omega');
    const data = await store.get(key, { type: 'json' });
    if (data) return data;
  } catch (e) { /* fall through to REST */ }
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
  if (!token) return null;
  try {
    const url = `https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/${key}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (resp.ok) return await resp.json();
  } catch (e) { /* ignore */ }
  return null;
}

async function loadPicksData(dateISO, storeImpl) {
  return loadBlobJson(`picks-${dateISO}`, storeImpl);
}

async function loadClvData(dateISO, storeImpl) {
  return loadBlobJson(`clv-${dateISO}`, storeImpl);
}

async function writeClvData(dateISO, clvData, storeImpl) {
  if (storeImpl && typeof storeImpl.setJSON === 'function') {
    await storeImpl.setJSON(`clv-${dateISO}`, clvData);
    return true;
  }
  try {
    const { getStore } = await import('@netlify/blobs');
    const store = getStore('edge-picks-omega');
    await store.setJSON(`clv-${dateISO}`, clvData);
    return true;
  } catch (e) { /* fall through to REST */ }
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
  if (!token) return false;
  try {
    const url = `https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/clv-${dateISO}`;
    const resp = await fetch(url, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(clvData),
    });
    return resp.ok;
  } catch (e) { return false; }
}

async function writePicksData(dateISO, picksData) {
  try {
    const { refuseLockedOverwrite } = require('./lib/omega-v2/process_lock');
    const gate = await refuseLockedOverwrite(dateISO, picksData, {
      readCurrent: async () => {
        try {
          const { getStore } = await import('@netlify/blobs');
          const store = getStore('edge-picks-omega');
          return await store.get(`picks-${dateISO}`, { type: 'json' });
        } catch (_) { return null; }
      },
    });
    if (gate.refused) return false;
  } catch (lockErr) {
    console.error(`[process-lock] writePicksData ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
  }
  try {
    const { getStore } = await import('@netlify/blobs');
    const store = getStore('edge-picks-omega');
    await store.setJSON(`picks-${dateISO}`, picksData);
    return true;
  } catch (e) { /* fall through to REST */ }
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
  if (!token) return false;
  try {
    const url = `https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/picks-${dateISO}`;
    const resp = await fetch(url, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(picksData),
    });
    return resp.ok;
  } catch (e) { return false; }
}

function parlayLegKey(row) {
  return [
    String((row && (row.pick || row.side)) || '').trim(),
    String((row && row.matchup) || '').trim(),
  ].join('||');
}

// Same push rules as gradeParlay: a loss loses the ticket, a win needs every
// live leg to win, and an all-push ticket pushes. Pending stays pending.
function parlayTicketResult(legs) {
  const results = (legs || []).map((leg) => (leg && leg.result) || 'pending');
  if (results.length < 2) return null;
  if (results.includes('loss')) return 'loss';
  if (results.includes('pending')) return 'pending';
  if (results.every((row) => row === 'win')) return 'win';
  const live = results.filter((row) => row !== 'push');
  if (!live.length) return 'push';
  if (live.every((row) => row === 'win')) return 'win';
  return 'pending';
}

function parlayNeedsWork(picksData) {
  const straights = new Map();
  for (const pick of (picksData && picksData.picks) || []) {
    if (pick && pick.result && pick.result !== 'pending') straights.set(parlayLegKey(pick), pick);
  }
  for (const ticket of (picksData && picksData.parlayLegs) || []) {
    if (!ticket || !Array.isArray(ticket.legs)) continue;
    for (const leg of ticket.legs) {
      if (!leg || (leg.result && leg.result !== 'pending')) continue;
      if (straights.has(parlayLegKey(leg))) return true;
    }
    const next = parlayTicketResult(ticket.legs);
    if (next && next !== 'pending' && ticket.result !== next) return true;
  }
  return false;
}

// Copy a settled straight onto the matching parlay leg, then grade the ticket.
function stampParlayLegs(picksData) {
  const straights = new Map();
  for (const pick of (picksData && picksData.picks) || []) {
    if (pick && pick.result && pick.result !== 'pending') straights.set(parlayLegKey(pick), pick);
  }
  let changed = false;
  for (const ticket of (picksData && picksData.parlayLegs) || []) {
    if (!ticket || !Array.isArray(ticket.legs)) continue;
    for (const leg of ticket.legs) {
      if (!leg || (leg.result && leg.result !== 'pending')) continue;
      const straight = straights.get(parlayLegKey(leg));
      if (!straight) continue;
      leg.result = straight.result;
      leg.profit = straight.profit;
      leg.finalScore = straight.finalScore;
      leg.settledAt = straight.settledAt;
      changed = true;
    }
    const next = parlayTicketResult(ticket.legs);
    if (next && ticket.result !== next) {
      ticket.result = next;
      if (next === 'loss' && ticket.units != null) {
        ticket.profit = calcProfit('loss', ticket.units, ticket.odds || ticket.combinedOdds);
      } else if (next === 'push') {
        ticket.profit = 0;
      }
      changed = true;
    }
  }
  return changed;
}

// Grade every unsettled pick for a date via ESPN finals and write results back to the picks
// blob. Also stamps matching parlayLegs[].legs[] from the straight, then sets the ticket
// result (loss if any leg loses, win only if every leg wins). Mutates picksData in place
// (so later steps in the same run see the results and the Step 6.5 guard doesn't re-write).
// Returns the number of straights settled this call.
async function settleResultsForDate(dateISO, picksData, deps) {
  if (!picksData || typeof picksData !== 'object') return 0;
  const fetchScores = (deps && deps.fetchESPNScores) || fetchESPNScores;
  const write = (deps && deps.writePicksData) || writePicksData;
  const unsettled = (picksData.picks || []).filter(p => !p.result || p.result === 'pending');
  if (!unsettled.length && !parlayNeedsWork(picksData)) return 0;
  let settledCount = 0;
  if (unsettled.length) {
    const sports = [...new Set(unsettled.map(p => p.sport).filter(Boolean))];
    const scoresBySport = {};
    await Promise.all(sports.map(async s => { scoresBySport[s] = await fetchScores(dateISO, s); }));
    for (const p of picksData.picks || []) {
      if (p.result && p.result !== 'pending') continue;
      const game = findGameForGrading(p, scoresBySport[p.sport] || []);
      if (!game) continue;
      const result = gradePick(p, game);
      if (result === 'pending') continue;
      p.result = result;
      p.profit = calcProfit(result, p.units, p.odds || p.pickTimeOdds);
      p.finalScore = `${game.awayScore}-${game.homeScore}`;
      p.settledAt = new Date().toISOString();
      settledCount++;
    }
  }
  const parlayChanged = stampParlayLegs(picksData);
  if (settledCount > 0 || parlayChanged) {
    const ok = await write(dateISO, picksData);
    if (!ok) console.log(`[track-clv] WARNING: settled ${settledCount} picks for ${dateISO} but blob write failed`);
  }
  return settledCount;
}

async function resyncSettledDay(dateISO, settledCount, env, deps, picks) {
  if (!(settledCount > 0) || !dailyResultsResyncEnabled(env)) return;
  try {
    const mirror = require('./lib/supa-mirror');
    await mirror.resyncDailyResults(dateISO, {
      env,
      picks,
      fetch: (deps && deps.fetch) || fetch,
      blobs: deps && deps.blobs,
      gradeDay: deps && deps.gradeDay,
      games: deps && deps.games,
      resultsCache: deps && deps.resultsCache,
      // Tests pass deps and do not opt in. The scheduled handler has no deps.
      allowLiveGrade: !deps || deps.allowLiveGrade === true,
    });
  } catch (err) {
    console.error(`[track-clv] daily_results ${dateISO}: ${err && err.message ? err.message : err}`);
  }
}

// Same no-vig CLV record the per-pick loop writes. A saved attach passes
// snapAt null so an existing non-null close (lower captureScore) still wins.
function recordWithClose(baseRecord, close, pick, sideInfo, env, timing) {
  const snapAt = timing && timing.snapAt;
  const commenceMs = timing && timing.commenceMs;
  const nowMs = timing && timing.nowMs != null ? timing.nowMs : Date.now();
  const gameObj = timing && timing.gameObj;
  let captureMinsToCommence = null;
  if (snapAt) captureMinsToCommence = 0; // historical snapshot is taken AT commence
  else if (Number.isFinite(commenceMs)) captureMinsToCommence = Math.round((commenceMs - nowMs) / 60000);
  // Lower captureScore = closer to (and ideally just before) first pitch.
  const captureScore = captureMinsToCommence == null ? 5e5
    : (captureMinsToCommence >= -PRE_PITCH_BUFFER_MIN ? Math.max(0, captureMinsToCommence) : 1e6 + Math.abs(captureMinsToCommence));

  let rec;
  if (!close || !close.overround) {
    rec = {
      ...baseRecord,
      closingOdds: close ? String(close.sideOdds) : null,
      closingLine: close ? (close.closingLine ?? null) : null,
      anchor: close ? close.anchor : null,
      anchorBook: close ? close.anchorBook : null,
      pickTimeImplied: impliedProbability(pick.odds),
      closingImplied: close && close.sideRaw != null ? +close.sideRaw.toFixed(4) : null,
      pickTimeNoVig: null, closingNoVig: null, closingOverround: null, betDevigMethod: null,
      clv: null, clvCents: null, clvRaw: null, beatClosing: null,
      closeSnapshotAt: null, captureMinsToCommence, captureScore: 5e5,
      error: gameObj ? 'Could not extract sharp closing price for this market' : 'No matching game found in odds feed',
    };
    if (close && close.closeFallback) rec.closeFallback = close.closeFallback;
    return rec;
  }

  const betRaw = impliedProbability(pick.odds);
  const powered = close.oppOdds != null ? gradePowerClv(pick.odds, close.sideOdds, close.oppOdds) : null;
  const closingNoVig = powered ? powered.closingNoVig : +(close.sideRaw / close.overround).toFixed(4);
  // No second close price: proportional split. A two-sided close uses power.
  // The bet's other side is not on the ticket, so the power path rebuilds it
  // from this close overround. It does not copy the bet price into the fair.
  const pickTimeNoVig = powered ? powered.pickTimeNoVig : (betRaw != null ? +(betRaw / close.overround).toFixed(4) : null);
  const clv = powered ? powered.clv : ((pickTimeNoVig != null) ? +(closingNoVig - pickTimeNoVig).toFixed(4) : null);
  const clvRaw = (betRaw != null && close.sideRaw != null) ? +(close.sideRaw - betRaw).toFixed(4) : null;

  rec = {
    ...baseRecord,
    closingOdds: String(close.sideOdds),
    closingLine: close.closingLine ?? null,
    anchor: close.anchor,
    anchorBook: close.anchorBook,
    pickTimeImplied: betRaw != null ? +betRaw.toFixed(4) : null,
    closingImplied: close.sideRaw != null ? +close.sideRaw.toFixed(4) : null,
    pickTimeNoVig,
    closingNoVig,
    closingOverround: +close.overround.toFixed(4),
    betDevigMethod: powered ? 'power' : 'closing-overround',
    // 'clv' is the TRUE two-sided no-vig CLV. Field name preserved for the generator's
    // CLV-feedback loop and get-analytics, which both read pick.clv numerically.
    clv,
    clvCents: clv != null ? +(clv * 100).toFixed(2) : null,
    clvRaw, // legacy raw-implied (closing − bet) difference, for transparency
    beatClosing: clv != null ? clv > 0 : null,
    closeSnapshotAt: snapAt || new Date().toISOString(),
    captureMinsToCommence,
    captureScore,
  };
  // Moved spread/total: score the bet's own number. Flag off keeps rec.
  const lineExtra = {
    sport: pick.sport,
    market: pick.betType || pick.market,
    side: sideInfo,
    betLine: baseRecord.betLine,
    closeLine: close.closingLine,
    altQuote: close.altQuote || null,
    betOdds: pick.odds,
  };
  rec = applyToRecord(rec, lineExtra, env);
  rec = enforceLineMatch(rec, lineExtra, env);
  if (close.closeFallback) rec.closeFallback = close.closeFallback;
  if (close.savedAttach) {
    rec.closeSource = 'saved-pinnacle';
    if (close.closeSnapshotAt) rec.closeSnapshotAt = close.closeSnapshotAt;
  }
  console.log(`[track-clv] ${pick.sport} ${pick.pick}: bet=${pick.odds} close=${close.sideOdds}@${close.anchorBook}(${close.anchor}) noVigCLV=${rec.clvCents}c min2pitch=${captureMinsToCommence}`);
  return rec;
}

function pickForSavedAttach(rec, cardPick) {
  const card = cardPick || {};
  return {
    sport: card.sport || rec.sport,
    matchup: card.matchup || rec.matchup,
    pick: card.pick || rec.pick,
    betType: card.betType || card.market || rec.betType || rec.market,
    market: card.market || card.betType || rec.market || rec.betType,
    odds: card.odds != null && card.odds !== '' ? card.odds : rec.pickTimeOdds,
    commenceTime: card.commenceTime || rec.commenceTime,
    betLine: rec.betLine != null ? rec.betLine : (card.betLine != null ? card.betLine : card.line),
    closingOdds: card.closingOdds != null ? card.closingOdds : null,
    closingLine: card.closingLine != null ? card.closingLine : null,
    oppOdds: card.oppOdds != null ? card.oppOdds : null,
    closeSnapshotAt: card.closeSnapshotAt || null,
    closeFallback: card.closeFallback || null,
  };
}

async function runSavedAttachBackfill(dates, ctx) {
  const env = ctx.env || {};
  const storeImpl = ctx.storeImpl;
  const fetchImpl = ctx.fetchImpl;
  const deps = ctx.deps || {};
  const nowMs = ctx.nowMs;
  const report = {
    ok: true,
    mode: 'saved-attach-backfill',
    dates,
    attached: 0,
    skipped: 0,
    missed: 0,
    absent: 0,
    wrote: [],
    oddsApi: false,
  };
  for (const dateISO of dates) {
    const picksData = await loadPicksData(dateISO, storeImpl);
    const clv = await loadClvData(dateISO, storeImpl);
    if (!clv || !Array.isArray(clv.picks) || !clv.picks.length) {
      report.absent += 1;
      continue;
    }
    const cardPicks = (picksData && picksData.picks) || [];
    const injected = deps.savedByDate && deps.savedByDate[dateISO];
    const bundle = injected
      ? {
        games: injected.games || [],
        snapshots: injected.snapshots || [],
        events: injected.events || [],
        summaryPicks: injected.summaryPicks || injected.picks || [],
      }
      : await loadSavedBundle(dateISO, cardPicks.length ? cardPicks : clv.picks, {
        env,
        fetchImpl,
        allowBoard: true,
        allowRemote: true,
      });
    let changed = false;
    for (let i = 0; i < clv.picks.length; i += 1) {
      const rec = clv.picks[i];
      if (!rec) continue;
      if (rowHasClose(rec)) {
        report.skipped += 1;
        continue;
      }
      const card = cardPicks.find((row) => row && row.pick === rec.pick && (!rec.matchup || row.matchup === rec.matchup));
      const pick = pickForSavedAttach(rec, card);
      const close = resolveSavedClose(pick, bundle, env);
      if (!close || !close.overround) {
        report.missed += 1;
        continue;
      }
      const sideInfo = pickSideInfo(pick);
      const commenceMs = Date.parse(pick.commenceTime);
      const base = {
        pick: rec.pick,
        matchup: rec.matchup,
        sport: rec.sport || pick.sport || null,
        betType: rec.betType || pick.betType || null,
        market: rec.market || rec.betType || pick.betType || null,
        segment: rec.segment || segmentOf(pick),
        source: rec.source || sourceKey(pick),
        units: rec.units || null,
        pickTimeOdds: rec.pickTimeOdds || pick.odds || 'N/A',
        betLine: rec.betLine != null ? rec.betLine : parseBetLine(pick, sideInfo),
        commenceTime: rec.commenceTime || pick.commenceTime || null,
      };
      const filled = recordWithClose(base, close, pick, sideInfo, env, {
        gameObj: null,
        snapAt: null,
        commenceMs,
        nowMs,
      });
      if (!filled || filled.clv == null && (filled.closingOdds == null || filled.closingOdds === '')) {
        report.missed += 1;
        continue;
      }
      const next = Object.assign({}, rec);
      const keys = [
        'closingOdds', 'closingLine', 'anchor', 'anchorBook',
        'pickTimeImplied', 'closingImplied', 'pickTimeNoVig', 'closingNoVig', 'closingOverround',
        'betDevigMethod', 'clv', 'clvCents', 'clvRaw', 'beatClosing',
        'closeSnapshotAt', 'captureMinsToCommence', 'captureScore',
        'clvMethod', 'lineDiff', 'clvRawLine', 'closeSource',
      ];
      for (const key of keys) {
        if (next[key] == null || next[key] === '') next[key] = filled[key];
      }
      if (next.error && /No matching game|Could not extract sharp/.test(String(next.error))) next.error = null;
      clv.picks[i] = attachRealizedAliases(next);
      report.attached += 1;
      changed = true;
    }
    if (changed) {
      Object.assign(clv, summarizeTrackedPicks(clv.picks));
      await writeClvData(dateISO, clv, storeImpl);
      report.wrote.push(dateISO);
    }
  }
  return report;
}

async function handle(event, deps) {
  if (event && event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS, body: '' };
  }

  const env = (deps && deps.env) || process.env;
  const fetchImpl = (deps && deps.fetch) || fetch;
  const storeImpl = (deps && deps.store) || null;
  let heldLock = null;

  try {
    // Determine date — default to today ET
    const params = (event && event.queryStringParameters) || {};
    let body = {};
    if (event && event.body != null && event.body !== '') {
      try { body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body; } catch (_) { body = {}; }
    }
    if (!body || typeof body !== 'object') body = {};
    const now = (deps && deps.now) ? new Date(deps.now) : new Date();
    const estOffset = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const etHour = estOffset.getHours();
    const explicitDate = body.date || params.date || null;
    const dateISO = explicitDate || estOffset.toISOString().split('T')[0];
    const nowMs = Date.now();

    // Saved-close backfill. Null CLV fields only. No Odds API. =off writes nothing.
    const backfillReq = parseBackfillRequest(params, body, now);
    if (backfillReq) {
      if (backfillReq.error) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: backfillReq.error }) };
      }
      if (!savedClvAttachEnabled(env)) {
        return {
          statusCode: 200,
          headers: CORS,
          body: JSON.stringify({ ok: true, skipped: 'flag-off', attached: 0, mode: 'saved-attach-backfill', oddsApi: false }),
        };
      }
      const report = await runSavedAttachBackfill(backfillReq.dates, {
        env, fetchImpl, storeImpl, deps, nowMs: now.getTime(),
      });
      return { statusCode: 200, headers: CORS, body: JSON.stringify(report) };
    }
    const storedRequested = body.storedCloses === true || params.storedCloses === '1' || params.storedCloses === 'true';
    const storedMode = storedRequested || closesAt3amEnabled(env);
    const wantSweep = body.sweep === true || params.sweep === '1' || params.sweep === 'true';

    // 3 AM path: fired by capture-closes-3am-background (stored closes + sweep)
    // or a morning run with no explicit date. A scheduler retry is a no-op.
    const morningSettle = storedRequested || wantSweep || (!explicitDate && etHour < 12);
    if (morningSettle && pullSlotLockEnabled(env)) {
      const lockSkip = await guardDateLock({
        enabled: true,
        force: !!(deps && deps.force) || forceOverride(event, env),
        read: deps && deps.lockRead,
        write: deps && deps.lockWrite,
        key: trackLockKey(dateISO),
        now,
        label: 'track-clv',
      });
      if (lockSkip && lockSkip.skipped) {
        return {
          statusCode: 200,
          headers: CORS,
          body: JSON.stringify({ ok: true, skipped: lockSkip.skipped, date: dateISO }),
        };
      }
      if (lockSkip && lockSkip.holder) heldLock = lockSkip;
    }

    console.log(`[track-clv] Tracking CLV for date: ${dateISO}`);

    // Morning runs also settle YESTERDAY's picks — evening games finish after the last
    // same-day run (7pm ET). This next-morning pass also captures yesterday's TRUE closes
    // from closes already stored. OMEGA_CLOSES_AT_3AM (default on) reads those closes
    // and does not call the Odds API, and does not POST to legacy track-clv.
    const morningWindow = !explicitDate && etHour < 12;
    if (wantSweep || morningWindow) {
      // Settle recent days INLINE and AWAITED. The old fire-and-forget self-POST usually died
      // with the lambda before the request left the process — any date whose games all ended
      // after the 7pm run stayed unsettled forever (55% of picks at one point). ESPN grading
      // is cheap; sweep the last 7 days here. Dates with nothing unsettled cost one blob read.
      const sweepDates = [];
      for (let back = 1; back <= 7; back++) {
        const d = new Date(estOffset); d.setDate(d.getDate() - back);
        sweepDates.push(d.toISOString().split('T')[0]);
      }
      for (const swISO of sweepDates) {
        try {
          const swPicks = await loadPicksData(swISO, storeImpl);
          if (!swPicks || !Array.isArray(swPicks.picks) || !swPicks.picks.length) continue;
          const n = await settleResultsForDate(swISO, swPicks, deps);
          if (n > 0) console.log(`[track-clv] Sweep settled ${n} picks for ${swISO}`);
          await resyncSettledDay(swISO, n, env, deps, swPicks);
        } catch (e) { console.log(`[track-clv] Sweep ${swISO} failed: ${e.message}`); }
      }
      // Yesterday and the day before: awaited Supabase true closes (no Odds API).
      // upgradeDatesFromStore also scores clv.candidates (trueClose + candidateTrueCloseBySport).
      // The old fire-and-forget POST to legacy track-clv died with the lambda, so the
      // 23:00 snapshot was never upgraded. OMEGA_CLV_TRUE_CLOSE=off keeps that POST
      // only when OMEGA_CLOSES_AT_3AM is also off. Stored mode never calls legacy track-clv.
      const yestISO = sweepDates[0];
      const priorISO = sweepDates[1];
      if (storedMode || trueCloseOn(env)) {
        if (trueCloseOn(env)) {
          try {
            const { upgradeDatesFromStore } = require('./lib/clv-true-close');
            await upgradeDatesFromStore([yestISO, priorISO], {
              env,
              fetchImpl,
              readClv: (d) => loadClvData(d, storeImpl),
              readPicks: (d) => loadPicksData(d, storeImpl),
              writeClv: (d, data) => writeClvData(d, data, storeImpl),
            });
          } catch (e) {
            console.log(`[track-clv] Supabase true-close upgrade failed: ${e.message}`);
          }
        }
      } else {
        const siteURL = env.URL || 'https://webetsocial.com';
        fetchImpl(`${siteURL}/.netlify/functions/track-clv?date=${yestISO}`, { method: 'POST' })
          .then(() => console.log(`[track-clv] Triggered overnight CLV capture for ${yestISO}`))
          .catch((e) => console.log(`[track-clv] Yesterday CLV trigger failed: ${e.message}`));
      }
    } else if (!explicitDate && trueCloseOn(env) && pickClvFillEnabled(env)) {
      // Cron is 07:00, 17:00, 23:00 UTC. After DST only 07:00 UTC is before noon
      // ET, so the block above is the only scheduled yesterday upgrade. Noon and
      // evening still fill yesterday from closes already in Supabase.
      const back = new Date(estOffset);
      back.setDate(back.getDate() - 1);
      const yestOnly = back.toISOString().split('T')[0];
      try {
        const { upgradeDatesFromStore } = require('./lib/clv-true-close');
        await upgradeDatesFromStore([yestOnly], {
          env,
          fetchImpl,
          readClv: (d) => loadClvData(d, storeImpl),
          readPicks: (d) => loadPicksData(d, storeImpl),
          writeClv: (d, data) => writeClvData(d, data, storeImpl),
        });
      } catch (e) {
        const msg = String(e && e.message || 'error');
        console.log(`[track-clv] pickClv fill failed: ${/bearer|token|authorization|api[_-]?key/i.test(msg) ? 'unavailable' : msg}`);
      }
    }

    // ── Step 1: Load today's picks from Blobs ──
    const picksData = await loadPicksData(dateISO, storeImpl);

    if (!picksData || !picksData.picks || picksData.picks.length === 0) {
      return {
        statusCode: 200,
        headers: CORS,
        body: JSON.stringify({
          error: false,
          message: `No picks found for ${dateISO}. Generate picks first.`,
          date: dateISO,
        }),
      };
    }

    console.log(`[track-clv] Found ${picksData.picks.length} picks for ${dateISO}`);

    // ── Step 1.5: Settle results FIRST. The per-pick historical close capture below is the
    // slow part of this sync function; if it times out, grading must already be on disk.
    try {
      const early = await settleResultsForDate(dateISO, picksData, deps);
      if (early > 0) console.log(`[track-clv] Early-settled ${early} picks for ${dateISO}`);
      await resyncSettledDay(dateISO, early, env, deps, picksData);
    } catch (e) { console.log(`[track-clv] Early settle failed (non-fatal): ${e.message}`); }

    // ── Step 2: Load existing CLV data (merge mode — keep the capture closest to first pitch) ──
    let existingClv = null;
    if (storeImpl && typeof storeImpl.get === 'function') {
      try { existingClv = await storeImpl.get(`clv-${dateISO}`, { type: 'json' }); } catch (e) { existingClv = null; }
    } else {
      try {
        const { getStore } = await import('@netlify/blobs');
        const store = getStore('edge-picks-omega');
        existingClv = await store.get(`clv-${dateISO}`, { type: 'json' });
      } catch (e) {
        try {
          const token = process.env.NETLIFY_AUTH_TOKEN;
          const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
          if (token) {
            const url = `https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/clv-${dateISO}`;
            const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
            if (resp.ok) existingClv = await resp.json();
          }
        } catch (e2) { /* ignore */ }
      }
    }
    const findExisting = (pick) => (existingClv && Array.isArray(existingClv.picks))
      ? existingClv.picks.find(p => p.pick === pick.pick && p.matchup === pick.matchup)
      : null;

    // ── Step 3: Per-pick close capture ──
    // Caches keyed within this run so multiple picks on the same game/snapshot reuse one call.
    const bulkCache = new Map();   // `${sportKey}|${atISO||'live'}` -> games[]
    const eventCache = new Map();  // `${eventId}|${atISO||'live'}`  -> eventObj
    const getBulk = async (sportKey, atISO) => {
      const k = storedMode ? `${sportKey}|stored` : `${sportKey}|${atISO || 'live'}`;
      if (!bulkCache.has(k)) {
        if (storedMode) {
          bulkCache.set(k, await loadStoredEventsForSport(sportKey, {
            date: dateISO,
            blobs: deps && deps.closeBlobs,
            storedEventsBySport: deps && deps.storedEventsBySport,
            readMaster: deps && deps.readMaster,
            env,
          }));
        } else {
          bulkCache.set(k, await fetchBulk(sportKey, atISO));
        }
      }
      return bulkCache.get(k);
    };
    const getEventF5 = async (sportKey, eventId, atISO) => {
      if (storedMode) return null;
      const k = `${eventId}|${atISO || 'live'}`;
      if (!eventCache.has(k)) eventCache.set(k, await fetchEventF5(sportKey, eventId, atISO));
      return eventCache.get(k);
    };

    const savedAttachOn = savedClvAttachEnabled(env);
    let savedBundlePromise = null;
    function getSavedBundle() {
      if (!savedAttachOn) return Promise.resolve({ games: [], snapshots: [], events: [], summaryPicks: [] });
      if (!savedBundlePromise) {
        const injected = deps && (deps.savedProvided || deps.savedGames || deps.savedSnapshots || deps.savedEvents || deps.savedSummary);
        savedBundlePromise = loadSavedBundle(dateISO, picksData.picks, {
          env,
          fetchImpl,
          provided: !!injected,
          games: deps && deps.savedGames,
          snapshots: deps && deps.savedSnapshots,
          events: deps && deps.savedEvents,
          summaryPicks: deps && deps.savedSummary,
          allowRemote: !injected,
          allowBoard: false,
        }).catch((err) => {
          const msg = String(err && err.message || 'error');
          console.log(`[track-clv] saved attach load failed: ${/bearer|token|authorization|api[_-]?key/i.test(msg) ? 'unavailable' : msg.slice(0, 180)}`);
          return { games: [], snapshots: [], events: [], summaryPicks: [] };
        });
      }
      return savedBundlePromise;
    }

    const clvPicks = [];

    for (const pick of picksData.picks) {
      const sideInfo = pickSideInfo(pick);
      const sportKey = ODDS_SPORTS_MAP[pick.sport];
      const prev = findExisting(pick);

      const baseRecord = {
        pick: pick.pick,
        matchup: pick.matchup,
        sport: pick.sport || null,
        betType: pick.betType || pick.market || null,
        market: pick.betType || pick.market || null,
        segment: segmentOf(pick),
        source: sourceKey(pick),
        units: pick.units || null,
        pickTimeOdds: pick.odds || 'N/A',
        betLine: parseBetLine(pick, sideInfo),
        // Carried so findGameForGrading can disambiguate doubleheaders in the CLV grading
        // pass too (older clv records without it fall back to first-match).
        commenceTime: pick.commenceTime || null,
      };

      if (!sportKey) {
        // Unmapped sport — carry forward any prior capture, else record untracked.
        clvPicks.push(prev || { ...baseRecord, closingOdds: null, clv: null, clvCents: null, beatClosing: null, error: `Sport not mapped: ${pick.sport}` });
        continue;
      }

      // Resolve the game + decide live vs historical close.
      let commenceISO = pick.commenceTime || null;
      let commenceMs = commenceISO ? Date.parse(commenceISO) : NaN;
      let gameObj = null;
      let snapAt = null; // null → live current; ISO → historical snapshot
      const started = Number.isFinite(commenceMs) && commenceMs < nowMs - PRE_PITCH_BUFFER_MIN * 60000;

      // A started game with the flag on and stored mode off must not buy a
      // historical Odds API snapshot when the saved Pinnacle close is already here.
      let savedClose = null;
      if (savedAttachOn && started && !storedMode) {
        savedClose = resolveSavedClose(pick, await getSavedBundle(), env);
      }

      if (!savedClose) {
        // Upcoming (or commence unknown) → current line.
        if (!commenceISO || !Number.isFinite(commenceMs) || commenceMs >= nowMs - PRE_PITCH_BUFFER_MIN * 60000) {
          const games = await getBulk(sportKey, null);
          gameObj = findMatchingGame(pick, games, env);
          if (gameObj) { commenceISO = gameObj.commence_time || commenceISO; commenceMs = Date.parse(commenceISO); }
        }
        // Past/started, or live miss but we know commence → historical snapshot AT first pitch (the true close).
        if (!gameObj && Number.isFinite(commenceMs)) {
          const games = await getBulk(sportKey, commenceISO);
          gameObj = findMatchingGame(pick, games, env);
          if (gameObj) snapAt = commenceISO;
        }
      }

      // F5 markets live only on the per-event endpoint.
      let extractObj = gameObj;
      if (gameObj && sideInfo.isF5 && gameObj.id) {
        const ev = await getEventF5(sportKey, gameObj.id, snapAt);
        if (ev) extractObj = ev;
      }

      let close = savedClose && savedClose.overround
        ? savedClose
        : (gameObj ? extractClose(extractObj, sideInfo, pick, env) : null);
      // Feed miss (game already dropped): saved snapshots or the card pick's quote.
      if ((!close || !close.overround) && savedAttachOn) {
        const bundle = await getSavedBundle();
        const cached = [];
        for (const key of [`${sportKey}|stored`, `${sportKey}|live`, `${sportKey}|${commenceISO}`]) {
          const rows = bulkCache.get(key);
          if (Array.isArray(rows)) cached.push(...rows);
        }
        const retry = resolveSavedClose(pick, {
          games: bundle.games,
          snapshots: bundle.snapshots,
          events: (bundle.events || []).concat(cached),
          summaryPicks: bundle.summaryPicks,
        }, env);
        if (retry && retry.overround) {
          close = retry;
          savedClose = retry;
          snapAt = null;
        }
      }

      const rec = recordWithClose(baseRecord, close, pick, sideInfo, env, {
        gameObj: savedClose ? { id: 'saved' } : gameObj,
        snapAt: savedClose ? null : snapAt,
        commenceMs,
        nowMs,
      });

      // Merge: keep whichever capture is closer to first pitch (and ideally pre-pitch).
      clvPicks.push(chooseCapture(prev, rec));
    }

    // ── Step 4: Grade outcomes via ESPN final scores (unchanged contract) ──
    const sportsInPicks = [...new Set(picksData.picks.map(p => p.sport).filter(Boolean))];
    const espnScoresBySport = {};
    await Promise.all(sportsInPicks.map(async sport => {
      espnScoresBySport[sport] = await fetchESPNScores(dateISO, sport);
    }));

    let settledCount = 0;
    for (const clvPick of clvPicks) {
      const sportGames = espnScoresBySport[clvPick.sport] || [];
      const game = findGameForGrading(clvPick, sportGames);
      const result = gradePick(clvPick, game);
      const profit = calcProfit(result, clvPick.units, clvPick.pickTimeOdds);
      clvPick.result = result;
      clvPick.profit = profit;
      if (game && game.state === 'post') {
        clvPick.finalScore = `${game.awayScore}-${game.homeScore}`;
        settledCount++;
      }
    }
    console.log(`[track-clv] Graded ${settledCount}/${clvPicks.length} picks via ESPN scores`);

    // ── Step 5: Summary stats + beat-rate breakouts (per source / market / segment / cohort) ──
    const {
      avgCLV,
      avgCLVCents,
      picksBeatClosing,
      totalTracked,
      sharpAnchoredCount,
      sharpAnchorPct,
      anchorBreakdown,
      bySport,
      byMarket,
      bySource,
      byGameType,
      byCohort,
    } = summarizeTrackedPicks(clvPicks);

    const settledResults = clvPicks.filter(p => p.result && p.result !== 'pending');
    const wins = settledResults.filter(p => p.result === 'win').length;
    const losses = settledResults.filter(p => p.result === 'loss').length;
    const pushes = settledResults.filter(p => p.result === 'push').length;
    const totalProfit = settledResults.reduce((s, p) => s + (p.profit || 0), 0);

    const clvData = {
      date: dateISO,
      capturedAt: new Date().toISOString(),
      clvMethod: 'no-vig-sharp-anchor-v2',
      picks: clvPicks,
      avgCLV,
      avgCLVCents,
      picksBeatClosing,
      totalTracked,
      totalPicks: picksData.picks.length,
      sharpAnchoredCount,
      sharpAnchorPct,
      anchorBreakdown,
      bySport, byMarket,
      bySource, byGameType, byCohort, // ADDED — full-game vs F5 + per-source/market/cohort beat-rate
      // Settlement results (unchanged)
      wins, losses, pushes,
      totalProfit,
      settled: settledResults.length,
      pending: clvPicks.length - settledResults.length,
    };

    // ── Step 6: Store CLV data in Blobs ──
    try {
      let store = storeImpl;
      if (!store || typeof store.setJSON !== 'function') {
        const { getStore } = await import('@netlify/blobs');
        store = getStore('edge-picks-omega');
      }
      // Merge bet-time model fields from picks blob onto CLV rows
      try {
        const srcPicks = (picksData && picksData.picks) || [];
        const byKey = new Map(srcPicks.map(p => [`${p.pick}||${p.matchup}`, p]));
        if (Array.isArray(clvData.picks)) {
          clvData.picks = clvData.picks.map(rec => attachModelClvFields(rec, byKey.get(`${rec.pick}||${rec.matchup}`)));
        }
        if (picksData && picksData.model) clvData.modelVersion = picksData.model;
      } catch (e) { console.error('[track-clv] model field merge:', e.message); }
      // Realized close-grade aliases on every row
      if (Array.isArray(clvData.picks)) {
        clvData.picks = clvData.picks.map(r => attachRealizedAliases(r));
      }
      clvData.realizedSchema = 'v12.0.1-beatClose-aliases';
      clvData.observerBanner = 'Weekly CLV report is OBSERVER ONLY — no auto-steer.';

      // Best-effort: grade parlay legs into clvData.parlayLegs (does not affect bySport contract)
      try {
        const parlays = (picksData && picksData.parlayLegs) || [];
        const flatLegs = [];
        for (const pl of parlays) {
          for (const leg of (pl.legs || [])) {
            if (!leg || leg.odds == null) continue;
            flatLegs.push({
              pick: leg.pick || leg.side,
              matchup: leg.matchup,
              sport: leg.sport,
              betType: leg.betType || leg.market,
              market: leg.betType || leg.market,
              odds: leg.odds,
              book: leg.book || null,
              pickId: leg.pickId || null,
              modelVersion: leg.modelVersion || picksData.model,
              p_model: leg.p_model,
              fair_sharp_p: leg.fair_sharp_p,
              predictedClv: leg.predictedClv,
              commenceTime: leg.commenceTime || '',
              units: null,
              isParlayLeg: true,
            });
          }
        }
        // Reuse already-computed straight closes when matchup+pick overlap; else leave pending
        if (flatLegs.length) {
          const byKey = new Map((clvData.picks || []).map(p => [`${p.pick}||${p.matchup}`, p]));
          clvData.parlayLegs = flatLegs.map(leg => {
            const hit = byKey.get(`${leg.pick}||${leg.matchup}`);
            if (hit && (hit.clv != null || hit.clvMethod === 'side-flip' || hit.clvMethod === 'over-cap')) {
              const matched = {
                ...leg,
                closingOdds: hit.closingOdds,
                clv: hit.clv,
                clvCents: hit.clvCents,
                beatClosing: hit.beatClosing,
                anchorBook: hit.anchorBook,
                closeSnapshotAt: hit.closeSnapshotAt,
                note: 'matched-straight-close',
              };
              if (hit.clvMethod != null) {
                matched.clvMethod = hit.clvMethod;
                matched.lineDiff = hit.lineDiff == null ? null : hit.lineDiff;
                matched.clvRawLine = hit.clvRawLine == null ? null : hit.clvRawLine;
              }
              return attachRealizedAliases(matched);
            }
            return { ...leg, clv: null, beatClose: null, note: 'parlay-leg-close-pending' };
          });
        }
      } catch (e) {
        console.error('[track-clv] parlay leg grade:', e.message);
      }

      // A same-day rebuild starts from a fresh object. Keep a pickClv the morning
      // fill already wrote so a later miss cannot drop it.
      if (existingClv && Array.isArray(existingClv.pickClv) && !Array.isArray(clvData.pickClv)) {
        clvData.pickClv = existingClv.pickClv;
        if (existingClv.pickClvSummary) clvData.pickClvSummary = existingClv.pickClvSummary;
      }

      // Scored-candidate closes from this run's cache and stored boards only.
      // A failure here must not drop the pick write.
      try {
        const { attachCandidateCloses } = require('./lib/omega-v2/candidate_clv');
        await attachCandidateCloses(clvData, {
          dateISO,
          existingCandidates: existingClv && existingClv.candidates,
          existingInputs: existingClv && existingClv.candidateInputs,
          picksData,
          bulkCache,
          nowIso: new Date().toISOString(),
          betAt: (picksData && picksData.generatedAt) || null,
          readJson: async (key) => {
            try { return await store.get(key, { type: 'json' }); } catch (_) { return null; }
          },
        });
      } catch (e) {
        const msg = String(e && e.message || 'error');
        console.error(`[candidate-clv] skipped: ${/bearer|token|authorization/i.test(msg) ? 'unavailable' : msg}`);
        if (existingClv && Array.isArray(existingClv.candidates)) clvData.candidates = existingClv.candidates;
      }

      // Supabase true close (Pinnacle, 2–8 min before kickoff). Awaited, capped,
      // and swallowed: a miss must not block the clv-{date} write.
      if (trueCloseOn(env)) {
        try {
          const { applyTrueClose } = require('./lib/clv-true-close');
          await withTimeout(applyTrueClose(clvData, picksData, env, fetchImpl), TRUE_CLOSE_TIMEOUT_MS);
        } catch (e) {
          const msg = String(e && e.message || 'error');
          console.error(`[track-clv] true close skipped: ${/bearer|token|authorization|api[_-]?key/i.test(msg) ? 'unavailable' : msg}`);
        }
      }
      try {
        const { fillPublishedPickClv } = require('./lib/clv-true-close');
        await fillPublishedPickClv(clvData, picksData, env, fetchImpl, dateISO);
      } catch (e) {
        const msg = String(e && e.message || 'error');
        console.error(`[track-clv] pickClv fill skipped: ${/bearer|token|authorization|api[_-]?key/i.test(msg) ? 'unavailable' : msg}`);
      }

      await store.setJSON(`clv-${dateISO}`, clvData);
      console.log(`[track-clv] Stored CLV data at clv-${dateISO}`);

      // Weekly observer artifact (Sunday ET or ?weekly=1)
      try {
        const qs = (event.queryStringParameters || {});
        const bodyWeekly = (() => {
          try {
            const b = event.body ? (typeof event.body === 'string' ? JSON.parse(event.body) : event.body) : {};
            return !!(b && b.weekly);
          } catch (_) { return false; }
        })();
        await writeWeeklyObserver(store, dateISO, qs.weekly === '1' || qs.weekly === 'true' || bodyWeekly);
      } catch (e) {
        console.error('[track-clv] weekly observer:', e.message);
      }
    } catch (blobErr) {
      console.error('[track-clv] Failed to store CLV via SDK, trying API:', blobErr.message);
      const token = process.env.NETLIFY_AUTH_TOKEN;
      const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
      if (token) {
        try {
          const url = `https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/clv-${dateISO}`;
          await fetch(url, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(clvData),
          });
          console.log('[track-clv] Stored CLV data via API fallback');
        } catch (apiErr) {
          console.error('[track-clv] API fallback failed:', apiErr.message);
        }
      }
    }

    // ── Step 6.5: Write results back to picks blob (settlement) — unchanged ──
    const settledPicks = clvPicks.filter(p => p.result && p.result !== 'pending');
    if (settledPicks.length > 0) {
      try {
        const resultMap = new Map(settledPicks.map(p => [`${p.pick}||${p.matchup}`, p]));
        let anyChanged = false;
        const updatedPicksArr = picksData.picks.map(p => {
          const key = `${p.pick}||${p.matchup}`;
          const settled = resultMap.get(key);
          if (settled && (!p.result || p.result === 'pending')) {
            anyChanged = true;
            return { ...p, result: settled.result, profit: settled.profit, finalScore: settled.finalScore || null, settledAt: new Date().toISOString() };
          }
          return p;
        });

        if (anyChanged) {
          const updatedPicksData = { ...picksData, picks: updatedPicksArr };
          try {
            const { refuseLockedOverwrite } = require('./lib/omega-v2/process_lock');
            const gate = await refuseLockedOverwrite(dateISO, updatedPicksData, {
              readCurrent: async () => picksData,
            });
            if (gate.refused) {
              console.error(`[process-lock] result write skipped for picks-${dateISO}`);
              anyChanged = false;
            }
          } catch (lockErr) {
            console.error(`[process-lock] result write ${lockErr && lockErr.message ? lockErr.message : lockErr}`);
          }
        }
        if (anyChanged) {
          const updatedPicksData = { ...picksData, picks: updatedPicksArr };
          try {
            const { getStore } = await import('@netlify/blobs');
            const store = getStore('edge-picks-omega');
            await store.setJSON(`picks-${dateISO}`, updatedPicksData);
            console.log(`[track-clv] Wrote ${settledPicks.length} results back to picks-${dateISO}`);
          } catch (wbErr) {
            const token = process.env.NETLIFY_AUTH_TOKEN;
            const siteId = process.env.SITE_ID || '87d7bcd9-e95a-479c-bc44-6432a2ffc606';
            if (token) {
              await fetch(`https://api.netlify.com/api/v1/blobs/${siteId}/edge-picks-omega/picks-${dateISO}`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(updatedPicksData),
              });
              console.log(`[track-clv] Results written via API fallback`);
            }
          }
        }
      } catch (wbErr) {
        console.error(`[track-clv] Result write-back failed (non-fatal): ${wbErr.message}`);
      }
    }

    // ── Step 7: Return CLV summary ──
    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify(clvData),
    };

  } catch (err) {
    if (heldLock && heldLock.holder) {
      await releaseHeldLock({
        read: deps && deps.lockRead,
        write: deps && deps.lockWrite,
        key: heldLock.key,
        holder: heldLock.holder,
      });
    }
    console.error('[track-clv] Error:', err.message, err.stack);
    return {
      statusCode: 500,
      headers: CORS,
      body: JSON.stringify({ error: true, message: `CLV tracking failed: ${err.message}` }),
    };
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
exports.summarizeTrackedPicks = summarizeTrackedPicks;

// ── Test-only exports (offline validation; no effect on the deployed handler) ──
// Mirrors the generator's `module.exports.extractF5FromEvent` pattern so the de-vig /
// sharp-anchor / side-parsing logic can be unit-tested without network or blob writes.
module.exports._test = {
  impliedProbability, median, medianOdds, teamsMatch, stripLine, parseBetLine,
  pickSideInfo, segmentOf, sourceKey, extractClose, findMatchingGame, SHARP_BOOKS,
  gradePick, calcProfit, findGameForGrading, fetchESPNScores, settleResultsForDate,
  summarizeTrackedPicks, chooseCapture, ODDS_SPORTS_MAP, ESPN_ENDPOINTS,
};
