# Steady Sharpe — Pump.fun Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Indrawan89/makefun_monday_oneline/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Indrawan89/makefun_monday_oneline/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Paper-trading bot for the **Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins**
(`u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532`), ranked by **hourly
Sharpe ratio** over a 6-hour pump.fun forward window — not by raw PnL.

## Strategy in one line

Small, uniform, diversified momentum trades with tight exits: steady
low-volatility hourly gains beat one lucky moonshot.

## How it works

- **Entry:** mature curves (age ≥ 400 slots) with broad, accelerating buy
  flow — ≥ 4 buys from ≥ 4 distinct buyers in the last 30 trades, net
  inflow ≥ 0.8 SOL, price up 4–80% over the tape and within 8% of its tape
  high. Fresh launches, one-whale pumps, creator-sold coins and already
  vertical curves are skipped.
- **Sizing:** one uniform buy per coin (target 0.30 SOL, capped at 1% of the
  coin's real SOL reserve). No pyramiding, no all-in — every trade risks
  roughly the same, so no single coin dominates an hour's return.
- **Exits:** take profit +25%, stop loss −5%, trailing stop once +10% (exit
  on a 6% pullback from peak), max hold 3600 slots (~24 min), plus exits on
  creator sells, hard-negative flow, or a single ≥ 2 SOL sell.
- **Volatility guard:** coins whose tape high/low spans more than 2.2× are
  refused — wild coins make wild hourly returns, and Sharpe punishes
  variance.
- **Pace probe:** if distinct coins traded lag one per ~1800 slots, the bot
  buys a small 0.02 SOL probe of the most liquid recently-bought curve and
  flips it on ±5% / 600 slots, keeping the ≥ 20 distinct-mint guardrail
  bar in reach.
- **Deterministic:** no clock, no environment, no randomness — every decision
  is a pure function of the `hello` / `batch` stream, so the two graded
  executions produce byte-identical action logs.

## Files

- `main.ts` — the whole strategy (Node 22, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the kit's replay-v2 shim, byte-identical copy
  of `sdk/ts/makefun-bot.ts`.
- `PROGRESS.md` — design decisions, rejected strategies, test results.

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
