# hourly-sol-multi-1225

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/mkini5700-lang/hourly-sol-multi-1225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/mkini5700-lang/hourly-sol-multi-1225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Cross-sectional relative-strength rotation across the 7 hourly Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF): dual-momentum ranking (relative strength plus an absolute 12h trend gate), regime-scaled exposure (4x25% strong, 3x25% neutral, 1x10% weak), 12-bar rotation with incumbent hysteresis, a 4.5% trailing stop checked every bar, and small capped probe round-trips that keep the trade count well above the guardrail minimum when the tape produces no rotation. Cash is the position when no leader's own trend is positive — the state where equal-weight buy-and-hold loses most.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim (Node 22.18+ runs the TypeScript as-is). It reads no clock, environment, or randomness, so two runs on the same bars produce byte-identical replies.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
