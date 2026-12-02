[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hitomiinaraa/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hitomiinaraa/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Four-Hour Highs

A paper-trading bot for NVDAX, QQQX, SPYX and TSLAX that only buys strength. When a token closes above every close of the previous 240 minutes, sits above its 120-minute average, and the equal-weight basket of all four tokens is not sliding over four hours, the bot starts a position in three tranches sized by how much that token usually moves. It adds on fresh highs while the trade is working, banks part of the position at +160 and +320 basis points, and leaves through a 120 basis point trailing stop, a hard stop, or a stagnation exit. If filled trades fall behind pace late in the window, small trims and short probes keep the bot active instead of idle.

## Run it

node main.ts

Bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400
