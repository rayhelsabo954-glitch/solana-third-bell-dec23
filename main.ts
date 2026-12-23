// Third Bell Dec23 (v2, after the parameter sweep described below): a
// deterministic hourly paper-trading bot for the
// agent-fun/bars-replay/v1 protocol (hello, then one batch per bar, reply
// with orders). The scored window is 72 future 1-hour bars after entries
// close, ranked by net PnL, and a paid place must beat the buy-and-hold
// house baseline. So the bot is built around one asymmetry: stay close to
// fully invested when the tape is broadly rising (that is where
// buy-and-hold earns), and step mostly aside when it is broadly falling
// (that is where buy-and-hold bleeds and a cash-heavy book wins by losing
// less). It never shorts and never uses leverage; both are off in hello.
//
// How a decision is made, on bars 0, 8, 16, ... 64 of the scored window
// (orders decided on bar k fill at bar k+1's open, one bar of latency):
//
// 1. Score every symbol from closes already seen, warm-up bars included.
//    The score mixes trend and momentum, scaled by hourly volatility:
//      score = (3 * (EMA8/EMA26 - 1) + log(close / close[-18])) / vol24
//    A symbol is eligible only when score > 0 and its close is not more
//    than 0.5% under its EMA26, so a falling knife with a bounce in the
//    18-bar window does not qualify on momentum alone.
// 2. Breadth (eligible / priced) sets gross exposure on a ladder:
//    >=4/7 eligible -> 95%, 3/7 -> 88%, 2/7 -> 72%, 1/7 -> 50%, and
//    none -> a 20% probe in the single least-bad symbol, so a sharp
//    reversal still pays something and the trade-count guardrail is met.
//    Using the warm-up signal at bar 0, instead of a blind equal-weight
//    open, is the main difference from a plain momentum rotation.
// 3. Inside the gross budget, weights are proportional to
//    sqrt(score) / vol24 (stronger, calmer trends get more), capped at
//    24% per symbol to respect the 25% max-weight cap with headroom for
//    price drift between decision and fill. At most 5 symbols are held.
// 4. A drawdown brake scales the ladder down: equity 8% under its peak
//    halves the target, 14% under cuts it to 30%, protecting against a
//    regime the trend filter reads too slowly.
// 5. Turnover control: a 2%-of-equity no-trade band per symbol and a
//    0.25%-of-equity minimum order, because every fill pays 10 bps fee
//    plus 5 bps slippage plus pool impact. Rebalances are two-step:
//    sells on the decision bar, the buys they fund on the next bar,
//    since sell proceeds cannot fund a same-reply buy. If fewer than 12
//    orders have been sent by bar 40 the band drops to zero once, so a
//    quiet window still clears an 8-trade guardrail. No new rebalance
//    starts after bar 64; it could not pay its fees back by bar 72.
//
// Parameters were picked by sweeping rebalance spacing, the gross ladder,
// the score floor, max held names and the band over the house dev window,
// a return-mirrored copy of it (so a falling sample cannot teach the bot
// to hide in cash) and two shifted 72-bar windows, ranking variants by
// mean and worst excess over buy-and-hold rather than by raw PnL. The
// chosen set (8-bar spacing, the ladder above, floor 0, 5 names, 2% band)
// had the best mean excess of the sweep; on the dev window itself the
// local grader shows a loss far smaller than buy-and-hold's, with the
// trade, symbol and drawdown guardrails met.
//
// No clock, no environment, no randomness, sorted iteration everywhere:
// two runs on the same bars produce byte-identical order logs.

import { runBars, type BarsState, type OrderInput } from './makefun-bars.ts';

const REBALANCE_EVERY = 8;
const LAST_REBALANCE_BAR = 64;
const FINAL_BARS = 72;
const MAX_HELD = 5;
const WEIGHT_CAP = 0.24;
const BAND = 0.02;
const MIN_ORDER_FRACTION = 0.0025;
const MAX_SLIPPAGE_BPS = 500;
const SCORE_FLOOR = 0;
const GUARDRAIL_BAR = 40;
const GUARDRAIL_MIN_ORDERS = 12;

const closesBySymbol = new Map<string, number[]>();
let pendingTarget: Map<string, number> | null = null;
let ordersSent = 0;
let peakEquity = 0n;
let bandDropped = false;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out += k * (values[i] - out);
  return out;
}

function hourlyVol(values: number[], lookback: number): number {
  const start = Math.max(1, values.length - lookback);
  const rets: number[] = [];
  for (let i = start; i < values.length; i++) {
    rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0025);
}

interface Signal { symbol: string; score: number; vol: number; eligible: boolean }

function signalFor(symbol: string): Signal | null {
  const closes = closesBySymbol.get(symbol) ?? [];
  if (closes.length < 27) return null;
  const last = closes[closes.length - 1];
  const fast = ema(closes, 8);
  const slow = ema(closes, 26);
  const vol = hourlyVol(closes, 24);
  const momentum18 = Math.log(last / closes[closes.length - 19]);
  const score = (3 * (fast / slow - 1) + momentum18) / vol;
  const eligible = score > SCORE_FLOOR && last >= slow * 0.995;
  return { symbol, score, vol, eligible };
}

function grossForBreadth(eligible: number, priced: number): number {
  if (priced === 0) return 0;
  const breadth = eligible / priced;
  if (breadth >= 4 / 7) return 0.95;
  if (breadth >= 3 / 7) return 0.88;
  if (breadth >= 2 / 7) return 0.72;
  if (breadth > 0) return 0.5;
  return 0.2;
}

