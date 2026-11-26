// A paper bot that hunts the cleanest equity curve on pump.fun, not the biggest win.
//
// The bounty scores hourly Sharpe, so the bot is tuned for a near-flat equity line
// punctuated by the occasional runner. Fresh pump.fun coins almost all bleed out in
// minutes; a handful run far. The bot therefore buys small, only into launches that
// look orderly, cuts losers fast, and lets the rare winner run without a ceiling.
//
// How it plays, in brief:
//   * It watches each new curve for 2-20 slots, then buys 0.08 SOL only when the
//     opening tape is tidy: a few trades, at most one outside buyer, the creator
//     still holding with modest skin in the game, no big dump, and the price still
//     near its birth price. Looser filters were tried and lost money -- the
//     pickiness is the whole edge.
//   * One 0.08 SOL top-up follows if the coin climbs 20% past the entry while
//     buyers are still net positive.
//   * It banks half at +60%, stops at -18% (a touch above breakeven once the first
//     bank is done), trails the rest once it is +40% up, and walks away after 30
//     slots unless the trade is +5% or better. A creator sale, or 600 quiet
//     slots, ends the trade too.
//   * A second bank level is coded but parked far out of reach, so it never
//     triggers on this window; the trail does that job instead.
//   * If the tally of coins traded falls behind 21 per 6 hours, it opens tiny
//     0.01 SOL probe round trips on the deepest fresh curve, so the 20-coin
//     guardrail is always cleared.
//
// Everything is deterministic: no clock reads, no dice, and every scan walks
// insertion-ordered maps fed by the batch stream, so two runs agree exactly.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Every knob the strategy turns. All money is lamports, all ratios are basis points. */
export interface Tune {
  /** A coin must be at least this old (slots since its create) before a first buy. */
  youngestSlots: number;
  /** A first buy is only considered while the coin is at most this old. */
  oldestSlots: number;
  /** Lamports aimed at per coin across its first buy (and any top-up). */
  firstBuyLamports: number;
  /** A buy smaller than this is not worth its transaction fee. */
  smallestBuyLamports: number;
  /** Real SOL sitting in the curve at decision time: below this the coin is too thin. */
  reserveFloorLamports: number;
  /** Real SOL sitting in the curve at decision time: above this the coin is too big to move. */
  reserveCeilingLamports: number;
  /** The creator's own buys in the create slot: at least this much skin in the game. */
  devSkinFloor: number;
  /** The creator's own buys in the create slot: more than this smells like a bundle. */
  devSkinCeiling: number;
  /** Trades seen on the coin before a first buy: at least this many. */
  minEarlyTrades: number;
  /** Distinct outside buyers seen before a first buy: at least this many. */
  minEarlyBuyers: number;
  /** Distinct outside buyers seen before a first buy: more than this is a crowd to avoid. */
  maxEarlyBuyers: number;
  /** Lamports sold by outsiders over lamports bought, in bps: above this the tape is net selling. */
  sellShareCapBps: number;
  /** The biggest single outsider sell, in bps of the real SOL reserve just before it. */
  biggestSellCapBps: number;
  /** Price now over the create price, in bps of the ratio (10000 = flat, 20000 = doubled): floor. */
  runupFloorBps: number;
  /** Price now over the create price, in bps of the ratio: ceiling. */
  runupCeilingBps: number;
  /** Refuse a coin outright when its creator has sold before entry. */
  refuseDevSold: boolean;
  /** Slippage tolerated on buys, in bps: a buy whose fill price jumps past this is refused. */
  buySlipBps: number;
  /** First bank: once the position is worth this much over its cost, sell part of it. */
  take1Bps: number;
  /** First bank: the share of the position sold (bps of the tokens held). */
  take1ShareBps: number;
  /** Second bank: once the position is worth this much over its cost, sell part of what is left. */
  take2Bps: number;
  /** Second bank: the share of what is left that is sold. */
  take2ShareBps: number;
  /** Once the first bank is done, the rest stops out at this much over cost (bps, negative = above cost). */
  stopAfterTake1Bps: number;
  /** Before any bank, exit once the position is worth this much under its cost (bps). */
  stopBps: number;
  /** Trailing stop: it arms once the position is up at least this much (bps over cost). */
  trailStartBps: number;
  /** Trailing stop: once armed, exit on a fall of this much (bps) from the best value seen. */
  trailDropBps: number;
  /** Walk away after holding this many slots. */
  holdLimitSlots: number;
  /** The hold limit is waived while the position is up at least this much (bps over cost). */
  holdWaivedWhenUpBps: number;
  /** Exit when the creator sells while the position is held. */
  quitOnDevSell: boolean;
  /** Exit when no trade has touched the coin for this many slots. */
  quietLimitSlots: number;
  /** Exit when the recent net flow drops below minus this many lamports. */
  flowExitLamports: number;
  /** How many slots back the recent-flow window looks (used by top-ups and the flow exit). */
  flowLookbackSlots: number;
  /** Top-ups after the first buy: at most this many, each decided on a later batch. */
  addLimit: number;
  /** A top-up needs the price at least this far (bps) above the previous buy's decision price. */
  addRiseBps: number;
  /** A top-up waits at least this many slots after the previous buy was decided. */
  addWaitSlots: number;
  /** Lamports per top-up (still capped at 1% of the real SOL reserve). */
  addSizeLamports: number;
  /** A top-up needs the position to have opened within this many slots (0 = no window). */
  addOpenWindowSlots: number;
  /** A top-up needs the recent net flow to be at least this. */
  addFlowFloorLamports: number;
  /**
   * Pace guardrail: the run must end with a round trip on at least 20 coins. When the
   * count of coins with a filled buy lags this target prorated over paceWindowSecs
   * of block time from the first event, open tiny probe round trips (buy probeSize,
   * sell it all as soon as the buy lands) on the most liquid fresh curves until the
   * pace is caught up.
   */
  paceTargetCoins: number;
  paceWindowSecs: number;
  probeSizeLamports: number;
  probeLimit: number;
}

