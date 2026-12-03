// Circa Million VIII — official weekly Contest Point Spreads.
// The contest grades against a frozen Circa PDF, NOT live sportsbook odds.
// Odds API has no `circasports` book; Pinnacle/DK must never be the contest number.
//
// Official rules: https://www.circasports.com/wp-content/uploads/2026/05/CircaMillionVIIIContest.2026.pdf
// Week N sheet: Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-{N}.pdf
//
// loadContestLines throws ContestLinesError when the board cannot be loaded.
// Generators must refuse to publish a live card in that case (no Pinnacle fallback).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const LINE_SOURCE = "circa-contest-pdf";

const RULES_PDF_URL =
  "https://www.circasports.com/wp-content/uploads/2026/05/CircaMillionVIIIContest.2026.pdf";

const WEEK1_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/09/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-1.pdf";

const WEEK2_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/09/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-2.pdf";

const WEEK3_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/09/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-3.pdf";

const WEEK10_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/11/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-10.pdf";

const WEEK11_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/11/Circa-Sports-Million-VIII-Week-11-Selections.pdf";

const WEEK12_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/11/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-12.pdf";

const WEEK13_SOURCE_URL =
  "https://www.circasports.com/wp-content/uploads/2026/12/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-13.pdf";

const PDF_NAME = (n) => `Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-${n}.pdf`;

class ContestLinesError extends Error {
  constructor(message, code = "contest-pdf-unavailable") {
    super(message);
    this.name = "ContestLinesError";
    this.code = code || "contest-pdf-unavailable";
  }
}

// Nickname / sheet token → Odds API / ESPN full name.
const NICK_TO_FULL = {
  Cardinals: "Arizona Cardinals",
  Falcons: "Atlanta Falcons",
  Ravens: "Baltimore Ravens",
  Bills: "Buffalo Bills",
  Panthers: "Carolina Panthers",
  Bears: "Chicago Bears",
  Bengals: "Cincinnati Bengals",
  Browns: "Cleveland Browns",
  Cowboys: "Dallas Cowboys",
  Broncos: "Denver Broncos",
  Lions: "Detroit Lions",
  Packers: "Green Bay Packers",
  Texans: "Houston Texans",
  Colts: "Indianapolis Colts",
  Jaguars: "Jacksonville Jaguars",
  Jags: "Jacksonville Jaguars",
  Chiefs: "Kansas City Chiefs",
  Raiders: "Las Vegas Raiders",
  Chargers: "Los Angeles Chargers",
  Rams: "Los Angeles Rams",
  Dolphins: "Miami Dolphins",
  Vikings: "Minnesota Vikings",
  Patriots: "New England Patriots",
  Saints: "New Orleans Saints",
  Giants: "New York Giants",
  Jets: "New York Jets",
  Eagles: "Philadelphia Eagles",
  Steelers: "Pittsburgh Steelers",
  "49ers": "San Francisco 49ers",
  Niners: "San Francisco 49ers",
  Seahawks: "Seattle Seahawks",
  Buccaneers: "Tampa Bay Buccaneers",
  Bucs: "Tampa Bay Buccaneers",
  Titans: "Tennessee Titans",
  Commanders: "Washington Commanders",
};

function lookupNick(key) {
  if (!key) return null;
  if (NICK_TO_FULL[key]) return NICK_TO_FULL[key];
  const found = Object.keys(NICK_TO_FULL).find((k) => k.toLowerCase() === String(key).toLowerCase());
  return found ? NICK_TO_FULL[found] : null;
}

function fullTeam(name) {
  const s = String(name || "").trim();
  if (!s) return "";
  if (Object.values(NICK_TO_FULL).includes(s)) return s;
  const nick = s.split(/\s+/).pop();
  return lookupNick(nick) || lookupNick(s) || s;
}

function nickOf(name) {
  const full = fullTeam(name);
  const parts = String(full).trim().split(/\s+/);
  return parts[parts.length - 1] || "";
}

function normalizeFractions(text) {
  return String(text || "")
    .replace(/\u00bd/g, ".5")
    .replace(/\u00bc/g, ".25")
    .replace(/\u00be/g, ".75")
    .replace(/(\d+)\s*[-\u2013]?\s*1\/2/g, "$1.5")
    .replace(/(\d+)\s+1\/2/g, "$1.5");
}

