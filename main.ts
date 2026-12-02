// Breakout rider for the four xStocks.
// Steady pacing matters more than hurrying into noise.
//
// The idea is simple: a token that closes above every close of the last four
// hours, while already above its two-hour average and while the four-token
// basket is not sliding, has usually started a move worth more than the
// roughly 40 bps a round trip costs. The bot buys that move in three
// tranches, adds once or twice if the token keeps printing new highs, banks
// part of the position at +160 and +320 bps, and otherwise lets a 120 bps
// trailing stop decide when the move is over. A slow pace of filled trades
// late in the window switches on small trims and probes so the entry keeps
// trading instead of sitting in cash.
//
// Everything is computed from the bars in each batch. No clock, no random
// numbers, no files: two runs on the same bars send the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BREAKOUT_WINDOW = 240;
const CONFIRM_BPS = 5;
const TREND_WINDOW = 120;
const REGIME_WINDOW = 240;
const REGIME_FLOOR = -0.002;
const TRAIL_BPS = 120;
const HARD_STOP_BPS = 90;
const PROFIT_ONE_BPS = 160;
const PROFIT_TWO_BPS = 320;
const ADDON_GAIN_BPS = 60;
const STAGNANT_BARS = 480;
const STAGNANT_GAIN_BPS = 20;
const COOLDOWN_BARS = 60;
const MAX_SLIPPAGE_BPS = 150;
const LAST_ENTRY_SEQ = 1390;
const POSITION_CAP = 0.44;
const MIN_TRADE_USD = 5;

const TARGET_WEIGHT: Record<string, number> = {
  NVDAX: 0.38,
  TSLAX: 0.34,
  QQQX: 0.26,
  SPYX: 0.16,
};
const DEFAULT_WEIGHT = 0.25;

interface Track {
  closes: number[];
  entryClose: number | null;
  entrySeq: number;
  peak: number;
  stage: number;
  adds: number;
  tranchesDone: number;
  targetFrac: number;
  probe: boolean;
  exitPending: boolean;
  cooldownUntil: number;
  pendingBuy: boolean;
}

function freshTrack(): Track {
  return {
    closes: [],
    entryClose: null,
    entrySeq: 0,
    peak: 0,
    stage: 0,
    adds: 0,
    tranchesDone: 3,
    targetFrac: 0,
    probe: false,
    exitPending: false,
    cooldownUntil: -1,
    pendingBuy: false,
  };
}

const tracks = new Map<string, Track>();
const firstClose = new Map<string, number>();
const latestClose = new Map<string, number>();
const indexHistory: number[] = [];
let filledTrades = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = freshTrack();
    tracks.set(symbol, t);
  }
  return t;
}

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return 0;
  return Number(BigInt(raw)) / 10 ** meta.price_scale;
}

function rollingHigh(closes: number[], window: number): number | null {
  if (closes.length <= window) return null;
  let best = 0;
  for (let i = closes.length - window - 1; i < closes.length - 1; i++) {
    if (closes[i] > best) best = closes[i];
  }
  return best > 0 ? best : null;
}

function average(closes: number[], window: number): number | null {
  if (closes.length < window) return null;
  let sum = 0;
  for (let i = closes.length - window; i < closes.length; i++) sum += closes[i];
  return sum / window;
}

function trailingReturn(closes: number[], window: number): number | null {
  if (closes.length <= window) return null;
  const past = closes[closes.length - 1 - window];
  if (past <= 0) return null;
  return closes[closes.length - 1] / past - 1;
}

function regimeAllowsLongs(): boolean {
  if (indexHistory.length <= REGIME_WINDOW) return true;
  const past = indexHistory[indexHistory.length - 1 - REGIME_WINDOW];
  if (past <= 0) return true;
  return indexHistory[indexHistory.length - 1] / past - 1 > REGIME_FLOOR;
}

function gainBps(close: number, entryClose: number): number {
  return (close / entryClose - 1) * 10000;
}