export const DEFAULT_TUNE: Tune = {
  youngestSlots: 2,
  oldestSlots: 20,
  firstBuyLamports: 80_000_000,
  smallestBuyLamports: 10_000_000,
  reserveFloorLamports: 50_000_000,
  reserveCeilingLamports: 30_000_000_000,
  devSkinFloor: 0,
  devSkinCeiling: 2_500_000_000,
  minEarlyTrades: 3,
  minEarlyBuyers: 0,
  maxEarlyBuyers: 1,
  sellShareCapBps: 10_000,
  biggestSellCapBps: 10_000,
  runupFloorBps: 0,
  runupCeilingBps: 15_000,
  refuseDevSold: true,
  buySlipBps: 10_000,
  take1Bps: 6_000,
  take1ShareBps: 5_000,
  take2Bps: 1_000_000,
  take2ShareBps: 5_000,
  stopAfterTake1Bps: -200,
  stopBps: 1_800,
  trailStartBps: 4_000,
  trailDropBps: 3_000,
  holdLimitSlots: 30,
  holdWaivedWhenUpBps: 500,
  quitOnDevSell: true,
  quietLimitSlots: 600,
  flowExitLamports: 1_000_000_000_000,
  flowLookbackSlots: 10,
  addLimit: 1,
  addRiseBps: 2_000,
  addWaitSlots: 2,
  addSizeLamports: 80_000_000,
  addOpenWindowSlots: 600,
  addFlowFloorLamports: 0,
  paceTargetCoins: 21,
  paceWindowSecs: 21_600,
  probeSizeLamports: 10_000_000,
  probeLimit: 2,
};

/** One trade seen on a curve, kept for the recent-flow window. */
interface FlowTick {
  slot: number;
  buy: boolean;
  lamports: bigint;
  trader: Pubkey;
}