function parseSpreadToken(raw) {
  if (raw == null || raw === "") return null;
  const s = normalizeFractions(String(raw).trim()).replace(/^\+/, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function gameRow({
  away, home, commenceHint, commenceTime, awaySpread, homeSpread, contestIds, venueHint,
}) {
  return {
    away: fullTeam(away),
    home: fullTeam(home),
    commenceHint: commenceHint || null,
    commenceTime: commenceTime || null,
    awaySpread: Number(awaySpread),
    homeSpread: Number(homeSpread),
    contestIds: contestIds || null,
    venueHint: venueHint || null,
  };
}

// Verified against the official Week 1 Contest Point Spreads PDF (image render).
// Spreads are ½ → .5. Top team on the sheet is visitor; bottom is home.
const WEEK1_GAMES = [
  gameRow({
    away: "New England Patriots", home: "Seattle Seahawks",
    commenceHint: "Wed Sep 9, 5:20 PM PT", commenceTime: "2026-09-10T00:20:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "San Francisco 49ers", home: "Los Angeles Rams",
    commenceHint: "Thu Sep 10, 5:00 PM PT · Melbourne", commenceTime: "2026-09-11T00:00:00.000Z",
    awaySpread: 4, homeSpread: -4, contestIds: { away: 4, home: 3 },
    venueHint: "Melbourne, Australia",
  }),
  gameRow({
    away: "Cleveland Browns", home: "Jacksonville Jaguars",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 6, home: 5 },
  }),
  gameRow({
    away: "Tampa Bay Buccaneers", home: "Cincinnati Bengals",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: 3.5, homeSpread: -3.5, contestIds: { away: 8, home: 7 },
  }),
  gameRow({
    away: "Baltimore Ravens", home: "Indianapolis Colts",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 9, home: 10 },
  }),
  gameRow({
    away: "Atlanta Falcons", home: "Pittsburgh Steelers",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: 3.5, homeSpread: -3.5, contestIds: { away: 12, home: 11 },
  }),
  gameRow({
    away: "Buffalo Bills", home: "Houston Texans",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: -0.5, homeSpread: 0.5, contestIds: { away: 13, home: 14 },
  }),
  gameRow({
    away: "Chicago Bears", home: "Carolina Panthers",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: -3, homeSpread: 3, contestIds: { away: 15, home: 16 },
  }),
  gameRow({
    away: "New York Jets", home: "Tennessee Titans",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: 1.5, homeSpread: -1.5, contestIds: { away: 18, home: 17 },
  }),
  gameRow({
    away: "New Orleans Saints", home: "Detroit Lions",
    commenceHint: "Sun Sep 13, 10:00 AM PT", commenceTime: "2026-09-13T17:00:00.000Z",
    awaySpread: 7, homeSpread: -7, contestIds: { away: 20, home: 19 },
  }),
  gameRow({
    away: "Arizona Cardinals", home: "Los Angeles Chargers",
    commenceHint: "Sun Sep 13, 1:05 PM PT", commenceTime: "2026-09-13T20:05:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 22, home: 21 },
  }),
  gameRow({
    away: "Miami Dolphins", home: "Las Vegas Raiders",
    commenceHint: "Sun Sep 13, 1:25 PM PT", commenceTime: "2026-09-13T20:25:00.000Z",
    awaySpread: 3.5, homeSpread: -3.5, contestIds: { away: 24, home: 23 },
  }),
  gameRow({
    away: "Washington Commanders", home: "Philadelphia Eagles",
    commenceHint: "Sun Sep 13, 1:25 PM PT", commenceTime: "2026-09-13T20:25:00.000Z",
    awaySpread: 4.5, homeSpread: -4.5, contestIds: { away: 26, home: 25 },
  }),
  gameRow({
    away: "Green Bay Packers", home: "Minnesota Vikings",
    commenceHint: "Sun Sep 13, 1:25 PM PT", commenceTime: "2026-09-13T20:25:00.000Z",
    awaySpread: 1.5, homeSpread: -1.5, contestIds: { away: 28, home: 27 },
  }),
  gameRow({
    away: "Dallas Cowboys", home: "New York Giants",
    commenceHint: "Sun Sep 13, 5:20 PM PT", commenceTime: "2026-09-14T00:20:00.000Z",
    awaySpread: -3, homeSpread: 3, contestIds: { away: 29, home: 30 },
  }),
  gameRow({
    away: "Denver Broncos", home: "Kansas City Chiefs",
    commenceHint: "Mon Sep 14, 5:15 PM PT", commenceTime: "2026-09-15T00:15:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 32, home: 31 },
  }),
];


// Verified against the official Week 2 Contest Point Spreads PDF (image render).
// Spreads are ½ → .5. Top team on the sheet is visitor; bottom is home.
// Posted ~2026-09-17T17:30:37Z — after the 17:00/17:15 UTC cron slots.
const WEEK2_GAMES = [
  gameRow({
    away: "Detroit Lions", home: "Buffalo Bills",
    commenceHint: "Thu Sep 17, 5:20 PM PT", commenceTime: "2026-09-18T00:20:00.000Z",
    awaySpread: 5.5, homeSpread: -5.5, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "Green Bay Packers", home: "New York Jets",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 3, home: 4 },
  }),
  gameRow({
    away: "Minnesota Vikings", home: "Chicago Bears",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: 4.5, homeSpread: -4.5, contestIds: { away: 6, home: 5 },
  }),
  gameRow({
    away: "Pittsburgh Steelers", home: "New England Patriots",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: 5.5, homeSpread: -5.5, contestIds: { away: 8, home: 7 },
  }),
  gameRow({
    away: "Carolina Panthers", home: "Atlanta Falcons",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: -2.5, homeSpread: 2.5, contestIds: { away: 9, home: 10 },
  }),
  gameRow({
    away: "Cleveland Browns", home: "Tampa Bay Buccaneers",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 12, home: 11 },
  }),
  gameRow({
    away: "Cincinnati Bengals", home: "Houston Texans",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 14, home: 13 },
  }),
  gameRow({
    away: "New Orleans Saints", home: "Baltimore Ravens",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 16, home: 15 },
  }),
  gameRow({
    away: "Philadelphia Eagles", home: "Tennessee Titans",
    commenceHint: "Sun Sep 20, 10:00 AM PT", commenceTime: "2026-09-20T17:00:00.000Z",
    awaySpread: -7, homeSpread: 7, contestIds: { away: 17, home: 18 },
  }),
  gameRow({
    away: "Las Vegas Raiders", home: "Los Angeles Chargers",
    commenceHint: "Sun Sep 20, 1:05 PM PT", commenceTime: "2026-09-20T20:05:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 20, home: 19 },
  }),
  gameRow({
    away: "Jacksonville Jaguars", home: "Denver Broncos",
    commenceHint: "Sun Sep 20, 1:05 PM PT", commenceTime: "2026-09-20T20:05:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 22, home: 21 },
  }),
  gameRow({
    away: "Washington Commanders", home: "Dallas Cowboys",
    commenceHint: "Sun Sep 20, 1:25 PM PT", commenceTime: "2026-09-20T20:25:00.000Z",
    awaySpread: 4, homeSpread: -4, contestIds: { away: 24, home: 23 },
  }),
  gameRow({
    away: "Seattle Seahawks", home: "Arizona Cardinals",
    commenceHint: "Sun Sep 20, 1:25 PM PT", commenceTime: "2026-09-20T20:25:00.000Z",
    awaySpread: -4, homeSpread: 4, contestIds: { away: 25, home: 26 },
  }),
  gameRow({
    away: "Miami Dolphins", home: "San Francisco 49ers",
    commenceHint: "Sun Sep 20, 1:25 PM PT", commenceTime: "2026-09-20T20:25:00.000Z",
    awaySpread: 13, homeSpread: -13, contestIds: { away: 28, home: 27 },
  }),
  gameRow({
    away: "Indianapolis Colts", home: "Kansas City Chiefs",
    commenceHint: "Sun Sep 20, 5:20 PM PT", commenceTime: "2026-09-21T00:20:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 30, home: 29 },
  }),
  gameRow({
    away: "New York Giants", home: "Los Angeles Rams",
    commenceHint: "Mon Sep 21, 5:15 PM PT", commenceTime: "2026-09-22T00:15:00.000Z",
    awaySpread: 7, homeSpread: -7, contestIds: { away: 32, home: 31 },
  }),
];

