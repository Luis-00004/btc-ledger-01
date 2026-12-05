// BTC Ledger bot: "one good trade, then guard it".
//
// Idea (from the practice window's own evidence, not from any other entrant):
//   - At 15-minute granularity the three assets' moves are mostly noise: a single
//     candle moves ~0.3%, while one round trip costs 0.6% in fees. Any bot that
//     trades on 1-candle momentum churns itself to death (the kit's momentum
//     baseline scores 0.621 on practice with 440 trades). So this bot trades at
//     most twice: one entry, at most one exit.
//   - Entry: buy 100% of holdings in ETH on the first ETH line. ETH is the least
//     volatile of the three (practice: +9.51% total with 1.81% worst drawdown,
//     vs SOL +7.08%/3.60% and RAY +9.86%/4.73%), so it is the best risk-adjusted
//     vehicle for the window's drift, and entering at once captures the whole move
//     instead of paying fees to wait for a "confirmation" that mostly arrives late.
//   - Exit, only on a genuine regime break, either of:
//       (a) 24-candle momentum: ETH's close is more than 1.5% below its close 24
//           candles (6h) earlier. In practice ETH's worst 24-candle return is
//           -1.19%, so this never fires on practice noise; it fires on a real
//           downtrend, where it caps the loss near 2-3%.
//       (b) Portfolio breaker: total holdings fall more than 3% below their peak
//           since the current entry. This is the backstop for a crash faster than
//           the 24-candle signal (a gap down), and for the case where the position
//           bleeds without ever printing a clean -1.5% 24-candle return.
//   - No re-entry, no trailing stop, no per-candle trading. A trailing stop
//     sells into single-candle spikes that revert the next candle (practice has
//     several: the worst drawdown, 1.81%, is one candle at step 277 that is
//     half-recovered the next), so it locks in losses. Re-entry after an exit
//     re-exposes the bot to the same falling market and, in stress tests, turns
//     one capped 3% loss into a fee-churned 10%+ loss. After an exit the bot
//     stays in BTC: a 0.97 that is kept beats a 0.90 that was "traded well".
//   - The equity peak the breaker measures against resets while flat, so a
//     re-entry (if one ever happened) would be judged on its own regime.
//
// All arithmetic is BigInt, exact, no floats, no randomness, no clock, no I/O
// besides stdin/stdout: two runs give identical decisions on every line.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in per line, exactly
// one decision line out per line, in lockstep. Prices are integer strings in
// pBTC per whole unit. The bot only trades ETH; SOL and RAY lines are answered
// hold. An order decided on a line fills at the open of that asset's next
// candle, so the bot tracks its own pending order and applies the fill when the
// asset's next line arrives (t == pending t + 15 min); if the next line is later
// the order was rejected and the bot retries / re-evaluates instead of assuming.

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 1_000_000_000_000n; // 10^12
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = PBTC_PER_BTC;

// Entry: 100% of total holdings into ETH, on the first ETH line.
const ASSET = 'ETH';
const BUY_PCT = 100;
// Momentum exit: close < 98.5% of the close 24 candles ago  <=>  200*c < 197*c24.
const MOM_N = 24;
const MOM_NUM = 197n; // 0.985 = 197/200
const MOM_DEN = 200n;
// Portfolio breaker: equity < 97% of peak since entry  <=>  100*E < 97*peak.
const BREAKER_NUM = 97n; // 0.97 = 97/100
const BREAKER_DEN = 100n;

const HOLD_LINE = '{"action":"hold"}\n';
const BUY_LINE = `{"action":"buy","pct":${BUY_PCT}}\n`;
const SELL_LINE = '{"action":"sell","pct":100}\n';

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;

type Pending = { side: 'buy' | 'sell'; amount: bigint; t: number } | null;

let btc = START_PBTC;
let qty = 0n; // ETH held, in 10^-12 units
let latestClose = 0n;
let closes: bigint[] = []; // ETH closes, in line order
let eqPeak = START_PBTC; // peak total holdings since the current entry (resets while flat)
let state: 'flat' | 'buyPending' | 'long' | 'sellPending' | 'sold' = 'flat';
let pending: Pending = null;

function equity(): bigint {
  let e = btc;
  if (qty > 0n) e += value(qty, latestClose);
  return e;
}

/** Apply (or reject) the pending order using this line's open and t. */
function applyPending(open: bigint, t: number): void {
  if (pending === null) return;
  const p = pending;
  pending = null;
  if (t !== p.t + STEP_MS) {
    // No candle at the next step: the order was rejected, nothing changed.
    state = p.side === 'buy' ? 'flat' : 'long';
    return;
  }
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
    if (q === 0n) {
      state = 'flat'; // rejected at the fill (zero quantity), retry later
      return;
    }
    btc -= p.amount;
    qty += q;
    state = 'long';
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    qty -= p.amount;
    state = 'sold';
  }
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (c === null || typeof c !== 'object') return HOLD_LINE;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_LINE;
  }
  if (asset !== ASSET) return HOLD_LINE; // only ETH is ever traded

  const o = BigInt(open);
  const k = BigInt(close);
  const tt = t as number;

  applyPending(o, tt);
  latestClose = k;
  closes.push(k);
  const E = equity();
  // While flat (nothing held, nothing pending) the peak is today's equity, so the
  // breaker always measures the drawdown of the current exposure, never of a
  // position that is already closed.
  if (qty === 0n && pending === null) eqPeak = E;
  else if (E > eqPeak) eqPeak = E;

  // Exit: only while long, and only on a regime break.
  if (state === 'long') {
    const breakerHit = E * BREAKER_DEN < eqPeak * BREAKER_NUM;
    const momHit =
      closes.length > MOM_N &&
      closes[closes.length - 1]! * MOM_DEN < closes[closes.length - 1 - MOM_N]! * MOM_NUM;
    if (breakerHit || momHit) {
      pending = { side: 'sell', amount: qty, t: tt };
      state = 'sellPending';
      return SELL_LINE;
    }
    return HOLD_LINE;
  }

  // Entry: once, 100% into ETH, on the first ETH line while flat.
  if (state === 'flat') {
    const spend = (E * BigInt(BUY_PCT)) / 100n;
    if (spend <= 0n || spend > btc) return HOLD_LINE; // never over-commit
    pending = { side: 'buy', amount: spend, t: tt };
    state = 'buyPending';
    return BUY_LINE;
  }

  return HOLD_LINE;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8; every line read
 * is answered before the next is read on.
 */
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
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
