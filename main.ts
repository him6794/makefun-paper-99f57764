// Lane-6 strategy for u-luna-dev-hourly-sol-usdc-paper-99f57764.
//
// Long-only EMA(9)/EMA(30) crossover for the hourly bars replay. Buy when
// the fast EMA crosses above the slow one on a symbol we do not hold; exit
// the whole position when the slow EMA crosses above the fast one, or the
// mark is >= +40% over cost, or <= -18% under cost. Sizing is equity split
// across at most min(universe, max_open_positions) slots, capped by
// max_weight_bps of equity and by the cash left in this reply. Orders cap
// slippage at 100 bps past the deciding close. EMAs run in float64 on
// +-*/ only, so the same bars always give the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 9;
const SLOW_SPAN = 30;
const TP_NUM = 7n; // take profit at 7/5 of cost
const TP_DEN = 5n;
const SL_NUM = 41n; // stop loss at 41/50 of cost
const SL_DEN = 50n;
const SLIP_BPS = 100;

/** Exponential moving average seeded by the mean of its first span of closes. */
class Ema {
  #seed: number[] = [];
  #current: number | null = null;
  #span: number;

  constructor(span: number) {
    this.#span = span;
  }

  push(close: number): void {
    if (this.#current !== null) {
      this.#current += (2 / (this.#span + 1)) * (close - this.#current);
      return;
    }
    this.#seed.push(close);
    if (this.#seed.length === this.#span) {
      this.#current = this.#seed.reduce((sum, x) => sum + x, 0) / this.#span;
    }
  }

  get value(): number | null {
    return this.#current;
  }
}

/** Per-symbol indicator state: both EMAs plus the sign history for crosses. */
class SymbolWatch {
  readonly fast = new Ema(FAST_SPAN);
  readonly slow = new Ema(SLOW_SPAN);
  /** fast - slow on the previous bar, once both EMAs exist. */
  prevGap: number | null = null;
  /** fast - slow on the current bar, once both EMAs exist. */
  gap: number | null = null;
  /** Down-cross signal, held while the slow EMA stays above the fast one. */
  exitSignal = false;

  onClose(close: number): void {
    this.fast.push(close);
    this.slow.push(close);
    this.prevGap = this.gap;
    this.gap = this.fast.value !== null && this.slow.value !== null ? this.fast.value - this.slow.value : null;
    if (this.gap === null || this.gap >= 0) this.exitSignal = false;
  }
}

const watchers = new Map<string, SymbolWatch>();

function watcherFor(symbol: string): SymbolWatch {
  let w = watchers.get(symbol);
  if (w === undefined) {
    w = new SymbolWatch();
    watchers.set(symbol, w);
  }
  return w;
}

function shouldExit(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, signal: boolean): boolean {
  if (signal) return true;
  const mark = state.value(symbol, held.qty);
  return mark * TP_DEN >= held.cost * TP_NUM || mark * SL_DEN <= held.cost * SL_NUM;
}

await runBars({
  onBatch(state, batch) {
    const freshSymbols = new Set<string>();
    const crossedUp = new Set<string>();
    for (const bar of batch.bars as Bar[]) {
      const w = watcherFor(bar.symbol);
      w.onClose(Number(bar.c));
      freshSymbols.add(bar.symbol);
      if (w.prevGap === null || w.gap === null || bar.v === '0') continue;
      if (w.gap > 0 && w.prevGap <= 0) crossedUp.add(bar.symbol);
      if (w.gap < 0 && w.prevGap >= 0) w.exitSignal = true;
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sellOrders: SellInput[] = [];
    const buyCandidates: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!freshSymbols.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (shouldExit(state, symbol, held, watchers.get(symbol)!.exitSignal)) {
          sellOrders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS });
        }
      } else if (crossedUp.has(symbol)) {
        buyCandidates.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sellOrders.slice(0, caps.max_orders_per_bar);
    const maxSlots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const perSlot = state.equity / BigInt(maxSlots);
    const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let freeSlots = maxSlots - state.positions.size;
    let remainingCash = state.cash;
    for (const symbol of buyCandidates) {
      if (freeSlots <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let stake = perSlot < weightCap ? perSlot : weightCap;
      if (remainingCash < stake) stake = remainingCash;
      if (stake === 0n || stake < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: SLIP_BPS });
      remainingCash -= stake;
      freeSlots--;
    }
    return orders;
  },
});
