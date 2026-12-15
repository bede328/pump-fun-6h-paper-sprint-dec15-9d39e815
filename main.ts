// Violent-flow scout + winner ladder (pumpfun-replay/v2).
//
// Idea: take a SMALL first position the moment violent, broad demand shows up
// (several large buys from distinct wallets inside a few slots, reserve in a
// mid band so the curve is proven but not yet extended). That scout buys
// breadth and early winner exposure cheaply. Capital only scales into a coin
// after it has proven itself: ladder adds require the position to be well in
// profit AND fresh large-buy demand still arriving, with a hard per-coin cost
// cap. Losers are cut fast (tight stop, stagnation timeout) to free one of the
// few position slots for the next candidate; winners are harvested in stages
// and trailed. An equity drawdown breaker pauses new scouts while the account
// is deep under its peak. Buys use tight slippage (limit-style): if the price
// ran away during the latency, the fill is refused instead of chasing.
//
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable parameters (swept on the dev window, kept round for the final) ----
const CFG = {
  // violent-flow trigger
  trigBuySol: 2.4, // a "large" buy
  trigCount: 2, // large buys needed
  trigWindow: 7, // slots
  trigVolSol: 5.5, // total buy volume in window
  reserveMin: 10, // real SOL reserve band (anti-chase / proven curve)
  reserveMax: 35,
  sellRatioMax: 0.15, // sell share of window volume
  maxAgeSlots: 200, // only fresh launches (age since CreateEvent)
  bigMaxMin: 0, // largest single buy in window must reach this (SOL)
  // entry
  entryFrac: 0.045, // of equity
  entryCapFrac: 1.0, // of the 1%-of-reserve order cap
  armSlots: 14, // how long a trigger stays actionable (slippage retries)
  chaseMax: 1.03, // retry only while price <= trigger price * this
  buySlipBps: 60,
  // winner ladder adds
  addR: 1.35, // position value / cost needed before adding
  addFrac: 0.08, // of equity per add
  addCapFrac: 1.0,
  addCostCapFrac: 0.22, // max total cost per coin, of equity
  addCostCapMin: 1.1, // SOL floor for the per-coin cap
  addMax: 10,
  addInterval: 4, // slots between adds on one coin
  addDemandSol: 2.0, // fresh large-buy demand: one buy >= this in last slots
  addDemandWindow: 6,
  addPeakFrac: 0.90, // price must be >= this * peak price since entry
  // exits
  stopR: 0.96, // hard stop on value/cost
  staleSlots: 450, // stagnation timeout...
  staleR: 1.08, // ...if not at least this profitable
  maxHoldSlots: 4000, // absolute timeout unless strongly winning
  maxHoldR: 1.6,
  harvest1R: 1.7,
  harvest1Frac: 0.35,
  harvest2R: 2.8,
  harvest2Frac: 0.4,
  trailStartR: 1.45, // trailing stop arms at this peak ratio
  trailFrac: 0.72, // exit when r <= peakR * this
  trailTightR: 2.5, // above this peak, trail tighter
  trailTightFrac: 0.8,
  sellSlipBps: 1200, // exits must fill even in a dump
  harvestSlipBps: 600,
  // risk / rotation
  ddPause: 0.28, // pause new scouts beyond this drawdown from peak equity
  ddResume: 0.18,
  cooldownStop: 600,
  cooldownProfit: 200,
  cooldownStale: 300,
  maxEntriesPerMint: 3,
};

interface Trade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface MintInfo {
  trades: Trade[]; // recent window only
  lastSlot: number;
  price: number; // virtual quote / virtual token, SOL per token (scaled)
  peakPrice: number;
}

interface PosInfo {
  entrySlot: number;
  peakR: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  harvested1: boolean;
  harvested2: boolean;
  exitReason: string; // set when a full exit is sent
  lastR: number;
}

interface Armed {
  expiry: number;
  price: number;
  score: number;
}

const mints = new Map<string, MintInfo>();
const posInfo = new Map<string, PosInfo>();
const armed = new Map<string, Armed>();
const cooldownUntil = new Map<string, number>();
const entryCount = new Map<string, number>();

let peakEquity = 0;
let ddPaused = false;
let ddPausedUntil = 0;
let firstSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** Estimated SOL received for selling `tokens` now, curve fees included. */
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return (gross * 0.9875) / SOL; // ~95+30 bps curve fees
}

function equityOf(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) eq += sellValue(state, mint, h.token_amount);
  return eq;
}

