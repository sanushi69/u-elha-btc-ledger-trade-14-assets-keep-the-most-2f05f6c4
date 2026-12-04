# STRATEGY.md — BTC Ledger bot (entry 1)

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting from
1 BTC. It is a **dip-buyer with a wide trailing stop**, not a high-frequency trader:
in the practice replay the 1-candle momentum baseline loses 38% to fees and whipsaw,
while this bot makes 5 trades in 288 steps.

**Per asset, independently:**

1. **Trend reference.** Keep the 96-step (24-hour) moving average of closes.
   Nothing is decided until 96 closes have been seen.
2. **Leg 1 — buy the dip.** When the close is at least **2% below** the 24h MA,
   buy **50% of total holdings**. Total holdings E = BTC balance + positions at
   latest closes (tracked exactly, in integer pBTC, from the fills the bot infers:
   an order fills at the next candle's open).
3. **Leg 2 — average down.** While holding leg 1, if the close falls to at least
   **4% below** the 24h MA, buy a second **50%** leg.
4. **Exits (whole position).**
   - **Take-profit:** close >= entry fill price + 10%.
   - **Trailing stop:** close <= peak close since entry − 4%.
   - **Crash guard:** close <= entry fill price − 8%.
   After an exit the legs reset and the asset can buy the next dip.
5. **Fallback — always trade.** From step 264 (the final 6 hours) an asset that
   has never bought buys **30%**, so the entry always makes at least one filled
   trade (the rules rank a no-trade entry below every entry that traded). No new
   order is ever decided on the last step: it cannot fill.

## Why this shape

- **Dips, not momentum.** One-step returns in the practice window are slightly
  mean-reverting (autocorrelation about −0.13 for ETH/SOL), so chasing each
  candle's direction bleeds the 0.3% fee; 6-hour returns are positively
  autocorrelated for ETH/SOL, so a dip that has already happened tends to recover.
- **Few, large trades.** Each round trip costs 0.6% in fees, so the bot only
  trades on moves (2–4% dips, 10% targets) much larger than the fee.
- **Drawdown control is half the score.** The score is final BTC × (1 − worst
  drawdown), so the 4% trailing stop and 8% crash guard exist to cap the
  drawdown factor, and the bot sits in BTC (no drawdown at all) while waiting
  for a dip.
- **No leverage, no concentration bet.** At most two 50% legs per asset and the
  three assets are traded independently; a single bad asset cannot sink the entry.

## Practice results (kit dataset, 2026-12-01T00:15Z–2026-12-04T00:00Z)

- Score **1,093,360,018,552 pBTC (1.0934 BTC)**, final BTC 1.1025, worst
  drawdown 0.83%, 5 trades, 0 rejected — about rank 20 of 1,295 live entries
  (top ~1.5%) on the practice leaderboard at build time.
- Baselines on the same replay: hold 1.0000 BTC (0 trades, not prize-eligible),
  momentum 0.6209 BTC (440 trades).
- Stress test on the same candles in reverse price order (a synthetic down-drift
  window): 0.9912, versus 0.8199 for buy-and-hold — the stops protect capital
  when the market falls instead of rising.

## Implementation notes

- One file, `main.ts`, erasable TypeScript, no imports, no network, no clock,
  no randomness — two runs give identical decisions.
- All arithmetic is `BigInt` integer math (pBTC per unit, quantities in 10^-12
  units), floored exactly as the grader's ledger does, so the bot's own books
  match the replay.
- A pending order is settled on the asset's next line at that line's open; if the
  next line is more than one step later the order is dropped as rejected
  (the asset had no candle at the next step).