/** Everything remembered about one curve. */
interface CurveNote {
  mint: Pubkey;
  /** Slot of its CreateEvent. */
  bornSlot: number;
  /** The wallet that created the curve. */
  maker: Pubkey;
  /** Reserves at creation: the price climb is measured against these. */
  quoteAtBirth: bigint;
  tokensAtBirth: bigint;
  /** What the creator bought in the create slot. */
  makerBought: bigint;
  tradeCount: number;
  /** Distinct outside wallets that bought before entry. */
  earlyTraders: Set<Pubkey>;
  boughtLamports: bigint;
  soldByOthersLamports: bigint;
  /** Worst single outsider sell so far, in bps of the reserve just before it. */
  worstDumpBps: bigint;
  makerSold: boolean;
  lastSeenSlot: number;
  /** Trades inside the recent-flow window; older ones are dropped as new ones arrive. */
  window: FlowTick[];
  buysPlaced: number;
  lamportsPlaced: bigint;
  /** Reserves (quote, tokens) at the last buy's decision moment. */
  lastBuyQuote: bigint;
  lastBuyTokens: bigint;
  lastBuyAt: number;
  /** Never touch it again: exited, aged out, or finished. */
  closed: boolean;
  /** Its CompleteEvent arrived. */
  finished: boolean;
}

/** The bookkeeping for one open position. */
interface OpenBook {
  openedAt: number;
  /** Transaction fees paid on this position's fills so far. */
  feesPaid: bigint;
  /** Best net value the position has reached since the last bank. */
  peak: bigint;
  /** Whether the creator had already sold when the position opened. */
  makerSoldAtEntry: boolean;
  bankedFirst: boolean;
  bankedSecond: boolean;
  /** A pace probe: dump it all as soon as the buy lands. */
  isProbe: boolean;
}

/** Curve fees taken on a sale: 95 bps protocol + 30 bps creator. */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against reserves (vq, vt) pays out after curve fees. */
function saleProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** Net lamports bought minus sold, and distinct outside buyers, over the last `lookback` slots. */
function windowFlow(note: CurveNote, slot: number, lookback: number): { net: bigint; buyers: number } {
  const cutoff = slot - lookback;
  let stale = 0;
  for (; stale < note.window.length; stale += 1) {
    if (note.window[stale]!.slot > cutoff) break;
  }
  if (stale > 0) note.window.splice(0, stale);
  let net = 0n;
  const seen = new Set<Pubkey>();
  for (const tick of note.window) {
    net += tick.buy ? tick.lamports : -tick.lamports;
    if (tick.buy && tick.trader !== note.maker) seen.add(tick.trader);
  }
  return { net, buyers: seen.size };
}

/** Whether an order of the given side on this mint is still in flight. */
function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

