// Dip-reversion two-tier paper bot for agent-fun/replay/v2 (hello / batch / orders).
//
// Tier A buys mature bonding curves that dipped 10-28% from their recent peak while
// buy flow is present and the fall is stabilising; Tier B spends small filler trades
// on liquid coins so the 20-coin round-trip guardrail is met with margin. Exits:
// hard stop, trailing stop, take profit, stale/time/dead stops, per-coin cooldown.
// Deterministic: no clock, no environment, no randomness; every decision is a pure
// function of the batches seen so far.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Tunable strategy parameters (re-tuned on the kit dev window).
const P = {
  tierASol: 0.1,
  tierBSol: 0.015,
  minRealSolA: 25,
  minRealSolB: 6,
  dipMin: 0.14,
  dipMax: 0.3,
  peakWindow: 150,
  flowWindow: 60,
  flowRatio: 1.5,
  minBuys: 3,
  entryGapSlots: 150,
  stopRatio: 0.9,
  takeRatio: 1.35,
  trailArm: 1.05,
  trailGive: 0.96,
  maxHoldSlots: 2500,
  staleSlots: 900,
  staleRatio: 1.0,
  deadSlots: 800,
  cooldownSlots: 1200,
  fillerHoldSlots: 140,
  guardrailCoins: 26,
  slippageBps: 800,
};

interface Coin {
  hist: { slot: number; price: number }[];
  flows: { slot: number; buy: number; sell: number }[];
  lastTradeSlot: number;
  trades: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tier: 'A' | 'B';
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const tradedCoins = new Set<string>();
const pendingSell = new Set<string>();
const pendingBuyTier = new Map<string, 'A' | 'B'>();
let lastTierAEntrySlot = -1_000_000;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { hist: [], flows: [], lastTradeSlot: -1, trades: 0 };
    coins.set(mint, c);
  }
  return c;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const c = coinOf(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    const last = c.hist[c.hist.length - 1];
    if (last && last.slot === e.slot) last.price = price;
    else c.hist.push({ slot: e.slot, price });
    while (c.hist.length > 2 && c.hist[0].slot < batch.slot - 900) c.hist.shift();
    const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
    c.flows.push({ slot: e.slot, buy: e.is_buy ? sol : 0, sell: e.is_buy ? 0 : sol });
    while (c.flows.length > 2 && c.flows[0].slot < batch.slot - 300) c.flows.shift();
    c.lastTradeSlot = e.slot;
    c.trades += 1;
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      pendingSell.delete(f.mint);
      pendingBuyTier.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      tradedCoins.add(f.mint);
      held.set(f.mint, {
        entrySlot: f.slot,
        peakRatio: 1,
        tier: pendingBuyTier.get(f.mint) ?? 'A',
      });
      pendingBuyTier.delete(f.mint);
    } else {
      pendingSell.delete(f.mint);
      held.delete(f.mint);
      cooldownUntil.set(f.mint, batch.slot + P.cooldownSlots);
    }
  }
}

function flowSince(c: Coin, slot: number): { buy: number; sell: number; buys: number } {
  let buy = 0;
  let sell = 0;
  let buys = 0;
  for (const f of c.flows) {
    if (f.slot < slot) continue;
    buy += f.buy;
    sell += f.sell;
    if (f.buy > 0) buys += 1;
  }
  return { buy, sell, buys };
}

function peakSince(c: Coin, slot: number): number {
  let peak = 0;
  for (const h of c.hist) if (h.slot >= slot && h.price > peak) peak = h.price;
  return peak;
}

function priceAtOrBefore(c: Coin, slot: number): number {
  let p = 0;
  for (const h of c.hist) {
    if (h.slot > slot) break;
    p = h.price;
  }
  return p;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  observe(batch);
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // Exits first: they free position slots and realise the guardrail round trips.
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const meta = held.get(mint) ?? { entrySlot: slot, peakRatio: 1, tier: 'A' as const };
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const valueSol = (Number(pos.token_amount) * price) / LAMPORTS;
    const costSol = Number(pos.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const ratio = valueSol / costSol;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    held.set(mint, meta);
    const age = slot - meta.entrySlot;
    const c = coins.get(mint);
    const deadFor = c ? slot - c.lastTradeSlot : 0;
    let sell = false;
    if (meta.tier === 'B') {
      sell = age >= P.fillerHoldSlots || ratio >= 1.05 || ratio <= 0.92;
    } else {
      sell =
        ratio <= P.stopRatio ||
        ratio >= P.takeRatio ||
        (meta.peakRatio >= P.trailArm && ratio <= meta.peakRatio * P.trailGive) ||
        age >= P.maxHoldSlots ||
        (age >= P.staleSlots && ratio < P.staleRatio) ||
        deadFor >= P.deadSlots;
    }
    if (sell && orders.length < 16) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.slippageBps });
      pendingSell.add(mint);
    }
  }

  // Entries: Tier A dip-reversion, then Tier B guardrail filler.
  const committed = state.committedPositionCount();
  const maxPos = state.hello.caps.max_open_positions;
  const guardrailDone = tradedCoins.size >= P.guardrailCoins;
  const tierACap = guardrailDone ? maxPos : maxPos - 1;
  let slotsUsed = committed;
  const freeCash = Number(state.freeCashLamports()) / LAMPORTS;

  interface Cand { mint: string; score: number; sizeSol: number }
  const cands: Cand[] = [];
  if (slotsUsed < tierACap && freeCash > P.tierASol + 0.05 && slot - lastTierAEntrySlot >= P.entryGapSlots) {
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingBuyTier.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < P.minRealSolA) continue;
      const c = coins.get(mint);
      if (!c || c.trades < 20 || slot - c.lastTradeSlot > 30) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const peak = peakSince(c, slot - P.peakWindow);
      if (peak <= 0 || price <= 0) continue;
      const dip = 1 - price / peak;
      if (dip < P.dipMin || dip > P.dipMax) continue;
      const flow = flowSince(c, slot - P.flowWindow);
      if (flow.buys < P.minBuys || flow.buy <= flow.sell * P.flowRatio) continue;
      const recent = priceAtOrBefore(c, slot - 20);
      if (recent > 0 && price < recent * 0.97) continue; // still falling knife
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = Math.min(P.tierASol, capSol * 0.9);
      if (sizeSol < 0.05) continue;
      cands.push({ mint, score: dip + Math.min(flow.buy, 2) * 0.02, sizeSol });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (slotsUsed >= tierACap || orders.length >= 16) break;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.sizeSol * LAMPORTS)),
        max_slippage_bps: P.slippageBps,
      });
      pendingBuyTier.set(cand.mint, 'A');
      lastTierAEntrySlot = slot;
      slotsUsed += 1;
      break; // one Tier A entry per gap window keeps fees and churn down
    }
  }

  if (!guardrailDone && slotsUsed < maxPos && freeCash > 0.1 && orders.length < 16) {
    let best: { mint: string; realSol: number } | null = null;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingBuyTier.has(mint)) continue;
      if (tradedCoins.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < P.minRealSolB) continue;
      const c = coins.get(mint);
      if (!c || c.trades < 10 || slot - c.lastTradeSlot > 30) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      if (capSol * 0.9 < P.tierBSol) continue;
      if (!best || realSol > best.realSol) best = { mint, realSol };
    }
    if (best) {
      orders.push({
        side: 'buy',
        mint: best.mint,
        quote_lamports: BigInt(Math.floor(P.tierBSol * LAMPORTS)),
        max_slippage_bps: P.slippageBps,
      });
      pendingBuyTier.set(best.mint, 'B');
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