function windowStats(info: MintInfo, slot: number, window: number) {
  let buyVol = 0;
  let sellVol = 0;
  let bigBuys = 0;
  let bigMax = 0;
  const bigBuyers = new Set<string>();
  const buyers = new Set<string>();
  for (const t of info.trades) {
    if (t.slot <= slot - window) continue;
    if (t.buy) {
      buyVol += t.sol;
      buyers.add(t.user);
      if (t.sol >= CFG.trigBuySol) {
        bigBuys++;
        if (t.sol > bigMax) bigMax = t.sol;
        bigBuyers.add(t.user);
      }
    } else {
      sellVol += t.sol;
    }
  }
  return { buyVol, sellVol, bigBuys, bigMax, bigBuyers: bigBuyers.size, buyers: buyers.size };
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = Number(state.txFeeLamports()) / SOL;

    // ---- ingest events into per-mint recent-trade windows ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let info = mints.get(e.mint);
      if (!info) {
        info = { trades: [], lastSlot: slot, price: 0, peakPrice: 0 };
        mints.set(e.mint, info);
      }
      info.lastSlot = slot;
      info.trades.push({
        slot,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        buy: e.is_buy,
        user: e.user,
      });
      // prune trades older than the widest window we query
      const keep = Math.max(CFG.trigWindow, CFG.addDemandWindow) + 2;
      let drop = 0;
      while (drop < info.trades.length && info.trades[drop].slot <= slot - keep) drop++;
      if (drop > 0) info.trades.splice(0, drop);
      touched.add(e.mint);
    }
    for (const mint of touched) {
      const info = mints.get(mint)!;
      const p = priceOf(state, mint);
      if (p > 0) {
        info.price = p;
        if (p > info.peakPrice) info.peakPrice = p;
      }
    }

    // ---- pending order bookkeeping ----
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // ---- position lifecycle: new positions, closed positions ----
    for (const mint of [...posInfo.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        const pi = posInfo.get(mint)!;
        const cd =
          pi.exitReason === 'stop'
            ? CFG.cooldownStop
            : pi.exitReason === 'profit'
              ? CFG.cooldownProfit
              : CFG.cooldownStale;
        cooldownUntil.set(mint, slot + cd);
        posInfo.delete(mint);
      }
    }
    for (const mint of state.positions.keys()) {
      if (!posInfo.has(mint)) {
        posInfo.set(mint, {
          entrySlot: slot,
          peakR: 1,
          peakPrice: priceOf(state, mint),
          adds: 0,
          lastAddSlot: -1000,
          harvested1: false,
          harvested2: false,
          exitReason: '',
          lastR: 1,
        });
        entryCount.set(mint, (entryCount.get(mint) ?? 0) + 1);
        armed.delete(mint);
      }
    }

    const equity = equityOf(state);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (!ddPaused && dd > CFG.ddPause) {
      ddPaused = true;
      ddPausedUntil = slot + 2500; // hard timeout: a pause must never deadlock
    }
    if (ddPaused && (dd < CFG.ddResume || slot >= ddPausedUntil || state.positions.size === 0)) {
      ddPaused = false;
      if (dd >= CFG.ddResume) peakEquity = equity; // re-base after a timed-out pause
    }

    let freeCash = Number(state.freeCashLamports()) / SOL;

    const tryBuy = (mint: string, sol: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(sol, cap);
      if (amount < 0.02) return false;
      if (freeCash < amount + txFee + 0.01) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: CFG.buySlipBps,
      });
      freeCash -= amount + txFee;
      pendingBuy.add(mint);
      return true;
    };

    // ---- exits and adds for held positions ----
    for (const [mint, h] of state.positions) {
      const pi = posInfo.get(mint)!;
      const cost = Number(h.cost_lamports) / SOL;
      const value = sellValue(state, mint, h.token_amount);
      const r = cost > 0 ? value / cost : 1;
      pi.lastR = r;
      if (r > pi.peakR) pi.peakR = r;
      const p = priceOf(state, mint);
      if (p > pi.peakPrice) pi.peakPrice = p;
      if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue;
      const age = slot - pi.entrySlot;

      let exitReason = '';
      if (r < CFG.stopR) exitReason = 'stop';
      else if (reserveOf(state, mint) < 5 && age > 30) exitReason = 'stop';
      else if (pi.peakR >= CFG.trailStartR) {
        const frac = pi.peakR >= CFG.trailTightR ? CFG.trailTightFrac : CFG.trailFrac;
        if (r <= pi.peakR * frac) exitReason = 'profit';
      }
      if (!exitReason && age > CFG.staleSlots && r < CFG.staleR) exitReason = 'stale';
      if (!exitReason && age > CFG.maxHoldSlots && r < CFG.maxHoldR) exitReason = 'stale';

      if (exitReason) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: h.token_amount,
          max_slippage_bps: CFG.sellSlipBps,
        });
        pi.exitReason = exitReason;
        pendingSell.add(mint);
        continue;
      }

      // staged harvest
      let harvestFrac = 0;
      if (!pi.harvested1 && r >= CFG.harvest1R) {
        harvestFrac = CFG.harvest1Frac;
        pi.harvested1 = true;
      } else if (!pi.harvested2 && r >= CFG.harvest2R) {
        harvestFrac = CFG.harvest2Frac;
        pi.harvested2 = true;
      }
      if (harvestFrac > 0) {
        const tokens = (h.token_amount * BigInt(Math.round(harvestFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: CFG.harvestSlipBps,
          });
          pendingSell.add(mint);
          continue;
        }
      }

      // winner ladder add: proven profit + fresh violent demand + near peak
      if (
        !ddPaused &&
        r >= CFG.addR &&
        pi.adds < CFG.addMax &&
        slot - pi.lastAddSlot >= CFG.addInterval &&
        !pendingBuy.has(mint)
      ) {
        const info = mints.get(mint);
        const freshDemand = info
          ? info.trades.some(
              (t) => t.buy && t.sol >= CFG.addDemandSol && t.slot > slot - CFG.addDemandWindow,
            )
          : false;
        const nearPeak = pi.peakPrice <= 0 || p >= pi.peakPrice * CFG.addPeakFrac;
        const costCap = Math.max(CFG.addCostCapMin, CFG.addCostCapFrac * equity);
        if (freshDemand && nearPeak && cost < costCap) {
          const cap = (Number(state.maxBuyLamports(mint)) / SOL) * CFG.addCapFrac;
          const want = Math.min(CFG.addFrac * equity, cap, costCap - cost);
          if (want >= 0.03 && tryBuy(mint, want)) {
            pi.adds++;
            pi.lastAddSlot = slot;
          }
        }
      }
    }

    // ---- triggers on touched mints ----
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      if ((entryCount.get(mint) ?? 0) >= CFG.maxEntriesPerMint) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = reserveOf(state, mint);
      const info = mints.get(mint)!;
      const w = windowStats(info, slot, CFG.trigWindow);
      const total = w.buyVol + w.sellVol;
      const sellRatio = total > 0 ? w.sellVol / total : 1;
      let score = 0;
      if (
        reserve >= CFG.reserveMin &&
        reserve <= CFG.reserveMax &&
        w.bigBuys >= CFG.trigCount &&
        w.bigBuyers >= 2 &&
        w.buyVol >= CFG.trigVolSol &&
        w.bigMax >= CFG.bigMaxMin &&
        (curve.created_slot === null || slot - curve.created_slot <= CFG.maxAgeSlots) &&
        sellRatio <= CFG.sellRatioMax
      ) {
        score = w.buyVol + 2 * w.bigBuys;
      }
      if (score > 0) {
        const prev = armed.get(mint);
        armed.set(mint, {
          expiry: slot + CFG.armSlots,
          price: prev && prev.expiry > slot ? Math.min(prev.price, info.price) : info.price,
          score: Math.max(score, prev?.score ?? 0),
        });
      }
    }

    // ---- entries from armed candidates ----
    if (!ddPaused) {
      // prune expired
      for (const [mint, a] of armed) if (a.expiry < slot) armed.delete(mint);
      const committed = new Set<string>(state.positions.keys());
      for (const m of pendingBuy) committed.add(m);
      let slots = state.hello.caps.max_open_positions - committed.size;

      if (slots > 0 && armed.size > 0) {
        // only scan when something changed: a touched armed mint, a freed slot,
        // or a rejection retry (armed mint with no pending buy)
        const candidates = [...armed.entries()]
          .filter(([mint]) => !state.positions.has(mint) && !pendingBuy.has(mint))
          .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1));
        for (const [mint, a] of candidates) {
          if (slots <= 0 || orders.length >= maxOrders) break;
          if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) {
            armed.delete(mint);
            continue;
          }
          const reserve = reserveOf(state, mint);
          if (reserve < CFG.reserveMin - 2 || reserve > CFG.reserveMax + 6) continue;
          const p = priceOf(state, mint);
          if (a.price > 0 && p > a.price * CFG.chaseMax) continue;
          const frac = CFG.entryFrac;
          const cap = (Number(state.maxBuyLamports(mint)) / SOL) * CFG.entryCapFrac;
          const want = Math.min(frac * equity, cap);
          if (want < 0.03) continue;
          if (tryBuy(mint, want)) slots--;
        }
      }
    }

    // ---- occasional cleanup of dead mint info ----
    if (slot % 2000 === 0) {
      for (const [mint, info] of mints) {
        if (slot - info.lastSlot > 4000 && !state.positions.has(mint)) mints.delete(mint);
      }
    }

    return orders;
  },
});
