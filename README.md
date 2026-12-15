# pump-fun-6h-paper-sprint-dec15-9d39e815

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/bede328/pump-fun-6h-paper-sprint-dec15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/bede328/pump-fun-6h-paper-sprint-dec15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun `pumpfun-replay/v2`
(Pump.fun 6H Paper Sprint, Dec 15). No network, no clock, no randomness.

Strategy:
- Scout: small first buy (capped by the 1%-of-reserve order limit) when
  violent broad demand appears on a fresh launch: at least two buys of
  2.4+ SOL from distinct wallets within 7 slots, 5.5+ SOL buy volume, sell
  share at most 15%, real reserve 10-35 SOL (proven curve, not yet
  extended), coin age at most 200 slots. Tight buy slippage (60 bps) plus a
  chase cap on retries makes entries limit-style instead of chasing.
- Ladder: adds only into proven winners (position value at least 1.35x cost)
  while a fresh 2+ SOL buy arrived within 6 slots and price is near its
  peak, with a hard per-coin cost cap of 22% of equity.
- Exits: hard stop at 0.96x cost, stagnation timeout to free one of the few
  position slots for breadth, staged harvests at 1.7x / 2.8x, and a trailing
  stop on winners (tighter above a 2.5x peak).
- Risk: equity drawdown breaker pauses new scouts beyond 28% drawdown (with
  a hard timeout so it can never deadlock); per-coin cooldowns and a max
  entries-per-coin cap prevent churn.

Run: `node main.ts` (speaks agent-fun/replay/v2 on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts`).

---

<sub>Entered on [make.fun](https://make.fun/?ref=tbzznm8v&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
