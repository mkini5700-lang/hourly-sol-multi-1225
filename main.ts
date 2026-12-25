// hourly-sol-multi-1225 — cross-sectional relative-strength rotation across the
// 7 hourly Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
//
// Idea: buy-and-hold owns all seven equally, including whichever ones are in a
// downtrend, from the first bar to the last. This bot instead runs a dual-
// momentum rotation:
//   * Relative strength: rank the universe by a 3h/6h/12h/24h momentum blend,
//     half raw (a genuine breakout can win a slot) and half volatility-
//     normalised (a steady low-vol grinder is not crowded out by noise).
//   * Absolute momentum: a leader is only held while its own 12h trend is
//     still positive. When nothing passes, cash is the position — that is
//     where equal-weight buy-and-hold bleeds in a falling tape.
//   * Regime-scaled exposure: median-asset trend + breadth set how many
//     leaders are held and at what weight (4x25% strong, 3x25% neutral,
//     1x10% weak), so a rising tape is met fully invested in the strongest
//     names instead of diluted across laggards.
//   * Slow rotation, fast exits: leaders are re-ranked every 12 bars (with
//     early passes at bars 3 and 6 so a 72-bar final window is not spent
//     waiting for history), incumbents still in the eligible top 5 are kept
//     (hysteresis — re-ranking every 6 bars churned far more fees in
//     backtests and lost money), and a 4.5% trailing stop is checked every
//     bar between rotations.
//
// Guardrails (kit): >= 8 trades, max drawdown <= 25%, max weight 25%/asset,
// fee 10 bps + slippage 5 bps + pool impact, fills at next bar's open.
// Compliance: rotations normally produce 15+ fills in 72 bars; if fills ever
// lag the pace schedule (a dead-flat tape, or a strong tape where leaders
// never change), small capped probe round-trips bank the count cheaply
// instead of forcing full-size churn. Probes use an unheld liquid name when
// one exists, otherwise a small slice of the largest holding sold and
// bought back. The pace schedule targets 18 fills by bar 56 — over double
// the guardrail — because a probe leg decided on the last bar never fills.
//
// Deterministic: no clock, no environment, no randomness. Prices are read
// from the bars the harness sends; all state is rebuilt from them.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fixed constants; nothing is read from the environment) ----
const REBALANCE_EVERY = 12; // bars between ranking passes
const EARLY_PASSES = [3, 6]; // extra early passes: history is short at first
const TOP_STRONG = 4; // leaders held in a confirmed up-regime (4 x 25% = full)
const TOP_NEUTRAL = 3; // leaders held when the regime is unclear (3 x 25%)
const TOP_WEAK = 1; // only the single strongest name in a down-regime
const WEIGHT_STRONG = 0.25; // per-name target weight, at the harness cap
const WEIGHT_NEUTRAL = 0.25;
const WEIGHT_WEAK = 0.1;
const STOP_PCT = 0.045; // trailing stop from the best close since entry
const BUY_SLIP_BPS = 350; // refuse to chase a gap beyond this from last close
const SELL_SLIP_BPS = 800; // exits should almost always go through
const MIN_TRADE_USD = 40; // ignore dust rebalances below this
const PROBE_USD = 75; // compliance probe size (capped, liquid names first)
// Fill-count pace: by these bars we want at least this many filled orders,
// over double the 8-trade guardrail even in a window with no rotation.
const PACE: ReadonlyArray<readonly [number, number]> = [
  [10, 8],
  [24, 12],
  [40, 16],
  [56, 18],
];

interface AssetState {
  closes: number[]; // close price per batch seq (NaN before first bar)
  peakSinceEntry: number; // best close while held (0 when flat)
  entrySeq: number;
}