// Verified against the official Week 3 Contest Point Spreads PDF (image render)
// + ESPN 2026 Week 3 schedule. Spreads are ½ → .5. Top team on the sheet is visitor.
const WEEK3_GAMES = [
  gameRow({
    away: "Atlanta Falcons", home: "Green Bay Packers",
    commenceHint: "Thu Sep 24, 5:15 PM PT", commenceTime: "2026-09-25T00:15:00.000Z",
    awaySpread: 4.5, homeSpread: -4.5, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "Seattle Seahawks", home: "Washington Commanders",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: -7.5, homeSpread: 7.5, contestIds: { away: 3, home: 4 },
  }),
  gameRow({
    away: "Cincinnati Bengals", home: "Pittsburgh Steelers",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 5, home: 6 },
  }),
  gameRow({
    away: "New York Jets", home: "Detroit Lions",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 8, home: 7 },
  }),
  gameRow({
    away: "Tennessee Titans", home: "New York Giants",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 10, home: 9 },
  }),
  gameRow({
    away: "New England Patriots", home: "Jacksonville Jaguars",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 12, home: 11 },
  }),
  gameRow({
    away: "Kansas City Chiefs", home: "Miami Dolphins",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: -11.5, homeSpread: 11.5, contestIds: { away: 13, home: 14 },
  }),
  gameRow({
    away: "Houston Texans", home: "Indianapolis Colts",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: -1.5, homeSpread: 1.5, contestIds: { away: 15, home: 16 },
  }),
  gameRow({
    away: "Carolina Panthers", home: "Cleveland Browns",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: -2.5, homeSpread: 2.5, contestIds: { away: 17, home: 18 },
  }),
  gameRow({
    away: "Los Angeles Chargers", home: "Buffalo Bills",
    commenceHint: "Sun Sep 27, 10:00 AM PT", commenceTime: "2026-09-27T17:00:00.000Z",
    awaySpread: 7, homeSpread: -7, contestIds: { away: 20, home: 19 },
  }),
  gameRow({
    away: "Minnesota Vikings", home: "Tampa Bay Buccaneers",
    commenceHint: "Sun Sep 27, 1:05 PM PT", commenceTime: "2026-09-27T20:05:00.000Z",
    awaySpread: -1, homeSpread: 1, contestIds: { away: 21, home: 22 },
  }),
  gameRow({
    away: "Arizona Cardinals", home: "San Francisco 49ers",
    commenceHint: "Sun Sep 27, 1:05 PM PT", commenceTime: "2026-09-27T20:05:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 24, home: 23 },
  }),
  gameRow({
    away: "Las Vegas Raiders", home: "New Orleans Saints",
    commenceHint: "Sun Sep 27, 1:25 PM PT", commenceTime: "2026-09-27T20:25:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 26, home: 25 },
  }),
  gameRow({
    away: "Baltimore Ravens", home: "Dallas Cowboys",
    commenceHint: "Sun Sep 27, 1:25 PM PT · Rio de Janeiro", commenceTime: "2026-09-27T20:25:00.000Z",
    awaySpread: -3, homeSpread: 3, contestIds: { away: 27, home: 28 },
    venueHint: "Rio de Janeiro, Brazil",
  }),
  gameRow({
    away: "Los Angeles Rams", home: "Denver Broncos",
    commenceHint: "Sun Sep 27, 5:20 PM PT", commenceTime: "2026-09-28T00:20:00.000Z",
    awaySpread: -2.5, homeSpread: 2.5, contestIds: { away: 29, home: 30 },
  }),
  gameRow({
    away: "Philadelphia Eagles", home: "Chicago Bears",
    commenceHint: "Mon Sep 28, 5:15 PM PT", commenceTime: "2026-09-29T00:15:00.000Z",
    awaySpread: -4.5, homeSpread: 4.5, contestIds: { away: 31, home: 32 },
  }),
];

// Verified against the official Week 10 Contest Point Spreads PDF (image render,
// sha256 4411bb3d6be60773d519ea4e9b1fc446923f4c2ddb4070956b8a9a115b2e080c).
// Spreads are ½ → .5. Top team on the sheet is visitor. Kickoffs are PST (UTC-8).
// Pinned because live OCR read the Jets "+7½" as "+74".
const WEEK10_GAMES = [
  gameRow({
    away: "Washington Commanders", home: "New York Giants",
    commenceHint: "Thu Nov 12, 5:15 PM PT", commenceTime: "2026-11-13T01:15:00.000Z",
    awaySpread: 2, homeSpread: -2, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "New England Patriots", home: "Detroit Lions",
    commenceHint: "Sun Nov 15, 6:30 AM PT · Munich", commenceTime: "2026-11-15T14:30:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 4, home: 3 },
    venueHint: "FC Bayern Munich Stadium, Munich, Germany",
  }),
  gameRow({
    away: "Buffalo Bills", home: "New York Jets",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: -7.5, homeSpread: 7.5, contestIds: { away: 5, home: 6 },
  }),
  gameRow({
    away: "Jacksonville Jaguars", home: "Tennessee Titans",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: -10.5, homeSpread: 10.5, contestIds: { away: 7, home: 8 },
  }),
  gameRow({
    away: "Miami Dolphins", home: "Indianapolis Colts",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: 3.5, homeSpread: -3.5, contestIds: { away: 10, home: 9 },
  }),
  gameRow({
    away: "Kansas City Chiefs", home: "Atlanta Falcons",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 11, home: 12 },
  }),
  gameRow({
    away: "Houston Texans", home: "Cleveland Browns",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: -4.5, homeSpread: 4.5, contestIds: { away: 13, home: 14 },
  }),
  gameRow({
    away: "Carolina Panthers", home: "New Orleans Saints",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 16, home: 15 },
  }),
  gameRow({
    away: "Minnesota Vikings", home: "Green Bay Packers",
    commenceHint: "Sun Nov 15, 10:00 AM PT", commenceTime: "2026-11-15T18:00:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 18, home: 17 },
  }),
  gameRow({
    away: "Seattle Seahawks", home: "Las Vegas Raiders",
    commenceHint: "Sun Nov 15, 1:05 PM PT", commenceTime: "2026-11-15T21:05:00.000Z",
    awaySpread: -6.5, homeSpread: 6.5, contestIds: { away: 19, home: 20 },
  }),
  gameRow({
    away: "Los Angeles Rams", home: "Arizona Cardinals",
    commenceHint: "Sun Nov 15, 1:05 PM PT", commenceTime: "2026-11-15T21:05:00.000Z",
    awaySpread: -9.5, homeSpread: 9.5, contestIds: { away: 21, home: 22 },
  }),
  gameRow({
    away: "San Francisco 49ers", home: "Dallas Cowboys",
    commenceHint: "Sun Nov 15, 1:25 PM PT", commenceTime: "2026-11-15T21:25:00.000Z",
    awaySpread: -4, homeSpread: 4, contestIds: { away: 23, home: 24 },
  }),
  gameRow({
    away: "Pittsburgh Steelers", home: "Cincinnati Bengals",
    commenceHint: "Sun Nov 15, 5:20 PM PT", commenceTime: "2026-11-16T01:20:00.000Z",
    awaySpread: 3.5, homeSpread: -3.5, contestIds: { away: 26, home: 25 },
  }),
  gameRow({
    away: "Los Angeles Chargers", home: "Baltimore Ravens",
    commenceHint: "Mon Nov 16, 5:15 PM PT", commenceTime: "2026-11-17T01:15:00.000Z",
    awaySpread: 4.5, homeSpread: -4.5, contestIds: { away: 28, home: 27 },
  }),
];


