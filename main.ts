// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// The harness sends one hello, then a batch per slot; each batch carries that
// slot's events, marks and fills, and we answer with orders for that slot.
// Decisions use only harness state (hello, batch, orders, slot): no clock, no
// randomness, so two executions produce identical order logs.
//
// Idea: most new pump.fun coins die, so entry is deliberately picky. We only
// buy a coin in its first moments, while its price is still near the creation
// price and several distinct wallets have already bought in, and never after
// the creator sells. Exits are mechanical: a stop, a trailing take-profit,
// and a time exit for coins that never move. The guardrail needs 20 round
// trips of at least 0.01 SOL in the final window, so a pace check loosens
// entry rules (and shrinks size to the guardrail minimum) whenever completed
// plus open round trips fall behind one per 4200 slots.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const MIN_ORDER = 10_050_000n; // 0.01005 SOL: just above the 0.01 SOL round-trip bar
const FILLER_ORDER = 10_100_000n; // 0.0101 SOL minimum-size pace filler
const MAX_ORDER = 20_000_000n; // 0.02 SOL cap on a strict entry
const PACE_SLOTS = 4200; // one round trip per this many slots keeps guardrail pace
const STOP_NUM = 96n; // sell when estimated proceeds fall to 96% of cost
const ARM_NUM = 120n; // trailing exit arms at +20%
const TRAIL_NUM = 85n; // then sells at 85% of the peak estimate
const FLAT_SLOTS = 2000; // time exit if the trail never armed
const HARD_SLOTS = 9000; // absolute holding cap
const MAX_TRIPS = 30; // stop entering after this many round trips: guardrail
// needs 20 in the 6h final (~100k slots); more churn only pays more fees

interface Coin {
  createdSlot: number;
  createPriceNum: bigint; // virtual quote reserves at creation
  createPriceDen: bigint; // virtual token reserves at creation
  creator: string;
  creatorSold: boolean;
  buyers: Set<string>;
  lastWasBuy: boolean;
}

interface Held {
  entrySlot: number;
  peak: bigint; // best estimated proceeds seen, lamports
  armed: boolean;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtOnce = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function estimatedProceeds(state: BotState, mint: string): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0n;
  // Spot value of the holding; curve impact and fees make the real fill a
  // little worse, which the stop/trail factors below already allow for.
  return (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function trackEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      coins.set(ev.mint, {
        createdSlot: ev.slot,
        createPriceNum: BigInt(ev.virtual_quote_reserves),
        createPriceDen: BigInt(ev.virtual_token_reserves),
        creator: ev.creator,
        creatorSold: false,
        buyers: new Set<string>(),
        lastWasBuy: false,
      });
    } else if (ev.event === 'TradeEvent') {
      let coin = coins.get(ev.mint);
      if (!coin) {
        // First seen through a trade: no creation price, so it can never
        // pass the near-creation entry test. Record it only to skip cheaply.
        coin = {
          createdSlot: ev.slot,
          createPriceNum: 0n,
          createPriceDen: 1n,
          creator: ev.creator,
          creatorSold: false,
          buyers: new Set<string>(),
          lastWasBuy: false,
        };
        coins.set(ev.mint, coin);
      }
      if (ev.is_buy) {
        coin.buyers.add(ev.user);
        coin.lastWasBuy = true;
      } else {
        coin.lastWasBuy = false;
        if (ev.user === coin.creator) coin.creatorSold = true;
      }
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      if (!held.has(fill.mint)) {
        held.set(fill.mint, { entrySlot: fill.slot, peak: 0n, armed: false, sellSent: false });
      }
    } else if (!fill.client_id.startsWith('_')) {
      roundTrips += 1;
      held.delete(fill.mint);
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.sellSent) continue;
    const est = estimatedProceeds(state, mint);
    if (est > h.peak) h.peak = est;
    const cost = pos.cost_lamports;
    if (est * 100n >= cost * ARM_NUM) h.armed = true;
    const age = batch.slot - h.entrySlot;
    const stop = est * 100n <= cost * STOP_NUM;
    const trail = h.armed && est * 100n <= h.peak * TRAIL_NUM;
    const flat = !h.armed && age >= FLAT_SLOTS;
    const hard = age >= HARD_SLOTS;
    if (stop || trail || flat || hard) {
      h.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 5000,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, slotsUsed: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  if (state.committedPositionCount() >= maxPositions) return orders;
  if (roundTrips + held.size >= MAX_TRIPS) return orders;

  // Pace: expected round trips by now vs done + open. Behind pace, loosen.
  const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
  const expected = Math.floor(elapsed / PACE_SLOTS);
  const behindPace = roundTrips + held.size < expected;

  const maxAge = behindPace ? 250 : 100;
  const maxRisePct = behindPace ? 115n : 108n;
  const minBuyers = 5;

  const candidates: { mint: string; buyers: number; age: number }[] = [];
  for (const [mint, coin] of coins) {
    if (boughtOnce.has(mint) || coin.creatorSold || !coin.lastWasBuy) continue;
    if (coin.createPriceNum === 0n) continue;
    const age = batch.slot - coin.createdSlot;
    if (age < 0 || age > maxAge) continue;
    if (coin.buyers.size < minBuyers) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    // price now <= maxRisePct% of creation price, cross-multiplied
    const lhs = curve.virtual_quote_reserves * coin.createPriceDen * 100n;
    const rhs = coin.createPriceNum * curve.virtual_token_reserves * maxRisePct;
    if (lhs > rhs) continue;
    candidates.push({ mint, buyers: coin.buyers.size, age });
  }
  candidates.sort((a, b) => b.buyers - a.buyers || a.age - b.age);

  let committed = state.committedPositionCount();
  for (const cand of candidates) {
    if (committed >= maxPositions) break;
    if (orders.length + slotsUsed >= state.hello.caps.max_orders_per_batch) break;
    const cap = state.maxBuyLamports(cand.mint);
    const target = behindPace ? FILLER_ORDER : MAX_ORDER;
    // The 1%-of-real-reserve cap binds hard on young coins (real reserves
    // near 1 SOL cap an order near 0.01 SOL), so size right up to the cap;
    // a 90%-of-cap haircut would skip nearly every qualifying coin.
    let size = (cap * 99n) / 100n;
    if (size > target) size = target;
    if (size < MIN_ORDER) continue;
    if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
    boughtOnce.add(cand.mint);
    committed += 1;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: size,
      max_slippage_bps: 1000,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    trackEvents(batch);
    const exits = exitOrders(state, batch);
    const entries = entryOrders(state, batch, exits.length);
    return [...exits, ...entries];
  },
});
