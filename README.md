# ovn02-pump-fun — Six-Hour Pump.fun Paper Trading Sprint

[![competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Xyzar29/ovn02-pump-fun-paper-trading/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Xyzar29/ovn02-pump-fun-paper-trading/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A momentum paper-trading bot for pump.fun memecoins on the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
competition on make.fun.

## Strategy

Fresh pump.fun curves mostly dump, so the bot only buys a curve that has
survived its first ~150 slots **and** shows accelerating buy pressure:
several distinct buyers, net SOL flowing in, and the price rising and
holding near its recent high over a 30-slot window. Each entry is a small
fixed stake of 0.1 SOL (at most 5 open positions, no pyramiding), so a false
start costs at most one stake plus fees.

Every position is sold whole on the first of:

- **Take-profit** — mark value reaches 112% of cost.
- **Stop-loss** — mark value falls to 94% of cost.
- **Trailing stop** — once up 5%, sell if the value falls to 88% of its peak.
- **Fade** — net flow turns negative while the position is flat or down.
- **Time limit** — held more than 800 slots without being up 10%.

Tiny 0.02 SOL probe round trips keep the run above the guardrail of
round trips on at least 20 coins if the momentum entries fall behind pace.

## Run

The grader runs `node /bot/main.ts` (Node 22). The bot speaks the
`agent-fun/replay/v2` protocol via the vendored SDK shim in
`vendor/makefun-bot.ts` (a byte-identical copy of the kit's
`sdk/ts/makefun-bot.ts`). It is deterministic: no clock, no randomness,
no network, no environment secrets.

## Files

- `main.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored unchanged.
- `LICENSE` — MIT.
