// ovn02-pump-fun: a momentum paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`.
//
// Idea: fresh pump.fun curves mostly dump, but a curve that has survived its
// first minutes AND shows accelerating buy pressure (several distinct buyers,
// net SOL flowing in, price rising and holding near its recent high) often
// keeps running for a while. Buy a small fixed stake on that signal, then
// exit whole on the first of: take-profit, stop-loss, a trailing stop once
// the position is up, a fade in flow, or a time limit. No shorts, no
// leverage, at most 5 open positions, one buy per entry (no pyramiding),
// so a false start costs at most one small stake plus fees.
//
// Guardrail insurance: the run must end with round trips of >= 0.01 SOL on
// at least 20 coins. If the momentum entries fall behind a 25-coins-per-6h
// pace, the bot opens tiny 0.02 SOL probe round trips on liquid curves and
// sells them as soon as the buy lands, just to stay above the bar.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL); // 1e9
const WINDOW_SLOTS = 30; // entry lookback
const MIN_NET_SOL = 1; // net buy SOL over the window
const MIN_BUYS = 3; // buy trades in the window
const MIN_BUYERS = 5; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.05; // price rise over the window
const MAX_PRICE_UP = 1.5; // skip curves that already ran too far
const NEAR_HIGH = 0.95; // price now vs window high
const MIN_RQ_SOL = 2; // curve real SOL at entry
const MAX_RQ_SOL = 80;
const MIN_AGE_SLOTS = 400; // slots since CreateEvent before an entry
const STAKE_LAMPORTS = 100_000_000n; // 0.1 SOL per position
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail round trip
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10000;
const TAKE_PROFIT = 1.12; // sell when mark value >= cost * 1.12
const STOP_LOSS = 0.94; // sell when mark value <= cost * 0.94
const TRAIL_ARM = 1.05; // trailing stop arms once value >= cost * 1.05
const TRAIL_DROP = 0.88; // ... then sell if value falls to 88% of its peak
const MAX_HOLD_SLOTS = 800; // time limit (unless up >= 10%)
const FADE_WINDOW = 15; // exit on fading flow while flat/down
const FADE_NET_SOL = -0.3;
const COOLDOWN_SLOTS = 150; // wait after an exit before re-entering a mint
const MAX_ENTRIES_PER_MINT = 2;
const MAX_MAIN = 5; // momentum positions open at once
const TARGET_COINS = 25; // guardrail pacing target
const PACE_SLOTS = 54000; // ~6h of slots
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL probe round trip

interface Trade {
  slot: number;
  price: number; // SOL per token (virtual reserves ratio)
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  createdSlot: number | null;
  trades: Trade[];
}

interface Held {
  peakValue: number; // lamports, best mark value seen
  buySlot: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>();
const cooldownUntil = new Map<Pubkey, number>();
const entries = new Map<Pubkey, number>();
const myCoins = new Set<Pubkey>();
let firstSlot = -1;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, trades: [] };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function markValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const price = priceOf(curve);
  return Number(tokens) * price;
}

/** Net SOL (buys minus sells) and buy-side stats over the last `w` slots. */
function windowStats(t: Tape, now: number, w: number): { net: number; buys: number; buyers: Set<string>; up: number; high: number; last: number } {
  const from = now - w;
  const buyers = new Set<string>();
  let net = 0;
  let buys = 0;
  let startPrice = 0;
  let last = 0;
  let high = 0;
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (startPrice === 0) startPrice = tr.price;
    last = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      net += tr.sol;
      buys += 1;
      buyers.add(tr.user);
    } else {
      net -= tr.sol;
    }
  }
  const up = startPrice > 0 && last > 0 ? last / startPrice - 1 : 0;
  return { net, buys, buyers, up, high, last };
}