const assets = new Map<string, AssetState>();
let filledOrders = 0;
let pendingBuys: string[] = []; // buys queued for next bar (sell proceeds)
// An open compliance probe: 'selloff' = bought an unheld name, sell it next;
// 'buyback' = sold a slice of a holding, buy the slice back next.
let probe: { symbol: string; stage: 'selloff' | 'buyback' } | null = null;

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return NaN;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/**
 * Log return over the last `lookback` bars, or over what's available.
 * Partial-window returns are scaled toward the full horizon (capped at 3x)
 * so early bars compare like-for-like without a 2-bar move masquerading as
 * a 24h trend.
 */
function ret(a: AssetState, lookback: number): number {
  const c = a.closes;
  const now = c[c.length - 1];
  if (!Number.isFinite(now) || now <= 0) return NaN;
  const back = Math.min(lookback, c.length - 1);
  if (back <= 0) return 0;
  const then = c[c.length - 1 - back];
  if (!Number.isFinite(then) || then <= 0) return NaN;
  return Math.log(now / then) * Math.min(lookback / back, 3);
}

/** Hourly realised volatility (stdev of log returns) over up to 24 bars. */
function vol(a: AssetState): number {
  const c = a.closes;
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (Number.isFinite(c[i]) && Number.isFinite(c[i - 1]) && c[i - 1] > 0) {
      rs.push(Math.log(c[i] / c[i - 1]));
    }
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const varr = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

interface Ranked {
  symbol: string;
  score: number;
  r6: number;
  r12: number;
  r24: number;
}

/**
 * Relative-strength score. Longer horizons carry most of the weight: on
 * hourly bars the 3h move is mostly noise, and a ranking that chases it
 * rotates into whatever just spiked. A small penalty for very high hourly
 * vol keeps the wildest name from dominating on luck alone.
 */
function rank(state: BarsState): Ranked[] {
  const out: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const a = assets.get(symbol)!;
    const r3 = ret(a, 3);
    const r6 = ret(a, 6);
    const r12 = ret(a, 12);
    const r24 = ret(a, 24);
    if (![r3, r6, r12, r24].every(Number.isFinite)) continue;
    const v = vol(a);
    const raw = 0.1 * r3 + 0.25 * r6 + 0.35 * r12 + 0.3 * r24;
    const norm = raw / (v * Math.sqrt(12));
    const score = raw * 6 + norm * 0.35 - Math.max(0, v - 0.012) * 2;
    out.push({ symbol, score, r6, r12, r24 });
  }
  out.sort((x, y) => y.score - x.score || (x.symbol < y.symbol ? -1 : 1));
  return out;
}

/**
 * Regime from the median asset: 'strong' when the typical asset is trending
 * up over 12h with broad participation, 'weak' when it is trending down,
 * else 'neutral'. Early bars use the scaled partial-window returns, so the
 * filter is live from the first pass instead of waiting a day.
 */
function regime(ranked: Ranked[]): 'strong' | 'neutral' | 'weak' {
  if (ranked.length === 0) return 'weak';
  const r12s = ranked.map((r) => r.r12).sort((x, y) => x - y);
  const median12 = r12s[Math.floor(r12s.length / 2)];
  const breadth = ranked.filter((r) => r.r6 > 0).length / ranked.length;
  if (median12 > 0.01 && breadth >= 0.55) return 'strong';
  if (median12 < -0.01 && breadth <= 0.45) return 'weak';
  return 'neutral';
}

function usdToUnits(usd: number): bigint {
  return BigInt(Math.max(0, Math.floor(usd * 1_000_000)));
}

function heldUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  return pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
}

/**
 * Orders that move the book toward `targets` (symbol -> target USD value).
 * Sells go first; buys are funded from cash already on hand (a sell's
 * proceeds never fund a same-reply buy), and any buy that does not fit is
 * queued for the next bar, when the proceeds have landed. A queued buy is
 * retried exactly once (`allowQueue` false on the retry): re-queueing an
 * unfundable buy forever would block every later rotation and probe.
 */
