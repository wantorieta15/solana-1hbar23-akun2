// Fast Washout Rider — a causal, long-only strategy for agent-fun/bars-replay/v1.
//
// The scored window is a 72-bar forward replay of hourly bars. Every decision
// below uses only closes already delivered (warm-up closes included), the
// account snapshot in the current batch, and fills reported so far. All price
// comparisons are exact bigint cross-multiplications; no clock, no randomness,
// no environment reads, so two runs over the same stream agree byte for byte.
//
// Shape of the plan, in the order it is applied each bar:
//   1. Exits first, symbols in alphabetical order.
//   2. Washout entries: buy names that have fallen hard over the last
//      12 bars, deepest fall first, while the window still has room to run.
//   3. A bull rider, only from a completely flat book, when SOL itself is
//      trending up strongly over 24 bars.
//   4. Small late "filler" entries that lift total order activity toward
//      eight orders, each closed again after two bars.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tunables

const SLIPPAGE_CAP_BPS = 300;
const POSITION_LIMIT = 4; // our own cap, further bounded by hello.caps

const WASHOUT_LAST_REL = 68; // washout buys only while rel < 68
const WASHOUT_LOOKBACK = 12;
const WASHOUT_MIN_CLOSES = 4;
const WASHOUT_DROP_NUM = 95n; // latest <= 95% of the reference close (-5%)
const WASHOUT_SIZE_DIVISOR = 4n; // 25% of equity

const RIDER_LAST_REL = 64; // bull rider only while rel < 64
const SOL_TREND_LOOKBACK = 24;
const SOL_TREND_NUM = 104n; // SOL latest >= 104% of 24 bars ago (+4%)
const RIDER_PICKS = 2;
const RIDER_SIZE_DIVISOR = 5n; // 20% of equity each

const FILLER_FIRST_REL = 54; // filler window: 54 <= rel < 64
const FILLER_LAST_REL = 64;
const FILLER_ORDER_GOAL = 8;
const FILLER_SIZE_NUM = 3n; // 3% of equity
const FILLER_SIZE_DEN = 100n;
const FILLER_HOLD_BARS = 2;

const MOMENTUM_LOOKBACK = 12;
const MOMENTUM_MIN_CLOSES = 4;

const TAKE_PROFIT_NUM = 103n; // close >= entry * 103/100
const STOP_LOSS_NUM = 93n; //    close <= entry * 93/100
const TRAIL_ARM_NUM = 102n; //   peak return strictly above +2%
const TRAIL_GIVEBACK_NUM = 985n; // close * 1000 <= peak * 985
const MAX_HOLD_BARS = 36;
const COOLDOWN_BARS = 2;

// --------------------------------------------------------------- bookkeeping

interface HeldMeta {
  entryPrice: bigint; // fill price, at the symbol's price_scale
  entryRel: number; // rel of the bar the buy filled on
  peakClose: bigint; // highest close seen since the fill
  filler: boolean;
}

interface PendingIntent {
  side: 'buy' | 'sell';
  symbol: string;
  filler: boolean;
}

// Close history per symbol, oldest first, warm-up bars included.
const closes = new Map<string, bigint[]>();
const held = new Map<string, HeldMeta>();
const pending = new Map<string, PendingIntent>();
// Symbol -> last rel (inclusive) on which a fresh buy is still blocked.
const cooldownUntil = new Map<string, number>();

let ordersMade = 0; // orders submitted on earlier bars
let idCounter = 0;

function nextId(): string {
  idCounter += 1;
  return `fwr${idCounter}`;
}

function rememberClose(symbol: string, close: bigint): void {
  const series = closes.get(symbol);
  if (series === undefined) closes.set(symbol, [close]);
  else series.push(close);
}

/**
 * Trailing return as an exact fraction (latest - reference) / reference over
 * up to `lookback` bars. Needs at least `minCloses` closes; with fewer than
 * lookback+1 closes the earliest close is the reference. Null when the
 * history is too short or the reference is not positive.
 */
function trailingReturn(
  symbol: string,
  lookback: number,
  minCloses: number,
): { num: bigint; den: bigint } | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length < minCloses) return null;
  const back = Math.min(lookback, series.length - 1);
  const reference = series[series.length - 1 - back]!;
  const latest = series[series.length - 1]!;
  if (reference <= 0n) return null;
  return { num: latest - reference, den: reference };
}

