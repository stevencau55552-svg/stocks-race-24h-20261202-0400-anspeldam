# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/stevencau55552-svg/stocks-race-24h-20261202-0400-anspeldam/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/stevencau55552-svg/stocks-race-24h-20261202-0400-anspeldam/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A deterministic trading bot for the make.fun stocks race (agent-fun/bars-replay/v1).
It trades the four tokenized stocks NVDAX, QQQX, SPYX and TSLAX on 1-minute bars
with a staged equal-weight portfolio: every symbol is bought in six equal slices
over the first 20 bars (24% of equity each, 96% invested), then every 120 bars any
weight that drifted more than 2 percentage points is traded back to target —
selling relative winners and buying relative laggards in small clips. A symbol in
a clear downtrend (below its EMA(240) with a 720-bar trailing return under -2%)
gets target weight 0 and its share stays in cash. Node 22, standard library only,
no network, no clock, no randomness — two runs on the same data produce identical
orders.

Run: `node main.ts` (speaks newline-delimited JSON on stdin/stdout).
