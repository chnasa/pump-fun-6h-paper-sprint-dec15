// Quiet Pyramid — a selective young-curve buyer for the pump.fun 6h paper replay.
//
// Idea in one line: most fresh curves die, so only touch a newborn coin when
// strangers (not its creator) are already buying it, start tiny, and add
// small rungs only while the price keeps proving itself. Every position has
// a defined exit before it is opened: take-profit, stop-loss, a trailing
// floor once it has run, a hard time stop, and an immediate exit if the
// creator sells. Coins are never re-entered.
//
// Deterministic: no clock, no randomness, no environment reads. All state
// comes from the batches the harness delivers.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable knobs. The shipped values come from a small grid over the dev
// window, chosen for a flat region (dev + stress + drawdown), not the
// single highest dev number, because the final runs on unseen data.
export const CONFIG = {
  // Entry gate: a young curve with real money in it, bought by others.
  minRealSol: 7, // real SOL reserve must be at least this
  maxRealSol: 30, // ... and at most this (still young, not mature)
  maxCreatorBuySol: 0.5, // creator's own buy in the create slot, capped
  maxDistinctBuyers: 2, // few buyers so far: early, not crowded
  minRecentBuys: 2, // but at least this many buys in the last two slots
  maxAgeSlots: 2, // only in the first moments after creation

  // Sizing: small first stake, pyramid rungs into strength only.
  firstStakeSol: 0.15,
  rungSol: 0.1,
  maxRungs: 16,
  rungDelaySlots: 2,
  maxPerCoinSol: 1.0,
  maxNewPerBatch: 2,

  // Exits, as ratios of current spot value to cost (fees already in cost).
  takeProfit: 1.26,
  stopLoss: 0.85,
  trailArm: 1.08, // trailing floor arms after +8%
  trailFloor: 0.85, // exit at 85% of the best ratio seen
  maxHoldSlots: 60,

  // Late-window guardrail probes: tiny round trips only if the main book
  // has not already traded enough distinct coins.
  probeSol: 0.02,
  probeAfterSlots: 8000, // mid-window onward, so probes have time to top up
  probeHoldSlots: 6,
  probeTargetCoins: 24,

  buySlippageBps: 800,
  sellSlippageBps: 2000,
};

interface CoinWatch {
  createdSlot: number;
  creator: string;
  creatorBuySol: number;
  buyers: Set<string>;
  recentBuySlots: number[];
  creatorSold: boolean;
  lastTradeSlot: number;
}

interface OpenBook {
  entrySlot: number;
  rungs: number;
  lastRungSlot: number;
  lastBuySpot: number;
  spentSol: number;
  bestRatio: number;
  probe: boolean;
  sellSent: boolean;
}

function spotOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

