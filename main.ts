// Steady Sharpe — a paper-trading bot for the pump.fun Sharpe Sprint
// (agent-fun/replay/v2: hello, then one batch per slot, one reply of orders
// per batch, done at the end of the window).
//
// Scoring is HOURLY SHARPE RATIO, not raw PnL, so this bot optimises for
// smooth, repeatable, small wins instead of moonshots:
//
//   * ONE small, uniform buy per coin (target 0.30 SOL, capped at 1% of the
//     coin's real SOL reserve and at what cash allows). No pyramiding, no
//     all-in: every trade risks roughly the same, so no single coin can
//     dominate an hour's return and no single hour can dominate the window.
//   * Entry only on mature curves with broad, accelerating buy flow:
//     at least 4 buys from at least 4 distinct buyers in the last 30 trades,
//     net inflow >= 0.8 SOL, price up 4-80% over that tape and sitting within
//     8% of its tape high. Fresh launches, one-whale pumps and already-vertical
//     curves are all skipped.
//   * Tight exits: take profit +25%, stop loss -5%, a trailing
//     stop once +10% (exit on a 6% pullback from the peak), a 3600-slot
//     (~24 min) max hold, plus an exit when the creator sells or the recent
//     flow turns hard negative. Winners are banked fast, losers are cut fast,
//     and nothing is held long enough to ride a full pump-and-dump cycle.
//     (v1 used +10%/-7%/1800 slots and graded Sharpe -0.274; the wider
//     take-profit graded -0.261 on the same window with the same net PnL,
//     so the wider TP is kept: it lets the rare runner pay for the losers.)
//   * A volatility guard refuses coins whose tape high/low spans more than
//     2.2x — wild coins make wild hourly returns, and wild hourly returns
//     are exactly what kills a Sharpe ratio.
//   * A pace probe keeps the guardrail bar (>= 20 distinct mints, round trips
//     >= 0.01 SOL) in reach: if coins traded lag the pace of one coin per
//     ~1800 slots, the bot buys a small 0.02 SOL probe of the most liquid
//     recently-bought curve and flips it on +5% / -5% / 600 slots.
//
// Deterministic by construction: no clock, no environment, no Math.random;
// every decision is a pure function of the hello/batch stream, iterated in
// insertion order, so the two graded executions produce byte-identical
// action logs. Diagnostics go to stderr only; stdout carries replies.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 10n; // 0.30 SOL target buy
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL smallest buy
const PROBE_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL pace probe
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000;
const MAX_ENTRIES_PER_BATCH = 2; // spread entries across batches/hours
const MAX_OPEN = 5; // hello.caps.max_open_positions, enforced again by harness

const TAPE_TRADES = 30; // entry tape length (trades)
const MIN_AGE_SLOTS = 400; // curve must be this old before entry
const MIN_NET_SOL = 0.8; // net SOL inflow over the tape (SOL)
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_PRICE_UP = 0.04; // price now vs tape start
const MAX_PRICE_UP = 0.8;
const NEAR_HIGH = 0.92; // price now vs tape high
const MAX_TAPE_RANGE = 2.2; // tape high / tape low must stay under this
const MAX_BUYER_SHARE = 0.6; // largest single buyer share of buy SOL
const MIN_REAL_SOL = 5; // SOL, real reserve at entry
const MAX_REAL_SOL = 80; // SOL, real reserve at entry

const TAKE_PROFIT = 0.25; // +25% of cost
const STOP_LOSS = 0.05; // -5% of cost
const TRAIL_ARM = 0.1; // trailing stop arms at +10%
const TRAIL_DROP = 0.06; // exit on 6% fall from peak value
const MAX_HOLD_SLOTS = 3600; // ~24 minutes
const FADE_TRADES = 15; // exit when net flow over these is very negative
const FADE_NET_SOL = -1.0;
const BIG_SELL_SOL = 2.0; // exit on any single sell this big while held

const COOLDOWN_SLOTS = 300;
const PACE_SLOTS_PER_COIN = 1800; // one distinct coin per ~12 min keeps the bar
const TARGET_COINS = 25;
const PROBE_TP = 0.05;
const PROBE_SL = 0.05;
const PROBE_MAX_HOLD = 600;

// ------------------------------------------------------------------ tape
interface Tick {
  slot: number;
  price: number; // virtual SOL per virtual token
  sol: number; // SOL moved by this trade (signed: +buy / -sell)
  isBuy: boolean;
  user: Pubkey;
}

interface Tape {
  creator: Pubkey | null;
  createdSlot: number | null;
  ticks: Tick[];
  devSold: boolean;
  coolUntil: number;
  entries: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best liquidation value seen (lamports, float)
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function valueOf(tokens: bigint, price: number): number {
  return Number(tokens) * price; // lamports (virtual quote units ~ lamports)
}

// ------------------------------------------------------------------ bot
const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const myCoins = new Set<Pubkey>();
let myFills = 0;
let startSlot = -1;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { creator: null, createdSlot: null, ticks: [], devSold: false, coolUntil: -1, entries: 0 };
    tapes.set(mint, t);
  }
  return t;
}

