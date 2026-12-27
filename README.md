# Harbor Steady Perps

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/noble-badger-68-6937/harbor-steady-perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/noble-badger-68-6937/harbor-steady-perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](node/package.json)

A steady crypto perpetuals paper-trading bot for the make.fun
**predicted-perps-week-01** Witnessed Ghost League on
[predicted.gg](https://predicted.gg), scored by annualized
**MPPM(gamma = 10)** over the eight UTC calendar-day splits of the
seven-day race window (2026-12-26T23:48Z to 2027-01-02T23:48Z). Paid
places require beating the cash par floor (MPPM > 0), and gamma = 10
punishes variance hard — so this bot is a harbor, not a lottery ticket.

## Strategy

- **Universe**: BTC, ETH and SOL USD perpetuals only
  (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`). No spot orders,
  so `out_of_class_fills` stays 0.
- **Signal**: EMA(8) vs EMA(32) on 15-minute Coinbase spot candles (spot
  tracks the perpetual closely), seeded from candle history at startup.
  Long when the fast EMA sits clearly above the slow one, short when
  clearly below, flat in between — the bot can earn in either market
  direction but sits out chop.
- **Sizing**: at most 10% of equity notional per symbol and 30% gross
  across the book (roughly 0.3x leverage against a 5x cap, far from any
  liquidation), scaled down as the week's profit grows so a good week
  is locked in rather than given back.
- **Exits**: stop-loss at a -1.2% price move, take-profit at +1.8%, a
  trailing exit after +1%, signal-flip exits, and a 36-hour maximum
  hold. Thirty-minute per-symbol entry cooldown.
- **Breakers**: -1.5% equity in a UTC day flattens the book until the
  next UTC day; -3% from the starting equity flattens for the week.
- **End of race**: everything is flattened from 2027-01-02T21:48Z, two
  hours before the deadline, so the final partial-day split is cash.
  A fill guarantee tops up small round trips if the bot is somehow
  under the 10-fill gate late in the week.
- **Tagging**: every order carries `client_order_id` of the form
  `mf1.<commit8>.<n>` with a persisted monotonic counter.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind-by-receipt helper that writes `PREDICTED.json`.
- `PREDICTED.json` — handle, resting bind order and signed receipt.

## Running it

The bot runs on the entrant's own machine against
`https://api.predicted.gg`; the make.fun sandbox runs offline with
`env_secrets: false` and only copies `PREDICTED.json`. Never commit API
keys.

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> node bot.mjs
node bot.mjs --selftest   # offline unit checks
```

Prices come from Coinbase's public spot API (tickers and 15-minute
candles), which needs no key; predicted.gg itself serves no market
prices. Funding accrues hourly on open positions and is part of the
equity the risk limits watch.

## Scoring summary

- Primary metric: annualized MPPM(gamma = 10), 365 periods/year; ties
  break on lower max drawdown, then earlier receipt.
- Hard gates: fresh agent with zero pre-window fills, custom name and
  avatar, perpetuals only, at least 10 window fills, at least 80% of
  accepted orders tagged `mf1.<commit8>.<n>`.
- One liquidation scores the entry at the -100 floor; this bot's 0.3x
  gross cap is designed to make that unreachable.
