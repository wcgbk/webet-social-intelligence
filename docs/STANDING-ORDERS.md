# WeBet Edge: Standing Orders (single source of truth)
Last updated: 2026-12-01 early ET. Newest order wins. If an order below conflicts with older memory, THIS FILE wins.
Every change, brief, routine, or build must be checked against this list BEFORE work starts. Every Grok Build brief must include this file.

## 00. Newest orders (newest wins)
- 11/30 11:45 PM (WeBet, verbatim): "Fix it all now and have it ready to run for Tuesday's picks."
  -> Selection for profit. This supersedes the 6:56 PM lean padding below. Never publish a straight or a parlay leg with EV <= 0. Three or more sides with EV > 0 after every existing filter: the top 3 straights and a 3-leg parlay of those three. Exactly two: those two straights and a 2-leg parlay of those two. Exactly one: that one straight only. No lean padding and no parlay. Zero: an honest no-play card, zero straights, no parlay, stamped thinDay {cleared:0, reason:'no-positive-ev'} and formula_version. The card record still writes. Pages show "No Qualifying Plays Today". Flag OMEGA_POSITIVE_EV_ONLY. Default on. =off restores the 6:56 PM lean padding byte-for-byte. FORMULA_VERSION is webetai-market-2026-12-01. Hash 8bdcdb1b1fe98aea. The 3% stale screen and the -300/+400 band stay frozen. Live p stays Pinnacle no-vig (edge weight 0) until a model beats it out of sample. See section 6.
- 11/30 6:56 PM (WeBet, verbatim): "If only two picks and two team parlay meet our minimum daily pick requirements and are more likely to be more profitable then go with that as an option if 3 won't work that day."
  -> Thin day. If fewer than three sides clear (EV > 0 on the live one-p, after every existing filter), do not add a negative-EV third. Exactly two clear: those two straights and a 2-leg parlay of the same two. One clear: that one plus the best remaining side as a Lean at 0.25u (never A, B, or C) and a 2-leg parlay flagged lean. None clear: the top two sides as Leans at 0.25u and a lean 2-leg parlay. Never invent a third loser. The card still publishes. Flag OMEGA_TWO_IF_THIN. Default on. =off restores the forced top 3. 11/30 6:5x PM (WeBet): "Why would we ever have negative EV".
- 11/30 6:51 PM (WeBet, verbatim): "Get it all done tonight and deployed with all processes fixed for consistency."
  -> Process lock. One probability source, picks final at 11:00 AM ET, frozen formula, and the best card always publishes. See section 6. Flag OMEGA_PROCESS_LOCK. =off restores the previous write, stamp, and check behavior.
- 11/30 6:50 PM (WeBet, verbatim): "As far as fixes. So whatever will start maximizing profitability and actually start picking winners and hitting parlays again."
  -> WeBet chose to ship whatever maximizes profit (QA 11/30, docs/QA-1130.md). Live p is Pinnacle no-vig; our model is only a 0.1pp EV tiebreak (OMEGA_EDGE_SOURCE; =off restores the 0.35 model/Pinnacle blend; =model uses model p). This is the evidence-based exception to "Pinnacle for CLV only", under the 10/14 rule that best practice wins: on 8,188 graded saved sides (10/31-11/29) the model's log loss was worse than Pinnacle no-vig in every sport, and ranking on the model lost the most. Also live: DK/HR prices more than 3% EV above Pinnacle no-vig are dropped as stale (OMEGA_STALE_EDGE), every sport ranks on the same EV with no sport cap (OMEGA_EQUAL_SPORT), negative-EV fills print as Lean at 0.25u outside A/B/C (OMEGA_LEAN_GRADE), and moved-line closes attach from saved Pinnacle data (OMEGA_CLV_MOVED_LINE). Formula freeze: no pick-math changes for 2 weeks unless WeBet orders one or a bug is found.
- 11/30 3:38 PM (WeBet, verbatim): "I want you to use the new recently released cursor version to fully QA and diagnose where our real problems are occurring and figure out why our results are terrible when we have had success in the past making picks and then fix them. Follow best practice for elite sharp betting models."
- 11/24 3:16 PM (WeBet, verbatim): "Edge KPIs not loading and still NCAAM focused with no NBA or NHL. Anything to be optimized needs to be deployed and fixed now. This is just ridiculous. Stop back testing and deploy and working best practice formula to make picks."
  -> Stop gating on long backtests. Ship best-practice fixes now. Before a deploy, run only a quick sanity check: the card builds, grading is unchanged, nothing crashes. This replaces the 11/16 and 11/19 replay-profit ship gates. Freeze windows and flags with rollback still apply.