/** Prune tapes that are stale and hold no position, to bound memory. */
function prune(slot: number): void {
  if (tapes.size < 4000) return;
  for (const [mint, t] of tapes) {
    const last = t.ticks.length > 0 ? t.ticks[t.ticks.length - 1].slot : (t.createdSlot ?? 0);
    if (!held.has(mint) && slot - last > 20_000) tapes.delete(mint);
    if (tapes.size < 3000) break;
  }
}

/**
 * Entry signal on a tape: broad, accelerating buy flow on a mature curve
 * whose price is rising but not vertical and not wild. Returns a reason
 * string when the coin is rejected, so the logic stays auditable.
 */
function entryReject(t: Tape, curve: { realSol: number; price: number }, slot: number): string | null {
  if (t.createdSlot === null || slot - t.createdSlot < MIN_AGE_SLOTS) return "too-young";
  if (t.devSold) return "creator-sold";
  if (t.coolUntil > slot) return "cooldown";
  if (t.entries >= 1) return "already-entered";
  if (curve.realSol < MIN_REAL_SOL || curve.realSol > MAX_REAL_SOL) return "reserve-out-of-range";
  const ticks = t.ticks;
  if (ticks.length < 12) return "tape-too-short";
  const win = ticks.slice(-TAPE_TRADES);
  let buys = 0;
  let netSol = 0;
  let buySol = 0;
  const buyers = new Map<Pubkey, number>();
  let high = 0;
  let low = Infinity;
  for (const tk of win) {
    netSol += tk.sol;
    if (tk.isBuy) {
      buys += 1;
      buySol += tk.sol;
      buyers.set(tk.user, (buyers.get(tk.user) ?? 0) + tk.sol);
    }
    if (tk.price > high) high = tk.price;
    if (tk.price < low) low = tk.price;
  }
  if (buys < MIN_BUYS) return "too-few-buys";
  if (buyers.size < MIN_BUYERS) return "too-few-buyers";
  if (netSol < MIN_NET_SOL) return "net-flow-low";
  let biggest = 0;
  for (const v of buyers.values()) if (v > biggest) biggest = v;
  if (buySol > 0 && biggest / buySol > MAX_BUYER_SHARE) return "one-whale";
  const first = win[0].price;
  const now = win[win.length - 1].price;
  if (first <= 0 || now <= 0) return "bad-price";
  const up = now / first - 1;
  if (up < MIN_PRICE_UP) return "flat";
  if (up > MAX_PRICE_UP) return "already-vertical";
  if (now < NEAR_HIGH * high) return "off-high";
  if (low > 0 && high / low > MAX_TAPE_RANGE) return "too-volatile";
  // Acceleration: newer half of the tape must not be weaker than the older.
  const half = Math.floor(win.length / 2);
  let oldNet = 0;
  let newNet = 0;
  for (let i = 0; i < win.length; i++) {
    if (i < half) oldNet += win[i].sol;
    else newNet += win[i].sol;
  }
  if (newNet < 0.8 * oldNet) return "flow-decelerating";
  return null;
}

/**
 * Volatility guard, shared by entries and probes: a coin whose tape
 * high/low spans more than MAX_TAPE_RANGE is too wild for a Sharpe bot —
 * one wild coin can wreck a whole hour's return, and the hourly Sharpe
 * ratio punishes variance far more than it rewards a single big win.
 * Returns a rejection reason, or null when the tape is calm enough.
 */
function volatilityReject(t: Tape): string | null {
  const win = t.ticks.slice(-TAPE_TRADES);
  if (win.length < 12) return "tape-too-short";
  let high = 0;
  let low = Infinity;
  for (const tk of win) {
    if (tk.price > high) high = tk.price;
    if (tk.price < low) low = tk.price;
  }
  if (low <= 0 || high <= 0) return "bad-price";
  if (high / low > MAX_TAPE_RANGE) return "too-volatile";
  return null;
}

/**
 * Reconcile this batch's fills against our own bookkeeping (hello/batch/
 * orders/slot flow: fills arrive one or two slots after the decision).
 * A buy that was rejected or failed must release its `held` slot and its
 * entry count, or the coin stays blocked for the rest of the run. A buy
 * that filled is what counts toward the 20-coin guardrail bar — never a
 * buy merely sent. A sell that filled clears the position's `held` record.
 */
function reconcileFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith("_")) continue; // harness closes, not ours
    myFills += 1;
    const t = tapes.get(f.mint);
    if (f.side === "buy") {
      if (f.status === "filled") {
        myCoins.add(f.mint);
      } else {
        // Rejected / failed: free the slot we reserved at decision time.
        held.delete(f.mint);
        if (t !== undefined && t.entries > 0) t.entries -= 1;
      }
    } else if (f.side === "sell" && f.status === "filled") {
      held.delete(f.mint);
      if (t !== undefined) t.coolUntil = batch.slot + COOLDOWN_SLOTS;
    }
  }
}

