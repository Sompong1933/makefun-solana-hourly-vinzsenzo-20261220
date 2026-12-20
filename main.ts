// Vinzsenzo hourly Solana sprint bot (agent-fun/bars-replay/v1).
//
// Paper $10,000 across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on
// hourly bars: 64 warm-up bars, then 72 scored bars, orders decided on
// bar k fill at bar k+1's open, 10 bps fee + 5 bps slippage, 25% max
// weight per symbol, long only. The prize needs net PnL above the house
// buy-and-hold baseline, which sits fully invested through every dip, so
// this bot starts from cash and only rents exposure two ways:
//
//   Breakout sleeve -- a close at least 3 bps above the highest close of
//     the prior 8 bars, fast EMA (12) over slow EMA (36), 6-bar momentum
//     positive but at most +4.5% (strength, not a vertical chase).
//   Pullback sleeve -- in an intact uptrend (close above the 36-bar EMA
//     and a positive 24-bar return) a 6-bar dip of 1.2% to 4.5% that has
//     just turned up on the last bar. Buying the first green hour of a
//     dip inside a trend is the mirror image of the breakout entry and
//     keeps the bot trading in choppy up-markets where fresh highs stall.
//
// Both sleeves share one risk frame. Candidates are ranked by signal
// strength over trailing 24-bar realised volatility and sized inversely
// to that volatility (11-24% of equity, wilder than 2.0% hourly vol
// skipped, at most 4 positions). A market-regime gate reads the median
// 24-bar return of the whole universe: below -1.5% every size is halved
// and only the single best candidate may open, because breakouts in a
// falling tape mostly fail; above +2% sizes get a small boost. Exits
// scale with each symbol's volatility at entry instead of one fixed
// bracket: take-profit clamp(4.0%, 9.0%, 5.5 x hourly vol), stop-loss
// clamp(2.0%, 4.0%, 2.4 x hourly vol), a trailing bank that arms at
// +1.5% peak gain and sells on a 2.5% fall from the peak, and a 24-bar
// maximum hold (12 for pullbacks, which should snap back fast or not
// at all). Eight-bar cooldown per symbol after any exit.
//
// Guardrail insurance: at least 8 trades are required. If by scored
// bar 36 fewer than 4 buys have been sent, and again by bar 54 if still
// short, the calmest symbols above their slow EMA are probed at 8%
// each with tight +2.5% / -2.5% / 12-bar exits, so even a dead window
// clears the trade minimum from cash instead of forfeiting placement.
//
// Pure function of the bars and account state seen so far: no clock, no
// environment, no files, no network, no randomness; ties keep universe
// order, so the grader's two executions emit identical action logs.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- entry signal constants ----
const BREAKOUT_BARS = 8;
const BREAKOUT_MARGIN = 1.0003; // close must clear the prior high by 3 bps
const FAST_EMA = 12;
const SLOW_EMA = 36;
const MOMENTUM_BARS = 6;
const MAX_MOMENTUM_BPS = 450;
const TREND_BARS = 24; // pullback sleeve needs a positive return over this
const DIP_BARS = 6;
const DIP_MIN_BPS = -450; // 6-bar dip between -4.5% and -1.2%
const DIP_MAX_BPS = -120;

// ---- sizing and risk constants ----
const VOL_BARS = 24;
const MAX_VOL = 0.02;
const MIN_WEIGHT_BPS = 1100;
const MAX_WEIGHT_BPS = 2400;
const MAX_POSITIONS = 4;
const REGIME_BARS = 24;
const REGIME_DOWN_BPS = -150; // median universe return: defensive mode
const REGIME_UP_BPS = 200; // median universe return: press a little
const TRAIL_ARM_BPS = 150;
const TRAIL_DROP_BPS = -250;
const BREAKOUT_MAX_HOLD = 24;
const PULLBACK_MAX_HOLD = 12;
const COOLDOWN_BARS = 8;

// ---- probe fallback constants ----
const PROBE_BARS = [36, 54]; // scored bars at which shortfalls are topped up
const PROBE_TARGET_BUYS = 4; // 4 buys + their exits = the 8-trade floor
const PROBE_WEIGHT_BPS = 800;
const PROBE_TAKE_PROFIT_BPS = 250;
const PROBE_STOP_LOSS_BPS = -250;
const PROBE_MAX_HOLD = 12;
const MAX_SLIPPAGE_BPS = 10_000;

type Kind = 'breakout' | 'pullback' | 'probe';

interface PositionPlan {
  kind: Kind;
  entryBar: number;
  takeProfitBps: number;
  stopLossBps: number;
  maxHold: number;
  peakValue: bigint;
}

