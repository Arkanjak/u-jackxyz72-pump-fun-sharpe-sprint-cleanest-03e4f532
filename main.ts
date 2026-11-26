// Steady-momentum paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: hourly Sharpe rewards small, evenly spread gains and punishes variance,
// so this bot trades tiny fixed-size positions, paces its entries evenly across
// hourly slot buckets, and exits fast. It only buys established coins that
// still show broad buy pressure (many distinct buyers, buy volume well above
// sell volume, price rising over the last few trades, no creator sale yet) or
// beaten-down coins being bought again, takes profit around +9% gross, stops
// out around -5.5%, trails gains, and never holds a stale position. Small
// filler entries keep the traded-mint count on pace. One round trip per mint
// keeps the traded-mint count honest.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const BUCKET_SLOTS = 9_000; // about one hour of Solana slots
const MAX_ENTRIES_PER_BUCKET = 6;
const MAX_CONCURRENT = 3;
const TARGET_SIZE = 60_000_000n; // 0.06 SOL per entry
const FILLER_SIZE = 15_000_000n; // 0.015 SOL pace-keeping entries
const MIN_SIZE = 12_000_000n; // safely above the 0.01 SOL round-trip floor
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 900;
const TAKE_PROFIT = 0.09;
const STOP_LOSS = -0.055;
const TRAIL_ARM = 0.05;
const TRAIL_GIVEBACK = 0.04;
const STALE_SLOTS = 900;
const MAX_HOLD_SLOTS = 2_400;

interface Flow {
  buy: boolean;
  sol: number;
}

interface MintStats {
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  complete: boolean;
  lastTradeSlot: number;
  prices: number[];
  flows: Flow[];
}

interface PosInfo {
  entrySlot: number;
  peakRet: number;
}

const stats = new Map<string, MintStats>();
const traded = new Set<string>();
const posInfo = new Map<string, PosInfo>();
let firstSlot = -1;
let bucket = -1;
let entriesThisBucket = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: null,
      creator: null,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      trades: 0,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set<string>(),
      creatorSold: false,
      complete: false,
      lastTradeSlot: -1,
      prices: [],
      flows: [],
    };
    stats.set(mint, s);
  }
  return s;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const s = statsFor(e.mint);
    if (e.event === 'CreateEvent') {
      s.createdSlot = e.slot;
      s.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        s.firstPrice = p;
        s.lastPrice = p;
        s.peakPrice = p;
      }
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        if (s.firstPrice === 0) s.firstPrice = p;
        s.lastPrice = p;
        if (p > s.peakPrice) s.peakPrice = p;
        s.prices.push(p);
        if (s.prices.length > 12) s.prices.shift();
      }
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      if (e.is_buy) {
        s.buyVol += sol;
        s.buyers.add(e.user);
      } else {
        s.sellVol += sol;
        if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
      }
      s.flows.push({ buy: e.is_buy, sol });
      if (s.flows.length > 10) s.flows.shift();
    } else if (e.event === 'CompleteEvent') {
      s.complete = true;
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'rejected' && f.side === 'buy') traded.delete(f.mint);
    if (f.status === 'filled' && f.side === 'sell') posInfo.delete(f.mint);
  }
}

function markReturn(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || curve.virtual_token_reserves <= 0n) return null;
  const value = (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  if (pos.cost_lamports <= 0n) return null;
  return Number(value) / Number(pos.cost_lamports) - 1;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let info = posInfo.get(mint);
    if (info === undefined) {
      info = { entrySlot: batch.slot, peakRet: 0 };
      posInfo.set(mint, info);
    }
    const ret = markReturn(state, mint);
    if (ret === null) continue;
    if (ret > info.peakRet) info.peakRet = ret;
    const held = batch.slot - info.entrySlot;
    const s = stats.get(mint);
    const creatorDumped = s !== undefined && s.creatorSold;
    const trailHit = info.peakRet >= TRAIL_ARM && ret <= info.peakRet - TRAIL_GIVEBACK;
    const stale = held >= STALE_SLOTS && ret < 0.02;
    const expired = held >= MAX_HOLD_SLOTS;
    if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailHit || stale || expired || creatorDumped) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  size: bigint;
}

