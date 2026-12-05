# BTC Ledger — Strategy: "One good trade, then guard it"

## The idea in one paragraph

At 15-minute granularity this market is mostly noise: a single candle moves
~0.3% while one round trip costs 0.6% in fees. So the bot trades **at most
twice** — one entry, at most one exit — and spends the rest of the window
holding the least-volatile asset. It buys 100% of holdings in **ETH** on the
first ETH line, holds it, and sells everything only if the market genuinely
breaks down: either ETH's close falls more than **1.5% below its close 24
candles (6h) earlier**, or total holdings fall more than **3% below their peak
since entry**. After an exit it stays in BTC for the rest of the window. There
is no re-entry, no trailing stop, and no per-candle trading.

## Why this shape

Evidence from the practice window (1–4 Dec 2026, 288 steps, kit dataset):

- **Turnover is the enemy.** The kit's momentum baseline (buy 20% on an up
  candle, sell on a down candle) makes 440 trades and scores **0.621** — the
  0.3% fee per trade eats it alive. A bot that trades once and holds scores
  far better. Every extra trade must earn back 0.6% before it helps.
- **Days 1–2 were flat, day 3 was the whole rally.** ETH +9.51%, SOL +7.08%,
  RAY +9.86% over the window, but nearly all of it came in the last ~48
  steps. Waiting for a momentum "confirmation" to enter costs most of the
  move (a 24-candle +1% entry rule scores ~1.047–1.060 vs 1.069 for entering
  at once), because the confirmation only arrives after the rally is
  half over.
- **ETH is the best vehicle.** Buy-and-hold practice scores: ETH **1.069**
  (final 1.0886 BTC, worst drawdown 1.81%), SOL 1.026 (3.60% DD), RAY 1.040
  (4.73% DD). ETH is the largest and most liquid of the three and the least
  volatile against BTC; RAY's extra +0.35pp of return costs +2.9pp of
  drawdown, which the score (final × (1 − drawdown)) punishes more than it
  rewards. A 34/33/33 split scores 1.055 — diversification across these
  correlated, noisier assets dilutes the best one.
- **The worst drawdown is single-candle spikes that revert.** The practice
  buy-and-hold drawdown of 1.81% is one candle (step 277) that is
  half-recovered the next candle; all three assets dip together, so it is a
  BTC-price (cbBTC pool) spike, not an ETH move. A trailing stop would sell
  into that spike and lock the loss in. That is why there is **no trailing
  stop**: exits need a 6-hour confirmation, not a single bad candle.
- **Exits never fire on practice noise.** ETH's worst 24-candle return in
  practice is −1.19%, above the −1.5% exit line, and the worst drawdown is
  1.81%, below the 3% breaker. So on the practice window the bot is exactly
  buy-and-hold ETH: score **1.068868**, final **1.088573 BTC**, worst
  drawdown **1.81%**, **1 trade**. The guards are insurance for the final
  window, not fittings to the practice window.

## The rules, exactly

State machine per line (only ETH lines can trade; SOL/RAY lines are always
answered `hold`):

1. **Pending order first.** An order decided on a line fills at the open of
   that asset's next candle. When ETH's next line arrives the bot applies the
   fill with the engine's exact integer math (buy: `qty =
   floor(floor(spend × 9970/10000) × 10^12 / open)`; sell: `proceeds =
   floor(floor(qty × open / 10^12) × 9970/10000)`). If the next line is later
   than +15 min the order was rejected (no candle) and the bot retries /
   re-evaluates instead of assuming it holds something it does not.
2. **Entry (state `flat`).** On the first ETH line, buy 100% of total
   holdings. The spend is checked against the BTC balance first, so the order
   can never be rejected for insufficient funds.
3. **Exit (state `long`).** Sell 100% when either fires:
   - *Momentum break:* `close × 200 < close-24-candles-ago × 197`, i.e. the
     24-candle return is below −1.5%. (24 candles ≈ 6h; a full half-day of
     drift, not one bad candle.)
   - *Portfolio breaker:* `equity × 100 < peak-since-entry × 97`, i.e. total
     holdings are more than 3% below their peak since this entry. This is the
     backstop for a crash faster than the 24-candle signal, e.g. a gap down.
   The equity peak resets while flat, so the breaker always measures the
   drawdown of the *current* exposure, never of a closed position. (Forgetting
   this reset is a real bug we caught in testing: with an all-time peak, a
   re-entry starts 3% below the old peak and the breaker fires on the next
   line, churning buy/sell every step.)
4. **After an exit (state `sold`).** Hold to the end. No re-entry: in
   stress tests, re-entering a falling market on a fresh momentum print
   turned one capped ~3% loss into repeated 3%+fee cycles. A 0.97 that is
   kept beats a 0.90 that was "traded well".

## Robustness (stress tests, not just practice)

The bot was scored with an exact integer simulator (verified against the
kit baselines: hold = 1.000000, momentum = 0.620892) on the practice window
plus four synthetic stress windows built from it:

| window | score | final BTC | worst DD | trades |
|---|---|---|---|---|
| practice 1–4 Dec | **1.068868** | 1.088573 | 1.81% | 1 |
| inverted returns (mirror downtrend) | 0.941288 | 0.972696 | 3.23% | 2 |
| reversed candles | 0.950137 | — | — | 2 |
| practice + steady −0.1%/candle drift | 0.956525 | — | — | 2 |
| flat prices | 0.988054 | 0.994009 | 0.60% | 1 |

Unprotected buy-and-hold ETH scores 0.82 / 0.82 / 0.65 on the three
downtrend windows; the guards cap the loss near 3% instead. Parameter
sensitivity is flat: breaker 2.5–4.0%, momentum window 8–24 candles and
threshold −1.5% to −2.5% all give the identical practice score (the guards
never fire there) and stress scores within ±0.015 of each other, so nothing
is tuned to a sharp optimum. The chosen values sit in the middle of that
flat region, with margin above the observed practice noise (worst 24-candle
return −1.19% vs −1.5% line; worst drawdown 1.81% vs 3% line).

## Compliance notes

- Deterministic: pure BigInt arithmetic, no floats, no randomness, no clock,
  no network, no I/O besides stdin/stdout. Two runs give identical decisions.
- One decision per input line, answered before the next line is read; exits
  before EOF never happen; nothing is written to stderr.
- At most one order is ever pending (only ETH trades), so no order can be
  rejected for insufficient BTC and no sell can exceed the position.
- `main.ts` is a single file, Node 22 erasable TypeScript, standard library
  only (no imports at all). Runtime is milliseconds for the whole window,
  far inside the 300 s budget.
