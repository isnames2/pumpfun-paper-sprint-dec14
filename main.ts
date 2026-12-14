// Tiered sniper for the Pump.fun 6H paper sprint (Dec 14). v2.
//
// What the dev data (1,222 coins, 24h) actually says:
//  - Most fresh coins fade: buying every launch loses money, and a fixed
//    stop-loss is fatal because even the good coins whip down ~30% before
//    they run (median trough -29% after the fill).
//  - The only clean edge is the "whale launch": a coin whose FIRST trade
//    lifts its price more than 100% above creation. Those 16 coins peak at
//    a 4.4x median and win ~2 in 3 trades. The cliff is sharp: coins that
//    jump 75-100% on the first trade LOSE money, so the 100% line is real.
//  - A big first trade (>= 5 SOL) on its own is roughly breakeven, so those
//    coins are only worth a minimum-size ticket to keep the distinct-mint
//    count up (the guardrail needs 20+ round trips of >= 0.01 SOL).
//  - Two slot-latency costs dominate: the fill lands ~17% above the first
//    trade price, so buys carry a 10% slippage cap — if the price has run
//    away more than ~10% by fill time, the order is rejected for free
//    instead of chasing the top.
//
// Strategy:
//  - ELITE tier (first-trade jump >= 100%): buy up to 0.20 SOL (capped by
//    the 1%-of-real-reserve order cap, typically ~0.13-0.26 SOL), exit on
//    +40% take-profit, -35% stop-loss, or a 3,000-slot time stop.
//  - BIG tier (first trade >= 5 SOL, not elite): buy 0.015 SOL, exit on
//    +30% take-profit, -30% stop-loss, or a 1,500-slot time stop.
//  - Everything else is skipped. At most 5 open positions, at most 16
//    orders per batch. Sells use a wide slippage so they always fill.
//
// Deterministic: no clock, no environment, no Math.random. Every decision
// is a pure function of the hello caps, the batch events, the marks and
// the fills.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// --- tunable parameters (v2) ---
const ELITE_JUMP_BPS = 10_000; // first trade lifts price >= 100% above creation
const ELITE_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 20n) / 100n; // 0.20 SOL
const ELITE_TAKE_PROFIT_BPS = 14_000; // +40%
const ELITE_STOP_LOSS_BPS = 6500; // -35%
const ELITE_MAX_HOLD_SLOTS = 3000;
const BIG_FIRST_SOL_LAMPORTS = LAMPORTS_PER_SOL * 5n; // first trade >= 5 SOL
const BIG_STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 1000n; // 0.015 SOL
const BIG_TAKE_PROFIT_BPS = 13_000; // +30%
const BIG_STOP_LOSS_BPS = 7000; // -30%
const BIG_MAX_HOLD_SLOTS = 1500;
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: guardrail round-trip floor
const BUY_SLIPPAGE_BPS = 1000; // 10%: refuse to chase a runaway fill
const SELL_SLIPPAGE_BPS = 10_000; // wide open: sells must always fill
const MAX_ENTRY_TRADES = 10; // only consider a coin in its first 10 trades
const PENDING_BUY_TIMEOUT_SLOTS = 10; // a buy fills 2 slots after decision; older pending buys were rejected

interface CoinTrack {
  firstPrice: number;
  firstSolLamports: bigint | null;
  firstJumpBps: number | null;
  trades: number;
  decided: boolean;
}

interface TierParams {
  takeProfitBps: number;
  stopLossBps: number;
  maxHoldSlots: number;
}

interface PositionTrack extends TierParams {
  entryPrice: number;
  entrySlot: number;
}

