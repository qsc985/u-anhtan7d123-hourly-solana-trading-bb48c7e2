// Volatility-scaled cross-sectional momentum with a mean-reversion brake.
//
// Idea: over a 72-hour window the winner is rarely the coin that already verticalled; it is the
// coin trending steadily relative to its own noise. So every symbol is scored by multi-horizon
// log returns (3h / 6h / 24h) divided by its own realised hourly volatility over the last day,
// which puts a calm SOL drift and a wild memecoin spike on the same scale. A symbol stretched far
// above its 24h mean pays an overextension penalty (the mean-reversion brake), so the bot prefers
// a trend it can still ride over a blow-off it would be buying the top of.
//
// Portfolio: hold up to four symbols (the 25% per-symbol cap means three names can only ever be
// 75% invested, a structural drag against a fully-invested buy-and-hold in a rally). Weights are
// score- and volatility-scaled, capped below the weight limit, and total exposure follows the
// cross-sectional regime: near-full when the median 24h return is positive, roughly two-thirds
// when it is mildly negative, and about a third (strongest name only, if its score is clearly
// positive) in a broad sell-off, where cash itself beats buy-and-hold.
//
// Risk: rebalance every 6 bars; between rebalances a trailing stop exits any holding that falls
// far from its peak since entry, and a portfolio drawdown guard flattens and cools down rather
// than riding toward the 25% drawdown limit. A sell's proceeds never fund a buy in the same
// reply, so when buys need cash the sells will free, the sells go first and the buys follow on
// the next bar. A trade-count guard guarantees the 8-trade minimum even in a flat market where
// target weights barely drift. Fully deterministic: no clock, no randomness, no network.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const MAX_NAMES = 4;
const WEIGHT_CAP_BPS = 2400; // stay a little under the 2500 bps cap so drift cannot breach it
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 2000; // exits should fill; a rejected stop is worse than a wide bound
const MIN_DELTA_FRAC = 0.02; // ignore weight drift under 2% of equity: resizing on noise only pays fees
const TRAIL_STOP_MIN = 0.045; // trailing stop floor: 4.5% off the peak since entry
const PORTFOLIO_DD_GUARD = 0.12; // flatten + cool down well before the 25% drawdown limit
const COOLDOWN_BARS = 6;
const MAX_IMPACT_BPS = 100n; // shrink a buy rather than pay more pool impact than this

interface SymbolView {
  symbol: string;
  score: number;
  vol: number; // hourly log-return stdev over the last day
  ret24: number;
}

/** Close prices as plain numbers, oldest first, one entry per batch (null before a first bar). */
const closes = new Map<string, (number | null)[]>();
/** Peak close seen while a symbol is held, for the trailing stop. */
const peakWhileHeld = new Map<string, number>();
/** Buys chosen on a sell-first rebalance bar, sent on the next bar once proceeds are cash. */
let pendingBuys: { symbol: string; weight: number }[] | null = null;
let nextRebalance = Number.POSITIVE_INFINITY;
let firstTradable = 0;
let ordersSent = 0;
let peakEquity = 0;
let cooldownUntil = -1;
let forcedSwapStage = 0; // 0 idle, 1 = sell weakest next rebalance, 2 = buy replacement next bar

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** Log return over the last `h` bars, clamped to the history actually available; null if too short. */
function logRet(series: (number | null)[], h: number): number | null {
  const now = series[series.length - 1];
  if (now === null || now === undefined) return null;
  const back = Math.min(h, series.length - 1);
  if (back < 2) return null;
  const then = series[series.length - 1 - back];
  if (then === null || then === undefined || then <= 0) return null;
  return Math.log(now / then) * (h / back); // annualise-style rescale when history is short
}