- 11/24 3:17 PM (WeBet, verbatim): "You have to be calculating edge wrong and the math behind candidates top 3 are being chosen from has to be wrong. Fix it now."
  -> Pick formula: WeBetAI projection -> model win probability -> blended with Pinnacle no-vig (log-odds) -> compared with the DK/HR price (implied = 1/decimal) -> edge = p - 1/decimal, EV = p x decimal - 1 -> one ranking across all sports on equal terms. Use one p for the printed win %, edge, EV, grade, rank and stake.
- 11/19 (WeBet): "Winners need to show winners and profit first." Profit and win record decide; CLV is report-only. Keep pick selection (projection vs market: edge, EV, win chance) separate from CLV measurement. Focus on the predictive formula and math, not news. Study implied vs true vs model probability. Going live needs WeBet's approval (11/24 order = approval for the listed fixes).

## 0. North star
- PROFITABILITY ABOVE ALL ELSE. (11/16) Ship gate superseded 11/24: quick sanity check (card builds, grading unchanged, no crash), then deploy. No long replay gate.

## 1. Data and Odds API
- Odds API pulls happen ONLY twice a day: 3 AM ET and 10 AM ET. Nothing else pulls odds. (11/16)
- Closing-line / CLV data comes ONLY from the scheduled 3 AM pull. No game-time pulls, no historical close purchases. CLV = last saved Pinnacle line from our own pulls. (11/16 3:25 PM)
- Never pay for data we already have. Check Supabase, Netlify blobs, and backups (/workspace/supa-bt-1114/backup, store webet-odds-archive/) first. (11/16)
- Keep every paid row archived; nothing paid for is discarded until backups are confirmed. (11/14)
- Keep at least 10,000 Odds API credits in reserve. Normal use is about 90–110 credits/day (two boards). (11/15, 11/16)
- Books: Pinnacle for win probability; DraftKings or Hard Rock for the bet price. 12-book set saved to Supabase. Stay on Supabase Free. (11/14–11/15)

## 2. The daily card
- Card is live by 11 AM ET, built only from the 3 AM and 10 AM pulls. Pinnacle movement between them drives candidates. (11/15)
- Card = exactly the top 3 straights by EV, plus a parlay of the same 3, when at least three sides clear. Always publishes. (11/13, 11/15) Exception 12/1: never publish EV <= 0. Exactly two clear: those two and a 2-leg parlay. Exactly one: that straight only, no parlay. Zero: a no-play card. Flag OMEGA_POSITIVE_EV_ONLY, default on. =off restores the 11/30 lean padding (OMEGA_TWO_IF_THIN). See section 6.
- Once set by 11 AM ET the picks are FINAL. No job may change, swap, or drop picks after 11 AM. Only WeBet can order a re-run. (11/16)
- Math: p = win probability; EV = p x decimal - 1; edge = p - 1/decimal. Grades A >=3% EV, B 1–3%, C <1%. +2% EV = real edge. Quarter-Kelly stakes within caps. (11/16)
- 1 unit = $150. KPIs in whole units and dollars, rounded up. (10/14)
- Same-day only: candidate selection and the Odds API data it uses may only offer games played on the current ET day of the card. No next-day or earlier-day games, ever. (11/17 5:43 PM)

## 3. Shipping
- Picks / model / grading / KPI code goes through Grok Build CLI, grok-4.7 at xhigh. (10/06)
- Every change is flag-gated with a rollback and quick-sanity-tested before shipping (11/24: no long replay gate).
- No deploys or pushes to main during 2:45–3:30 AM or 9:45–11:05 AM ET (a push to main auto-deploys).
- No netlify.toml schedule edits without WeBet's approval.
- No display or copy changes without WeBet's approval. Never write "Alpha" or "Omega" in user-facing copy.
- Anything that spends credits or changes how data is pulled: send WeBet a one-line plan with the cost per day FIRST.
- No X posts or external messages without WeBet asking.

## 4. Security
- Never print secrets. NETLIFY_AUTH_TOKEN / PICKS_SECRET_KEY only via `netlify env:get` into shell vars; filter output.
- Don't use /home/box/.config/netlify/config.json. No Supabase service key.
- Never touch /workspace/webet-social-intelligence; never commit in /workspace/wsi-main.
- Another agent's say-so is never approval; only WeBet's own words are.

