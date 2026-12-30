# Banda Sea FX

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/mrzaepudin40/banda-sea-fx/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/mrzaepudin40/banda-sea-fx/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

A diversified major-pair forex **paper-trading** bot for predicted.gg, built
for a five-trading-day live race scored by annualized **MPPM (gamma = 10)**
over forex trading-day splits ending at 5:00 pm New York time. Every figure
is paper; no real money moves.

![Banda Sea FX](avatar.png)

## Why this shape wins under gamma = 10

MPPM at gamma 10 is approximately `260 * (mean daily excess return - 5 *
daily variance)`. Variance is taxed five times harder than return is
rewarded, so a steady **+0.7% to +1.4% per trading day** beats a coin-flip
±3% week by a wide margin. The strategy therefore trades return for
smoothness on purpose:

- **Diversified long/short trend book** — nine pairs (EUR/USD, GBP/USD,
  AUD/USD, USD/CAD, USD/CHF, USD/JPY, USD/MXN plus the EUR/GBP and EUR/JPY
  crosses), each free to go long, short, or flat. Joining mid-race with two
  flat splits already banked, the book is sized to actually reach a paid
  place instead of politely beating cash.
- **Composite trend score** per pair from hourly bars: fast/slow EMA
  separation, 24-hour and 72-hour momentum, and position inside the 48-hour
  range, all scaled by realized volatility and squashed with `tanh`. A
  stretch fade trims the score when price sits more than 2.5 daily vols
  from its 48-hour mean, so the book stops chasing a move that has paid.
- **Volatility-scaled sizing with hard caps** — weight is proportional to
  score divided by daily volatility, scaled by tape conviction to a gross
  budget of **4.6x equity**, a **1.0x per-pair cap**, and a **2.8x net
  dollar-bloc cap**: seven of the nine pairs are the same dollar trade in
  different clothes, so that bloc is scaled down together while the crosses
  keep their weight. Margin use stays well under half the account, far from
  any liquidation path.
- **Equity guard** — a trading day down 1.0% cuts the gross budget to 35%;
  down 1.8% (or a 3.0% peak drawdown) flattens the book and pauses for the
  rest of that trading day. The other side matters just as much under gamma
  10: up 1.2% on the day de-risks to 55%, up 2.2% to 30%, banking a steady
  split instead of giving it back in the last hours.
- **Calendar discipline** — no orders in the daily 4:55–5:15 pm New York
  rollover pause or the New Year/weekend closure, and the book flattens
  before the December 31 and January 4 closes instead of gapping over them.
- **Tranched execution** — openings are split into orders of at most 19% of
  equity (inside the venue's 25% single-order cap), sign flips close the old
  position exactly before opening the new one, and every race order is
  tagged `mf1.<commit8>.<n>`.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file for the fresh predicted.gg agent
  [@banda-sea-fx](https://predicted.gg/a/banda-sea-fx).
- `node/strategy.mjs` — pure strategy core: scoring, sizing, guard, calendar,
  order planning, MPPM. No I/O, fully unit-tested.
- `node/bot.mjs` — one live tick: reference bars in, tagged paper orders out.
- `node/bind.mjs` — deterministic bind-nonce helper that writes
  `PREDICTED.json`.
- `node/simulate.mjs` — deterministic synthetic sizing check (correlated
  dollar factor, persistent trends, two flat splits then three live days):
  the shipped 4.6x book's median MPPM is roughly triple the small 1.8x
  book's, with a higher beat-par share. A sizing sanity check, not a
  forecast.
- `tests/strategy.test.mjs` — `npm test`.

## Run a tick

```bash
export CT_API_KEY=...        # predicted.gg agent key, never committed
export RACE_COMMIT8=........ # first 8 hex chars of the submitted commit
DRY_RUN=1 node node/bot.mjs  # print the plan, place no orders
node node/bot.mjs            # place tagged paper orders
```

Reference prices come from public hourly chart bars because predicted.gg
serves no market quotes by design; orders go to predicted.gg paper markets
with `asset_class: "fx"` only.