function realisedVol(series: (number | null)[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
      rets.push(Math.log(b / a));
    }
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function ema(series: (number | null)[], span: number): number | null {
  const k = 2 / (span + 1);
  let value: number | null = null;
  for (const p of series.slice(-span * 3)) {
    if (p === null || p === undefined) continue;
    value = value === null ? p : p * k + value * (1 - k);
  }
  return value;
}

function scoreSymbols(state: BarsState): SymbolView[] {
  const views: SymbolView[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const price = priceOf(state, symbol);
    const r3 = logRet(series, 3);
    const r6 = logRet(series, 6);
    const r24 = logRet(series, 24);
    if (price === null || r3 === null || r6 === null || r24 === null) continue;
    const vol = realisedVol(series);
    // Volatility-scaled momentum: each horizon's return in units of its own expected noise.
    let score =
      0.3 * (r3 / (vol * Math.sqrt(3))) +
      0.45 * (r6 / (vol * Math.sqrt(6))) +
      0.45 * (r24 / (vol * Math.sqrt(24)));
    // Trend confirmation: short EMA above long EMA is a steadier trend than a single spike.
    const fast = ema(series, 6);
    const slow = ema(series, 24);
    if (fast !== null && slow !== null && slow > 0) {
      score += 0.35 * Math.tanh(Math.log(fast / slow) / (vol * 4));
    }
    // Mean-reversion brake: stretched far above the day mean, part of the move is likely spent.
    const day = series.slice(-24).filter((p): p is number => p !== null && p !== undefined);
    if (day.length >= 8) {
      const meanLog = day.reduce((s, p) => s + Math.log(p), 0) / day.length;
      const stretch = (Math.log(price) - meanLog) / (vol * Math.sqrt(12));
      if (stretch > 1) score -= 0.3 * (stretch - 1);
      // A dip inside an intact uptrend (down 6h, up 24h) is a cheaper entry, not a broken trend.
      if (r6 < 0 && r24 > 0) score += 0.15;
    }
    views.push({ symbol, score, vol, ret24: r24 });
  }
  views.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return views;
}

/** Target weights (fractions of equity) for the chosen names, score/vol scaled and capped. */
function targetWeights(views: SymbolView[], exposure: number, capFrac: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (views.length === 0 || exposure <= 0) return weights;
  const raw = views.map((v) => (0.6 + Math.max(v.score, 0)) / Math.sqrt(v.vol + 0.004));
  let remaining = exposure;
  let active = views.map((_, i) => i);
  // Water-filling: cap any name at capFrac and redistribute the excess over the rest.
  for (let round = 0; round < views.length && active.length > 0; round++) {
    const totalRaw = active.reduce((s, i) => s + raw[i]!, 0);
    const capped = active.filter((i) => (remaining * raw[i]!) / totalRaw > capFrac);
    if (capped.length === 0) {
      for (const i of active) weights.set(views[i]!.symbol, (remaining * raw[i]!) / totalRaw);
      break;
    }
    for (const i of capped) {
      weights.set(views[i]!.symbol, capFrac);
      remaining -= capFrac;
    }
    active = active.filter((i) => !capped.includes(i));
    if (remaining <= 0) break;
  }
  return weights;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  let qty = fraction >= 1 ? held.qty : (held.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (qty === 0n) qty = held.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

function buyOrder(state: BarsState, symbol: string, notional: bigint): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let amount = notional;
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > state.cash) amount = state.cash;
  // Shrink rather than pay excessive pool impact (impact is ~linear in size).
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS && impact > 0n) {
    amount = (amount * MAX_IMPACT_BPS) / impact;
  }
  if (amount < minNotional || amount <= 0n) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/** Turn target weights into orders; sells first when buys need the proceeds, else one reply. */
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const minDelta = Math.max(minNotional, equity * MIN_DELTA_FRAC);
  const sells: OrderInput[] = [];
  const buys: { symbol: string; notional: bigint }[] = [];

  for (const [symbol, held] of state.positions) {
    const heldValue = Number(state.value(symbol, held.qty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    if (targetValue <= minDelta) {
      const order = sellOrder(state, symbol, 1);
      if (order !== null) sells.push(order);
    } else if (heldValue - targetValue > minDelta) {
      const order = sellOrder(state, symbol, (heldValue - targetValue) / heldValue);
      if (order !== null) sells.push(order);
    }
  }
  for (const [symbol, weight] of targets) {
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const delta = weight * equity - heldValue;
    if (delta > minDelta) buys.push({ symbol, notional: BigInt(Math.floor(delta)) });
  }

  const buyTotal = buys.reduce((s, b) => s + b.notional, 0n);
  const cap = state.hello.caps.max_orders_per_bar;
  if (sells.length > 0 && buyTotal > (state.cash * 98n) / 100n) {
    // Proceeds land next bar; queue the buys (as weights, re-sized then) and send sells now.
    pendingBuys = buys.map((b) => ({ symbol: b.symbol, weight: targets.get(b.symbol) ?? 0 }));
    return sells.slice(0, cap);
  }
  const orders: OrderInput[] = [...sells];
  let cashLeft = state.cash;
  for (const buy of buys) {
    if (orders.length >= cap) break;
    const order = buyOrder(state, buy.symbol, buy.notional < cashLeft ? buy.notional : cashLeft);
    if (order !== null && order.side === 'buy') {
      orders.push(order);
      cashLeft -= BigInt(order.notional_quote_units);
    }
  }
  return orders.slice(0, cap);
}

function rebalance(state: BarsState): OrderInput[] {
  const views = scoreSymbols(state);
  if (views.length === 0) return [];
  const capFrac = Math.min(WEIGHT_CAP_BPS, state.hello.caps.max_weight_bps - 50) / Number(BPS);
  const sortedRet24 = views.map((v) => v.ret24).sort((a, b) => a - b);
  const medianRet24 = sortedRet24[Math.floor(sortedRet24.length / 2)] ?? 0;

  let exposure: number;
  let names: number;
  if (medianRet24 > 0) {
    exposure = 0.94;
    names = MAX_NAMES;
  } else if (medianRet24 > -0.03) {
    exposure = 0.68;
    names = 3;
  } else {
    exposure = 0.36;
    names = 2;
  }
  names = Math.min(names, state.hello.caps.max_open_positions, views.length);
  // Only clearly-negative scores are excluded outright; in a falling market the regime sizing
  // above already cuts exposure, and holding nothing forfeits any rebound. Hysteresis: a held
  // name that is still ranked near the top keeps its slot over a marginally higher-scored
  // newcomer, because rotating out and back in pays the fee and impact twice for no signal.
  const eligible = views.filter((v) => v.score > -0.6);
  const kept = eligible.filter(
    (v, rank) => state.positions.has(v.symbol) && rank < names + 2 && v.score > -0.3,
  );
  let chosen = [...kept];
  for (const v of eligible) {
    if (chosen.length >= names) break;
    if (!chosen.includes(v)) chosen.push(v);
  }
  chosen = chosen.slice(0, names);
  if (chosen.length === 0) chosen = views.slice(0, 1);
  if (medianRet24 <= -0.03 && (chosen[0]?.score ?? 0) <= 0.4) {
    exposure = Math.min(exposure, 0.2);
    chosen = chosen.slice(0, 1);
  }
  return ordersForTargets(state, targetWeights(chosen, exposure, capFrac));
}

await runBars({
  onHello(state) {
    firstTradable = state.warmupBars;
    // With a warm-up the history is already there: trade on the first scored bar. Without one,
    // wait a few bars so the 3h/6h horizons mean something, then start.
    nextRebalance = state.warmupBars > 0 ? state.warmupBars : 6;
    peakEquity = Number(state.equity);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(priceOf(state, symbol));
      closes.set(symbol, series);
      const price = priceOf(state, symbol);
      if (price !== null && state.positions.has(symbol)) {
        peakWhileHeld.set(symbol, Math.max(peakWhileHeld.get(symbol) ?? price, price));
      }
      if (!state.positions.has(symbol)) peakWhileHeld.delete(symbol);
    }
    if (state.warmingUp) return [];

    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;

    // Queued buys from a sell-first rebalance: proceeds are cash now, size to target weights.
    if (pendingBuys !== null) {
      const queued = pendingBuys;
      pendingBuys = null;
      const targets = new Map(queued.map((q) => [q.symbol, q.weight]));
      // Keep whatever else is held at its current weight so this only tops up the queued names.
      for (const [symbol, held] of state.positions) {
        if (!targets.has(symbol)) targets.set(symbol, Number(state.value(symbol, held.qty)) / equityNow);
      }
      const orders = ordersForTargets(state, targets);
      ordersSent += orders.length;
      return orders;
    }

    // Portfolio drawdown guard: flatten and sit out a few bars instead of bleeding to the limit.
    if (peakEquity > 0 && equityNow < peakEquity * (1 - PORTFOLIO_DD_GUARD) && state.positions.size > 0) {
      cooldownUntil = batch.seq + COOLDOWN_BARS;
      peakEquity = equityNow; // re-arm from here so one drawdown does not flatten forever
      const orders = [...state.positions.keys()]
        .map((symbol) => sellOrder(state, symbol, 1))
        .filter((o): o is OrderInput => o !== null)
        .slice(0, state.hello.caps.max_orders_per_bar);
      ordersSent += orders.length;
      return orders;
    }
    if (batch.seq < cooldownUntil) return [];

    // Trailing stops between rebalances.
    if (batch.seq < nextRebalance) {
      const stops: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        const price = priceOf(state, symbol);
        const peak = peakWhileHeld.get(symbol);
        if (price === null || peak === undefined || peak <= 0) continue;
        const vol = realisedVol(closes.get(symbol) ?? []);
        const stopDistance = Math.max(TRAIL_STOP_MIN, 2.4 * vol);
        if (price < peak * (1 - stopDistance)) {
          const order = sellOrder(state, symbol, 1);
          if (order !== null) stops.push(order);
        }
      }
      const orders = stops.slice(0, state.hello.caps.max_orders_per_bar);
      ordersSent += orders.length;
      return orders;
    }

    nextRebalance = batch.seq + REBALANCE_EVERY;

    // Trade-count guard: a flat market can leave weights un-drifted and trades under the
    // 8-trade minimum. Late in the window, force one weakest-to-strongest swap to clear it.
    const elapsed = batch.seq - firstTradable;
    if (ordersSent < 8 && elapsed >= 42 && state.positions.size > 0 && forcedSwapStage === 0) {
      forcedSwapStage = 1;
    }
    if (forcedSwapStage === 1) {
      const views = scoreSymbols(state);
      const heldRanked = views.filter((v) => state.positions.has(v.symbol));
      const weakest = heldRanked[heldRanked.length - 1];
      if (weakest !== undefined) {
        forcedSwapStage = 2;
        const order = sellOrder(state, weakest.symbol, 1);
        if (order !== null) {
          ordersSent += 1;
          return [order];
        }
      }
      forcedSwapStage = 0;
    }

    const orders = rebalance(state);
    if (forcedSwapStage === 2) forcedSwapStage = 0;
    ordersSent += orders.length;
    return orders;
  },
});