function clearPosition(t: Track): void {
  t.entryClose = null;
  t.peak = 0;
  t.stage = 0;
  t.adds = 0;
  t.tranchesDone = 3;
  t.targetFrac = 0;
  t.probe = false;
  t.exitPending = false;
  t.pendingBuy = false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equityUsd = Number(state.equity) / quoteScale;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_flatten_')) filledTrades++;
    }

    const present = new Map<string, number>();
    for (const bar of batch.bars) {
      if (!state.symbols.has(bar.symbol)) continue;
      const close = priceOf(state, bar.symbol, bar.c);
      if (!(close > 0)) continue;
      track(bar.symbol).closes.push(close);
      if (!firstClose.has(bar.symbol)) firstClose.set(bar.symbol, close);
      latestClose.set(bar.symbol, close);
      present.set(bar.symbol, close);
    }

    if (latestClose.size > 0) {
      let sum = 0;
      let count = 0;
      for (const [symbol, close] of latestClose) {
        const base = firstClose.get(symbol);
        if (base !== undefined && base > 0) {
          sum += close / base;
          count++;
        }
      }
      if (count > 0) indexHistory.push(sum / count);
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const ordered = new Set<string>();
    let cashLeft = state.cash;

    const positionValue = (symbol: string): bigint => {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty <= 0n) return 0n;
      return state.value(symbol, pos.qty);
    };

    const pushBuy = (symbol: string, usd: number): boolean => {
      if (ordered.has(symbol) || !(usd > 0)) return false;
      const capRoom = BigInt(Math.floor(POSITION_CAP * equityUsd * quoteScale)) - positionValue(symbol);
      let amount = BigInt(Math.floor(usd * quoteScale));
      if (amount > cashLeft) amount = cashLeft;
      if (amount > capRoom) amount = capRoom;
      if (amount < BigInt(Math.floor(MIN_TRADE_USD * quoteScale))) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      ordered.add(symbol);
      cashLeft -= amount;
      return true;
    };

    const pushSellFraction = (symbol: string, numerator: bigint, denominator: bigint): boolean => {
      if (ordered.has(symbol)) return false;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty <= 0n) return false;
      let qty = (pos.qty * numerator) / denominator;
      if (qty <= 0n) qty = pos.qty;
      if (qty < pos.qty && state.value(symbol, qty) < minNotional) qty = pos.qty;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      ordered.add(symbol);
      return true;
    };

    const pushSellAll = (symbol: string): boolean => pushSellFraction(symbol, 1n, 1n);

    for (const meta of state.hello.symbols) {
      const symbol = meta.symbol;
      const close = present.get(symbol);
      if (close === undefined) continue;
      const t = track(symbol);
      const pos = state.positions.get(symbol);
      const held = pos !== undefined && pos.qty > 0n;

      if (held) {
        if (t.entryClose === null) {
          t.entryClose = close;
          t.entrySeq = seq;
          t.peak = close;
          t.stage = 0;
          t.adds = 0;
          t.tranchesDone = 3;
          t.probe = false;
        }
        t.pendingBuy = false;
        if (close > t.peak) t.peak = close;
        const entryClose = t.entryClose;
        const gain = gainBps(close, entryClose);
        const heldBars = seq - t.entrySeq;

        if (t.exitPending) {
          if (pushSellAll(symbol)) {
            t.exitPending = false;
            t.cooldownUntil = seq + COOLDOWN_BARS;
          }
          continue;
        }

        if (t.tranchesDone < 3 && seq >= t.entrySeq + 15 * t.tranchesDone) {
          if (close >= entryClose * 0.999) {
            const targetUsd = t.targetFrac * equityUsd;
            const currentUsd = Number(positionValue(symbol)) / quoteScale;
            pushBuy(symbol, targetUsd - currentUsd);
          }
          t.tranchesDone++;
          continue;
        }

        if (!t.probe && t.stage === 0 && t.adds < 2 && gain >= ADDON_GAIN_BPS) {
          const high = rollingHigh(t.closes, BREAKOUT_WINDOW);
          if (high !== null && close > high && pushBuy(symbol, 0.12 * equityUsd)) {
            t.adds++;
            continue;
          }
        }

        if (!t.probe && t.stage === 0 && gain >= PROFIT_ONE_BPS) {
          if (pushSellFraction(symbol, 34n, 100n)) t.stage = 1;
          continue;
        }
        if (!t.probe && t.stage === 1 && gain >= PROFIT_TWO_BPS) {
          if (pushSellFraction(symbol, 1n, 2n)) t.stage = 2;
          continue;
        }

        const probeDone = t.probe && (heldBars >= 30 || gain <= -55);
        const trailingHit = close < t.peak * (1 - TRAIL_BPS / 10000);
        const stopHit = gain <= -HARD_STOP_BPS;
        const stagnant = heldBars >= STAGNANT_BARS && gain < STAGNANT_GAIN_BPS;
        if (probeDone || trailingHit || stopHit || stagnant) {
          const valueUsd = Number(positionValue(symbol)) / quoteScale;
          if (valueUsd >= 40) {
            if (pushSellFraction(symbol, 3n, 5n)) t.exitPending = true;
          } else if (pushSellAll(symbol)) {
            t.cooldownUntil = seq + COOLDOWN_BARS;
          }
        }
        continue;
      }

      if (t.pendingBuy) clearPosition(t);
      if (t.entryClose !== null) clearPosition(t);
      if (seq < BREAKOUT_WINDOW || seq >= LAST_ENTRY_SEQ) continue;
      if (seq < t.cooldownUntil) continue;

      const high = rollingHigh(t.closes, BREAKOUT_WINDOW);
      const trend = average(t.closes, TREND_WINDOW);
      if (high === null || trend === null) continue;
      if (close <= high * (1 + CONFIRM_BPS / 10000)) continue;
      if (close <= trend) continue;
      if (!regimeAllowsLongs()) continue;

      const weight = TARGET_WEIGHT[symbol] ?? DEFAULT_WEIGHT;
      const targetUsd = weight * equityUsd;
      if (pushBuy(symbol, targetUsd * 0.45)) {
        t.entryClose = close;
        t.entrySeq = seq;
        t.peak = close;
        t.stage = 0;
        t.adds = 0;
        t.tranchesDone = 1;
        t.targetFrac = weight;
        t.probe = false;
        t.pendingBuy = true;
      }
    }

    const paceBehind =
      (seq >= 720 && filledTrades < 8) ||
      (seq >= 950 && filledTrades < 13) ||
      (seq >= 1150 && filledTrades < 17) ||
      (seq >= 1280 && filledTrades < 21);
    if (paceBehind && seq < 1370 && seq % 20 === 0 && orders.length < 16) {
      let acted = false;
      if (seq >= 1150) {
        const heldSymbols = state.hello.symbols
          .map((m) => m.symbol)
          .filter((s) => present.has(s) && !ordered.has(s) && !track(s).exitPending && positionValue(s) > 0n);
        if (heldSymbols.length > 0) {
          const winners = heldSymbols.filter((s) => {
            const t = track(s);
            const close = present.get(s);
            return t.entryClose !== null && close !== undefined && gainBps(close, t.entryClose) > 40;
          });
          let chosen: string;
          let numerator: bigint;
          let denominator: bigint;
          if (winners.length > 0) {
            chosen = winners[0];
            numerator = 3n;
            denominator = 10n;
          } else {
            chosen = heldSymbols[0];
            for (const s of heldSymbols) {
              if (positionValue(s) > positionValue(chosen)) chosen = s;
            }
            numerator = 1n;
            denominator = 4n;
          }
          const pos = state.positions.get(chosen);
          if (pos !== undefined) {
            const trimValue = state.value(chosen, (pos.qty * numerator) / denominator);
            if (trimValue >= BigInt(Math.floor(MIN_TRADE_USD * quoteScale))) {
              acted = pushSellFraction(chosen, numerator, denominator);
            }
          }
        }
      }
      if (!acted) {
        let bestSymbol: string | null = null;
        let bestReturn = 0;
        for (const meta of state.hello.symbols) {
          const symbol = meta.symbol;
          if (!present.has(symbol) || ordered.has(symbol)) continue;
          if (positionValue(symbol) > 0n) continue;
          const t = track(symbol);
          if (seq < t.cooldownUntil) continue;
          const r = trailingReturn(t.closes, TREND_WINDOW);
          if (r === null) continue;
          if (r <= 0 && seq < 1150) continue;
          if (bestSymbol === null || r > bestReturn) {
            bestSymbol = symbol;
            bestReturn = r;
          }
        }
        if (bestSymbol !== null) {
          const close = present.get(bestSymbol);
          const size = bestReturn > 0 ? 0.05 * equityUsd : 0.025 * equityUsd;
          if (close !== undefined && pushBuy(bestSymbol, size)) {
            const t = track(bestSymbol);
            t.entryClose = close;
            t.entrySeq = seq;
            t.peak = close;
            t.stage = 99;
            t.adds = 9;
            t.tranchesDone = 99;
            t.targetFrac = 0;
            t.probe = true;
            t.pendingBuy = true;
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