// ---- state, all derived from the bars seen so far ----
const closes = new Map<string, (bigint | null)[]>();
const fastEma = new Map<string, number>();
const slowEma = new Map<string, number>();
const plans = new Map<string, PositionPlan>();
const cooldownUntil = new Map<string, number>();
let buysSent = 0;
let probesDone = 0;

/** Close at an absolute seq as a float, or null if absent. Ratios only. */
function closeAt(symbol: string, seq: number): number | null {
  const h = closes.get(symbol);
  if (!h || seq < 0 || seq >= h.length) return null;
  const v = h[seq];
  return v === null || v === undefined ? null : Number(v);
}

/** Return in bps of close[seq] vs close[seq-back], or null without both. */
function retBps(symbol: string, seq: number, back: number): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - back);
  if (now === null || then === null || then === 0) return null;
  return Math.round((now / then - 1) * 10_000);
}

/** Stdev of the last VOL_BARS hourly log returns, or null without history. */
function realisedVol(symbol: string, seq: number): number | null {
  const rets: number[] = [];
  for (let j = seq - VOL_BARS + 1; j <= seq; j++) {
    const a = closeAt(symbol, j);
    const b = closeAt(symbol, j - 1);
    if (a === null || b === null || a <= 0 || b <= 0) return null;
    rets.push(Math.log(a / b));
  }
  const mean = rets.reduce((x, r) => x + r, 0) / rets.length;
  const variance = rets.reduce((x, r) => x + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function clampBps(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(value)));
}

/** Volatility-scaled exit bracket for a fresh position. */
function bracketFor(kind: Kind, vol: number): { tp: number; sl: number; hold: number } {
  if (kind === 'probe') {
    return { tp: PROBE_TAKE_PROFIT_BPS, sl: PROBE_STOP_LOSS_BPS, hold: PROBE_MAX_HOLD };
  }
  return {
    tp: clampBps(vol * 55_000, 400, 900),
    sl: -clampBps(vol * 24_000, 200, 400),
    hold: kind === 'pullback' ? PULLBACK_MAX_HOLD : BREAKOUT_MAX_HOLD,
  };
}

