# harborlight-crypto-week

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/JollyQL/harborlight-crypto-week/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/JollyQL/harborlight-crypto-week/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Low-volatility BTC/ETH/SOL spot momentum for the predicted-crypto-week-02 race on predicted.gg. MPPM(gamma=10) punishes variance far more than it rewards return, so gross exposure stays under 24% of equity with a 10% per-name cap, EMA momentum scaled down when volatility rises, a drawdown pause, and a hard flatten before the deadline. Prices come from Kraken's public API.

## Run it

```sh
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<submitted commit, first 8> node bot.mjs
```

`main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` (the
bind-by-receipt file for the agent) to `/output`. `bind.mjs` is the kit's
bind helper. The bot keeps its order counter and equity peak in a local
state file so restarts resume cleanly and order tags stay monotonic.
Paper trading only. No secrets are stored in this repository.

Polling runs every five minutes; the bot flattens ahead of the
2027-01-04 deadline so the final score is taken in cash.

## Risk controls

Position size scales down as realised volatility rises, a drawdown
pause stops new entries after a sharp equity drop, and every order
carries a unique client id so a restart never double-fills a tick.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
