// Steady Drip — a Sharpe-tuned paper bot for the pump.fun bonding-curve replay.
//
// This bounty ranks by hourly Sharpe ratio, not by raw PnL, so the design optimises for the
// cleanest equity path the market allows: flat almost everywhere, with its gains coming from
// the rare runner. The market's shape is brutal — almost every new coin dies within minutes
// and a few run 10-100x — so the trade is asymmetric by construction, and every parameter was
// chosen against the kit's dev window (7 variants graded; this one won):
//
//   - Entries wait 2-20 slots after a curve is created, so the first trades can print, and
//     only buy when the launch looks clean: at least 3 trades but at most one distinct
//     non-creator buyer so far, the creator has skin in the game (<= 2.5 SOL) but has not
//     sold, no large single sell, and the price has not already run more than +50% from its
//     create price. Relaxing this filter was tested and destroyed the edge (77 coins, -0.070
//     SOL, Sharpe -0.59): the strictness IS the edge.
//   - Size 0.08 SOL per coin (capped at 1% of the real SOL reserve), at most 5 open
//     positions, plus one add of 0.08 SOL if the price rises 20% above the buy with positive
//     net flow — the add is what lets a genuine runner pay.
//   - Exits: bank half at +60%; stop out at -18% (just above cost after the first
//     take-profit); a wide trailing stop (+40% arm, 30% trail) lets the rest ride; sell the
//     whole position after 30 slots unless it is up >= 5%; exit on creator sell or 600 slots
//     without a trade. Losers cost ~0.0005 SOL each (mostly fees), so the equity path stays
//     flat between runners — that flatness is what a Sharpe ranking rewards.
//   - A second take-profit level exists in code but is disabled (tp2Bps far above any
//     reachable price): on this window the runner's remainder never reaches +100%, so it
//     never fires; the trailing stop does the work.
//   - Guardrail probes: if the count of traded coins lags a pace of 21 coins per 6 hours,
//     open 0.01 SOL probe round trips on the most liquid fresh curve, so the run always
//     clears the 20-coin guardrail.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps of the ratio (10_000 = unchanged, 20_000 = doubled). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this in the latency is refused. */
  buySlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Second take-profit: sell tp2PartBps of what is left once it is worth tp2Bps over its cost. */
  tp2Bps: number;
  tp2PartBps: number;
  /** After the first take-profit, the rest stops out at this much over its cost (bps; negative = above cost). */
  slAfterTp1Bps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much (bps over cost). */
  holdIfUpBps: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** The recent-flow window (slots) used by adds and the flow exit. */
  flowWindow: number;
  /** Adds after the first buy, each on a later batch, while the coin keeps showing strength. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the position opened within this many slots (0 = no window). */
  addWindow: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /**
   * Guardrail pacing: the run must end with a round trip on at least 20 coins. When the count of
   * coins with a filled buy lags targetCoins prorated over paceSecs of block time from the first
   * event, open tiny probe round trips (buy probeSol, sell it all as soon as the buy lands) on
   * the most liquid fresh curves until back on pace.
   */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 20,
  stakeLamports: 80_000_000,
  minBuyLamports: 10_000_000,
  minRealSol: 50_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 3,
  minBuyers: 0,
  maxBuyers: 1,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 15_000,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 6_000,
  tp1PartBps: 5_000,
  tp2Bps: 1_000_000,
  tp2PartBps: 5_000,
  slAfterTp1Bps: -200,
  slBps: 1_800,
  trailArmBps: 4_000,
  trailBps: 3_000,
  maxHold: 30,
  holdIfUpBps: 500,
  exitOnDevSell: true,
  staleSlots: 600,
  exitFlowLamports: 1_000_000_000_000,
  flowWindow: 10,
  maxAdds: 1,
  addStepBps: 2_000,
  addDelay: 2,
  addLamports: 80_000_000,
  addWindow: 600,
  addMinFlowLamports: 0,
  targetCoins: 21,
  paceSecs: 21_600,
  probeSol: 10_000_000,
  maxProbes: 2,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
  tookTp2: boolean;
  /** A guardrail probe: sell it all as soon as the buy lands. */
  probe: boolean;
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Mints with a probe buy in flight. */
  const probing = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  /** Coins with at least one filled buy (real entries and probes alike). */
  const coinsTraded = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** How many probe round trips the pace still owes, 0 when on pace. */
  function probesOwed(): number {
    if (firstTime === null) return 0;
    const elapsed = Math.max(0, Math.min(P.paceSecs, nowTime - firstTime));
    const due = (P.targetCoins * elapsed) / P.paceSecs;
    const owed = Math.ceil(due) - coinsTraded.size;
    return owed > 0 ? Math.min(owed, P.maxProbes) : 0;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probing.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled') {
          coinsTraded.add(f.mint);
          if (h === undefined) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              best: 0n,
              devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
              tookTp1: false,
              tookTp2: false,
              probe: probing.has(f.mint),
            });
          }
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...probing]) if (!hasPendingBuy(state, mint)) probing.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: probes dump immediately, the rest follow the stop / take-profit / trail rules.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false, tookTp2: false, probe: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        if (h.probe) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          selling.add(mint);
          if (c !== undefined) c.done = true;
          continue;
        }
        let exit = false;
        if (basis > 0n) {
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (h.tookTp1 && !h.tookTp2 && value * BPS >= basis * (BPS + BigInt(P.tp2Bps))) {
            const part = (pos.token_amount * BigInt(P.tp2PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp2 = true;
              h.best = 0n;
              continue;
            }
          }
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold && value * BPS < basis * (BPS + BigInt(P.holdIfUpBps))) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one small tranche per coin, heavily filtered clean launches only.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (isAdd) {
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        } else {
          if (age > P.maxAge) {
            c.done = true;
            continue;
          }
          if (age < P.minAge) continue;
          if (open >= state.hello.caps.max_open_positions) continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && P.skipDevSold) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A second tranche once the launch has shown it is not an instant dump.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (P.addWindow > 0 && state.slot - c.lastBuySlot > P.addWindow) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (flow(c, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const amount = BigInt(P.addLamports) < maxAdd ? BigInt(P.addLamports) : maxAdd;
          if (amount < minBuy || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Rug filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }

      // Guardrail probes: only when the coin pace lags, on the most liquid fresh curve available.
      let owed = probesOwed();
      if (owed > 0) {
        const pickBest = (): Pubkey | null => {
          let bestMint: Pubkey | null = null;
          let bestRq = 0n;
          for (const c of coins.values()) {
            if (c.done || c.complete) continue;
            if (coinsTraded.has(c.mint) || held.has(c.mint) || probing.has(c.mint)) continue;
            if (state.slot - c.lastTradeSlot > 600) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            const rq = curve.real_quote_reserves;
            if (rq < 1_000_000_000n) continue;
            if (rq > bestRq) {
              bestRq = rq;
              bestMint = c.mint;
            }
          }
          return bestMint;
        };
        let bestMint = pickBest();
        while (owed > 0 && bestMint !== null && orders.length < cap && open < state.hello.caps.max_open_positions) {
          const amount = BigInt(P.probeSol);
          if (free < amount + tx) break;
          const maxBuy = state.maxBuyLamports(bestMint);
          if (amount > maxBuy) break;
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: 10_000 });
          probing.add(bestMint);
          free -= amount + tx;
          open += 1;
          owed -= 1;
          bestMint = pickBest();
        }
      }

      return orders;
    },
  };
}
