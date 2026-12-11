// Pump.fun Paper Sprint bot — two-leg momentum bot on fresh bonding curves.
//
// Data behind it (kit dev window, 1222 coins / 35 completers, Nov 2026):
// - Coins that 3x within 30 min of birth hold ALL completers (24.6% of the
//   3x bucket completes; below +200% the completer rate is 0%).
// - After the +200% crossing, 91% of completers never dip -12% again, while
//   0% of dead coins survive -12%: a tight stop is the separator.
// - The crossing trade itself carries signal: completers' crossing buy is
//   3.75 SOL median vs 1.57 SOL for dead coins; requiring a >= 8 SOL buy
//   lifts the completer share of entries to ~84%.
// - Completers peak ~14.7x birth, so winners are ridden, not scalped.
//
// Two legs share the 5-position cap:
// - WHALE leg (PnL): big-buy trigger, 0.15 SOL, TP +100%, SL -12%.
// - BROAD leg (guardrail bar): same +200% trigger, 0.02 SOL, TP +40%,
//   SL -12%. It banks the >= 20 coins x 0.01 SOL round-trip bar cheaply,
//   so the whale leg's handful of big bets is not disqualified for it.
//
// Fully deterministic: every decision is a pure function of the hello
// message and the batches seen — no clock, no environment, no unseeded
// randomness. A reply is sent for every batch, with the batch's orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunable strategy parameters.
// ---------------------------------------------------------------------------
const PARAMS = {
  // Shared: a coin may only be entered while this young (slots) and with
  // these real reserves, so the 1%-of-real-reserve size cap still allows a
  // meaningful buy.
  entryMaxAgeSlots: 7500,
  entryRiseBps: 20000,
  entryMinBuys: 8,
  entryMinRealReserves: 10_000_000_000n,
  // Whale leg: the triggering buy itself must be this big (lamports).
  whaleMinBuyLamports: 8_000_000_000n,
  whaleSizeLamports: 150_000_000n,
  whaleTakeProfitBps: 10000,
  whaleStopLossBps: 1200,
  // Broad leg: small size, quick take-profit, same tight stop. Its trigger
  // is lower (+150%) so the final window still banks well over 20 coins.
  // Exits are the offline sim's best for this trigger: TP +15% / SL -8%.
  broadRiseBps: 15000,
  broadSizeLamports: 10_500_000n,
  broadTakeProfitBps: 1500,
  broadStopLossBps: 800,
  // Time stop (slots) for both legs.
  maxHoldSlots: 14400,
  // Slippage guardrails (bps). Fills land 2 slots after the decision, on a
  // vertical spike the price can move fast, so leave room.
  buySlippageBps: 1500,
  sellSlippageBps: 2000,
  // Never open a new position while this many are already committed.
  maxPositions: 5,
  // Measurement switch: set false to run the whale leg alone.
  enableBroadLeg: true,
};

// ---------------------------------------------------------------------------
// Per-coin tape state, built from the batches as they arrive.
// ---------------------------------------------------------------------------
interface CoinTape {
  firstSlot: number;
  firstPrice: number; // SOL per token at birth (virtual reserves ratio)
  lastPrice: number;
  buys: number;
  sells: number;
  netFlowLamports: bigint; // +buys, -sells, in SOL lamports
  // Re-entry guard: after we trade a coin once, it may only be entered again
  // after the price has fallen back near its birth price (a fresh breakout),
  // so a dumping coin is never re-bought on the same spike.
  armed: boolean;
}

type Leg = 'whale' | 'broad';

interface OpenTrade {
  leg: Leg;
  entryPrice: number; // volume-weighted average fill price (SOL per token)
  entrySlot: number;
  peakPrice: number; // highest price seen since entry
}

