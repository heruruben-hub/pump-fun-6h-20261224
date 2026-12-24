# Pump.fun 6H Paper Sprint — Mature Curve Momentum

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/heruruben-hub/pump-fun-6h-20261224/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/heruruben-hub/pump-fun-6h-20261224/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`): the harness sends a hello, then one batch
per slot over NDJSON, and the bot replies with its orders for each batch.

## Strategy

- **Proven but not exhausted curves** — a coin needs 2–25 SOL of real
  reserve before it is considered, so raw launches and near-complete
  curves are skipped, and entries are paced (one per 500 slots, at most
  48 coins) because round-trip fees punish churn.
- **Broad tape momentum** — entry requires buy-heavy recent flow from
  several distinct buyers with the mark price actually rising, and no
  recent creator sell or single whale exit.
- **Flat small stake, no pyramiding** — one 0.07 SOL buy per coin, never a
  rebuy, at most the harness's five open positions.
- **Mechanical exits** — creator sell, hard stop, tight trailing stop off
  the peak mark, take profit, fade (quiet tape), and a holding-time cap.
- **Guardrail pacing** — if the slot clock says the bot is behind the
  20-coin round-trip pace, the entry bar relaxes in steps.

No clock, network, or randomness: two runs on the same data produce
byte-identical orders.

## Layout

- `main.ts` — entrypoint (`node main.ts`)
- `strategy.ts` — the trading logic
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored unchanged

Paper money only; nothing here trades real funds. MIT licensed.
