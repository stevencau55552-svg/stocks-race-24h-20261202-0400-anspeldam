// stocks-race-24h bot: staged equal-weight portfolio with drift rebalancing on 1-minute bars
// (agent-fun/bars-replay/v1). The bot buys every symbol in six equal slices over the first
// 20 bars (24% of equity each, 96% invested, 4% cash buffer), then every 120 bars trades any
// weight that has drifted more than 2 percentage points back to its equal target — selling
// relative winners and buying relative laggards in small, cheap clips. A symbol in a clear
// downtrend (below its EMA(240) with a 720-bar trailing return under -2%) gets target weight
// 0 and its share stays in cash. Sells go first and buys follow on the next bar once the
// proceeds land. Deterministic: no clock, no environment, no randomness.

import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

const LOOKBACK = 720;         // trailing-return window in bars for the downtrend guard
const EMA_PERIOD = 240;       // downtrend guard EMA
const REBALANCE_EVERY = 120;  // bars between rebalances
const EQUAL_BPS = 2400;       // constant equal target weight per symbol (96% invested)
const BAND_BPS = 200;         // trade only when a weight is more than this far from target
const DOWN_BPS = 200;         // downtrend guard: trailing return below -2% and under the EMA -> weight 0
const STAGE_BARS = [0, 4, 8, 12, 16, 20]; // staged entry: one slice per symbol on each of these bars
const STAGE_BPS = 400;        // 4% of equity per slice (6 slices x 4 symbols = 96% invested)
const MAX_SLIPPAGE_BPS = 300; // orders fill at next open; allow this much move from latest close

interface SymState {
  closes: bigint[]; ema: number;
}

let hello: Hello | null = null;
let cash = 0n;
let equity = 0n;
let minNotional = 0n;
let nextId = 1;
const syms = new Map<string, HelloSymbol>();
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const state = new Map<string, SymState>();
let pendingBuys: string[] = [];
let targetWeights = new Map<string, number>();

function valueOf(sym: string, qty: bigint, price: bigint): bigint {
  const s = syms.get(sym)!;
  return (qty * price * 10n ** BigInt(hello!.capital.quote_scale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

function lastClose(sym: string): bigint | null {
  const st = state.get(sym);
  return st && st.closes.length > 0 ? st.closes[st.closes.length - 1]! : null;
}

function currentValue(sym: string): bigint {
  const pos = positions.get(sym);
  const close = lastClose(sym);
  if (!pos || close === null) return 0n;
  return valueOf(sym, pos.qty, close);
}

function computeTargets(): void {
  targetWeights = new Map();
  for (const { symbol } of hello!.symbols) {
    const st = state.get(symbol);
    let weight = EQUAL_BPS;
    if (st && st.closes.length > LOOKBACK) {
      const now = st.closes[st.closes.length - 1]!;
      const then = st.closes[st.closes.length - 1 - LOOKBACK]!;
      if (Number(now) < st.ema && now * 10000n < then * BigInt(10000 - DOWN_BPS)) weight = 0;
    }
    targetWeights.set(symbol, weight);
  }
}

function onBatch(batch: Batch): Order[] {
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  for (const p of batch.account.positions) positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });

  for (const bar of batch.bars) {
    const close = BigInt(bar.c);
    let st = state.get(bar.symbol);
    if (!st) { st = { closes: [], ema: 0 }; state.set(bar.symbol, st); }
    st.closes.push(close);
    const cf = Number(close);
    st.ema = st.closes.length === 1 ? cf : st.ema + (cf - st.ema) * (2 / (EMA_PERIOD + 1));
  }

  // Buys chosen at the last rebalance, sent now that its sells have filled.
  if (pendingBuys.length > 0) {
    const want = pendingBuys;
    pendingBuys = [];
    return buysFor(want);
  }

  // Staged entry: one equal slice of every symbol on each staging bar.
  if (STAGE_BARS.includes(batch.seq)) {
    const slice = (equity * BigInt(STAGE_BPS)) / 10000n;
    const orders: Order[] = [];
    let remaining = cash;
    for (const { symbol } of hello!.symbols) {
      const spend = slice < remaining ? slice : remaining;
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', client_id: `o${nextId++}`, symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      remaining -= spend;
    }
    return orders.slice(0, hello!.caps.max_orders_per_bar);
  }

  if (batch.seq === 0 || batch.seq % REBALANCE_EVERY !== 0) return [];
  computeTargets();

  const sells: Order[] = [];
  const buys: string[] = [];
  for (const { symbol } of hello!.symbols) {
    const target = (equity * BigInt(targetWeights.get(symbol) ?? 0)) / 10000n;
    const cur = currentValue(symbol);
    const band = (equity * BigInt(BAND_BPS)) / 10000n;
    if (cur > target + band) {
      const pos = positions.get(symbol)!;
      const close = lastClose(symbol)!;
      // Sell the excess: qty whose value at the latest close is cur - target (all of it if target is 0).
      let qty = target === 0n ? pos.qty : (pos.qty * (cur - target)) / cur;
      if (qty > pos.qty) qty = pos.qty;
      if (qty > 0n && (target === 0n || valueOf(symbol, qty, close) >= minNotional)) {
        sells.push({ side: 'sell', client_id: `o${nextId++}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (cur + band < target) {
      buys.push(symbol);
    }
  }
  if (sells.length > 0) {
    pendingBuys = buys;
    return sells.slice(0, hello!.caps.max_orders_per_bar);
  }
  return buysFor(buys);
}

function buysFor(symbols: string[]): Order[] {
  const orders: Order[] = [];
  let remaining = cash;
  for (const sym of symbols) {
    const target = (equity * BigInt(targetWeights.get(sym) ?? 0)) / 10000n;
    const deficit = target - currentValue(sym);
    if (deficit < minNotional) continue;
    const spend = deficit < remaining ? deficit : remaining;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${nextId++}`, symbol: sym, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    remaining -= spend;
  }
  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    cash = equity = BigInt(msg.capital.quote_units);
    for (const s of msg.symbols) syms.set(s.symbol, s);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
