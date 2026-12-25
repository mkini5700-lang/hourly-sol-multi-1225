# NOTES — hourly-sol-multi-1225

Bounty: `u-anhtan7d123-hourly-solana-trading-3554cf3e` (Hourly Solana Trading Bot
Challenge, Dec 23). Hourly bars, 7 assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), $10,000 paper capital, final window 72h after the 2026-12-27T00:00Z
deadline, results due 2027-01-21. Prize needs Net PnL above the house
buy-and-hold baseline (equal slice of all 7, bought bar 0, held).

## Guardrails (from kit competition.yaml / RULES)

- min_trades = 8 (HARD GATE; below it ranks under every compliant entry)
- max_drawdown <= 25%
- caps: max weight 25%/asset, max 10 open positions, max 16 orders/bar, no shorts/leverage
- fees 10 bps + slippage 5 bps + constant-product pool impact; fills at next bar open (latency 1)
- deterministic: two runs byte-identical; no clock/env/random

## Strategy

Cross-sectional dual-momentum rotation (distinct from single-asset entries):
rank by 3/6/12/24h momentum blend (raw + vol-normalised), hold only leaders
whose own 12h trend is positive (absolute gate; else cash), exposure by regime
(median-asset 12h trend + breadth): strong 4x25%, neutral 3x25%, weak 1x10%.
Re-rank every 12 bars (early passes at 3, 6), incumbent hysteresis (keep if
still eligible top 5), 4.5% trailing stop every bar. Compliance probes: $75
round-trips on a pace schedule (8 fills by bar 10, 12 by 24, 16 by 40, 18 by
56) so the 8-trade gate clears with >2x margin even with zero rotation.

## Backtest method

Local simulator driving the real `main.ts` over the kit protocol: next-open
fills, 10+5 bps costs, pool impact from bar depth, 25% weight cap, end-of-window
flatten. Buy-and-hold replicated the same way. Numbers are simulator estimates,
not the house grader.

## Results ($10,000 start)

- Dev window (136 bars, broad downtrend; BH -869): PnL -29, 38 trades,
  max DD 3.2%, fees $66, 0 rejected. House momentum baseline on same sim: -268.
- Rolling 72h windows from dev (11 windows, step 6h): median PnL -125,
  range -414..+202; median diff vs BH +65, beats BH 6/11; min trades 19,
  max DD 6.7%.
- Synthetic 72h block-bootstrap (joint hourly returns, demeaned, 30 paths each):
  - drift -0.15%/h: median PnL -321, median diff vs BH +480, beats BH 25/30
  - drift 0: median PnL -82, median diff vs BH -264, beats BH 5/30
  - drift +0.15%/h: median PnL +947, p90 +1519, max +1793, median diff vs BH
    -412, beats BH 1/30
  - min trades 18 across all synthetic paths; worst max DD 14.9%.

## Iteration notes (genuine variants compared)

- v1 (6h rotation, no absolute gate, neutral 3x22%): dev -886, rolling median
  diff vs BH -139, 72 trades / $132 fees — churn + holding falling leaders.
- Adding the absolute gate + 12h rotation + longer-horizon score: dev near 0,
  rolling median diff turned positive.
- Neutral 3x25% (vs 2x20% defensive) traded some down-tape median for upside
  tail (rolling max +202, synth up-drift median +947 vs +701 defensive).
- Bug found by stress: an unfundable queued buy re-queued forever, blocking
  rotations/probes (min trades fell to 11 in strong-up paths). Fixed to a
  single retry; min trades back to 18 everywhere.

## Honest weaknesses

- Edge is regime-dependent, not proven: it beats buy-and-hold mainly by
  holding cash in down tapes. In a strong broad uptrend it lags BH badly
  (median -412 diff) because entry is delayed and exposure is concentrated;
  a top-5 finish in a 2,535-entry field needs a down/choppy final window or
  a lucky leader pick. Upside tail exists (+1,793 max synth) but is not the
  median path.
- Dev data is one 136h downtrend; parameters were chosen against it plus
  bootstrap paths derived from it, so overfit risk is real.
- Simulator approximates the house fill/impact model; exact PnL will differ.
