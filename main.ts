// Hourly Solana trend-timing bot for agent-fun/bars-replay/v1.
//
// Idea, from backtests on the kit's dev window (136 hourly bars, rolling 72h
// windows, plus a mirrored up-trend copy of the same window): fast momentum
// rotation churns itself to death at 10bps fee + slippage + pool impact, and
// a plain equal-weight hold (the buy-and-hold baseline) bleeds in a down
// market. What survived both regimes was slow index trend timing:
//
//   - Build an equal-weight log index of every symbol in the hello message.
//   - Every 12 tradable bars, compare the index with its 24-bar EMA and its
//     12-bar momentum. Both positive -> risk on: equal weight in all symbols
//     (the baseline's own allocation, so an up market is not missed).
//     Otherwise -> risk off: a 1%-per-symbol base sleeve only, the rest cash.
//     The base sleeve also guarantees the minimum-trades guardrail: 7 buys
//     at the start plus the final flattening already clears 8 trades even
//     if the trend never turns up.
//   - Emergency cut: if equity falls 12% from its peak, drop to the base
//     sleeve at once (protects the 25% max-drawdown guardrail), then let
//     the next 12-bar check decide again.
//
// Orders decided on a bar fill at the next bar's open (latency 1), so the
// bot only ever rebalances toward target weights, sells first, and ignores
// drifts under max($15, 0.3% of equity) to avoid fee churn. A sell's
// proceeds never fund a buy in the same reply, so buys are sized against
// cash actually held. Fully deterministic: no clock, no environment, no
// randomness; history comes only from the batch bars it is handed.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CHECK_EVERY = 12; // tradable bars between trend checks
const EMA_SPAN = 24; // index EMA span, in bars
const MOM_BARS = 12; // index momentum lookback, in bars
const BASE_BPS = 100n; // risk-off weight per symbol: 1%
const DD_CUT = 0.12; // equity drawdown from peak that forces risk-off
const MAX_SLIPPAGE_BPS = 500; // wide enough that a regime switch is not rejected

const closes = new Map<string, number[]>(); // per-symbol close history (float, log returns only)
let tradable = 0; // batches seen outside any warm-up
let riskOn = false;
let peakEquity = 0n;
let cut = false;
let started = false;

function recordBars(state: BarsState, batchBars: { symbol: string; c: string }[]): void {
  for (const bar of batchBars) {
    const info = state.symbols.get(bar.symbol);
    if (!info) continue;
    const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
    if (!(price > 0)) continue;
    const arr = closes.get(bar.symbol) ?? [];
    arr.push(price);
    closes.set(bar.symbol, arr);
  }
}

// Equal-weight log index aligned from the latest close of each symbol.
function indexSeries(state: BarsState): number[] {
  const series: number[][] = [];
  for (const s of state.hello.symbols) {
    const arr = closes.get(s.symbol);
    if (arr && arr.length >= 2) series.push(arr);
  }
  if (series.length === 0) return [];
  const n = Math.min(...series.map((a) => a.length));
  const idx = new Array<number>(n).fill(0);
  for (let j = 1; j < n; j++) {
    let step = 0;
    for (const arr of series) {
      const a = arr[arr.length - n + j - 1]!;
      const b = arr[arr.length - n + j]!;
      step += Math.log(b / a) / series.length;
    }
    idx[j] = idx[j - 1]! + step;
  }
  return idx;
}

function trendUp(state: BarsState): boolean {
  const idx = indexSeries(state);
  if (idx.length < 6) return false;
  const k = 2 / (EMA_SPAN + 1);
  let ema = idx[0]!;
  for (const x of idx) ema += k * (x - ema);
  const mom = idx[idx.length - 1]! - idx[Math.max(0, idx.length - 1 - MOM_BARS)]!;
  return idx[idx.length - 1]! > ema && mom > 0;
}

// Orders that move the account toward target weights (bps of equity per symbol).
function rebalance(state: BarsState, targetBps: Map<string, bigint>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  const threshold = equity / 333n > 15_000_000n ? equity / 333n : 15_000_000n; // max($15, ~0.3%)
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;

  // Sells first: trim anything above its target weight.
  for (const s of state.hello.symbols) {
    const pos = state.positions.get(s.symbol);
    if (!pos || pos.qty === 0n) continue;
    const close = state.close(s.symbol);
    if (close === null || close === 0n) continue;
    const want = (equity * (targetBps.get(s.symbol) ?? 0n)) / 10_000n;
    const have = state.value(s.symbol, pos.qty);
    if (have - want <= threshold) continue;
    const excess = have - want;
    // qty units for `excess` quote units at the latest close, capped at held.
    let qty =
      (excess * 10n ** BigInt(s.qty_scale + s.price_scale)) /
      (close * 10n ** BigInt(state.hello.capital.quote_scale));
    if (qty > pos.qty) qty = pos.qty;
    if (qty === 0n) continue;
    orders.push({ side: 'sell', symbol: s.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  // Then buys, sized only against cash already held (sell proceeds land later).
  for (const s of state.hello.symbols) {
    if (state.close(s.symbol) === null) continue;
    const want = (equity * (targetBps.get(s.symbol) ?? 0n)) / 10_000n;
    const have = state.value(s.symbol, state.positions.get(s.symbol)?.qty ?? 0n);
    if (want - have <= threshold) continue;
    let spend = want - have;
    const room = state.weightRoom(s.symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function targets(state: BarsState): Map<string, bigint> {
  const map = new Map<string, bigint>();
  const symbols = state.hello.symbols;
  if (riskOn && !cut) {
    // Equal weight over the symbols that actually have a bar, like the
    // baseline; a symbol with no bar yet cannot be bought, so its slice is
    // spread over the rest instead of sitting idle in cash.
    const priced = symbols.filter((s) => state.close(s.symbol) !== null);
    const each = priced.length > 0 ? 10_000n / BigInt(priced.length) : 0n;
    for (const s of symbols) map.set(s.symbol, priced.includes(s) ? each : 0n);
  } else {
    for (const s of symbols) map.set(s.symbol, BASE_BPS);
  }
  return map;
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch.bars);
    if (state.warmingUp) return []; // history only; orders would be rejected
    const barIndex = tradable++;
    if (state.equity > peakEquity) peakEquity = state.equity;

    if (!started) {
      started = true;
      return rebalance(state, targets(state)); // base sleeve from bar one
    }

    // Emergency drawdown cut, checked on every bar.
    if (!cut && riskOn && peakEquity > 0n && state.equity * 100n < peakEquity * BigInt(Math.round((1 - DD_CUT) * 100))) {
      cut = true;
      return rebalance(state, targets(state));
    }

    if (barIndex % CHECK_EVERY !== 0) return [];
    cut = false;
    peakEquity = state.equity;
    riskOn = trendUp(state);
    return rebalance(state, targets(state));
  },
});
