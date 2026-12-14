# Momentum Sniper — Pump.fun 6H Paper Sprint (Dec 14)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template.
It buys only young coins whose price has risen 10% above their first-seen
price, sizes each buy at most 0.05 SOL, and exits fast on a +25% take-profit,
a −15% stop-loss, or a 4,000-slot time stop. Paper money only; no real funds
are ever traded.

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/isnames2/pumpfun-paper-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/isnames2/pumpfun-paper-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

## How it works

- **Entry:** on each batch, a coin whose price first reaches 1.10x its
  first-seen price within its first 10 trades is bought once, for
  `min(0.05 SOL, 1% of its real SOL reserve)`, when a position slot and cash
  are free. Coins that never show that early momentum are skipped.
- **Exit:** every batch, each held position is sold in full when its mark
  price hits +25% (take-profit), −15% (stop-loss), or the position has been
  held more than 4,000 slots.
- **Safety:** at most 5 open positions, at most 16 orders per batch, buys
  never exceed the 1%-of-real-reserve size cap, and every order respects the
  cash on hand. The bot is fully deterministic: no clock, no environment,
  no randomness.

## Layout

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's bot shim, copied byte-identical from the kit's `sdk/ts/makefun-bot.ts`
- `LICENSE` — MIT

## Local grade

From the unpacked kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