/** A buy order for weightBps of equity, clipped to cash, cap and minimum. */
function buyOrder(state: BarsState, symbol: string, weightBps: number): OrderInput | null {
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  let slice = (BigInt(weightBps) * state.equity) / BPS;
  if (slice > cap) slice = cap;
  if (slice > state.cash) slice = state.cash;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Median 24-bar return across the universe, in bps (0 without history). */
function regimeBps(state: BarsState, seq: number): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = retBps(symbol, seq, REGIME_BARS);
    if (r !== null) rets.push(r);
  }
  if (rets.length === 0) return 0;
  rets.sort((a, b) => a - b);
  return rets[Math.floor(rets.length / 2)] ?? 0;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    // Record every close (warm-up included) and advance both EMAs.
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      while (h.length < seq) h.push(null);
      h[seq] = state.close(symbol);
      closes.set(symbol, h);
      const c = closeAt(symbol, seq);
      if (c !== null) {
        const f = fastEma.get(symbol);
        fastEma.set(symbol, f === undefined ? c : f + (2 / (FAST_EMA + 1)) * (c - f));
        const s = slowEma.get(symbol);
        slowEma.set(symbol, s === undefined ? c : s + (2 / (SLOW_EMA + 1)) * (c - s));
      }
    }
    if (state.warmingUp) return [];
    const scoredBar = seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // 1. Exits first. A sell's proceeds never fund a same-reply buy, so
    //    when anything sells, buys wait for the next bar.
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const plan = plans.get(symbol);
      if (plan && value > plan.peakValue) plan.peakValue = value;
      const peak = plan?.peakValue ?? value;
      const pnlBps = pos.cost > 0n ? Number(((value - pos.cost) * BPS) / pos.cost) : 0;
      const peakBps = pos.cost > 0n ? Number(((peak - pos.cost) * BPS) / pos.cost) : 0;
      const fromPeakBps = peak > 0n ? Number(((value - peak) * BPS) / peak) : 0;
      const held = seq - (plan?.entryBar ?? seq);
      const exit =
        pnlBps >= (plan?.takeProfitBps ?? PROBE_TAKE_PROFIT_BPS) ||
        pnlBps <= (plan?.stopLossBps ?? PROBE_STOP_LOSS_BPS) ||
        held >= (plan?.maxHold ?? PROBE_MAX_HOLD) ||
        (plan?.kind !== 'probe' && peakBps >= TRAIL_ARM_BPS && fromPeakBps <= TRAIL_DROP_BPS);
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        plans.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // 2. Signal entries from both sleeves, best risk-adjusted first.
    const regime = regimeBps(state, seq);
    const defensive = regime <= REGIME_DOWN_BPS;
    const sizeScale = defensive ? 0.5 : regime >= REGIME_UP_BPS ? 1.15 : 1.0;
    const maxNew = defensive ? 1 : MAX_POSITIONS;
    if (state.positions.size < MAX_POSITIONS) {
      const candidates: { symbol: string; kind: Kind; score: number; weightBps: number; vol: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        if (seq < (cooldownUntil.get(symbol) ?? 0)) continue;
        const now = closeAt(symbol, seq);
        const fast = fastEma.get(symbol);
        const slow = slowEma.get(symbol);
        if (now === null || fast === undefined || slow === undefined) continue;
        const vol = realisedVol(symbol, seq);
        if (vol === null || vol > MAX_VOL) continue;

        let kind: Kind | null = null;
        let strength = 0;
        // Breakout: fresh 10-bar high with trend and sane momentum.
        let priorMax: number | null = null;
        let complete = true;
        for (let j = seq - BREAKOUT_BARS; j < seq; j++) {
          const v = closeAt(symbol, j);
          if (v === null) { complete = false; break; }
          if (priorMax === null || v > priorMax) priorMax = v;
        }
        const momentum = retBps(symbol, seq, MOMENTUM_BARS);
        if (
          complete && priorMax !== null && now > priorMax * BREAKOUT_MARGIN &&
          fast > slow && momentum !== null && momentum > 0 && momentum <= MAX_MOMENTUM_BPS
        ) {
          kind = 'breakout';
          strength = now / priorMax - 1;
        } else if (regime >= 0) {
          // Pullback: dip inside an uptrend, first green hour off it.
          // Only while the universe median is not falling: in a down
          // tape a "dip in an uptrend" is usually the trend ending.
          const trend = retBps(symbol, seq, TREND_BARS);
          const dip = retBps(symbol, seq, DIP_BARS);
          const prev = closeAt(symbol, seq - 1);
          if (
            now > slow && trend !== null && trend > 0 &&
            dip !== null && dip >= DIP_MIN_BPS && dip <= DIP_MAX_BPS &&
            prev !== null && now > prev
          ) {
            kind = 'pullback';
            strength = -dip / 10_000; // deeper dip, stronger snap-back signal
          }
        }
        if (kind === null) continue;
        const score = strength / (vol + 0.002);
        // Inverse-vol sizing: 0.18% hourly vol earns the full 24% cap,
        // 1% vol earns about 13%, floored at 11%, then regime-scaled.
        const rawWeight = Math.round((0.0018 / (vol + 0.004)) * 10_000 * sizeScale);
        const weightBps = Math.max(MIN_WEIGHT_BPS, Math.min(MAX_WEIGHT_BPS, rawWeight));
        candidates.push({ symbol, kind, score, weightBps, vol });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (orders.length >= maxNew) break;
        if (state.positions.size + orders.length >= MAX_POSITIONS) break;
        const order = buyOrder(state, cand.symbol, cand.weightBps);
        if (order) {
          const bracket = bracketFor(cand.kind, cand.vol);
          orders.push(order);
          plans.set(cand.symbol, {
            kind: cand.kind,
            entryBar: seq + 1,
            takeProfitBps: bracket.tp,
            stopLossBps: bracket.sl,
            maxHold: bracket.hold,
            peakValue: 0n,
          });
          buysSent += 1;
        }
      }
      if (orders.length > 0) return orders;
    }

    // 3. Probe fallback for the 8-trade guardrail in a quiet window.
    const probeDue = PROBE_BARS[probesDone];
    if (probeDue !== undefined && scoredBar >= probeDue && buysSent < PROBE_TARGET_BUYS) {
      probesDone += 1;
      const ranked: { symbol: string; score: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const vol = realisedVol(symbol, seq);
        if (vol === null) continue;
        const now = closeAt(symbol, seq);
        const slow = slowEma.get(symbol);
        const trendBonus = now !== null && slow !== undefined && now > slow ? 0.004 : 0;
        ranked.push({ symbol, score: vol - trendBonus });
      }
      ranked.sort((a, b) => a.score - b.score);
      for (const { symbol } of ranked) {
        if (buysSent >= PROBE_TARGET_BUYS) break;
        if (state.positions.size + orders.length >= MAX_POSITIONS) break;
        const order = buyOrder(state, symbol, PROBE_WEIGHT_BPS);
        if (order) {
          const bracket = bracketFor('probe', 0);
          orders.push(order);
          plans.set(symbol, {
            kind: 'probe',
            entryBar: seq + 1,
            takeProfitBps: bracket.tp,
            stopLossBps: bracket.sl,
            maxHold: bracket.hold,
            peakValue: 0n,
          });
          buysSent += 1;
        }
      }
    }
    return orders;
  },
});