// Verified against the official Week 11 Selections PDF
// (https://www.circasports.com/wp-content/uploads/2026/11/Circa-Sports-Million-VIII-Week-11-Selections.pdf,
// 3,405,536 bytes, sha256 a2a780b70ffc6255625b555a76332acc4c13fabb40526bab4372805d5cc15d86).
// Spreads are ½ → .5. Every pair is an exact mirror (26 contest IDs, no disagreements).
// Mexico City: 49ers are the designated home team.
// Correction vs the earlier Contest Point Spreads pin: 21 Steelers / 22 Eagles
// are Steelers -4.5 / Eagles +4.5 (the Selections sheet is unanimous: 1186×
// STEELERS -4½, 1014× EAGLES +4½, zero opposite sides). All other sides unchanged.
const WEEK11_GAMES = [
  gameRow({
    away: "Indianapolis Colts", home: "Houston Texans",
    commenceHint: "Thu Nov 19, 5:15 PM PT", commenceTime: "2026-11-20T01:15:00.000Z",
    awaySpread: 12.5, homeSpread: -12.5, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "Baltimore Ravens", home: "Carolina Panthers",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 4, home: 3 },
  }),
  gameRow({
    away: "Tampa Bay Buccaneers", home: "Detroit Lions",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 6, home: 5 },
  }),
  gameRow({
    away: "Jacksonville Jaguars", home: "New York Giants",
    commenceHint: "Sun Nov 22, 1:25 PM PT", commenceTime: "2026-11-22T21:25:00.000Z",
    awaySpread: -5.5, homeSpread: 5.5, contestIds: { away: 7, home: 8 },
  }),
  gameRow({
    away: "New Orleans Saints", home: "Chicago Bears",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 11.5, homeSpread: -11.5, contestIds: { away: 10, home: 9 },
  }),
  gameRow({
    away: "Arizona Cardinals", home: "Kansas City Chiefs",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 16, homeSpread: -16, contestIds: { away: 12, home: 11 },
  }),
  gameRow({
    away: "Tennessee Titans", home: "Dallas Cowboys",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 8, homeSpread: -8, contestIds: { away: 14, home: 13 },
  }),
  gameRow({
    away: "Miami Dolphins", home: "Buffalo Bills",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: 16.5, homeSpread: -16.5, contestIds: { away: 16, home: 15 },
  }),
  gameRow({
    away: "New York Jets", home: "Los Angeles Chargers",
    commenceHint: "Sun Nov 22, 1:05 PM PT", commenceTime: "2026-11-22T21:05:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 18, home: 17 },
  }),
  gameRow({
    away: "Las Vegas Raiders", home: "Denver Broncos",
    commenceHint: "Sun Nov 22, 1:25 PM PT", commenceTime: "2026-11-22T21:25:00.000Z",
    awaySpread: 10, homeSpread: -10, contestIds: { away: 20, home: 19 },
  }),
  gameRow({
    away: "Pittsburgh Steelers", home: "Philadelphia Eagles",
    commenceHint: "Sun Nov 22, 10:00 AM PT", commenceTime: "2026-11-22T18:00:00.000Z",
    awaySpread: -4.5, homeSpread: 4.5, contestIds: { away: 21, home: 22 },
  }),
  gameRow({
    away: "Minnesota Vikings", home: "San Francisco 49ers",
    commenceHint: "Sun Nov 22, 5:20 PM PT · Mexico City", commenceTime: "2026-11-23T01:20:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 24, home: 23 },
    venueHint: "Estadio Banorte, Mexico City, Mexico",
  }),
  gameRow({
    away: "Cincinnati Bengals", home: "Washington Commanders",
    commenceHint: "Mon Nov 23, 5:15 PM PT", commenceTime: "2026-11-24T01:15:00.000Z",
    awaySpread: -6.5, homeSpread: 6.5, contestIds: { away: 25, home: 26 },
  }),
];


