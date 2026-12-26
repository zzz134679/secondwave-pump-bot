# SECONDWAVE — Selective Second-Wave Momentum for the pump.fun Replay

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/zzz134679/secondwave-pump-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/zzz134679/secondwave-pump-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A TypeScript trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899):
24 hours of pump.fun bonding-curve chain data replayed against a virtual 10 SOL account,
ranked by net PnL after every fee. No real funds, no external accounts, no network.

## The mechanism

Most fresh pump.fun curves are bundled launches that dump within minutes; curves that stall at
high real reserves dump too; and every round trip pays ~2.5% in curve fees plus transaction
fees, so churn is death. SECONDWAVE therefore trades only the **second wave**:

- **Survival + re-accumulation entry.** A curve must be past its launch slots, hold a meaningful
  real SOL reserve, and show broad buy pressure — many distinct buyers, accelerating net SOL
  inflow, a rising price holding near its window high after a dip — with no single whale
  dominating and no recent creator exit. A first vertical spike or one big wallet is not a signal.
- **Probe, then pyramid.** The first buy is small; adds happen only into confirmed continuation
  (price above entry and fresh net inflow), up to a capped total stake per coin, always inside
  the harness's 1%-of-real-reserve order cap and 5-position limit.
- **Asymmetric exits.** Hard stop, trailing stop that arms only after a real gain, partial
  take-profit into strength, flow-reversal exit, creator-exit, and a time stop. Winners are
  allowed to run because pump.fun payoffs are right-skewed; losers are cut before they compound.
- **Loss brake.** Size halves after a bad stretch and new entries stop after a worse one,
  keeping max drawdown far from the 50% guardrail. A tiny late probe path tops up the
  20-distinct-coin minimum only if selective entries were too few.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the whole strategy: a deterministic pure function of the batch stream
  (no clock, no randomness, no I/O), so the two graded executions match byte for byte
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

Parameters were chosen from a broad, flat region of the dev window (checked across window
halves, doubled fees, alternate failed-transaction seeds, and parameter perturbations), not
from a single peak.