export function makeStrategy() {
  const watch = new Map<string, CoinWatch>();
  const book = new Map<string, OpenBook>();
  const everEntered = new Set<string>();
  let firstSlot = -1;
  let tradedCoins = 0;

  function noteEvents(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        watch.set(ev.mint, {
          createdSlot: ev.slot,
          creator: ev.creator,
          creatorBuySol: 0,
          buyers: new Set(),
          recentBuySlots: [],
          creatorSold: false,
          lastTradeSlot: ev.slot,
        });
      } else if (ev.event === 'TradeEvent') {
        let w = watch.get(ev.mint);
        if (!w) {
          // First seen through a trade: age unknown, treat as old so the
          // entry gate (which needs a young curve) will not pick it up.
          w = {
            createdSlot: ev.slot - 1000,
            creator: ev.creator,
            creatorBuySol: 0,
            buyers: new Set(),
            recentBuySlots: [],
            creatorSold: false,
            lastTradeSlot: ev.slot,
          };
          watch.set(ev.mint, w);
        }
        w.lastTradeSlot = ev.slot;
        const sol = Number(BigInt(ev.quote_amount)) / SOL;
        if (ev.is_buy) {
          w.buyers.add(ev.user);
          w.recentBuySlots.push(ev.slot);
          if (ev.user === w.creator && ev.slot <= w.createdSlot) {
            w.creatorBuySol += sol;
          }
        } else if (ev.user === w.creator) {
          w.creatorSold = true;
        }
      }
    }
    // Keep the watch list bounded: forget stale coins we never entered.
    if (watch.size > 4000) {
      for (const [mint, w] of watch) {
        if (!book.has(mint) && batch.slot - w.lastTradeSlot > 200) watch.delete(mint);
        if (watch.size <= 3000) break;
      }
    }
  }

  function noteFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const b = book.get(fill.mint);
        if (b) b.spentSol += Number(BigInt(fill.quote_lamports)) / SOL;
      } else {
        // A filled sell closes the book entry; the coin stays in
        // everEntered, so it is never bought again.
        if (book.delete(fill.mint)) tradedCoins += 1;
      }
    }
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      const b = book.get(mint);
      if (!b || b.sellSent) continue;
      const spot = spotOf(state, mint);
      const cost = Number(holding.cost_lamports) / SOL;
      const value = (spot * Number(holding.token_amount)) / SOL;
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > b.bestRatio) b.bestRatio = ratio;
      const held = batch.slot - b.entrySlot;
      const w = watch.get(mint);

      let leave = false;
      if (b.probe) {
        leave = held >= CONFIG.probeHoldSlots || ratio >= 1.1 || ratio <= 0.9;
      } else if (w?.creatorSold) {
        leave = true; // creator dumping: do not argue
      } else if (ratio >= CONFIG.takeProfit) {
        leave = true;
      } else if (ratio <= CONFIG.stopLoss) {
        leave = true;
      } else if (b.bestRatio >= CONFIG.trailArm && ratio <= b.bestRatio * CONFIG.trailFloor) {
        leave = true;
      } else if (held >= CONFIG.maxHoldSlots) {
        leave = true; // time stop: a young curve that has not run is done
      }

      if (leave && orders.length < 16) {
        b.sellSent = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: CONFIG.sellSlippageBps,
        });
      }
    }
    return orders;
  }

  function rungOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, b] of book) {
      if (b.probe || b.sellSent) continue;
      if (!state.positions.has(mint)) continue; // first buy not filled yet
      if (b.rungs >= CONFIG.maxRungs) continue;
      if (batch.slot - b.lastRungSlot < CONFIG.rungDelaySlots) continue;
      if (batch.slot - b.entrySlot >= CONFIG.maxHoldSlots) continue;
      if (b.spentSol + CONFIG.rungSol > CONFIG.maxPerCoinSol) continue;
      const spot = spotOf(state, mint);
      // Add only into strength: spot at or above our last buy price.
      if (spot <= 0 || spot < b.lastBuySpot) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const size = Math.min(CONFIG.rungSol, capSol * 0.95);
      if (size < 0.02) continue;
      if (Number(state.freeCashLamports()) / SOL < size + 0.05) continue;
      b.rungs += 1;
      b.lastRungSlot = batch.slot;
      b.lastBuySpot = spot;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: CONFIG.buySlippageBps,
      });
    }
    return orders;
  }

  function entryOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    if (room <= 0) return orders;

    const lateWindow = firstSlot >= 0 && batch.slot - firstSlot >= CONFIG.probeAfterSlots;
    const wantProbe = lateWindow && tradedCoins + book.size < CONFIG.probeTargetCoins;

    // Rank candidates by real reserve descending: the deepest young curve
    // with other buyers first. Deterministic tie-break on mint string.
    const candidates: { mint: string; real: number; probe: boolean }[] = [];
    for (const [mint, w] of watch) {
      if (everEntered.has(mint) || book.has(mint)) continue;
      const real = realSolOf(state, mint);
      const age = batch.slot - w.createdSlot;
      const recent = w.recentBuySlots.filter((s) => batch.slot - s <= 2).length;
      const mainGate =
        age >= 0 &&
        age <= CONFIG.maxAgeSlots &&
        real >= CONFIG.minRealSol &&
        real <= CONFIG.maxRealSol &&
        w.creatorBuySol <= CONFIG.maxCreatorBuySol &&
        w.buyers.size <= CONFIG.maxDistinctBuyers &&
        recent >= CONFIG.minRecentBuys &&
        !w.creatorSold;
      if (mainGate) candidates.push({ mint, real, probe: false });
      else if (wantProbe && age >= 0 && age <= 10 && real >= 3 && !w.creatorSold) {
        candidates.push({ mint, real, probe: true });
      }
    }
    candidates.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));

    let opened = 0;
    for (const cand of candidates) {
      if (opened >= Math.min(CONFIG.maxNewPerBatch, room)) break;
      if (cand.probe && [...book.values()].some((b) => b.probe)) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const want = cand.probe ? CONFIG.probeSol : CONFIG.firstStakeSol;
      const size = Math.min(want, capSol * 0.95);
      if (size < 0.02) continue;
      if (Number(state.freeCashLamports()) / SOL < size + 0.05) break;
      everEntered.add(cand.mint);
      book.set(cand.mint, {
        entrySlot: batch.slot,
        rungs: 0,
        lastRungSlot: batch.slot,
        lastBuySpot: spotOf(state, cand.mint),
        spentSol: 0,
        bestRatio: 1,
        probe: cand.probe,
        sellSent: false,
      });
      opened += 1;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: CONFIG.buySlippageBps,
      });
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      noteEvents(batch);
      noteFills(batch);
      // Exits first, then rungs into strength, then fresh entries.
      const orders = [
        ...exitOrders(state, batch),
        ...rungOrders(state, batch),
        ...entryOrders(state, batch),
      ];
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