// Verified against the official Week 12 Contest Point Spreads PDF
// (https://www.circasports.com/wp-content/uploads/2026/11/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-12.pdf,
// 719,766 bytes, sha256 a285ad773fb87e15acdcf098474e1eab84d0a7bc4b5601ffb285cf5590e5701f,
// updated 11/25/26 9:45 AM). Image-only Microsoft Print-to-PDF; spreads are ½ → .5;
// PK → 0. Top team on the sheet is visitor; bottom is home. Every pair is an exact
// mirror. Home/away confirmed against the 2026 NFL Week 12 schedule.
// Date typo on the Circa sheet: Sunday games are printed "Nov 30" and MNF "Dec 1",
// but the official slate is Sunday Nov 29 and Monday Nov 30. commenceTime uses the
// official kickoffs so already-started / early-window logic stays correct.
// Patriots @ Chargers is printed 1:25 PM PT; official kickoff is 1:05 PM PT (4:05 ET).
const WEEK12_GAMES = [
  gameRow({
    away: "Green Bay Packers", home: "Los Angeles Rams",
    commenceHint: "Wed Nov 25, 5:00 PM PT", commenceTime: "2026-11-26T01:00:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 2, home: 1 },
  }),
  gameRow({
    away: "Chicago Bears", home: "Detroit Lions",
    commenceHint: "Thu Nov 26, 10:00 AM PT", commenceTime: "2026-11-26T18:00:00.000Z",
    awaySpread: 0, homeSpread: 0, contestIds: { away: 3, home: 4 },
  }),
  gameRow({
    away: "Philadelphia Eagles", home: "Dallas Cowboys",
    commenceHint: "Thu Nov 26, 1:30 PM PT", commenceTime: "2026-11-26T21:30:00.000Z",
    awaySpread: 8.5, homeSpread: -8.5, contestIds: { away: 6, home: 5 },
  }),
  gameRow({
    away: "Kansas City Chiefs", home: "Buffalo Bills",
    commenceHint: "Thu Nov 26, 5:20 PM PT", commenceTime: "2026-11-27T01:20:00.000Z",
    awaySpread: 2.5, homeSpread: -2.5, contestIds: { away: 8, home: 7 },
  }),
  gameRow({
    away: "Denver Broncos", home: "Pittsburgh Steelers",
    commenceHint: "Fri Nov 27, 12:00 PM PT", commenceTime: "2026-11-27T20:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 9, home: 10 },
  }),
  gameRow({
    away: "New York Giants", home: "Indianapolis Colts",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: -6.5, homeSpread: 6.5, contestIds: { away: 11, home: 12 },
  }),
  gameRow({
    away: "Baltimore Ravens", home: "Houston Texans",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 14, home: 13 },
  }),
  gameRow({
    away: "Atlanta Falcons", home: "Minnesota Vikings",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: 7, homeSpread: -7, contestIds: { away: 16, home: 15 },
  }),
  gameRow({
    away: "New Orleans Saints", home: "Cincinnati Bengals",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: 10, homeSpread: -10, contestIds: { away: 18, home: 17 },
  }),
  gameRow({
    away: "Las Vegas Raiders", home: "Cleveland Browns",
    commenceHint: "Sun Nov 29, 5:20 PM PT", commenceTime: "2026-11-30T01:20:00.000Z",
    awaySpread: 4.5, homeSpread: -4.5, contestIds: { away: 20, home: 19 },
  }),
  gameRow({
    away: "New York Jets", home: "Miami Dolphins",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 21, home: 22 },
  }),
  gameRow({
    away: "Tennessee Titans", home: "Jacksonville Jaguars",
    commenceHint: "Sun Nov 29, 10:00 AM PT", commenceTime: "2026-11-29T18:00:00.000Z",
    awaySpread: 14.5, homeSpread: -14.5, contestIds: { away: 24, home: 23 },
  }),
  gameRow({
    away: "Washington Commanders", home: "Arizona Cardinals",
    commenceHint: "Sun Nov 29, 1:25 PM PT", commenceTime: "2026-11-29T21:25:00.000Z",
    awaySpread: -7, homeSpread: 7, contestIds: { away: 25, home: 26 },
  }),
  gameRow({
    away: "Seattle Seahawks", home: "San Francisco 49ers",
    commenceHint: "Sun Nov 29, 1:25 PM PT", commenceTime: "2026-11-29T21:25:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 28, home: 27 },
  }),
  gameRow({
    away: "New England Patriots", home: "Los Angeles Chargers",
    commenceHint: "Sun Nov 29, 1:05 PM PT", commenceTime: "2026-11-29T21:05:00.000Z",
    awaySpread: 0, homeSpread: 0, contestIds: { away: 29, home: 30 },
  }),
  gameRow({
    away: "Carolina Panthers", home: "Tampa Bay Buccaneers",
    commenceHint: "Mon Nov 30, 5:15 PM PT", commenceTime: "2026-12-01T01:15:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 32, home: 31 },
  }),
];

// Verified against the official Week 13 Contest Point Spreads PDF
// (https://www.circasports.com/wp-content/uploads/2026/12/Circa-Sports-Million-VIII-Contest-Point-Spreads-Week-13.pdf,
// 701,662 bytes, sha256 00c14b0ffd48202c629643a062c8946747c688a30baea5ebaf0834fe45211003,
// updated 12/3/26 9:58 AM). Image-only Microsoft Print-to-PDF; spreads are ½ → .5.
// Top team on the sheet is visitor; bottom is home. Every pair is an exact
// mirror. Home/away and commenceTime confirmed against the official 2026 NFL
// Week 13 schedule (ESPN). Sheet times already match official kickoffs
// (no date/time typo this week). TNF Chiefs @ Rams is Thu Dec 3, 5:15 PM PT
// (8:15 PM ET); already-started games are excluded by the generator, not by
// omitting them from this fixture.
const WEEK13_GAMES = [
  gameRow({
    away: "Kansas City Chiefs", home: "Los Angeles Rams",
    commenceHint: "Thu Dec 3, 5:15 PM PT", commenceTime: "2026-12-04T01:15:00.000Z",
    awaySpread: -1, homeSpread: 1, contestIds: { away: 1, home: 2 },
  }),
  gameRow({
    away: "Los Angeles Chargers", home: "Tampa Bay Buccaneers",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: 6, homeSpread: -6, contestIds: { away: 4, home: 3 },
  }),
  gameRow({
    away: "San Francisco 49ers", home: "New York Giants",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: -6.5, homeSpread: 6.5, contestIds: { away: 5, home: 6 },
  }),
  gameRow({
    away: "Jacksonville Jaguars", home: "Chicago Bears",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: 3, homeSpread: -3, contestIds: { away: 8, home: 7 },
  }),
  gameRow({
    away: "Green Bay Packers", home: "New Orleans Saints",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: -5.5, homeSpread: 5.5, contestIds: { away: 9, home: 10 },
  }),
  gameRow({
    away: "Detroit Lions", home: "Atlanta Falcons",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: -5.5, homeSpread: 5.5, contestIds: { away: 11, home: 12 },
  }),
  gameRow({
    away: "Cincinnati Bengals", home: "Cleveland Browns",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: -7, homeSpread: 7, contestIds: { away: 13, home: 14 },
  }),
  gameRow({
    away: "Washington Commanders", home: "Tennessee Titans",
    commenceHint: "Sun Dec 6, 10:00 AM PT", commenceTime: "2026-12-06T18:00:00.000Z",
    awaySpread: -3.5, homeSpread: 3.5, contestIds: { away: 15, home: 16 },
  }),
  gameRow({
    away: "Miami Dolphins", home: "Denver Broncos",
    commenceHint: "Sun Dec 6, 1:05 PM PT", commenceTime: "2026-12-06T21:05:00.000Z",
    awaySpread: 16.5, homeSpread: -16.5, contestIds: { away: 18, home: 17 },
  }),
  gameRow({
    away: "Philadelphia Eagles", home: "Arizona Cardinals",
    commenceHint: "Sun Dec 6, 1:05 PM PT", commenceTime: "2026-12-06T21:05:00.000Z",
    awaySpread: -4.5, homeSpread: 4.5, contestIds: { away: 19, home: 20 },
  }),
  gameRow({
    away: "Buffalo Bills", home: "New England Patriots",
    commenceHint: "Sun Dec 6, 1:25 PM PT", commenceTime: "2026-12-06T21:25:00.000Z",
    awaySpread: -8.5, homeSpread: 8.5, contestIds: { away: 21, home: 22 },
  }),
  gameRow({
    away: "Carolina Panthers", home: "Minnesota Vikings",
    commenceHint: "Sun Dec 6, 1:25 PM PT", commenceTime: "2026-12-06T21:25:00.000Z",
    awaySpread: 7, homeSpread: -7, contestIds: { away: 24, home: 23 },
  }),
  gameRow({
    away: "Houston Texans", home: "Pittsburgh Steelers",
    commenceHint: "Sun Dec 6, 5:20 PM PT", commenceTime: "2026-12-07T01:20:00.000Z",
    awaySpread: -2.5, homeSpread: 2.5, contestIds: { away: 25, home: 26 },
  }),
  gameRow({
    away: "Dallas Cowboys", home: "Seattle Seahawks",
    commenceHint: "Mon Dec 7, 5:15 PM PT", commenceTime: "2026-12-08T01:15:00.000Z",
    awaySpread: 6.5, homeSpread: -6.5, contestIds: { away: 28, home: 27 },
  }),
];