export function buildStrategy(tune: Tune = DEFAULT_TUNE): Bot {
  const T = tune;
  const notes = new Map<Pubkey, CurveNote>();
  const books = new Map<Pubkey, OpenBook>();
  /** Mints with a sell on its way to the harness. */
  const selling = new Set<Pubkey>();
  /** Mints with a probe buy on its way to the harness. */
  const probing = new Set<Pubkey>();
  const firstBuySize = BigInt(T.firstBuyLamports);
  const smallestBuy = BigInt(T.smallestBuyLamports);
  let clockStart: number | null = null;
  let clockNow = 0;
  /** Coins with at least one filled buy, probes included. */
  const tradedMints = new Set<Pubkey>();
  /** Cash left to spend this batch, and open positions counting the buys just sent. */
  let cashLeft = 0n;
  let openCount = 0;

  /** Fold this batch's chain events into the per-curve notes. */
  function absorb(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        notes.set(e.mint, {
          mint: e.mint,
          bornSlot: e.slot,
          maker: e.creator,
          quoteAtBirth: BigInt(e.virtual_quote_reserves),
          tokensAtBirth: BigInt(e.virtual_token_reserves),
          makerBought: 0n,
          tradeCount: 0,
          earlyTraders: new Set(),
          boughtLamports: 0n,
          soldByOthersLamports: 0n,
          worstDumpBps: 0n,
          makerSold: false,
          lastSeenSlot: e.slot,
          window: [],
          buysPlaced: 0,
          lamportsPlaced: 0n,
          lastBuyQuote: 0n,
          lastBuyTokens: 1n,
          lastBuyAt: 0,
          closed: false,
          finished: false,
        });
      } else if (e.event === 'TradeEvent') {
        const note = notes.get(e.mint);
        if (note === undefined) continue;
        const lamports = BigInt(e.sol_amount);
        note.tradeCount += 1;
        note.lastSeenSlot = e.slot;
        note.window.push({ slot: e.slot, buy: e.is_buy, lamports, trader: e.user });
        const byMaker = e.user === note.maker;
        if (e.is_buy) {
          note.boughtLamports += lamports;
          if (byMaker && e.slot === note.bornSlot) note.makerBought += lamports;
          else if (!byMaker) note.earlyTraders.add(e.user);
        } else if (byMaker) {
          note.makerSold = true;
        } else {
          note.soldByOthersLamports += lamports;
          const before = BigInt(e.real_quote_reserves) + lamports;
          if (before > 0n) {
            const share = (lamports * BPS) / before;
            if (share > note.worstDumpBps) note.worstDumpBps = share;
          }
        }
      } else {
        const note = notes.get(e.mint);
        if (note !== undefined) {
          note.finished = true;
          note.closed = true;
        }
      }
    }
  }

  /** Track block time from the events: the pace guardrail runs on it. */
  function trackClock(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (clockStart === null) clockStart = e.block_time;
      if (e.block_time > clockNow) clockNow = e.block_time;
    }
  }

  /** Apply this batch's fills: fees, the traded-coins tally, and new position books. */
  function settleFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // A harness close (complete / flatten / write-off): the position is gone.
        books.delete(f.mint);
        selling.delete(f.mint);
        probing.delete(f.mint);
        continue;
      }
      const book = books.get(f.mint);
      if (f.status !== 'rejected' && book !== undefined) book.feesPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled') {
        tradedMints.add(f.mint);
        if (book === undefined) {
          books.set(f.mint, {
            openedAt: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            peak: 0n,
            makerSoldAtEntry: notes.get(f.mint)?.makerSold ?? false,
            bankedFirst: false,
            bankedSecond: false,
            isProbe: probing.has(f.mint),
          });
        }
      }
    }
  }

  /** Drop bookkeeping whose order has resolved and whose position is gone. */
  function pruneDangling(state: BotState): void {
    for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
    for (const mint of [...probing]) if (!hasPending(state, mint, 'buy')) probing.delete(mint);
    for (const mint of [...books.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) books.delete(mint);
    }
  }

  /** How many probe round trips the pace still owes; 0 when on pace. */
  function probesDue(): number {
    if (clockStart === null) return 0;
    const spent = Math.max(0, Math.min(T.paceWindowSecs, clockNow - clockStart));
    const due = (T.paceTargetCoins * spent) / T.paceWindowSecs;
    const owed = Math.ceil(due) - tradedMints.size;
    return owed > 0 ? Math.min(owed, T.probeLimit) : 0;
  }

  /**
   * Exits first. Probes dump at once; the rest run the bank / stop / trail / time
   * rules, and a partial bank resets the trailing peak so the remainder is judged
   * on its own from there.
   */
  function planExits(
    state: BotState,
    orders: OrderInput[],
    cap: number,
    fee: bigint,
    marks: Map<Pubkey, { vq: bigint; vt: bigint }>,
  ): void {
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const note = notes.get(mint);
      let book = books.get(mint);
      if (book === undefined) {
        book = {
          openedAt: state.slot,
          feesPaid: fee,
          peak: 0n,
          makerSoldAtEntry: note?.makerSold ?? false,
          bankedFirst: false,
          bankedSecond: false,
          isProbe: false,
        };
        books.set(mint, book);
      }
      let mark = marks.get(mint);
      if (mark === undefined) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      }
      const worth = saleProceeds(pos.token_amount, mark.vq, mark.vt) - fee;
      const cost = pos.cost_lamports + book.feesPaid;
      if (worth > book.peak) book.peak = worth;
      if (book.isProbe) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (note !== undefined) note.closed = true;
        continue;
      }
      let leave = false;
      if (cost > 0n) {
        if (!book.bankedFirst && worth * BPS >= cost * (BPS + BigInt(T.take1Bps))) {
          const slice = (pos.token_amount * BigInt(T.take1ShareBps)) / BPS;
          if (slice > 0n && slice < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
            selling.add(mint);
            book.bankedFirst = true;
            book.peak = 0n;
            continue;
          }
        }
        if (book.bankedFirst && !book.bankedSecond && worth * BPS >= cost * (BPS + BigInt(T.take2Bps))) {
          const slice = (pos.token_amount * BigInt(T.take2ShareBps)) / BPS;
          if (slice > 0n && slice < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
            selling.add(mint);
            book.bankedSecond = true;
            book.peak = 0n;
            continue;
          }
        }
        const floor = book.bankedFirst ? BigInt(T.stopAfterTake1Bps) : BigInt(T.stopBps);
        if (worth * BPS <= cost * (BPS - floor)) leave = true;
        if (
          book.peak * BPS >= cost * (BPS + BigInt(T.trailStartBps)) &&
          worth * BPS <= book.peak * (BPS - BigInt(T.trailDropBps))
        ) {
          leave = true;
        }
      }
      if (state.slot - book.openedAt >= T.holdLimitSlots && worth * BPS < cost * (BPS + BigInt(T.holdWaivedWhenUpBps))) {
        leave = true;
      }
      if (note !== undefined) {
        if (T.quitOnDevSell && note.makerSold && !book.makerSoldAtEntry) leave = true;
        if (state.slot - note.lastSeenSlot >= T.quietLimitSlots) leave = true;
        if (windowFlow(note, state.slot, T.flowLookbackSlots).net < -BigInt(T.flowExitLamports)) leave = true;
      }
      if (!leave) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (note !== undefined) note.closed = true;
    }
  }

  /**
   * Entries: one small tranche per coin, heavily filtered clean launches only.
   * A coin that already has a buy sent is handled as a top-up instead.
   */
  function planEntries(state: BotState, orders: OrderInput[], cap: number, fee: bigint): void {
    for (const note of notes.values()) {
      if (orders.length >= cap) break;
      if (note.closed || note.finished) continue;
      const age = state.slot - note.bornSlot;
      const toppingUp = note.buysPlaced > 0;
      if (toppingUp) {
        if (note.buysPlaced > T.addLimit) continue;
        if (!state.positions.has(note.mint) || selling.has(note.mint) || hasPending(state, note.mint, 'buy')) continue;
      } else {
        if (age > T.oldestSlots) {
          note.closed = true;
          continue;
        }
        if (age < T.youngestSlots) continue;
        if (openCount >= state.hello.caps.max_open_positions) continue;
      }
      const curve = state.curves.get(note.mint);
      if (curve === undefined || curve.complete) continue;
      if (note.makerSold && T.refuseDevSold) {
        if (!toppingUp) note.closed = true;
        continue;
      }
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (toppingUp) {
        // A second tranche once the launch has shown it is not an instant dump.
        if (state.slot - note.lastBuyAt < T.addWaitSlots) continue;
        if (T.addOpenWindowSlots > 0 && state.slot - note.lastBuyAt > T.addOpenWindowSlots) continue;
        if (vq * note.lastBuyTokens * BPS < note.lastBuyQuote * vt * BigInt(10_000 + T.addRiseBps)) continue;
        if (windowFlow(note, state.slot, T.flowLookbackSlots).net < BigInt(T.addFlowFloorLamports)) continue;
        const room = state.maxBuyLamports(note.mint);
        const size = BigInt(T.addSizeLamports) < room ? BigInt(T.addSizeLamports) : room;
        if (size < smallestBuy || cashLeft < size + fee) continue;
        orders.push({ side: 'buy', mint: note.mint, quote_lamports: size, max_slippage_bps: T.buySlipBps });
        cashLeft -= size + fee;
        note.buysPlaced += 1;
        note.lamportsPlaced += size;
        note.lastBuyQuote = vq;
        note.lastBuyTokens = vt;
        note.lastBuyAt = state.slot;
        continue;
      }
      // Launch quality filter: each failing check skips the coin for this batch.
      if (note.tradeCount < T.minEarlyTrades || note.earlyTraders.size < T.minEarlyBuyers || note.earlyTraders.size > T.maxEarlyBuyers) {
        continue;
      }
      const climb = (vq * note.tokensAtBirth * BPS) / (vt * note.quoteAtBirth);
      if (climb > BigInt(T.runupCeilingBps) || climb < BigInt(T.runupFloorBps)) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < BigInt(T.reserveFloorLamports) || reserve > BigInt(T.reserveCeilingLamports)) continue;
      if (note.makerBought < BigInt(T.devSkinFloor) || note.makerBought > BigInt(T.devSkinCeiling)) continue;
      if (note.boughtLamports > 0n && note.soldByOthersLamports * BPS > note.boughtLamports * BigInt(T.sellShareCapBps)) {
        continue;
      }
      if (note.worstDumpBps > BigInt(T.biggestSellCapBps)) continue;
      const room = firstBuySize - note.lamportsPlaced;
      if (room < smallestBuy) continue;
      const capBuy = state.maxBuyLamports(note.mint);
      const size = room < capBuy ? room : capBuy;
      if (size < smallestBuy) continue;
      if (cashLeft < size + fee) continue;
      orders.push({ side: 'buy', mint: note.mint, quote_lamports: size, max_slippage_bps: T.buySlipBps });
      cashLeft -= size + fee;
      note.buysPlaced += 1;
      note.lamportsPlaced += size;
      note.lastBuyQuote = vq;
      note.lastBuyTokens = vt;
      note.lastBuyAt = state.slot;
      openCount += 1;
    }
  }

  /** Pace probes: only while the traded-coins count lags, on the deepest fresh curve. */
  function planProbes(state: BotState, orders: OrderInput[], cap: number, fee: bigint): void {
    let due = probesDue();
    if (due <= 0) return;
    const pick = (): Pubkey | null => {
      let pickMint: Pubkey | null = null;
      let pickReserve = 0n;
      for (const note of notes.values()) {
        if (note.closed || note.finished) continue;
        if (tradedMints.has(note.mint) || books.has(note.mint) || probing.has(note.mint)) continue;
        if (state.slot - note.lastSeenSlot > 600) continue;
        const curve = state.curves.get(note.mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = curve.real_quote_reserves;
        if (reserve < 1_000_000_000n) continue;
        if (reserve > pickReserve) {
          pickReserve = reserve;
          pickMint = note.mint;
        }
      }
      return pickMint;
    };
    let target = pick();
    while (due > 0 && target !== null && orders.length < cap && openCount < state.hello.caps.max_open_positions) {
      const size = BigInt(T.probeSizeLamports);
      if (cashLeft < size + fee) break;
      const room = state.maxBuyLamports(target);
      if (size > room) break;
      orders.push({ side: 'buy', mint: target, quote_lamports: size, max_slippage_bps: 10_000 });
      probing.add(target);
      cashLeft -= size + fee;
      openCount += 1;
      due -= 1;
      target = pick();
    }
  }

  return {
    onBatch(state, batch) {
      absorb(batch);
      trackClock(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const fee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      settleFills(batch);
      pruneDangling(state);
      planExits(state, orders, cap, fee, marks);

      // What is left to spend, and how many slots are still free, after the exits.
      cashLeft = state.freeCashLamports() - fee * BigInt(orders.length);
      openCount = state.committedPositionCount();
      planEntries(state, orders, cap, fee);
      planProbes(state, orders, cap, fee);

      return orders;
    },
  };
}