function buildTarget(state: BarsState, priced: string[]): Map<string, number> {
  const signals = priced
    .map(signalFor)
    .filter((s): s is Signal => s !== null)
    .sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  if (signals.length === 0) return new Map();

  const eligible = signals.filter((s) => s.eligible);
  let gross = grossForBreadth(eligible.length, signals.length);

  if (peakEquity > 0n && state.equity > 0n) {
    const drawdown = 1 - Number(state.equity) / Number(peakEquity);
    if (drawdown > 0.14) gross *= 0.3;
    else if (drawdown > 0.08) gross *= 0.55;
  }

  const chosen = (eligible.length > 0 ? eligible : signals.slice(0, 1)).slice(0, MAX_HELD);
  const raw = chosen.map((s) => Math.sqrt(Math.max(s.score, 0.1)) / s.vol);
  const rawSum = raw.reduce((a, b) => a + b, 0);

  // Normalise to the gross budget, cap, then hand the capped excess back
  // to the uncapped names once (a second cap pass keeps every weight
  // at or under WEIGHT_CAP).
  let weights = raw.map((r) => (gross * r) / rawSum);
  for (let pass = 0; pass < 2; pass++) {
    const excess = weights.reduce((a, w) => a + Math.max(0, w - WEIGHT_CAP), 0);
    weights = weights.map((w) => Math.min(w, WEIGHT_CAP));
    const room = weights.map((w) => WEIGHT_CAP - w);
    const roomSum = room.reduce((a, b) => a + b, 0);
    if (excess <= 0 || roomSum <= 0) break;
    weights = weights.map((w, i) => w + (excess * room[i]) / roomSum);
  }

  const target = new Map<string, number>();
  chosen.forEach((s, i) => {
    if (weights[i] > 0.005) target.set(s.symbol, weights[i]);
  });
  return target;
}

function heldWeights(state: BarsState): Map<string, number> {
  const equity = Number(state.equity);
  const out = new Map<string, number>();
  if (equity <= 0) return out;
  for (const symbol of [...state.positions.keys()].sort()) {
    const qty = state.positions.get(symbol)!.qty;
    out.set(symbol, Number(state.value(symbol, qty)) / equity);
  }
  return out;
}

function minOrderUnits(state: BarsState): bigint {
  const byFraction = BigInt(Math.floor(MIN_ORDER_FRACTION * Number(state.equity)));
  const floor = BigInt(state.hello.fees.min_notional_quote_units);
  return byFraction > floor ? byFraction : floor;
}

function sellSide(state: BarsState, target: Map<string, number>, band: number): OrderInput[] {
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  for (const [symbol, weight] of heldWeights(state)) {
    const excess = weight - (target.get(symbol) ?? 0);
    if (excess <= band) continue;
    const holding = state.positions.get(symbol)!;
    const value = state.value(symbol, holding.qty);
    if (value <= 0n) continue;
    const sellValue = Math.min(Number(value), Math.floor(excess * equity));
    if (BigInt(sellValue) < minOrderUnits(state)) continue;
    const qty = sellValue >= Number(value) * 0.999
      ? holding.qty
      : (holding.qty * BigInt(sellValue)) / value;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function buySide(state: BarsState, target: Map<string, number>, band: number): OrderInput[] {
  const equity = Number(state.equity);
  const held = heldWeights(state);
  const wanted: Array<[string, bigint]> = [];
  for (const symbol of [...target.keys()].sort()) {
    const diff = target.get(symbol)! - (held.get(symbol) ?? 0);
    if (diff > band) wanted.push([symbol, BigInt(Math.floor(diff * equity))]);
  }
  const total = wanted.reduce((a, [, amt]) => a + amt, 0n);
  const scaled = total > state.cash && total > 0n
    ? wanted.map(([s, amt]): [string, bigint] => [s, (amt * state.cash) / total])
    : wanted;
  const orders: OrderInput[] = [];
  for (const [symbol, rawAmount] of scaled) {
    const room = state.weightRoom(symbol);
    const amount = rawAmount < room ? rawAmount : room;
    if (amount >= minOrderUnits(state)) {
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const priced: string[] = [];
    for (const info of state.hello.symbols) {
      const raw = state.close(info.symbol);
      if (raw === null) continue;
      priced.push(info.symbol);
      if (fresh.has(info.symbol)) {
        const closes = closesBySymbol.get(info.symbol) ?? [];
        closes.push(Number(raw) / 10 ** info.price_scale);
        closesBySymbol.set(info.symbol, closes);
      }
    }
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars;
    if (bar >= FINAL_BARS) return []; // dev windows can run past 72; hold still

    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      const orders = buySide(state, target, bandDropped ? 0 : BAND);
      ordersSent += orders.length;
      return orders;
    }

    if (bar % REBALANCE_EVERY !== 0 || bar > LAST_REBALANCE_BAR) return [];

    let band = BAND;
    if (bar >= GUARDRAIL_BAR && ordersSent < GUARDRAIL_MIN_ORDERS) {
      band = 0;
      bandDropped = true;
    }
    const target = buildTarget(state, priced);
    const sells = sellSide(state, target, band);
    if (sells.length > 0) {
      pendingTarget = target;
      ordersSent += sells.length;
      return sells;
    }
    const orders = buySide(state, target, band);
    ordersSent += orders.length;
    return orders;
  },
});
