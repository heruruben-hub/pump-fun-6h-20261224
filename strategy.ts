// Mature-curve tape momentum for the pump.fun 6h paper sprint.
//
// The harness speaks agent-fun/replay/v2: one hello, then a batch per slot,
// and this bot answers every batch with its orders for that slot. Everything
// here is a pure function of the batches seen so far -- no clock, no network,
// no randomness -- so two executions produce identical orders.
//
// Idea, learned from earlier editions of this template: fresh curves are
// mostly noise and rug bait, and pyramiding into a winner was the biggest
// loss source. So this bot only buys coins whose bonding curve is already
// mature (real SOL reserve well above launch), only when the recent tape
// shows broad, buy-heavy momentum, always for one flat small stake, and
// never twice on the same coin. Exits are mechanical: creator sell, tight
// trailing stop off the peak mark, hard stop, fade, or a time cap. The flat
// stake plus the never-rebuy rule also paces the guardrail of a round trip
// of at least 0.01 SOL on at least 20 distinct coins; if the slot clock says
// we are behind that pace, the entry bar relaxes step by step instead of
// forcing bad trades early.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Flat stake: big enough that a round trip clears the 0.01 SOL guardrail
// with room, small enough that five concurrent losers barely dent 10 SOL.
const STAKE = 70_000_000n; // 0.07 SOL, capped at 90% of the order-size cap
const MIN_STAKE = 15_000_000n; // never enter below 0.015 SOL

// A curve counts as proven once strangers have put a few SOL of real
// reserve into it, but the momentum worth riding is early: past ~25 SOL
// of reserve the easy part of the move is usually over. The stake is
// capped at 90% of the 100 bps-of-reserve order cap on smaller curves.
const MIN_REAL_RESERVE = 2n * SOL;
const MAX_REAL_RESERVE = 25n * SOL; // near completion the curve is exhausted

// Tape window, in slots, over which momentum is measured.
const TAPE_SLOTS = 180;
const QUIET_SLOTS = 900; // no trades for this long on a holding -> fade exit

// Exit rules, as ratios of current mark value to cost.
const HARD_STOP = 0.88;
const TRAIL_ARM = 1.1; // trailing stop only arms after +10%
const TRAIL_GIVEBACK = 0.09; // exit 9% below the peak mark ratio
const TAKE_PROFIT = 1.8;
const SOFT_HOLD_SLOTS = 4200; // past this, keep only clear winners
const HARD_HOLD_SLOTS = 6500;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number; // SOL amount of the print, as a float for scoring
  user: string;
  creatorSell: boolean;
}

interface CoinWatch {
  creator: string | null;
  tape: TapePrint[];
  priceThen: { slot: number; price: number }[];
  lastTradeSlot: number;
  creatorSoldSlot: number; // last slot the creator sold, -1 if never
}

interface HoldingNote {
  entrySlot: number;
  peakRatio: number;
  creatorAtEntry: string | null;
}

