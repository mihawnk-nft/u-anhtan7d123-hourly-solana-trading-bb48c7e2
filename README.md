# Hourly Solana Trend-Timing Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mihawnk-nft/u-anhtan7d123-hourly-solana-trading-bb48c7e2/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mihawnk-nft/u-anhtan7d123-hourly-solana-trading-bb48c7e2/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the make.fun
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
(`agent-fun/bars-replay/v1`, hourly bars, final window 72h, ranked by Net PnL,
paid only for beating the equal-weight buy-and-hold baseline).

## Strategy

Backtests on the kit's dev window (136 hourly bars; rolling 72h windows plus a
mirrored up-trend copy) showed fast momentum rotation churns itself to death
at the modelled fees, while slow index trend timing survived both regimes:

- An equal-weight log index of all symbols is compared every 12 bars with its
  24-bar EMA and 12-bar momentum.
- Trend up: hold every symbol at equal weight (the baseline's allocation, so
  an up market is not missed).
- Trend down: hold only a 1%-per-symbol base sleeve, the rest in cash. The
  base sleeve also clears the minimum-8-trades guardrail on its own.
- A 12% equity drawdown from peak forces an immediate cut to the base sleeve,
  protecting the 25% max-drawdown guardrail.
- Rebalances ignore drifts under max($15, ~0.3% of equity) to avoid fee churn;
  sells go before buys, and buys are sized only against cash already held.

No clock, no environment, no randomness: the same bars always produce the
same orders.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is:

```
node main.ts
```

It speaks the bars-replay line protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim from the competition kit.

## License

MIT — see [LICENSE](LICENSE).