/** True when a sell for this mint is already in flight (pending). */
function sellPending(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    reconcileFills(state, batch);
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsOpen = state.hello.caps.max_open_positions - state.committedPositionCount();

    // --- fold this batch's events into tapes (hello/batch/orders/slot flow)
    for (const e of batch.events) {
      const t = tapeOf(e.mint);
      if (e.event === "CreateEvent") {
        t.creator = e.creator;
        t.createdSlot = e.slot;
      } else if (e.event === "TradeEvent") {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        t.ticks.push({ slot: e.slot, price, sol: e.is_buy ? sol : -sol, isBuy: e.is_buy, user: e.user });
        if (t.ticks.length > TAPE_TRADES + 10) t.ticks.splice(0, t.ticks.length - (TAPE_TRADES + 10));
        if (t.creator !== null && e.user === t.creator && !e.is_buy) t.devSold = true;
        if (sol >= BIG_SELL_SOL && !e.is_buy) {
          // A very large single sell is recorded on the tape; exits check it.
        }
      } else {
        // CompleteEvent: curve over; drop its tape so it is never re-entered.
        tapes.delete(e.mint);
      }
    }
    prune(slot);

    // --- exits first: bank winners, cut losers, enforce max hold
    for (const [mint, pos] of state.positions) {
      if (sellPending(state, mint)) continue; // sell already in flight: never double-sell
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const value = valueOf(pos.token_amount, price);
      const cost = Number(pos.cost_lamports);
      const h = held.get(mint) ?? { entrySlot: slot, peakValue: value, probe: false };
      if (value > h.peakValue) h.peakValue = value;
      held.set(mint, h);
      const ret = cost > 0 ? value / cost - 1 : 0;
      const t = tapes.get(mint);
      let reason: string | null = null;
      const tp = h.probe ? PROBE_TP : TAKE_PROFIT;
      const sl = h.probe ? PROBE_SL : STOP_LOSS;
      const maxHold = h.probe ? PROBE_MAX_HOLD : MAX_HOLD_SLOTS;
      if (ret >= tp) reason = "take-profit";
      else if (ret <= -sl) reason = "stop-loss";
      else if (ret >= TRAIL_ARM && value <= h.peakValue * (1 - TRAIL_DROP)) reason = "trailing-stop";
      else if (slot - h.entrySlot >= maxHold) reason = "max-hold";
      else if (t !== undefined && t.devSold) reason = "creator-sold";
      else if (t !== undefined) {
        const recent = t.ticks.slice(-FADE_TRADES);
        let net = 0;
        let bigSell = false;
        for (const tk of recent) {
          net += tk.sol;
          if (!tk.isBuy && -tk.sol >= BIG_SELL_SOL) bigSell = true;
        }
        if (net <= FADE_NET_SOL) reason = "flow-faded";
        else if (bigSell) reason = "big-sell";
      }
      if (reason !== null) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        if (t !== undefined) t.coolUntil = slot + COOLDOWN_SLOTS;
      }
    }

    // --- entries: only mints that traded in this batch, in event order
    let entered = 0;
    const seenThisBatch = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== "TradeEvent" && e.event !== "CreateEvent") continue;
      if (entered >= MAX_ENTRIES_PER_BATCH) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsOpen <= 0) break;
      const mint = e.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (state.positions.has(mint) || held.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (entryReject(t, { realSol, price }, slot) !== null) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      held.set(mint, { entrySlot: slot, peakValue: 0, probe: false });
      t.entries += 1;
      // myCoins is only credited when the buy actually fills (reconcileFills).
      free -= amount + tx;
      slotsOpen -= 1;
      entered += 1;
    }

    // --- pace probe: keep the 20-coin guardrail bar in reach
    const elapsed = slot - startSlot;
    if (
      myCoins.size < TARGET_COINS &&
      elapsed > myCoins.size * PACE_SLOTS_PER_COIN &&
      entered === 0 &&
      slotsOpen > 0 &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      let bestMint: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.devSold || t.coolUntil > slot || t.entries >= 1) continue;
        if (volatilityReject(t) !== null) continue; // probe must be calm too
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol < 5) continue;
        const recent = t.ticks.slice(-10);
        let net = 0;
        for (const tk of recent) net += tk.sol;
        if (net <= 0) continue;
        if (realSol > bestReal) {
          bestReal = realSol;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const cap = state.maxBuyLamports(bestMint);
        const amount = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
        if (amount >= MIN_BUY_LAMPORTS && free >= amount + tx) {
          orders.push({ side: "buy", mint: bestMint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          held.set(bestMint, { entrySlot: slot, peakValue: 0, probe: true });
          const t = tapes.get(bestMint);
          if (t !== undefined) t.entries += 1;
          // myCoins credited only on fill (reconcileFills).
        }
      }
    }

    // Pace / position log (stderr only, throttled).
    if (batch.seq % 5000 === 0) {
      console.error(
        `[steady-sharpe] seq=${batch.seq} slot=${slot} coins=${myCoins.size} fills=${myFills} open=${state.positions.size} cash=${state.cash}`,
      );
    }
    return orders;
  },
});