export function createBot(): Bot {
  const watch = new Map<string, CoinWatch>();
  const traded = new Set<string>(); // mints already bought: never rebuy
  const notes = new Map<string, HoldingNote>();
  let startSlot = -1;
  let roundTrips = 0;
  let lastEntrySlot = -100000;
  let entriesMade = 0;
  const closedMints = new Set<string>();

  function watchFor(mint: string): CoinWatch {
    let w = watch.get(mint);
    if (!w) {
      w = { creator: null, tape: [], priceThen: [], lastTradeSlot: -1, creatorSoldSlot: -1 };
      watch.set(mint, w);
    }
    return w;
  }

  // Mark price in lamports per token unit, from the virtual reserves.
  function markPrice(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  // How far behind the 20-coin pace we are. A 6h window is roughly 54k
  // slots; the dev sample may run shorter, so urgency also grows simply
  // with slots elapsed while few coins are done. 0 = relaxed, 2 = urgent.
  function urgency(slot: number): number {
    const done = closedMints.size + notes.size;
    if (done >= 22) return 0;
    const elapsed = slot - startSlot;
    if (elapsed > 30000 && done < 16) return 2;
    if (elapsed > 16000 && done < 12) return 2;
    if (elapsed > 9000 && done < 7) return 1;
    if (elapsed > 20000 && done < 18) return 1;
    return 0;
  }

  return {
    onHello(state: BotState) {
      // hello carries capital and caps; the strategy sizes off constants
      // tuned to the published 10 SOL / 5 position / 100 bps setup, but
      // never stakes more than a tenth of the starting capital.
      void state;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      // ---- ingest this batch's events into the tape -------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          watchFor(e.mint).creator = e.creator;
          continue;
        }
        if (e.event !== 'TradeEvent') continue;
        const w = watchFor(e.mint);
        if (!w.creator) w.creator = e.creator;
        const creatorSell = !e.is_buy && e.user === e.creator;
        if (creatorSell) w.creatorSoldSlot = slot;
        w.tape.push({
          slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          user: e.user,
          creatorSell,
        });
        w.lastTradeSlot = slot;
        touched.add(e.mint);
        const price = markPrice(state, e.mint);
        if (price > 0) {
          const last = w.priceThen[w.priceThen.length - 1];
          if (!last || slot - last.slot >= 15) w.priceThen.push({ slot, price });
        }
      }
      // Prune stale tape so memory stays bounded over a long window.
      for (const mint of touched) {
        const w = watch.get(mint)!;
        while (w.tape.length && slot - w.tape[0].slot > TAPE_SLOTS) w.tape.shift();
        while (w.priceThen.length && slot - w.priceThen[0].slot > TAPE_SLOTS + 60) w.priceThen.shift();
      }
      // Count completed round trips from our own sell fills.
      for (const f of batch.fills) {
        if (f.side === 'sell' && f.status === 'filled') {
          closedMints.add(f.mint);
          notes.delete(f.mint);
        }
      }
      roundTrips = closedMints.size;

      const pendingMints = new Set<string>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // ---- exits first: free the position slots before entries --------
      for (const [mint, holding] of state.positions) {
        if (pendingMints.has(mint)) continue;
        let note = notes.get(mint);
        if (!note) {
          note = { entrySlot: slot, peakRatio: 1, creatorAtEntry: watch.get(mint)?.creator ?? null };
          notes.set(mint, note);
        }
        const price = markPrice(state, mint);
        if (price <= 0 || holding.cost_lamports === 0n) continue;
        // Approximate net ratio: mark value less ~1.5% for curve fees and
        // the price impact of selling into the curve.
        const ratio = (Number(holding.token_amount) * price * 0.985) / Number(holding.cost_lamports);
        if (ratio > note.peakRatio) note.peakRatio = ratio;
        const held = slot - note.entrySlot;
        const w = watch.get(mint);
        const creatorDumped = w !== undefined && w.creatorSoldSlot >= note.entrySlot;
        const faded = w !== undefined && w.lastTradeSlot > 0 && slot - w.lastTradeSlot > QUIET_SLOTS;

        let exit = false;
        if (creatorDumped) exit = true;
        else if (ratio >= TAKE_PROFIT) exit = true;
        else if (ratio <= HARD_STOP) exit = true;
        else if (note.peakRatio >= TRAIL_ARM && ratio <= note.peakRatio * (1 - TRAIL_GIVEBACK)) exit = true;
        else if (faded && held > 300) exit = true;
        else if (held > HARD_HOLD_SLOTS) exit = true;
        else if (held > SOFT_HOLD_SLOTS && ratio < 1.04) exit = true;

        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 2500,
          });
          pendingMints.add(mint);
        }
      }

      // ---- entries: mature curve + broad buy-heavy tape ---------------
      const maxPositions = state.hello.caps.max_open_positions;
      let slotsFree = maxPositions - state.committedPositionCount() + orders.filter((o) => o.side === 'sell').length;
      // A sell decided this batch does not free its slot until it fills,
      // so be conservative: only count truly free slots for entries.
      slotsFree = maxPositions - state.committedPositionCount();
      if (slotsFree <= 0) return orders;
      // Pace entries: fees are ~2.5% round trip, so churn is the enemy.
      // One new coin per 500 slots, and stop opening after 48 coins --
      // the 20-coin guardrail is long met by then.
      if (entriesMade >= 48) return orders;
      if (slot - lastEntrySlot < 500 && urgency(slot) === 0) return orders;

      const urg = urgency(slot);
      // Entry bar by urgency: [min buy SOL in tape, min distinct buyers,
      // min buy/sell volume ratio, min price rise over the tape window].
      const bar =
        urg === 2
          ? { buySol: 1.2, buyers: 4, ratio: 1.6, rise: 0.01 }
          : urg === 1
            ? { buySol: 2.5, buyers: 6, ratio: 2.2, rise: 0.025 }
            : { buySol: 2.0, buyers: 6, ratio: 2.5, rise: 0.02 };

      interface Candidate { mint: string; score: number; stake: bigint }
      const candidates: Candidate[] = [];

      for (const mint of touched) {
        if (traded.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
        if (curve.real_quote_reserves > MAX_REAL_RESERVE) continue;
        const w = watch.get(mint)!;
        if (w.creatorSoldSlot >= 0 && slot - w.creatorSoldSlot < 1200) continue;

        let buySol = 0;
        let sellSol = 0;
        let biggestSell = 0;
        const buyers = new Set<string>();
        for (const t of w.tape) {
          if (t.buy) {
            buySol += t.sol;
            buyers.add(t.user);
          } else {
            sellSol += t.sol;
            if (t.sol > biggestSell) biggestSell = t.sol;
          }
        }
        if (buySol < bar.buySol || buyers.size < bar.buyers) continue;
        if (sellSol > 0 && buySol / sellSol < bar.ratio) continue;
        if (biggestSell > buySol * 0.6) continue; // one whale exiting

        // Price must actually be rising over the tape window, not just
        // churning: compare the oldest kept mark with the current one.
        const priceNow = markPrice(state, mint);
        const old = w.priceThen[0];
        if (!old || priceNow <= 0) continue;
        const rise = priceNow / old.price - 1;
        if (rise < bar.rise || rise > 0.9) continue; // >90% in window = chasing

        const cap = state.maxBuyLamports(mint);
        let stake = STAKE;
        const capStake = (cap * 90n) / 100n;
        if (stake > capStake) stake = capStake;
        if (stake < MIN_STAKE) continue;
        if (stake > state.freeCashLamports() / 2n) continue;

        // Score favours broad, strong, not-yet-vertical momentum on a
        // deeper curve (more reserve = less slippage on the way out).
        const depth = Number(curve.real_quote_reserves) / 1e9;
        const score =
          Math.min(buySol, 12) * 1.0 +
          buyers.size * 0.35 +
          Math.min(rise, 0.5) * 8 +
          Math.min(depth, 60) * 0.03 -
          sellSol * 0.8;
        candidates.push({ mint, score, stake });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= 8) break;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stake,
          max_slippage_bps: 900,
        });
        traded.add(c.mint);
        notes.set(c.mint, {
          entrySlot: slot,
          peakRatio: 1,
          creatorAtEntry: watch.get(c.mint)?.creator ?? null,
        });
        slotsFree -= 1;
        entriesMade += 1;
        lastEntrySlot = slot;
        break; // at most one fresh entry per batch
      }

      void roundTrips;
      return orders;
    },
  };
}