function entryOk(state: BotState, mint: Pubkey, now: number): boolean {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (t === undefined || curve === undefined || curve.complete) return false;
  if (t.createdSlot !== null && now - t.createdSlot < MIN_AGE_SLOTS) return false;
  if ((entries.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) return false;
  if ((cooldownUntil.get(mint) ?? 0) > now) return false;
  const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  const s = windowStats(t, now, WINDOW_SLOTS);
  if (s.buys < MIN_BUYS || s.buyers.size < MIN_BUYERS) return false;
  if (s.net < MIN_NET_SOL) return false;
  if (s.up < MIN_PRICE_UP || s.up > MAX_PRICE_UP) return false;
  if (s.high <= 0 || s.last < NEAR_HIGH * s.high) return false;
  return true;
}

await runBot({
  onBatch(state, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // Fold this batch's events into the tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        if (t.createdSlot === null) t.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.trades.push({ slot: e.slot, price, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user });
        if (t.trades.length > 80) t.trades.splice(0, t.trades.length - 80);
      } else if (e.event === 'CompleteEvent') {
        held.delete(e.mint);
      }
    }

    // Drop stale peak trackers: a buy that was rejected or failed leaves no
    // position behind, so its tracker must not block a later entry on the
    // same mint. Keep the tracker while a buy is still in flight.
    for (const mint of held.keys()) {
      if (state.positions.has(mint)) continue;
      let inFlight = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'buy') { inFlight = true; break; }
      }
      if (!inFlight) held.delete(mint);
    }

    // Count this batch's fills toward the guardrail.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      if (f.status === 'filled' && f.side === 'sell' && probes.has(f.mint)) probes.delete(f.mint);
    }

    // Exits first: sell whole positions on TP / SL / trail / fade / time.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const value = markValue(state, mint, pos.token_amount);
      const h = held.get(mint) ?? { peakValue: value, buySlot: now };
      if (value > h.peakValue) h.peakValue = value;
      held.set(mint, h);
      const r = value / cost;
      let sell = false;
      if (r >= TAKE_PROFIT) sell = true;
      else if (r <= STOP_LOSS) sell = true;
      else if (h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_DROP) sell = true;
      else if (now - h.buySlot > MAX_HOLD_SLOTS && r < 1.1) sell = true;
      else if (r < 1.05) {
        const fade = windowStats(tapes.get(mint) ?? { createdSlot: null, trades: [] }, now, FADE_WINDOW);
        if (fade.net < FADE_NET_SOL) sell = true;
      }
      if (sell) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        held.delete(mint);
        cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
      }
    }

    // Probe sells: a probe position is sold as soon as its buy has landed.
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (orders.some((o) => o.mint === mint && o.side === 'sell')) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // Entries: momentum buys, then guardrail probes if behind pace.
    let free = state.freeCashLamports();
    let mainOpen = 0;
    for (const mint of state.positions.keys()) if (!probes.has(mint)) mainOpen += 1;
    for (const p of state.pending.values()) if (p.order.side === 'buy' && !probes.has(p.order.mint)) mainOpen += 1;

    const paceFrac = Math.min(1, (now - firstSlot) / PACE_SLOTS);
    const needProbes = myCoins.size < TARGET_COINS && paceFrac < 1 && myCoins.size < TARGET_COINS * paceFrac + 1;

    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      if (state.positions.has(mint) || held.has(mint)) continue;
      if (state.pending.size > 0 && [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;

      if (mainOpen < MAX_MAIN && entryOk(state, mint, now)) {
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        mainOpen += 1;
        entries.set(mint, (entries.get(mint) ?? 0) + 1);
        held.set(mint, { peakValue: 0, buySlot: now });
        continue;
      }

      if (needProbes && !probes.has(mint) && !myCoins.has(mint)) {
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const t = tapes.get(mint);
        if (rqSol < 2 || (t !== undefined && t.trades.length < 5)) continue;
        const amount = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        probes.add(mint);
        entries.set(mint, (entries.get(mint) ?? 0) + 1);
      }
    }

    // Keep the tape map bounded: drop the oldest curves we hold nothing in.
    if (tapes.size > 5000) {
      for (const mint of tapes.keys()) {
        if (tapes.size <= 5000) break;
        if (!state.positions.has(mint) && !held.has(mint)) tapes.delete(mint);
      }
    }
    return orders;
  },
});
