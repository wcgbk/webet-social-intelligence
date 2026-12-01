# Model repair, 11/30 — held-out log loss, and the selection check

Date: 2026-11-30, late evening ET. Local only. No Odds API pull, no Supabase write, no deploy. Live `origin/main` stays `a1c738e`. The card path does not read `OMEGA_MODEL_REPAIR`.

Data: `qa-data/board_candidates.json`, `card_tables.json`, `pinnacle_snapshots.json`, `cards.json`. Scripts: `scripts/model-repair/selection-1130.js`, `scripts/model-repair/oos-logloss.js`.

## Does any sport beat Pinnacle out of sample?

No. Fit only on 10/31–11/14. Scored once on 11/15–11/29. One observation per game and number: the home side for moneyline and spread, Over for totals. Pushes dropped. Log loss is `calibrate.js` `logLoss`, clipped to [0.02, 0.98]. Lower is better. Delta is model minus Pinnacle. A negative delta would be a win. The 95% interval is 2,000 paired resamples.

`p_pin` is the stored `p_mkt`. On the test window that number is the Pinnacle power no-vig (see the selection note: post-11/15 stored `p_mkt` matches the two-sided power devig to 1e-16). `p_model` is the stored projection. `proj_method` and `model_projection` are null on every test row.

| Sport | Train n | Test n | Pin | Raw model | Recalibrated | Market-anchored | Beats Pin? |
| --- | ---: | ---: | ---: | --- | --- | --- | --- |
| NBA | 223 | 248 | 0.6752 | 0.6837, +0.0085 [−0.0089, +0.0271] | isotonic 0.7029, +0.0277 [−0.0002, +0.0577] | b=−0.25, 0.6764, +0.0013 [−0.0033, +0.0058] | No |
| NHL | 410 | 398 | 0.6727 | 0.6746, +0.0020 [−0.0028, +0.0070] | isotonic 0.7354, +0.0628 [+0.0198, +0.1084] | b=0.70, 0.6738, +0.0011 [−0.0022, +0.0044] | No |
| NCAAM | 905 | 1039 | 0.6130 | 0.6197, +0.0067 [−0.0006, +0.0140] | Platt 0.6247, +0.0117 [+0.0015, +0.0218] | b=−0.25, 0.6141, +0.0011 [−0.0008, +0.0029] | No |
| NFL | 74 | 93 | 0.6374 | 0.6472, +0.0098 [−0.0236, +0.0422] | isotonic 0.8123, +0.1749 [+0.0200, +0.3507] | b=−0.05, 0.6375, +0.0001 [−0.0016, +0.0019] | No |
| NCAAF | 398 | 332 | 0.6275 | 0.6353, +0.0077 [−0.0091, +0.0240] | isotonic 0.6430, +0.0155 [+0.0008, +0.0336] | b=0.20, 0.6270, −0.0005 [−0.0039, +0.0030] | No |
| All | 2010 | 2110 | 0.6349 | 0.6412, +0.0063 [+0.0010, +0.0117] | isotonic 0.6476, +0.0127 [+0.0057, +0.0201] | b=0.10, 0.6348, −0.0001 [−0.0007, +0.0004] | No |

The market-anchored fit is `logit(p) = logit(p_pin) + b * (logit(p_model) − logit(p_pin))`, `b` on a grid from −0.25 to 1.00 by 0.05, chosen by train log loss. Recalibration picks raw, Platt, or isotonic by train log loss only. Isotonic wins the short train and then loses the test, worst on NFL (train n=74) and NHL. The two point estimates that sit under Pinnacle (pooled b=0.10, NCAAF b=0.20) have intervals that include zero. Pooled raw model is worse than Pinnacle with the whole interval above zero.

This matches `docs/QA-1130.md` (both-sides walk-forward, test n=4,192: weight 0 → 0.6348, weight 0.35 → 0.6361, weight 1 → 0.6447) and `/workspace/formula-1119/RESULTS.md` plus `PROB_STUDY.md`: the stored projection does not beat Pinnacle no-vig, and the blend weight that minimizes log loss goes to about zero.

### Why, and the next step

The saved projection has no pre-game injury, rest, starting-goalie, or lineup input. `formula-1119` already measured that: injuries were not in the model, spread deciles are miscalibrated (NBA top decile predicted 0.72 and hit 0.48), and the out-of-sample blend puts the weight on Pinnacle. Recalibrating that same `p_model` on two weeks of train does not create information the market lacks.

Do not turn model weight on. Do not set `OMEGA_EDGE_SOURCE=model`. Do not retune the 3% stale screen or the price band on these same days.

Next step, when there is a new input and not before: a projection that actually ingests timestamped injuries, rest, goalies, and lineups, fit only on data before a fresh holdout, and accepted only if that holdout log loss beats Pinnacle no-vig with the interval on the right side of zero. Until then the card probability stays Pinnacle.

