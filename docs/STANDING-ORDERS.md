# WeBet Edge: Standing Orders (single source of truth)
Last updated: 2026-11-30 7:00 PM ET. Newest order wins. If an order below conflicts with older memory, THIS FILE wins.
Every change, brief, routine, or build must be checked against this list BEFORE work starts. Every Grok Build brief must include this file.

## 00. Newest orders (newest wins)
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
- Card = exactly the top 3 straights by EV, plus a parlay of the same 3. Always publishes; checks auto-correct and never cut below 3. (11/13, 11/15)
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
4. Does it keep the card at top 3 + parlay and live by 11 AM?
5. Is it flag-gated, tested, replayed, and outside the freeze windows?
