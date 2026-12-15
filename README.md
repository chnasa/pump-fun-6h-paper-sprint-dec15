# Quiet Pyramid — young-curve pyramid, trailing floor exit (Pump.fun 6H Paper Sprint, Dec 15)

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chnasa/pump-fun-6h-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chnasa/pump-fun-6h-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper money over a 6-hour pump.fun replay, ranked by net PnL.

## Strategy

Most fresh bonding curves die within slots, so this bot is picky:

- **Entry gate** — only a newborn curve (age ≤ 2 slots) whose real SOL
  reserve is already 7–30 SOL, where the creator's own create-slot buy was
  small (≤ 0.5 SOL), few distinct buyers have touched it (≤ 2), yet at
  least two buys landed in the last two slots. In short: strangers are
  buying, the creator is not propping it up, and it is not crowded yet.
- **Pyramid sizing** — first stake 0.15 SOL, then 0.1 SOL rungs (up to 16,
  at least 2 slots apart, 1 SOL max per coin) added only while spot is at
  or above the last buy price. Size is always capped under the harness
  order cap (1% of real reserve).
- **Defined exits** — take-profit at +26% of cost, stop-loss at −15%, a
  trailing floor at 85% of the best ratio once +8% has been seen, a
  60-slot time stop, and an immediate exit if the creator sells.
- **No re-entry** — a coin once traded is never bought again.
- **Guardrail probes** — late in the window, tiny 0.02 SOL round trips top
  up the distinct-coin count only if the main book traded too few coins.

Deterministic: no clock, no randomness, no environment reads.

## Layout

- `main.ts` — entry point handed to the kit shim.
- `strategy.ts` — the whole strategy, one readable file.
- `vendor/makefun-bot.ts` — the kit's official SDK shim, byte-identical.

## Local grade

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

(run from inside the unpacked competition kit.)