`netlify/functions/lib/omega-v2/model_repair.js` exposes `OMEGA_MODEL_REPAIR` (default off) and `anchorResidual`. `select.js` and `pipeline.js` do not import it. Unset, the card never calls it. It was not wired into the pick path, because this holdout does not justify a different probability.

## Selection check (same data, not a retune)

The published 11/30 card was generated at 2026-11-30T15:15:33Z under model `omega-v2-sharp-2026-11-01-dkhr`, before the weight-0 change. It is the old forced top 3, all grade C, 0.25u, all negative EV: Columbus +1.5 −245 DraftKings, Nashville +1.5 −210 Hard Rock, Dallas moneyline +125 Hard Rock. The ranked pool has 12 sides and every stored EV is negative. The best of those is Carolina at −1.06%.

### pMkt is Pinnacle power no-vig of both sides of the same number

`noVigTwoWay` in `netlify/functions/lib/omega-vnext/odds_math.js` solves `i1^k + i2^k = 1` and returns `i^k`. On 2,646 best DraftKings/Hard Rock rows that store a two-sided Pinnacle power quote, recomputed power minus stored `p_mkt` has max absolute error 1.1e-16. Multiplicative devig differs by 0.006 on average. It is not the number on the row.

Chicago +1.5 −105 DraftKings. Pinnacle is the same +1.5 at −104, other side −108.

- Implied −104 = 0.509804, implied −108 = 0.519231, overround 0.0290, k = 1.04307.
- Power fair = 0.49522228695834114. Stored `p_mkt` is the same number.
- Multiplicative would be 0.49542. Not what was stored.
- Decimal of −105 = 1 + 100/105 = 1.952381.
- Pin EV = 0.495222 × 1.952381 − 1 = −3.314%.

Nashville +1.5 −210 Hard Rock. Pinnacle −217 / +188, same +1.5, k = 1.0517, vig 3.18%, p = 0.671259, pin EV −0.91%. Dallas +125 Hard Rock. Pinnacle +124 / −140, k = 1.0448, vig 2.98%, p = 0.430585, pin EV −3.12%. Denver +110 Hard Rock is the closest miss on the day: Pinnacle +104 / −117, p = 0.475175, pin EV −0.21%.

### The bet number matches Pinnacle on these sides

Chicago is puck line +1.5 at both books. NHL is not line-converted (`key_convert.js` `conversionAllowed` returns false for NHL and MLB). There is no alt-line gap and no direction to apply. The 11/30 best-price set has 60 same-number Pinnacle pairs and 0 sides whose Pinnacle number is within 1 but not equal. The other 19 best prices that day have no same-day Pinnacle pair in the archive.

Across 10/31–11/29 the live converter does run for NBA, NFL, NCAAF, and NCAAM when the numbers differ by at most 1 (`sharp_gaps.js` `fairAt`, `convertSigmaProb`, higher spread number is easier, Over moves the other way). Replaying that function on the archive adds 1,434 sides and 102 with pin EV > 0. After the price band and the 3% screen, 98 remain in (0, 3%]. They went 36-42, −8.65u, −$1,298. They do not rescue the card. 11/30 is unaffected.

A nearest-to-15:15 UTC snapshot often is not the 10:00 ET pull, so a raw odds compare against that clock mismatches the stored sharp price. That is the clock, not a wrong number. Where the script filled a pre-11/15 fair from a snapshot, 2,202 of 2,261 match stored `p_mkt` within 0.01pp. The 59 that disagree flip 5 plus-EV sides off and 3 on. The exact-line plus-EV count stays 164.

### EV uses one p, and the morning card used the blend

EV is `p × decimal − 1`. Decimal comes from the DraftKings/Hard Rock American price.

- 0.495222 × 1.952381 − 1 = −3.314% (Pinnacle).
- 0.502575 × 1.952381 − 1 = −1.878% (the ranked-pool EV on Chicago).

The ranked-pool EV is `pBet × decimal − 1`, not `pMkt × decimal − 1`. On the three published straights, `pBet` equals `blendProb(pMkt, pCal, 0.35)` exactly, and the card stamps `blendW: 0.35`. Chicago's board column `ev` is +0.98%, which is `p_cal × decimal − 1`. The board `edge_pct` is `p_cal − p_mkt` (+2.2pp), a model gap, not a price edge.

Current `applyFormulaBet` (`select.js`) uses one probability. With `OMEGA_EDGE_SOURCE` unset and `FORMULA_EDGE_W = 0`, that probability is Pinnacle. The model tiebreak (`compareFormulaRank`, `FORMULA_MODEL_TIE_EV = 0.001`) reorders two sides only when their EV gap is inside 0.1pp. It does not change EV. Tuesday does not repeat the morning blend.

### Filter funnel, best DraftKings/Hard Rock price, pin EV

Same ET day, then a same-number two-sided Pinnacle power, then price band (−300 to +400, the endpoints stay), then |p − implied| > 8pp, then price edge > 10pp, then EV > 3%, then one side per game. Status veto and market skill are off at the defaults and remove nothing. `market_skill` cannot move `p` while the edge weight is 0.