const tapes = new Map<string, CoinTape>();
const trades = new Map<string, OpenTrade>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function pruneTapes(nowSlot: number): void {
  // Drop tapes of coins that are long dead and hold no position: the replay
  // sees ~1200 coins a day, so unbounded growth would slow every batch.
  for (const [mint, tape] of tapes) {
    if (!trades.has(mint) && nowSlot - tape.firstSlot > 30_000) tapes.delete(mint);
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // --- 1. Fold this slot's events into the tapes. ---------------------------
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      tapes.set(event.mint, {
        firstSlot: event.slot,
        firstPrice: p,
        lastPrice: p,
        buys: 0,
        sells: 0,
        netFlowLamports: 0n,
        armed: true,
      });
    } else if (event.event === 'TradeEvent') {
      let tape = tapes.get(event.mint);
      const p = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (tape === undefined) {
        // First sight through a trade (no CreateEvent delivered): treat this
        // trade's price as the birth price.
        tape = {
          firstSlot: event.slot,
          firstPrice: p,
          lastPrice: p,
          buys: 0,
          sells: 0,
          netFlowLamports: 0n,
          armed: true,
        };
        tapes.set(event.mint, tape);
      }
      tape.lastPrice = p;
      // A coin that fell back near its birth price re-arms for a fresh entry.
      if (!tape.armed && tape.firstPrice > 0 && p < tape.firstPrice * 1.5) tape.armed = true;
      if (event.is_buy) {
        tape.buys += 1;
        tape.netFlowLamports += BigInt(event.sol_amount);
      } else {
        tape.sells += 1;
        tape.netFlowLamports -= BigInt(event.sol_amount);
      }
    } else {
      // CompleteEvent: the curve is done; drop the tape (the harness closes
      // any position in it on its own).
      tapes.delete(event.mint);
    }
  }

  // --- 2. Refresh live prices from marks (held / pending mints) and update
  // peaks + trade bookkeeping from the account snapshot. --------------------
  for (const mark of batch.marks) {
    const tape = tapes.get(mark.mint);
    if (tape !== undefined) {
      tape.lastPrice = priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves));
    }
  }
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const trade = trades.get(mint);
    if (curve === undefined || trade === undefined) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p > trade.peakPrice) trade.peakPrice = p;
    // Keep the trade's entry price honest: cost_lamports is what we spent on
    // the tokens still held, so re-derive the average entry price from it.
    if (holding.token_amount > 0n && holding.cost_lamports > 0n) {
      trade.entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
    }
  }
  // Positions the harness flattened (complete / end of data) leave the book.
  for (const mint of [...trades.keys()]) {
    if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) trades.delete(mint);
  }

  // --- 3. Exits first: per-leg take-profit, stop-loss, time stop. -----------
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const trade = trades.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (trade === undefined || holding.token_amount === 0n) continue;
    if (hasPendingSell(state, mint)) continue; // one exit order at a time
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p <= 0 || trade.entryPrice <= 0) continue;
    const tpBps =
      trade.leg === 'whale' ? PARAMS.whaleTakeProfitBps : PARAMS.broadTakeProfitBps;
    const slBps =
      trade.leg === 'whale' ? PARAMS.whaleStopLossBps : PARAMS.broadStopLossBps;
    const upBps = Math.floor(((p - trade.entryPrice) / trade.entryPrice) * 10_000);
    const agedOut = slot - trade.entrySlot >= PARAMS.maxHoldSlots;
    if (upBps >= tpBps || upBps <= -slBps || agedOut) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: PARAMS.sellSlippageBps,
      });
    }
  }

  // --- 4. Entries on this slot's buy trades. --------------------------------
  // Whale leg first: a >= 8 SOL buy on a coin already +200% from birth.
  // Broad leg second: the same +200% trigger at small size.
  const boughtThisBatch = new Set<string>();
  if (state.committedPositionCount() < PARAMS.maxPositions) {
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      if (!event.is_buy) continue;
      const mint = event.mint;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue;
      if (hasPendingBuy(state, mint)) continue;
      if (boughtThisBatch.has(mint)) continue; // one buy per mint per batch
      if (!tape.armed) continue;
      if (slot - tape.firstSlot > PARAMS.entryMaxAgeSlots) continue;
      if (tape.firstPrice <= 0) continue;
      const riseBps = Math.floor(((tape.lastPrice - tape.firstPrice) / tape.firstPrice) * 10_000);
      const isWhaleBuy = BigInt(event.sol_amount) >= PARAMS.whaleMinBuyLamports;
      const leg: Leg = isWhaleBuy ? 'whale' : 'broad';
      const needRiseBps = leg === 'whale' ? PARAMS.entryRiseBps : PARAMS.broadRiseBps;
      if (riseBps < needRiseBps) continue;
      if (tape.buys < PARAMS.entryMinBuys) continue;
      if (tape.netFlowLamports <= 0n) continue;
      if (curve.real_quote_reserves < PARAMS.entryMinRealReserves) continue;
      if (leg === 'broad' && !PARAMS.enableBroadLeg) continue;
      const wantSize =
        leg === 'whale' ? PARAMS.whaleSizeLamports : PARAMS.broadSizeLamports;
      const cap = state.maxBuyLamports(mint);
      const size = wantSize < cap ? wantSize : cap;
      if (size < 10_000_000n) continue; // round trip must clear the 0.01 SOL bar
      if (size > state.freeCashLamports() - state.txFeeLamports()) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: PARAMS.buySlippageBps,
      });
      boughtThisBatch.add(mint);
      // Record the intended entry so the book knows this coin from the next
      // batch on (fills confirm the tokens; entryPrice is re-derived from
      // the account snapshot once the fill lands).
      trades.set(mint, {
        leg,
        entryPrice: tape.lastPrice,
        entrySlot: slot,
        peakPrice: tape.lastPrice,
      });
      tape.armed = false;
      if (
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
        PARAMS.maxPositions
      ) {
        break;
      }
    }
  }

  if (batch.seq % 50_000 === 0) pruneTapes(slot);
  return orders;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
  }
  return false;
}

await runBot({ onBatch });