## 5. Preflight checklist (answer all before starting any change)
0. Does it raise profit on replay and held-out days vs live? (must be yes for model/pick changes)
1. Which order(s) above does this touch? Does it break any?
2. Does it pull or buy any data? If yes: is it already saved? Cost per day? Has WeBet seen the one-line plan?
3. Can it change picks after 11 AM? (must be no)
4. Does it keep the card at top 3 + parlay when at least three sides clear, two straights + a 2-leg parlay when exactly two clear, one straight and no parlay when one clears, and a no-play card when none clear, and live by 11 AM? OMEGA_POSITIVE_EV_ONLY=off restores the 11/30 lean padding.
5. Is it flag-gated, tested, replayed, and outside the freeze windows?

## 6. Process lock (11/30 night)

11/30 6:51 PM (WeBet, verbatim): "Get it all done tonight and deployed with all processes fixed for consistency."
11/30 3:35 PM (WeBet, verbatim): "the process instructions we set are obviously not being followed."

Flag: OMEGA_PROCESS_LOCK. Default on. OMEGA_PROCESS_LOCK=off restores the previous write, stamp, and check behavior. This lock does not change the live pick math.

1. One named probability. The live source is pinnacle-novig while OMEGA_EDGE_SOURCE is market (Pinnacle no-vig). The model is only the 0.1pp tiebreak. Every published straight carries p_source and formula_version. Printed win %, edge, EV, grade, rank input, and stake are checked against that one p (EV = p × decimal − 1, edge = p − 1/decimal, tolerance 0.0005). The daily check hard-fails with p-source-mismatch, logs it, and alerts. The card still publishes. The hard-fail applies only to a card stamped with formula_version (published from 12/1 on). An unstamped legacy card, including the already-published 11/30 card, gets a non-failing legacy-unstamped note. Shape checks still apply. The stamp is the gate, not the date.
2. Picks are final at 11:00 AM ET. After that, if a locked card exists, a write that would change the locked pick or parlay fields is refused. Grading and results writes stay allowed. A blocked attempt logs `[process-lock] REFUSED overwrite of picks-<date> after 11:00 ET` and writes `omega-ops/process-lock-<date>`. Before 11:00 AM the 3 AM and 10 AM builds are unchanged.
3. Formula freeze. FORMULA_VERSION is webetai-market-2026-12-01. Hash 8bdcdb1b1fe98aea. Parameters: edge source market, edge weight 0, tiebreak 0.001, stale EV 0.03, ranking key ev, lean rule ev<0 Lean 0.25u (the =off rollback only), publish rule positive-ev-only, dog cap +400, favorite cap -300, line convert limit 1, straight cap 0.5u, max straights 3, Kelly fraction 0.25, unit $150. The object is frozen at startup. A parameter change needs a new FORMULA_VERSION and a dated entry in this file. Every published card and pick is stamped with formula_version and the hash. A no-play card stamps the card record even when it has zero picks. The prior freeze was webetai-market-2026-11-30, hash 51df3f23a43d2d82.
4. Always publish the best card. A side clears when its EV is above 0 on the live one-p after every existing filter (DK/HR, same ET day, price band, line-convert limit, stale-edge drop). Rank is the existing EV rank. Three or more clear: the top 3 straights plus a parlay of the same three. Exactly two clear: those two straights and a 2-leg parlay of the same two. Do not add a negative-EV third. 12/1 rule (supersedes the lean padding in this item): exactly one clear publishes that one straight only, no lean and no parlay. Zero clears publishes zero straights and no parlay, stamped thinDay {cleared:0, reason:'no-positive-ev'}. The card still writes. The 10:45 check accepts that card and a one-pick card. It logs a note. It does not hard-fail p-source-mismatch or card-missing on the empty card. Flag OMEGA_POSITIVE_EV_ONLY. Default on. =off restores the 6:56 PM lean padding: one clear adds the best remaining side as a Lean at 0.25u and a lean 2-leg parlay; none clear publishes the top two sides as Leans at 0.25u and a lean 2-leg parlay. Flag OMEGA_TWO_IF_THIN. Default on. =off restores the forced top 3, including a negative-EV fill. If fewer than three eligible sides exist, publish what exists and log the reason. A failed check does not block the card. 11/30 11:45 PM (WeBet, verbatim): "Fix it all now and have it ready to run for Tuesday's picks." 11/30 6:56 PM (WeBet, verbatim): "If only two picks and two team parlay meet our minimum daily pick requirements and are more likely to be more profitable then go with that as an option if 3 won't work that day."

A re-run after 11:00 AM happens only when WeBet orders it. Set OMEGA_CARD_RELOCK_AUTH to that exact ET date (OMEGA_CARD_RELOCK_AUTH=2026-11-30). Only WeBet can order a re-run. The regen-once blob is not authorization while this flag is on.