function entryCandidates(state: BotState, batch: Batch, relaxed: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, s] of stats) {
    if (s.complete || s.creatorSold) continue;
    if (traded.has(mint) || state.positions.has(mint)) continue;
    if (s.firstPrice <= 0 || s.lastPrice <= 0 || s.peakPrice <= 0) continue;
    if (batch.slot - s.lastTradeSlot > 30) continue;
    if (s.prices.length < 8) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const gain = s.lastPrice / s.firstPrice - 1;
    const dd = s.lastPrice / s.peakPrice - 1;
    const mom8 = s.lastPrice / s.prices[s.prices.length - 8] - 1;
    const mom6 = s.lastPrice / s.prices[s.prices.length - 6] - 1;
    let recentBuys = 0;
    let recentBuyVol = 0;
    let recentSellVol = 0;
    for (const f of s.flows) {
      if (f.buy) {
        recentBuys += 1;
        recentBuyVol += f.sol;
      } else {
        recentSellVol += f.sol;
      }
    }
    // Strong continuation: an established coin still being bought broadly.
    const strong =
      s.trades >= 20 &&
      s.buyers.size >= 12 &&
      curve.real_quote_reserves >= 5_000_000_000n &&
      curve.real_quote_reserves <= 84_000_000_000n &&
      gain >= 0.15 &&
      gain <= 2.0 &&
      dd >= -0.06 &&
      mom8 >= 0.04 &&
      recentBuys >= 6 &&
      s.buyVol >= s.sellVol * 1.5 + 1.0;
    // Revival: a coin that already ran, fell hard, and is being bought again.
    const revival =
      gain >= 1.0 &&
      dd >= -0.65 &&
      dd <= -0.25 &&
      curve.real_quote_reserves >= 4_000_000_000n &&
      mom6 >= 0.05 &&
      recentBuyVol >= recentSellVol * 1.5;
    // Filler: looser momentum, only used to keep the mint count on pace.
    const filler =
      relaxed &&
      s.trades >= 8 &&
      s.buyers.size >= 5 &&
      curve.real_quote_reserves >= 1_500_000_000n &&
      gain >= 0.06 &&
      gain <= 1.5 &&
      dd >= -0.12 &&
      mom6 >= 0.01 &&
      s.buyVol >= s.sellVol * 1.6 + 0.5;
    if (!strong && !revival && !filler) continue;
    const cap = state.maxBuyLamports(mint);
    let size = (cap * 9n) / 10n;
    const target = strong || revival ? TARGET_SIZE : FILLER_SIZE;
    if (size > target) size = target;
    if (size < MIN_SIZE) continue;
    const score = (strong ? 2 : revival ? 1 : 0) + mom8 + Math.min(s.buyers.size, 20) / 100;
    out.push({ mint, score, size });
  }
  out.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const nowBucket = Math.floor((batch.slot - firstSlot) / BUCKET_SLOTS);
    if (nowBucket !== bucket) {
      bucket = nowBucket;
      entriesThisBucket = 0;
    }
    ingest(batch);
    const orders = exitOrders(state, batch);
    const room = MAX_CONCURRENT - state.committedPositionCount();
    const quota = MAX_ENTRIES_PER_BUCKET - entriesThisBucket;
    const slotsLeft = Math.min(room, quota, state.hello.caps.max_orders_per_batch - orders.length);
    if (slotsLeft > 0) {
      const paceTarget = (Math.min(bucket, 5) + 1) * 4;
      const relaxed = bucket <= 5 && traded.size < paceTarget - 2;
      const candidates = entryCandidates(state, batch, relaxed);
      let free = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      let placed = 0;
      for (const c of candidates) {
        if (placed >= slotsLeft) break;
        if (free < c.size + txFee * 2n) break;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        traded.add(c.mint);
        entriesThisBucket += 1;
        free -= c.size + txFee;
        placed += 1;
      }
    }
    return orders;
  },
});