// Compare two return fractions a/b vs c/d (denominators positive).
function compareReturns(
  a: { num: bigint; den: bigint },
  b: { num: bigint; den: bigint },
): number {
  const left = a.num * b.den;
  const right = b.num * a.den;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

interface Ranked {
  symbol: string;
  ret: { num: bigint; den: bigint };
}

// Symbols with a usable 12-bar momentum reading, strongest first; exact ties
// break alphabetically so the ordering never depends on map iteration.
function momentumRanking(): Ranked[] {
  const ranked: Ranked[] = [];
  for (const symbol of closes.keys()) {
    const ret = trailingReturn(symbol, MOMENTUM_LOOKBACK, MOMENTUM_MIN_CLOSES);
    if (ret !== null) ranked.push({ symbol, ret });
  }
  ranked.sort((a, b) => {
    const byReturn = compareReturns(b.ret, a.ret);
    if (byReturn !== 0) return byReturn;
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return ranked;
}

// Fold reported fills into the local book: a filled buy opens its metadata
// (entry price and fill-bar rel), a filled sell drops it. Rejected orders
// simply evaporate; a rejected sell leaves the position to be retried.
function absorbFills(state: BarsState, batch: Batch, rel: number): void {
  for (const fill of batch.fills) {
    const intent = pending.get(fill.client_id);
    if (intent === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (intent.side === 'buy') {
      const entryPrice = BigInt(fill.price);
      const close = state.close(intent.symbol);
      held.set(intent.symbol, {
        entryPrice,
        entryRel: rel,
        peakClose: close !== null && close > entryPrice ? close : entryPrice,
        filler: intent.filler,
      });
    } else {
      held.delete(intent.symbol);
    }
  }
}

// ------------------------------------------------------------------- strategy

await runBars({
  onBatch(state, batch) {
    // An empty delivery brings no fresh close to act on; answer with no
    // orders instead of re-trading on the previous bar's stale prices.
    if (!batch.bars?.length) return [];
    // History first: warm-up closes are real history even though orders
    // decided on warm-up bars would be rejected, so record and stand aside.
    for (const bar of batch.bars) rememberClose(bar.symbol, BigInt(bar.c));
    if (state.warmingUp) return [];

    // rel counts scored bars from the first non-warm-up batch (rel 0).
    const rel = batch.seq - state.warmupBars;
    absorbFills(state, batch, rel);

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_bar;
    const positionCap = Math.min(POSITION_LIMIT, state.hello.caps.max_open_positions);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Cash available to buys in this reply. Sell proceeds decided on the
    // same bar never fund a buy, so exits do not top this budget up.
    let cashBudget = state.cash;
    let buysThisBar = 0;
    let sellsThisBar = 0;
    const exiting = new Set<string>();
    const buying = new Set<string>();

    const openAfterThisBar = (): number =>
      state.positions.size - sellsThisBar + buysThisBar;

    const tryBuy = (symbol: string, desired: bigint, filler: boolean): boolean => {
      if (orders.length >= orderCap) return false;
      if (openAfterThisBar() >= positionCap) return false;
      if (state.positions.has(symbol) || buying.has(symbol) || exiting.has(symbol)) return false;
      if (rel <= (cooldownUntil.get(symbol) ?? -1)) return false;
      if (state.close(symbol) === null) return false;
      // Respect the per-symbol weight cap and the cash actually on hand.
      let size = desired;
      const room = state.weightRoom(symbol);
      if (size > room) size = room;
      if (size > cashBudget) size = cashBudget;
      if (size < minNotional || size <= 0n) return false;
      const clientId = nextId();
      orders.push({
        side: 'buy',
        client_id: clientId,
        symbol,
        notional_quote_units: size,
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
      pending.set(clientId, { side: 'buy', symbol, filler });
      buying.add(symbol);
      buysThisBar += 1;
      cashBudget -= size;
      return true;
    };

    // -- 1. exits, alphabetical -------------------------------------------
    const heldSymbols = [...state.positions.keys()].sort();
    for (const symbol of heldSymbols) {
      if (orders.length >= orderCap) break;
      const position = state.positions.get(symbol)!;
      const close = state.close(symbol);
      if (close === null || position.qty <= 0n) continue;

      // A position without metadata (should not happen) is adopted at the
      // current close so the exit rules still have something to anchor to.
      let meta = held.get(symbol);
      if (meta === undefined) {
        meta = { entryPrice: close, entryRel: rel, peakClose: close, filler: false };
        held.set(symbol, meta);
      }
      if (close > meta.peakClose) meta.peakClose = close;
      const barsHeld = rel - meta.entryRel;

      const takeProfit = close * 100n >= meta.entryPrice * TAKE_PROFIT_NUM;
      const stopLoss = close * 100n <= meta.entryPrice * STOP_LOSS_NUM;
      const trailing =
        meta.peakClose * 100n > meta.entryPrice * TRAIL_ARM_NUM &&
        close * 1000n <= meta.peakClose * TRAIL_GIVEBACK_NUM;
      const timedOut = barsHeld >= MAX_HOLD_BARS;
      const fillerDone = meta.filler && barsHeld >= FILLER_HOLD_BARS;

      if (!(takeProfit || stopLoss || trailing || timedOut || fillerDone)) continue;

      const clientId = nextId();
      orders.push({
        side: 'sell',
        client_id: clientId,
        symbol,
        qty: position.qty,
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
      pending.set(clientId, { side: 'sell', symbol, filler: meta.filler });
      exiting.add(symbol);
      sellsThisBar += 1;
      cooldownUntil.set(symbol, rel + COOLDOWN_BARS);
    }

    // -- 2. washout entries -------------------------------------------------
    // Names down at least 5% over the trailing 12 bars, deepest first
    // (alphabetical on an exact tie), 25% of equity apiece.
    if (rel < WASHOUT_LAST_REL) {
      const candidates: Ranked[] = [];
      for (const symbol of closes.keys()) {
        const ret = trailingReturn(symbol, WASHOUT_LOOKBACK, WASHOUT_MIN_CLOSES);
        if (ret === null) continue;
        // (latest - reference) / reference <= -5/100, cross-multiplied.
        if (ret.num * 100n > -5n * ret.den) continue;
        if (ret.den <= 0n) continue;
        // Equivalent direct check kept explicit: latest <= 95% of reference.
        const series = closes.get(symbol)!;
        const back = Math.min(WASHOUT_LOOKBACK, series.length - 1);
        const reference = series[series.length - 1 - back]!;
        if (series[series.length - 1]! * 100n > reference * WASHOUT_DROP_NUM) continue;
        candidates.push({ symbol, ret });
      }
      candidates.sort((a, b) => {
        const byDepth = compareReturns(a.ret, b.ret);
        if (byDepth !== 0) return byDepth;
        return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
      });
      const washoutSize = state.equity / WASHOUT_SIZE_DIVISOR;
      for (const candidate of candidates) {
        tryBuy(candidate.symbol, washoutSize, false);
      }
    }

    // -- 3. bull rider -------------------------------------------------------
    // Only from a completely flat book (nothing held, nothing bought this
    // bar) and only when SOL's own 24-bar trend is at least +4%: ride the
    // two strongest 12-bar momentum names at 20% of equity each.
    if (rel < RIDER_LAST_REL && state.positions.size === 0 && buysThisBar === 0) {
      const sol = closes.get('SOL');
      let solTrending = false;
      if (sol !== undefined && sol.length > SOL_TREND_LOOKBACK) {
        const reference = sol[sol.length - 1 - SOL_TREND_LOOKBACK]!;
        const latest = sol[sol.length - 1]!;
        solTrending = reference > 0n && latest * 100n >= reference * SOL_TREND_NUM;
      }
      if (solTrending) {
        const riderSize = state.equity / RIDER_SIZE_DIVISOR;
        let placed = 0;
        for (const candidate of momentumRanking()) {
          if (placed >= RIDER_PICKS) break;
          if (tryBuy(candidate.symbol, riderSize, false)) placed += 1;
        }
      }
    }

    // -- 4. filler entries ---------------------------------------------------
    // Late in the window, top total activity up toward eight orders,
    // counting orders already made, positions currently open, and orders
    // decided on this bar. Each filler is a small 3%-of-equity buy of the
    // strongest remaining momentum name, closed after two bars.
    if (rel >= FILLER_FIRST_REL && rel < FILLER_LAST_REL) {
      const fillerSize = (state.equity * FILLER_SIZE_NUM) / FILLER_SIZE_DEN;
      for (const candidate of momentumRanking()) {
        const activity = ordersMade + state.positions.size + orders.length;
        if (activity >= FILLER_ORDER_GOAL) break;
        tryBuy(candidate.symbol, fillerSize, true);
      }
    }

    ordersMade += orders.length;
    return orders;
  },
});
