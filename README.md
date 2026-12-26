# Hourly Solana Trading Bot — Volatility-Scaled Momentum

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/qsc985/u-anhtan7d123-hourly-solana-trading-bb48c7e2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/qsc985/u-anhtan7d123-hourly-solana-trading-bb48c7e2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript bot for the [make.fun](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
hourly Solana bars replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), speaking
`agent-fun/bars-replay/v1` through the vendored SDK in `vendor/makefun-bars.ts`. Run it with
`node main.ts`; it reads hello/batch lines on stdin and replies with orders on stdout.

## Strategy

- **Scoring** — each symbol's 3h/6h/24h log returns are divided by its own realised hourly
  volatility, so a calm drift and a memecoin spike are compared in units of their own noise.
  A short-vs-long EMA trend term confirms steadiness, and a mean-reversion brake penalises
  symbols stretched far above their 24h mean (buying a blow-off top is how hourly bots die).
  A dip inside an intact uptrend gets a small bonus instead of a penalty.
- **Portfolio** — up to four names (three names under a 25% per-symbol cap can only reach 75%
  invested, a structural drag against fully-invested buy-and-hold). Weights are score- and
  volatility-scaled with a cap just under the limit. Total exposure follows the cross-sectional
  regime: ~94% when the median 24h return is positive, ~68% when mildly negative, ~36% (or
  less) in a broad sell-off, where holding cash itself beats buy-and-hold.
- **Risk** — rebalance every 6 bars; a volatility-scaled trailing stop exits holdings between
  rebalances; a portfolio drawdown guard flattens and cools down well before the 25% limit.
  Buys are shrunk rather than paying excessive pool impact, weight drift under 2% of equity
  is ignored and held names get ranking hysteresis so fees do not churn the book, and when
  buys need cash that sells will free, the
  sells go first and the buys follow on the next bar.
- **Guardrails** — a trade-count guard forces a weakest-to-strongest swap late in the window
  if a flat market has left the bot under the 8-trade minimum.

No clock, no randomness, no network: two runs on the same bars produce identical orders.

## License

MIT — see [LICENSE](LICENSE).