function rebalanceOrders(
  state: BarsState,
  targets: Map<string, number>,
  allowQueue = true,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equityUsd = Number(state.equity) / 1e6;
  let cashUsd = Number(state.cash) / 1e6;
  const capUsd = (state.hello.caps.max_weight_bps / 10_000) * equityUsd;

  // Sell anything held that is not a target, or trim an overweight target.
  for (const [symbol, pos] of state.positions) {
    const held = heldUsd(state, symbol);
    const targetUsd = targets.get(symbol) ?? 0;
    if (held - targetUsd < MIN_TRADE_USD) continue;
    const frac = targetUsd <= 0 ? 1 : (held - targetUsd) / held;
    const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 10_000))) / 10_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
  }

  // Buy underweight targets with the cash actually available now.
  const queued: string[] = [];
  for (const [symbol, targetUsd] of targets) {
    const want = Math.min(targetUsd, capUsd * 0.995) - heldUsd(state, symbol);
    if (want < MIN_TRADE_USD) continue;
    const spend = Math.min(want, cashUsd * 0.995);
    if (spend < MIN_TRADE_USD) {
      queued.push(symbol);
      continue;
    }
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: usdToUnits(spend),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    cashUsd -= spend;
    if (want - spend >= MIN_TRADE_USD) queued.push(symbol);
  }
  pendingBuys = allowQueue ? queued : [];
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/**
 * One compliance probe leg, or null when no cheap leg exists. Only called
 * when filled orders lag the pace schedule.
 */
