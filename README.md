# pump-paper-sprint-1214b

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/xiechao665-crypto/pump-paper-sprint-1214b/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/xiechao665-crypto/pump-paper-sprint-1214b/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A flow-following paper trader for pump.fun bonding curves. It only buys
young-but-proven curves where real SOL has accumulated and several distinct
buyers have pushed net flow strongly positive without one wallet dominating,
builds positions in slices under the per-batch order cap, and exits with a
hard stop, partial take-profit, trailing exit, and momentum-decay / time
stops. Small filler tickets keep the distinct-coin guardrail reachable when
entry pace falls behind. Deterministic: no clock, randomness, or network.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 line protocol on stdin/stdout:
`hello`, then one `batch` per slot, replying with orders for each batch.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
