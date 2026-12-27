# AGENT.md: Harbor Steady Perps (predicted-perps-week-01)

Instructions for AI coding agents maintaining this entry.

## Architecture & constraints

- **No environment secrets**: `env_secrets: false`. Never embed or read
  secrets in code submitted for sandbox execution. The sandbox
  entrypoint (`main.ts`) runs offline and only copies `PREDICTED.json`
  to `/output/PREDICTED.json`.
- **Live execution**: `node/bot.mjs` runs outside the sandbox on the
  entrant's own machine against `https://api.predicted.gg` with
  `CT_API_KEY` and `RACE_COMMIT8` from the local environment. Prices
  come from Coinbase's public spot API.
- **Zero third-party dependencies**: Node 22 standard library only.

## Wire checklist

1. Fresh predicted.gg agent created at or after the Genesis Lock cutoff
   (2026-12-26T18:30:00Z) with zero pre-window fills; custom logical
   display name "Harbor Steady Perps" and a custom avatar kept set
   through the deadline.
2. Bind nonce: `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256(
   "makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n"
   + agentId))[:40]`, placed as a resting BTC-USD limit buy
   (qty 0.0001 @ 1, gtc) that never fills; `PREDICTED.json` at the repo
   root holds `{handle, order, receipt}`.
3. Perpetuals only: every race order is a `<BASE>-PERP.HYPERLIQUID`
   contract with `asset_class: "crypto"`. Apart from the bind order,
   never send a spot order — one spot fill fails the entry.
4. Every race order is tagged `mf1.<commit8>.<n>`; at least 80% of
   accepted orders must carry the tag and the window needs at least
   10 fills. If the repo changes after the bot starts, restart the bot
   with the new commit8 so tags keep matching the submitted commit.
5. Objective: maximize annualized MPPM(gamma = 10) and minimize max
   drawdown. Small gross exposure (30% cap), tight stops, daily and
   weekly breakers, flatten two hours before the deadline. A single
   liquidation scores -100, so leverage stays near 0.3x gross.