const coins = new Map<string, CoinTrack>();
const entries = new Map<string, PositionTrack>();
// Buys decided but not yet filled: the fill handler needs the tier's exit
// parameters, and the fill only arrives 2 slots after the decision.
const pendingBuys = new Map<string, TierParams & { decidedSlot: number }>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];

    // Fold in this batch's fills: record entry price/slot for fresh buys
    // (with the tier parameters saved at decision time), drop entries for
    // sells and harness closes.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const spent = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        const tier = pendingBuys.get(f.mint);
        pendingBuys.delete(f.mint);
        if (tokens > 0n && tier !== undefined) {
          entries.set(f.mint, {
            entryPrice: Number(spent) / Number(tokens),
            entrySlot: f.slot,
            takeProfitBps: tier.takeProfitBps,
            stopLossBps: tier.stopLossBps,
            maxHoldSlots: tier.maxHoldSlots,
          });
        }
      } else if (f.side === 'sell' && f.status === 'filled') {
        entries.delete(f.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) entries.delete(f.mint);
    }
    // Drop entries for positions the account no longer holds, and stale
    // pending buys (a buy that never filled was rejected, e.g. slippage).
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }
    for (const [mint, p] of [...pendingBuys.entries()]) {
      if (batch.slot - p.decidedSlot > PENDING_BUY_TIMEOUT_SLOTS) pendingBuys.delete(mint);
    }

    // Exits first: sell anything that hit its tier's take-profit,
    // stop-loss or time stop.
    for (const m of batch.marks) {
      const pos = state.positions.get(m.mint);
      const entry = entries.get(m.mint);
      if (pos === undefined || entry === undefined) continue;
      const px = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (px <= 0) continue;
      const up = px >= (entry.entryPrice * entry.takeProfitBps) / 10_000;
      const down = px <= (entry.entryPrice * entry.stopLossBps) / 10_000;
      const stale = batch.slot - entry.entrySlot > entry.maxHoldSlots;
      if (up || down || stale) {
        orders.push({
          side: 'sell',
          mint: m.mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // Entries: scan this batch's events in order. Only the coin's first
    // trade can trigger a buy (the whale-launch and big-first-trade signals
    // are only visible there).
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            firstSolLamports: null,
            firstJumpBps: null,
            trades: 0,
            decided: false,
          });
        }
        continue;
      }
      if (e.event === 'CompleteEvent') {
        const t = coins.get(e.mint);
        if (t !== undefined) t.decided = true;
        entries.delete(e.mint);
        continue;
      }
      // TradeEvent
      let t = coins.get(e.mint);
      if (t === undefined) {
        t = {
          firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          firstSolLamports: null,
          firstJumpBps: null,
          trades: 0,
          decided: false,
        };
        coins.set(e.mint, t);
      }
      t.trades += 1;
      if (t.decided || t.trades > MAX_ENTRY_TRADES) {
        t.decided = true;
        continue;
      }
      if (state.positions.has(e.mint) || pendingBuys.has(e.mint)) {
        t.decided = true;
        continue;
      }
      // Record the first trade's size and price jump; only the first trade
      // decides the tier.
      if (t.trades === 1) {
        t.firstSolLamports = BigInt(e.sol_amount);
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice > 0) {
          t.firstJumpBps = Math.round(((px - t.firstPrice) / t.firstPrice) * 10_000);
        }
      } else {
        // Not the first trade and no trigger yet: the tier signals are gone.
        t.decided = true;
        continue;
      }
      // Tier selection: elite first (it is a subset of big by size, but its
      // exit parameters and stake are different).
      let stake = 0n;
      let tier: TierParams = {
        takeProfitBps: ELITE_TAKE_PROFIT_BPS,
        stopLossBps: ELITE_STOP_LOSS_BPS,
        maxHoldSlots: ELITE_MAX_HOLD_SLOTS,
      };
      if ((t.firstJumpBps ?? -1) >= ELITE_JUMP_BPS) {
        stake = ELITE_STAKE_LAMPORTS;
      } else if ((t.firstSolLamports ?? 0n) >= BIG_FIRST_SOL_LAMPORTS) {
        stake = BIG_STAKE_LAMPORTS;
        tier = {
          takeProfitBps: BIG_TAKE_PROFIT_BPS,
          stopLossBps: BIG_STOP_LOSS_BPS,
          maxHoldSlots: BIG_MAX_HOLD_SLOTS,
        };
      } else {
        t.decided = true;
        continue;
      }
      t.decided = true;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < stake ? cap : stake;
      if (slots <= 0 || free < amount + tx) continue;
      // Remember the tier so the fill handler can attach its exit
      // parameters to this position when the buy fills.
      pendingBuys.set(e.mint, { ...tier, decidedSlot: batch.slot });
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
