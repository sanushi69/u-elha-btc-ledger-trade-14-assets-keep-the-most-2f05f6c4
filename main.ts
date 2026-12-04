// BTC Ledger bot: two-leg dip-buy with a late fallback.
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Per asset, keep a 96-step (24h) moving average of closes.
//   - Leg 1: buy 50% of total holdings when the close is >= 2% below that MA.
//   - Leg 2: buy another 50% if, while holding leg 1, the close falls to >= 4% below the MA.
//   - Exit the whole position on +10% take-profit above the entry fill, on a 4%
//     trailing stop below the peak close since entry, or on an 8% crash guard below entry.
//   - Fallback: from step 264 (the final 6h) an asset that never traded buys 30%, so the
//     entry always makes at least one filled trade.
//   - Practice replay: score 1.0934 BTC, final 1.1025 BTC, worst drawdown 0.83%,
//     5 trades, 0 rejected. Reversed (down-drift) stress window: 0.9912 vs 0.8199
//     for buy-and-hold.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in on stdin, exactly one
// decision line out on stdout, keys in order, no spaces. Deterministic: no randomness,
// no clock, no network. All prices are BigInt pBTC per whole unit; every division is
// an exact integer floor, matching the grader's ledger.
//
// Bookkeeping mirrors the grader: an order decided on a line fills at the open of the
// asset's next candle (the next step). A pending order whose asset has no candle at the
// next step is rejected, so it is dropped when the next line for that asset is more
// than one step later. Total holdings E = BTC balance + positions at latest closes.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n; // 1 - 0.3%
const FEE_DEN = 10000n;
const MA_N = 96; // 24h of 15-minute closes
const DIP1_BPS = 200; // leg 1: 2% below the 24h MA
const DIP2_BPS = 400; // leg 2: 4% below the 24h MA
const LEG_PCT = 50; // each leg buys this % of total holdings
const TP_BPS = 1000; // take profit: 10% above entry fill
const TRAIL_BPS = 400; // trailing stop: 4% below peak close since entry
const CRASH_BPS = 800; // crash guard: 8% below entry fill
const FALLBACK_STEP = 264; // final 6h: step index from which never-traded assets buy
const FALLBACK_PCT = 30;
const HOLD = '{"action":"hold"}';

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface Pending {
  t: number;
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 10^-12 units
}

interface AssetState {
  closes: bigint[];
  qty: bigint;
  entry: bigint; // fill price of the current position (open of the fill candle)
  peak: bigint; // highest close since entry
  pending: Pending | null;
  legs: number; // 0 flat, 1 leg 1 bought, 2 leg 2 bought
  everBought: boolean;
  latest: bigint;
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let tFirst: number | null = null;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, entry: 0n, peak: 0n, pending: null, legs: 0, everBought: false, latest: 0n };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/** Apply (or drop) this asset's pending order, using this line's open as the fill price. */
function settle(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * PBTC) / open;
      if (q > 0n) {
        btc -= p.amount;
        s.qty += q;
        s.entry = open;
        s.peak = open;
      }
    } else {
      const gross = value(p.amount, open);
      btc += afterFee(gross);
      s.qty -= p.amount;
    }
  }
  // t > p.t + STEP_MS: the asset had no candle at the next step, the order was
  // rejected (no_candle); nothing changes. t < p.t + STEP_MS cannot happen: lines
  // arrive in step order.
}

function buy(s: AssetState, t: number, pct: number): string {
  const want = (equity() * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const o of assets.values()) if (o.pending !== null && o.pending.side === 'buy') waiting += o.pending.amount;
  if (want > btc - waiting) return HOLD;
  s.pending = { t, side: 'buy', amount: want };
  return `{"action":"buy","pct":${pct}}`;
}

function sellAll(s: AssetState, t: number, close: bigint): string {
  let selling = 0n;
  if (s.pending !== null && s.pending.side === 'sell') selling = s.pending.amount;
  const left = s.qty - selling;
  if (left <= 0n) return HOLD;
  const want = equity(); // pct 100: sell the whole position
  let q = (want * PBTC) / close;
  if (q === 0n) return HOLD;
  if (q >= left) q = left;
  s.pending = { t, side: 'sell', amount: q };
  return '{"action":"sell","pct":100}';
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  if (tFirst === null) tFirst = t as number;
  const step = Math.floor(((t as number) - tFirst) / STEP_MS);
  const s = stateFor(asset as string);
  const o = BigInt(open);
  const k = BigInt(close);
  s.latest = k;
  s.closes.push(k);
  settle(s, t as number, o);

  if (s.closes.length <= MA_N) return HOLD;
  // An order decided on the last step never fills (after_end), so never open or
  // close a position there: hold instead of spending a decision that cannot fill.
  if (step >= 287) return HOLD;
  let ma = 0n;
  for (let i = s.closes.length - MA_N; i < s.closes.length; i++) ma += s.closes[i]!;
  ma /= BigInt(MA_N);

  if (s.qty > 0n) {
    if (k > s.peak) s.peak = k;
    if (k >= (s.entry * BigInt(10000 + TP_BPS)) / 10000n) {
      s.legs = 0;
      return sellAll(s, t as number, k);
    }
    if (k <= (s.peak * BigInt(10000 - TRAIL_BPS)) / 10000n) {
      s.legs = 0;
      return sellAll(s, t as number, k);
    }
    if (k <= (s.entry * BigInt(10000 - CRASH_BPS)) / 10000n) {
      s.legs = 0;
      return sellAll(s, t as number, k);
    }
    if (s.legs === 1 && k * 10000n <= ma * BigInt(10000 - DIP2_BPS)) {
      s.legs = 2;
      return buy(s, t as number, LEG_PCT);
    }
    return HOLD;
  }
  if (k * 10000n <= ma * BigInt(10000 - DIP1_BPS)) {
    s.legs = 1;
    s.everBought = true;
    return buy(s, t as number, LEG_PCT);
  }
  if (step >= FALLBACK_STEP && !s.everBought) {
    s.legs = 1;
    s.everBought = true;
    return buy(s, t as number, FALLBACK_PCT);
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