11/30. Plus-EV count is 0 at every stage.

| Stage | Sides | EV > 0 |
| --- | ---: | ---: |
| Best DK/HR price | 79 | 0 |
| Same ET day | 79 | 0 |
| Same-line Pinnacle power | 60 | 0 |
| Price band | 52 | 0 |
| Not an 8pp mismatch | 52 | 0 |
| Not a 10pp price edge | 52 | 0 |
| Not stale EV > 3% | 52 | 0 |
| One side per game | 19 | 0 |

10/31–11/29, exact line only. The 3% screen is the filter that removes plus-EV sides after the price band. It removes 9. The band itself removes 41 plus-EV sides that were also outside −300/+400. One-per-game removes 2 more.

| Stage | Sides | EV > 0 |
| --- | ---: | ---: |
| Best DK/HR price | 7510 | 164 |
| Same ET day | 7510 | 164 |
| Same-line Pinnacle power | 4847 | 164 |
| Price band | 4067 | 123 |
| Not an 8pp mismatch | 4067 | 123 |
| Not a 10pp price edge | 4067 | 123 |
| Not stale EV > 3% | 4058 | 114 |
| One side per game | 1588 | 112 |

Of the 2,663 best prices with no exact pair on the first pass, the 10:00 ET replay converts 1,434 within 1 point, leaves 97 unconverted (NHL, MLB, or moneyline), 178 more than a point away, and 953 with no pair. One of those 2,663 had an exact 10:00 ET pair that the nearest-to-15:15 clock had missed. Adding the conversions (the live rule) changes the month to 6,282 priced sides and 266 with EV > 0, then 225 after the band, 212 after the 3% screen, 201 after one-per-game. Still a losing band. See below.

### The structural point

DraftKings/Hard Rock implied sits 1.93pp above Pinnacle no-vig on the 4,847 exact-line sides (4,683 of them above). EV > 0 only when the soft price is off Pinnacle by more than that vig. The 3% screen then drops the large gaps. It is not a guarantee of zero clears: 26 of 30 days from 10/31–11/29 had at least one exact-line clear. The zeros were 11/02, 11/03, 11/04, and 11/29. 11/30 is a fifth zero.

EV on the 4,847 exact-line sides: ≤ −5% 1,510; −5 to −3% 1,514; −3 to −1% 1,357; −1 to 0% 302; 0 to 1% 97; 1 to 3% 56; 3 to 5% 5; 5 to 10% 5; above 10% 1.

Realized, flat 1u, 1u = $150, dollars rounded away from zero (`wholeUpSigned` in `get-results-omega.js`). Pending rows had no joined final score.

| Bucket | n | Record | Units | Dollars |
| --- | ---: | --- | ---: | ---: |
| EV ≤ 0 | 4683 | 1867-1849-4, 963 pending | −184.83 | −$27,725 |
| (0, 3%] | 114 | 44-39-0, 31 pending | −4.13 | −$620 |
| above 3% (the stale tail) | 11 | 0-4-0, 7 pending | −4.00 | −$600 |
| any EV > 0 | 164 | 66-50-0, 48 pending | −10.85 | −$1,628 |

The (0, 3%] band by sport: NCAAM 87, NCAAF 14, NHL 9, NFL 3, NBA 1. By market: moneyline 72, spread 29, total 13. Adding sigma-converted sides, the combined (0, 3%] band is 80-81, −12.78u, −$1,918. The noise band is not a hidden plus.

### What Tuesday's 10:15 generate publishes under current defaults

`OMEGA_TWO_IF_THIN` on, `OMEGA_PROCESS_LOCK` on, `OMEGA_EDGE_SOURCE` unset (`market`), `FORMULA_EDGE_W = 0`. `selectFormulaTop3` → `selectThinDay` (`select.js`).

- 3 or more sides with EV > 0: top 3, letters from EV, parlay is not marked lean.
- Exactly 2: those two only (`two-clear`). Parlay is not marked lean.
- Exactly 1: that side keeps its letter, plus the next side as a Lean at 0.25u (`one-clear`). The 2-leg parlay is marked lean because a leg is a Lean.
- None, and at least two eligible sides: the top two by EV as Leans at 0.25u (`none-clear`), plus a lean 2-leg parlay at the 0.25u floor.
- One eligible side and none clear: that one Lean, no parlay.
- Empty pool: `empty-slate`, nothing published.

`size.js` forces `thinLean` to 0.25u. `guards.js` `toParlay` marks the parlay lean when any leg is `thinLean` or any leg EV is negative. This is the branch in `test-omega-v2-two-if-thin.js`.

Replaying the 11/30 board through that code (not Tuesday's slate) is `none-clear`: Denver Nuggets +110 Hard Rock (pin EV −0.21%) and Nashville +1.5 −210 Hard Rock (pin EV −0.91%), both Lean 0.25u, and a lean 2-leg at 0.25u with EV about −1.12%. Tuesday's teams are whatever Tuesday's board prices. The branch above is what runs if that board also has zero clears, or exactly one.
