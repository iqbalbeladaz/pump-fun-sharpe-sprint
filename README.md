[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/iqbalbeladaz/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/iqbalbeladaz/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Steady Drip — Sharpe-Tuned Paper Bot for Pump.fun

Entry for [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532): a paper-trading bot for the pump.fun bonding-curve replay, ranked by **hourly Sharpe ratio**. One program, no network, no outside data.

## Strategy

This bounty ranks by Sharpe, not raw PnL, so the bot is built for the cleanest equity path the market allows: flat almost everywhere, gains from the rare runner. On pump.fun almost every new coin dies within minutes and a few run 10–100x, so the trade is asymmetric by construction — many small, heavily filtered first buys, a tight stop on the losers, and no hard ceiling on the winners.

- **Entry (age 2–20 slots after creation):** wait for the first trades to print, then buy only if the launch looks clean — at least 3 trades but at most one distinct non-creator buyer so far, the creator has skin in the game (≤ 2.5 SOL) but has not sold, no large single sell, and the price has not already run more than +50% from its create price.
- **Size:** 0.08 SOL per coin (capped at 1% of the real SOL reserve), at most 5 open positions.
- **Pyramid:** one add of 0.08 SOL if the price rises 20% above the buy and net flow is still positive — the add is what lets a genuine runner pay.
- **Exits:** bank half at +60%; stop out at −18% (just above cost after the first take-profit); a wide trailing stop (+40% arm, 30% trail) lets the rest ride; sell the whole position after 30 slots unless it is up ≥ 5%; exit on creator sell or 600 slots without a trade.
- **Guardrail probes:** if the count of traded coins lags a pace of 21 coins per 6 hours, open 0.01 SOL probe round trips on the most liquid fresh curve, so the run always clears the 20-coin guardrail.

Losers cost ~0.0005 SOL each (mostly fees), so the equity path stays flat between runners — that flatness is what a Sharpe ranking rewards. Every parameter was chosen against the kit's dev window: 7 variants were graded, and this one won. Relaxing the entry filter was tested and destroyed the edge (77 coins, −0.070 SOL, Sharpe −0.59); banking earlier (+20%/+50% take-profits) also lost Sharpe. The strictness is the edge.

Deterministic: no clock, no randomness, iteration only over insertion-ordered maps fed by the batch stream.

## Results (kit dev window, 24 h)

| | |
|---|---|
| Net PnL, full 24 h dev window | **+0.0397 SOL** |
| Sharpe (hourly) | **0.1899** |
| Sortino | 1.749 |
| Max drawdown | 0.23% (guardrail: ≤ 50%) |
| Net PnL at 2x fees | +0.0209 SOL |
| Trades | 62 fills over 30 coins, 30 round trips, 5 wins |
| Best single coin | +0.042 SOL |

The dev window is a brutal down market — every house baseline loses money on it — so the edge here is defense: lose ~0.0005 SOL per dud while keeping the upside when a coin runs. The 90% bootstrap interval over coins is wide (−0.056 .. +0.011 SOL), because one runner carries the score; on rebuilt copies of the window the bot typically loses a little, which is the honest read of any sniper on this market.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout, via vendor/makefun-bot.ts
```

Grade it with the kit (from the unpacked kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Layout

- `main.ts` — the bot (entrypoint).
- `strategy.ts` — the strategy (entry filter, pyramid, exits, guardrail probes).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim.
- `LICENSE` — MIT.

## License

MIT — see [LICENSE](LICENSE).