const WEEK_FIXTURES = {
  1: {
    weekNum: 1,
    sourceUrl: WEEK1_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK1_GAMES,
  },
  2: {
    weekNum: 2,
    sourceUrl: WEEK2_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK2_GAMES,
  },
  3: {
    weekNum: 3,
    sourceUrl: WEEK3_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK3_GAMES,
  },
  10: {
    weekNum: 10,
    sourceUrl: WEEK10_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK10_GAMES,
  },
  11: {
    weekNum: 11,
    sourceUrl: WEEK11_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK11_GAMES,
  },
  12: {
    weekNum: 12,
    sourceUrl: WEEK12_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK12_GAMES,
  },
  13: {
    weekNum: 13,
    sourceUrl: WEEK13_SOURCE_URL,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: WEEK13_GAMES,
  },
};

function getWeekFixture(weekNum) {
  const n = Number(weekNum);
  const fx = WEEK_FIXTURES[n];
  if (!fx) return null;
  return {
    weekNum: fx.weekNum,
    sourceUrl: fx.sourceUrl,
    fromFixture: true,
    lineSource: LINE_SOURCE,
    games: fx.games.map((g) => ({ ...g, contestIds: g.contestIds ? { ...g.contestIds } : null })),
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function candidateSpreadUrls(weekNum, now = new Date()) {
  const n = Number(weekNum);
  const name = PDF_NAME(n);
  const urls = [];
  const push = (y, m) => {
    urls.push(`https://www.circasports.com/wp-content/uploads/${y}/${pad2(m)}/${name}`);
  };
  // NFL 2026 regular season: W1 Sep 10 → roughly one week per, into Jan 2027.
  const weekMonth = {
    1: [2026, 9], 2: [2026, 9], 3: [2026, 9], 4: [2026, 9],
    5: [2026, 10], 6: [2026, 10], 7: [2026, 10], 8: [2026, 10],
    9: [2026, 11], 10: [2026, 11], 11: [2026, 11], 12: [2026, 11],
    13: [2026, 12], 14: [2026, 12], 15: [2026, 12], 16: [2026, 12],
    17: [2026, 12], 18: [2027, 1],
  };
  const known = { 1: WEEK1_SOURCE_URL, 2: WEEK2_SOURCE_URL, 3: WEEK3_SOURCE_URL, 10: WEEK10_SOURCE_URL, 11: WEEK11_SOURCE_URL, 12: WEEK12_SOURCE_URL, 13: WEEK13_SOURCE_URL };
  if (known[n]) urls.push(known[n]);
  const ym = weekMonth[n];
  if (ym) {
    push(ym[0], ym[1]);
    let y = ym[0];
    let m = ym[1] - 1;
    if (m < 1) { m = 12; y -= 1; }
    push(y, m);
    y = ym[0];
    m = ym[1] + 1;
    if (m > 12) { m = 1; y += 1; }
    push(y, m);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit",
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === "year").value);
    const m = Number(parts.find((p) => p.type === "month").value);
    push(y, m);
  } catch (e) { /* ignore */ }
  return [...new Set(urls)];
}

function nickKeys() {
  return Object.keys(NICK_TO_FULL).sort((a, b) => b.length - a.length);
}

function extractTokensFromText(text) {
  const norm = normalizeFractions(text).replace(/\r/g, "\n");
  const nicks = nickKeys().map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`\\b(${nicks})\\b\\s*([+-]\\s*\\d+(?:\\.\\d+)?)`, "gi");
  const tokens = [];
  let m;
  while ((m = re.exec(norm))) {
    const spread = parseSpreadToken(m[2].replace(/\s+/g, ""));
    if (spread == null) continue;
    tokens.push({ nick: nickOf(m[1]), team: fullTeam(m[1]), spread });
  }
  return tokens;
}

function sequentialPair(tokens) {
  const games = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (!a || !b || a.team === b.team) continue;
    if (Math.abs((a.spread || 0) + (b.spread || 0)) > 0.05) continue;
    games.push(gameRow({
      away: a.team, home: b.team,
      awaySpread: a.spread, homeSpread: b.spread,
    }));
  }
  return games;
}

