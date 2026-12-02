// BTC scalp race — chunked Donchian breakout + trim/re-buy ladder + momentum scalp.
//
// Strategy (tuned on the kit dev window, 1440 one-minute bars of CBBTC):
//   * Trend core: when the close breaks above the highest high of the previous
//     20 bars, accumulate in $100 chunks, one chunk per bar, up to $1000.
//   * Trailing stop: while holding, track the peak close; when the close falls
//     50 bps below the peak, exit one $100 chunk per bar until flat.
//   * Ladder: while fully built, sell one $100 chunk each time the close rises
//     15 bps above the last trade price, and buy one chunk back each time it
//     falls 10 bps below it; a fresh 20-bar breakout tops the position back
//     up. The ladder keeps the bot trading (and harvesting small oscillations)
//     in steady rallies where a pure trend core would just sit and hold.
//   * Scalp: while flat and no breakout, a one-bar close jump of 15 bps or
//     more buys one $100 chunk and sells it whole after 1 bar.
//   * Every order carries max_slippage_bps 100 (1%); fills cost ~26 bps a
//     round trip (4 bps fee + 2 bps slippage + ~7 bps impact per side).
//   * Deterministic: decisions are pure functions of the bars seen so far.
//     No clock, no randomness, no network, no files outside the repo.
//
// Dev-window result (local backtest replicating the kit fill model):
//   net PnL +$5.28, 295 trades, max drawdown 2.19%,
//   at least 30 trades in every 4-hour block of the 24 h window.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Donchian lookback (bars) and trailing stop (bps).
const N = 20;
const TRAIL_BPS = 50;
// Chunk size: $100 in micro-USDC; at most 10 chunks = full $1000 position.
const CHUNK = 100_000_000n;
const MAX_CHUNKS = 10;
const MIN_NOTIONAL = 100_000_000n;
// Ladder steps (bps from the last trade price).
const RISE_BPS = 15n;
const FALL_BPS = 10n;
// Momentum scalp: 1-bar close jump (bps) that buys one chunk, sold after 1 bar.
const SCALP_THR_BPS = 15n;
const SCALP_HOLD_BARS = 1;
// Max slippage vs the latest close, in bps.
const MAX_SLIP_BPS = 100;

const BPS = 10_000n;

type Mode = 'flat' | 'trend' | 'scalp';

interface BotState {
  closes: bigint[];
  highs: bigint[];
  peak: bigint;
  entering: number;
  exiting: boolean;
  mode: Mode;
  modeBar: number;
  last: bigint;
}

function freshState(): BotState {
  return {
    closes: [],
    highs: [],
    peak: 0n,
    entering: 0,
    exiting: false,
    mode: 'flat',
    modeBar: -1,
    last: 0n,
  };
}

/** Smallest qty whose value at `price` is at least `target` micro-USDC. */
function qtyForValue(target: bigint, price: bigint): bigint {
  // value(qty, price) = qty * price / 10^7, so qty = ceil(target * 10^7 / price).
  return (target * 10_000_000n + price - 1n) / price;
}

function decide(state: BarsState, bot: BotState): OrderInput[] {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  const high = BigInt(bar.h);
  bot.closes.push(close);
  bot.highs.push(high);
  const i = bot.closes.length - 1;

  // Warm-up batches build history but never trade; scored bars start after.
  if (state.warmingUp) return [];
  if (i < Math.max(N, 2)) return [];

  const pos = state.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : pos.qty;
  const cash = state.cash;
  const equity = state.equity;
  const prevClose = bot.closes[i - 1]!;
  const highOf = (n: number): bigint => {
    let m = 0n;
    for (let k = i - n; k < i; k++) if (bot.highs[k]! > m) m = bot.highs[k]!;
    return m;
  };

  if (qty > 0n) {
    if (bot.mode === 'scalp') {
      if (i - bot.modeBar >= SCALP_HOLD_BARS) {
        bot.mode = 'flat';
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      return [];
    }
    if (close > bot.peak) bot.peak = close;
    if (bot.peak > 0n && (bot.peak - close) * BPS >= bot.peak * BigInt(TRAIL_BPS)) {
      bot.exiting = true;
      bot.entering = 0;
    }
    if (bot.exiting) {
      let q = qtyForValue(CHUNK, close);
      if (q > qty) q = qty;
      if (q === qty || state.value(SYMBOL, qty - q, close) < MIN_NOTIONAL) {
        q = qty;
        bot.exiting = false;
        bot.peak = 0n;
        bot.last = 0n;
        bot.mode = 'flat';
      }
      return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP_BPS }];
    }
    if (bot.entering > 0) {
      const room = equity - state.value(SYMBOL, qty, close);
      if (room >= MIN_NOTIONAL && cash >= MIN_NOTIONAL) {
        let amt = CHUNK;
        if (amt > room) amt = room;
        if (amt > cash) amt = cash;
        bot.entering -= 1;
        bot.last = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }];
      }
      bot.entering = 0;
      return [];
    }
    // Fully built: trim into strength, re-buy on pullbacks, top up on breakouts.
    if (bot.last > 0n && (close - bot.last) * BPS >= bot.last * RISE_BPS) {
      let q = qtyForValue(CHUNK, close);
      if (q > qty) q = qty;
      if (q === qty || state.value(SYMBOL, qty - q, close) < MIN_NOTIONAL) {
        q = qty;
        bot.peak = 0n;
        bot.last = 0n;
        bot.mode = 'flat';
      } else {
        bot.last = close;
      }
      return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP_BPS }];
    }
    if (bot.last > 0n && (bot.last - close) * BPS >= bot.last * FALL_BPS) {
      const room = equity - state.value(SYMBOL, qty, close);
      if (room >= MIN_NOTIONAL && cash >= MIN_NOTIONAL) {
        let amt = CHUNK;
        if (amt > room) amt = room;
        if (amt > cash) amt = cash;
        bot.last = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }];
      }
      return [];
    }
    if (state.value(SYMBOL, qty, close) < equity - MIN_NOTIONAL && close > highOf(N)) {
      const room = equity - state.value(SYMBOL, qty, close);
      let amt = CHUNK;
      if (amt > room) amt = room;
      if (amt > cash) amt = cash;
      if (amt >= MIN_NOTIONAL) {
        bot.last = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }];
      }
    }
    return [];
  }

  // Flat: finish an exit, then look for a breakout or a momentum scalp.
  if (bot.exiting) bot.exiting = false;
  if (close > highOf(N)) {
    const amt = cash < CHUNK ? cash : CHUNK;
    if (amt < MIN_NOTIONAL) return [];
    bot.mode = 'trend';
    bot.entering = MAX_CHUNKS;
    bot.peak = close;
    bot.last = close;
    bot.entering -= 1;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }];
  }
  if ((close - prevClose) * BPS >= prevClose * SCALP_THR_BPS) {
    if (cash >= MIN_NOTIONAL) {
      const amt = cash < CHUNK ? cash : CHUNK;
      bot.mode = 'scalp';
      bot.modeBar = i;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }];
    }
  }
  return [];
}

const bot = freshState();

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    return decide(state, bot);
  },
});
