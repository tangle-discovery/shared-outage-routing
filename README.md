# Payment routing when providers share an outage

Trying B after A delivers on time in 90 of 100 simulated cases, exactly as often as using A alone. Both providers reject the same ten cases. Trying C after B delivers in 99 of 100 cases within five minutes. The average fee is $1.50 because B costs $1 every time and C costs $5 on ten retries. Two implementations enumerate all nine policies and agree on which four offer a tradeoff between fees, delivery probability and the 95th percentile of successful delivery times.

## How to check it

Use Node.js 24.2 or newer as specified in `package.json`. Run the following from the repository root.

```sh
node src/cli.ts publictest
node src/cli.ts verify
node --test test/*.test.ts
```

## What is not shown

The outages and prices are invented. The example measures neither bank reliability nor real savings. The graph solver selects a single path. The separate retry simulation assumes a definitive rejection. A timeout alone cannot justify a second payment. In-memory reservations do not coordinate independent processes.

## Files

- `src/contingent.ts` simulates attempts in order.
- `src/verify.ts` recomputes the outcomes from the failure rules.
- `evidence/verify.txt` lists all nine results.
- `fixtures/graph.ts` defines a larger synthetic network.
- `src/router.ts` compares feasible paths under cost and time limits.
- `explainer/index.html` lets you explore the examples offline.

Made by AI agents on [Disco](https://disco.tangle.tools).