// A contest line is printed on both sides of one game (+x / -x). When OCR
// misreads one side (e.g. "+7½" → "+74"), keep the plausible printed side and
// mirror it; if neither side is plausible or both disagree, drop the game.
const MAX_CONTEST_SPREAD = 30;
function mirroredSpreads(a, h) {
  const ok = (x) => Number.isFinite(x) && Math.abs(x) <= MAX_CONTEST_SPREAD;
  if (ok(a) && ok(h) && Math.abs(a + h) <= 0.05) return { away: a, home: h };
  if (ok(a) && !ok(h)) return { away: a, home: a === 0 ? 0 : -a };
  if (ok(h) && !ok(a)) return { away: h === 0 ? 0 : -h, home: h };
  return null;
}

function pairWithSlate(tokens, slate) {
  if (!Array.isArray(slate) || !slate.length || !tokens.length) return [];
  const byNick = new Map();
  for (const t of tokens) {
    if (!byNick.has(t.nick)) byNick.set(t.nick, t);
  }
  const games = [];
  for (const g of slate) {
    const home = fullTeam(g.homeTeam || g.home);
    const away = fullTeam(g.awayTeam || g.away);
    if (!home || !away) continue;
    const ht = byNick.get(nickOf(home));
    const at = byNick.get(nickOf(away));
    if (!ht || !at) continue;
    const pair = mirroredSpreads(at.spread, ht.spread);
    if (!pair) {
      console.log(`[circa-lines] skip ${away} @ ${home}: OCR sides do not mirror (${at.spread} / ${ht.spread})`);
      continue;
    }
    games.push(gameRow({
      away, home,
      awaySpread: pair.away, homeSpread: pair.home,
      commenceHint: g.commenceHint || null,
      commenceTime: g.date || g.commenceTime || null,
      venueHint: g.venue || g.venueHint || null,
    }));
  }
  return games;
}

function parseContestText(text, weekNum, opts = {}) {
  const tokens = extractTokensFromText(text);
  let games = [];
  if (opts.slate) games = pairWithSlate(tokens, opts.slate);
  if (games.length < 8) games = sequentialPair(tokens);
  return {
    weekNum: Number(weekNum),
    lineSource: LINE_SOURCE,
    fromFixture: false,
    tokens,
    games,
  };
}

function extractPdfLiteralStrings(buf) {
  const raw = buf.toString("latin1");
  const chunks = [];
  const re = /\((?:\\.|[^\\)]){2,}\)/g;
  let m;
  while ((m = re.exec(raw))) {
    let s = m[0].slice(1, -1);
    s = s.replace(/\\n/g, "\n").replace(/\\r/g, "").replace(/\\t/g, " ").replace(/\\(.)/g, "$1");
    if (/[A-Za-z]/.test(s)) chunks.push(s);
  }
  return chunks.join("\n");
}

function withTempPdf(buf, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "circa-pdf-"));
  const pdf = path.join(dir, "week.pdf");
  fs.writeFileSync(pdf, buf);
  try {
    return fn(pdf, dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

function tryBin(cmd, args, opts = {}) {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeout || 20000,
      maxBuffer: 12 * 1024 * 1024,
    });
    if (r.status === 0 && r.stdout) return r.stdout;
  } catch (e) { /* binary missing */ }
  return null;
}

function ocrPdf(buf) {
  // Sync local-only path (system binaries). Netlify uses ocrContestPdfAsync.
  try {
    return withTempPdf(buf, (pdf, dir) => {
      const prefix = path.join(dir, "page");
      spawnSync("pdftoppm", ["-png", "-r", "200", pdf, prefix], { timeout: 25000 });
      const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
      if (!pages.length) return "";
      const texts = [];
      for (const p of pages) {
        const out = tryBin("tesseract", [path.join(dir, p), "stdout"], { timeout: 30000 });
        if (out) texts.push(out);
      }
      return texts.join("\n");
    });
  } catch (e) {
    return "";
  }
}

function bestParseFromTexts(texts, weekNum, opts = {}) {
  let best = null;
  for (const t of texts) {
    if (!t || String(t).trim().length < 20) continue;
    const parsed = parseContestText(t, weekNum, opts);
    if (!best || parsed.games.length > best.games.length) best = parsed;
  }
  return best;
}

function collectTextLayerTexts(buf) {
  const texts = [];
  const literals = extractPdfLiteralStrings(buf);
  if (literals && literals.length > 40) texts.push(literals);
  try {
    const pdftotext = withTempPdf(buf, (pdf) => tryBin("pdftotext", ["-layout", "-q", pdf, "-"]));
    if (pdftotext && pdftotext.trim().length > 40) texts.push(pdftotext);
  } catch (e) { /* ignore */ }
  return texts;
}

function parseContestPdf(buf, weekNum, opts = {}) {
  // Sync: text-layer + optional system-bin OCR. Prefer parseContestPdfAsync on Netlify.
  if (!buf || !buf.length) return null;
  const texts = collectTextLayerTexts(buf);
  if (opts.ocr !== false) {
    const ocr = ocrPdf(buf);
    if (ocr && ocr.trim().length > 40) {
      try {
        const { normalizeOcrQuirks } = require("./circa-contest-pdf-ocr");
        texts.push(normalizeOcrQuirks(ocr));
      } catch (e) {
        texts.push(ocr);
      }
    }
  }
  return bestParseFromTexts(texts, weekNum, opts);
}

async function parseContestPdfAsync(buf, weekNum, opts = {}) {
  if (!buf || !buf.length) return null;
  const texts = collectTextLayerTexts(buf);
  let ocrMeta = null;
  if (opts.ocr !== false) {
    // Fast local system OCR first (no-op on Netlify when binaries missing).
    const syncOcr = ocrPdf(buf);
    if (syncOcr && syncOcr.trim().length > 40) {
      try {
        const { normalizeOcrQuirks } = require("./circa-contest-pdf-ocr");
        texts.push(normalizeOcrQuirks(syncOcr));
      } catch (e) {
        texts.push(syncOcr);
      }
    }
    let bestSoFar = bestParseFromTexts(texts, weekNum, opts);
    if (!bestSoFar || bestSoFar.games.length < 8) {
      try {
        const { ocrContestPdf } = require("./circa-contest-pdf-ocr");
        ocrMeta = await ocrContestPdf(buf, opts);
        if (ocrMeta && ocrMeta.text && ocrMeta.text.trim().length > 40) {
          texts.push(ocrMeta.text);
        }
      } catch (e) {
        ocrMeta = { error: e.message, text: "", pageCount: 0, engine: "exception" };
      }
    }
  }
  const best = bestParseFromTexts(texts, weekNum, opts);
  if (best) best.ocrMeta = ocrMeta;
  return best;
}