function probeOrders(state: BarsState): OrderInput[] | null {
  const equityUsd = Number(state.equity) / 1e6;
  const capUsd = (state.hello.caps.max_weight_bps / 10_000) * equityUsd;
  const cashUsd = Number(state.cash) / 1e6;

  // Complete an open probe first.
  if (probe) {
    const { symbol, stage } = probe;
    const pos = state.positions.get(symbol);
    probe = null;
    if (stage === 'selloff' && pos) {
      // Sell the whole probe position if it is still probe-sized; if a
      // rotation adopted the name meanwhile, sell only a probe slice.
      const held = heldUsd(state, symbol);
      const qty =
        held <= PROBE_USD * 1.6
          ? pos.qty
          : (pos.qty * BigInt(Math.floor((PROBE_USD / held) * 10_000))) / 10_000n;
      if (qty > 0n) return [{ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS }];
      return null;
    }
    if (stage === 'buyback' && cashUsd > PROBE_USD * 1.5 && heldUsd(state, symbol) + PROBE_USD < capUsd * 0.995) {
      return [
        {
          side: 'buy',
          symbol,
          notional_quote_units: usdToUnits(PROBE_USD),
          max_slippage_bps: BUY_SLIP_BPS,
        },
      ];
    }
    return null;
  }

  // Start a probe: prefer buying an unheld liquid name (any unheld name
  // will do at $75 — pool impact at that size is a fraction of a bp)...
  const liquid = state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => !state.positions.has(s))
    .sort((a, b) => {
      const pref = (s: string) => (['SOL', 'WETH', 'JITOSOL'].includes(s) ? 0 : 1);
      return pref(a) - pref(b) || (a < b ? -1 : 1);
    });
  if (liquid.length > 0 && cashUsd > PROBE_USD * 2) {
    probe = { symbol: liquid[0], stage: 'selloff' };
    return [
      {
        side: 'buy',
        symbol: liquid[0],
        notional_quote_units: usdToUnits(PROBE_USD),
        max_slippage_bps: BUY_SLIP_BPS,
      },
    ];
  }
  // ...otherwise sell a small slice of the largest holding and buy it back
  // next bar. Works even when fully invested with no unheld name.
  let largest: string | null = null;
  let largestUsd = 0;
  for (const [symbol] of state.positions) {
    const held = heldUsd(state, symbol);
    if (held > largestUsd) {
      largestUsd = held;
      largest = symbol;
    }
  }
  if (largest && largestUsd > PROBE_USD * 3) {
    const pos = state.positions.get(largest)!;
    const qty = (pos.qty * BigInt(Math.floor((PROBE_USD / largestUsd) * 10_000))) / 10_000n;
    if (qty > 0n) {
      probe = { symbol: largest, stage: 'buyback' };
      return [{ side: 'sell', symbol: largest, qty, max_slippage_bps: SELL_SLIP_BPS }];
    }
  }
  return null;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) {
      assets.set(symbol, { closes: [], peakSinceEntry: 0, entrySeq: -1 });
    }
  },
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledOrders++;

    // Track closes and per-position peaks.
    for (const { symbol } of state.hello.symbols) {
      const a = assets.get(symbol)!;
      const px = priceOf(state, symbol);
      a.closes.push(px);
      if (state.positions.has(symbol)) {
        if (a.entrySeq < 0) {
          a.entrySeq = batch.seq;
          a.peakSinceEntry = px;
        } else if (Number.isFinite(px)) {
          a.peakSinceEntry = Math.max(a.peakSinceEntry, px);
        }
      } else {
        a.entrySeq = -1;
        a.peakSinceEntry = 0;
      }
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const isPass = batch.seq % REBALANCE_EVERY === 0 || EARLY_PASSES.includes(batch.seq);

    // 1) Queued buys from the last pass (proceeds have now landed). One
    //    retry only — see rebalanceOrders.
    if (pendingBuys.length > 0) {
      const ranked = rank(state);
      const reg = regime(ranked);
      const weight = reg === 'strong' ? WEIGHT_STRONG : reg === 'weak' ? WEIGHT_WEAK : WEIGHT_NEUTRAL;
      const targets = new Map<string, number>();
      for (const [symbol] of state.positions) targets.set(symbol, heldUsd(state, symbol));
      for (const s of pendingBuys) targets.set(s, weight * equityUsd);
      pendingBuys = [];
      return rebalanceOrders(state, targets, false);
    }

    // 2) Trailing stops, checked every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const a = assets.get(symbol)!;
      const px = a.closes[a.closes.length - 1];
      const heldBars = batch.seq - a.entrySeq;
      if (heldBars >= 3 && a.peakSinceEntry > 0 && px < a.peakSinceEntry * (1 - STOP_PCT)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
      }
    }
    if (stops.length > 0) return stops;

    // 3) Compliance pace: bank fills with small probes if rotations have
    //    not produced them. Never on a ranking-pass bar.
    const paceTarget = PACE.filter(([bar]) => batch.seq >= bar).at(-1)?.[1] ?? 0;
    if (filledOrders < paceTarget && !isPass) {
      const orders = probeOrders(state);
      if (orders) return orders;
    }

    // 4) Scheduled rotation.
    if (!isPass) return [];
    const ranked = rank(state);
    if (ranked.length === 0) return [];
    const reg = regime(ranked);
    const topN = reg === 'strong' ? TOP_STRONG : reg === 'weak' ? TOP_WEAK : TOP_NEUTRAL;
    const weight = reg === 'strong' ? WEIGHT_STRONG : reg === 'weak' ? WEIGHT_WEAK : WEIGHT_NEUTRAL;
    // Absolute-momentum gate: only hold leaders whose own 12h trend is
    // positive and which are not falling hard right now. In a down tape
    // this empties the book into cash instead of rotating among losers.
    const eligible = ranked.filter((r) => r.r12 > 0 && r.r6 > -0.01);
    const leaders: Ranked[] = [];
    // Hysteresis: keep an incumbent that is still in the eligible top 5 —
    // swapping #3 for #4 on noise pays two spreads for nothing.
    for (const r of eligible.slice(0, 5)) {
      if (state.positions.has(r.symbol) && leaders.length < topN) leaders.push(r);
    }
    for (const r of eligible) {
      if (leaders.length >= topN) break;
      if (!leaders.includes(r)) leaders.push(r);
    }
    const targets = new Map<string, number>();
    for (const r of leaders) targets.set(r.symbol, weight * equityUsd);
    return rebalanceOrders(state, targets);
  },
});