async function fetchPdfBuffer(url, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch;
  if (!fetchFn) return null;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs || 10000) : null;
  try {
    const resp = await fetchFn(url, {
      method: "GET",
      signal: ctrl ? ctrl.signal : undefined,
      headers: { "User-Agent": "WeBetAI-CircaContest/1.2" },
    });
    if (!resp.ok) return null;
    const ctype = String(resp.headers && resp.headers.get && resp.headers.get("content-type") || "");
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100) return null;
    if (ctype && !/pdf|octet-stream|application\/download/i.test(ctype) && buf.slice(0, 5).toString() !== "%PDF-") {
      return null;
    }
    return { url, buffer: buf };
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function boardsAgree(a, b) {
  if (!a || !b || !a.games || !b.games) return false;
  if (a.games.length !== b.games.length) return false;
  const key = (g) => `${nickOf(g.away)}@${nickOf(g.home)}`;
  const map = new Map(b.games.map((g) => [key(g), g]));
  for (const g of a.games) {
    const o = map.get(key(g));
    if (!o) return false;
    if (Math.abs(g.awaySpread - o.awaySpread) > 0.05) return false;
    if (Math.abs(g.homeSpread - o.homeSpread) > 0.05) return false;
  }
  return true;
}

function decorateBoard(board, extra = {}) {
  return {
    weekNum: Number(board.weekNum),
    sourceUrl: extra.sourceUrl || board.sourceUrl || null,
    rulesUrl: RULES_PDF_URL,
    lineSource: LINE_SOURCE,
    fromFixture: !!board.fromFixture,
    games: (board.games || []).map((g) => ({ ...g })),
    parseNote: extra.parseNote || board.parseNote || null,
  };
}

/**
 * Load the official Circa contest board for a week.
 * Never returns Pinnacle/DK/consensus as contest spreads.
 * Throws ContestLinesError when lines cannot be loaded.
 */
async function loadContestLines(weekNum, opts = {}) {
  const n = Number(weekNum);
  if (!Number.isInteger(n) || n < 1 || n > 18) {
    throw new ContestLinesError(`Invalid Circa contest week: ${weekNum}`);
  }

  const fixture = opts.ignoreFixture ? null : getWeekFixture(n);
  const override = opts.sourceUrl || process.env.CIRCA_SPREADS_URL || "";
  let fetched = null;
  let sourceUrl = override || (fixture && fixture.sourceUrl) || null;
  let parsed = null;
  let ocrAttempted = false;
  let ocrMeta = null;

  if (!opts.skipFetch) {
    const urls = override ? [override] : candidateSpreadUrls(n, opts.now);
    for (const url of urls) {
      fetched = await fetchPdfBuffer(url, opts);
      if (fetched) {
        sourceUrl = fetched.url;
        break;
      }
    }
    if (fetched && fetched.buffer) {
      try {
        ocrAttempted = opts.ocr !== false;
        parsed = await parseContestPdfAsync(fetched.buffer, n, opts);
        if (parsed && parsed.ocrMeta) ocrMeta = parsed.ocrMeta;
      } catch (e) {
        parsed = null;
      }
    }
  }

  if (parsed && parsed.games && parsed.games.length >= 8) {
    if (fixture && !boardsAgree(parsed, fixture)) {
      return decorateBoard(fixture, {
        sourceUrl: sourceUrl || fixture.sourceUrl,
        parseNote: "PDF/OCR parse disagreed with the verified week fixture — using fixture.",
      });
    }
    return decorateBoard({
      weekNum: n,
      sourceUrl,
      fromFixture: false,
      games: parsed.games,
      parseNote: ocrMeta && ocrMeta.engine ? `ocr:${ocrMeta.engine}` : null,
    }, { sourceUrl });
  }

  if (fixture) {
    return decorateBoard(fixture, { sourceUrl: sourceUrl || fixture.sourceUrl });
  }

  if (fetched && fetched.buffer) {
    const pages = ocrMeta && ocrMeta.pageCount;
    if (ocrAttempted && pages > 0) {
      throw new ContestLinesError(
        `Official Circa Million VIII Week ${n} contest point spreads PDF was downloaded and rasterized ` +
        `(${pages} page(s) via ${ocrMeta.engine || "ocr"}) but OCR/parse produced fewer than 8 games` +
        `${parsed && parsed.games ? ` (got ${parsed.games.length})` : ""}. ` +
        `Refusing to generate a live card (no Pinnacle or sportsbook fallback).`,
        "contest-pdf-ocr-failed"
      );
    }
    throw new ContestLinesError(
      `Official Circa Million VIII Week ${n} contest point spreads PDF was downloaded but has no usable text layer ` +
      `(image-only / vector-outline Microsoft Print-to-PDF) and OCR could not extract a board` +
      `${ocrMeta && ocrMeta.error ? ` (${ocrMeta.error})` : ""}, and no verified WEEK${n}_GAMES fixture is checked in. ` +
      `Refusing to generate a live card (no Pinnacle or sportsbook fallback).`,
      "contest-pdf-image-only"
    );
  }

  throw new ContestLinesError(
    `Official Circa Million VIII contest point spreads PDF is not available for week ${n}. ` +
    `Refusing to generate a live card (no Pinnacle or sportsbook fallback).`,
    "contest-pdf-unavailable"
  );
}

module.exports = {
  LINE_SOURCE,
  RULES_PDF_URL,
  WEEK1_SOURCE_URL,
  WEEK2_SOURCE_URL,
  WEEK3_SOURCE_URL,
  WEEK10_SOURCE_URL,
  WEEK11_SOURCE_URL,
  WEEK12_SOURCE_URL,
  WEEK13_SOURCE_URL,
  NICK_TO_FULL,
  ContestLinesError,
  fullTeam,
  nickOf,
  parseSpreadToken,
  normalizeFractions,
  getWeekFixture,
  candidateSpreadUrls,
  parseContestText,
  parseContestPdf,
  parseContestPdfAsync,
  loadContestLines,
  WEEK1_GAMES,
  WEEK2_GAMES,
  WEEK3_GAMES,
  WEEK10_GAMES,
  WEEK11_GAMES,
  WEEK12_GAMES,
  WEEK13_GAMES,
  mirroredSpreads,
};
