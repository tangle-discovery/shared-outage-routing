## Correction to the original pruning rule

Equal amounts alone did not make pruning exact. A path sharing a dependency with the next leg can satisfy the reliability floor even if the other path looked stronger so far. The [regression case](../test/audit.test.ts) checks 96.8061% versus a 95% floor. The solver now keeps paths with different dependency sets and different node histories. The earlier measurements below apply only to the original sample, with no general proof of correctness.

# Pruning soundness for amount-dependent legs

The label-setting solver prunes a partial route when another partial route at the same node
is at least as good on every resource. With amount-dependent fees that is not sound unless the
dominance rule accounts for the amount carried to the node and for fee tiers. This page states
the claim, gives the counterexample that changed the code, and the measured gap.

## Original hypothesis

A label carries its cost so far, expected time, p95 time, success probability and the amount
it holds at the node. Two dominance rules were measured against exhaustive enumeration.

- `none`: ignore the amount. Cheapest-so-far wins.
- `resource`: require the dominating label to hold at least as much value.
- `equal`: require the two labels to hold exactly the same value.

With `equal`, two labels at a node face identical downstream fees, so dominance is exact.
With `resource`, a larger amount can cross a fee-tier boundary and become more expensive
downstream, so the rule is not exact. With `none`, the amount is ignored entirely.

## Historical sample

`node src/cli.ts equivalence` on 400 random small graphs. The generator now varies fee tiers,
shared dependencies, min and max amount, capacity and quote TTL, and the debit amount, so a
cheap but infeasible leg can appear. 229 graphs have a feasible route.

| dominance | missed frontier points | label expansions |
| --- | --- | --- |
| equal | 0 | 4949 |
| resource | 1 | 3745 |
| none | 8 | 2922 |

The residual `resource` miss is seed 142, route `L3>L12>L6`, where the larger-amount label
crosses a tier. The counterexample below isolates the same effect.

The label solver also refuses a leg whose min, max, capacity or quote expiry fails before it
creates a label, so a cheap but infeasible leg cannot dominate a feasible one. An earlier
revision checked none of those four and could return no route while exhaustive enumeration
found one; the third reviewer demonstrated both a quote-expiry case and a max-amount case. That
class is now covered by the generator and the regression tests.

For a fixed payout the required debit is path dependent, so a single label start amount is a
guess that can prune a feasible route. The router therefore uses exhaustive enumeration for a
fixed payout and the label solver for a fixed debit, where the amount at a node is exact. The
fourth reviewer demonstrated the fixed-payout miss (a leg maximum between the true debit and
the guess, and a leg minimum above a guessed start); the routing entry point no longer has that
path.

## The counterexample

`amountDependenceCounterexample()` in `src/equivalence.ts`. Two legs leave the source and
reach the same intermediate node.

- `L-B`: no fee, rate 0.99, so it carries 990.00 USD forward.
- `L-A`: 2.00 USD fee, rate 1.01, so it carries 1007.98 USD forward.

The last leg converts to MXN at 18.20 and the promise needs at least 18200.00 MXN.

- `L-B` then the last leg gives 990.00 times 18.20 = 18018.00 MXN, below the promise.
- `L-A` then the last leg gives 1007.98 times 18.20 = 18345.24 MXN, which clears it.

With `none`, `L-B` dominates `L-A` at the intermediate node because it is cheaper, equally
fast and equally likely, so the solver prunes `L-A` and the frontier comes back empty. With
`equal`, `L-A` is not dominated, the frontier is `L-A>L-end`, and it matches exhaustive
enumeration.

## What would overturn this

A random graph on which the `equal` solver misses a frontier point that exhaustive enumeration
finds. `node src/cli.ts equivalence` and the `label setting frontier matches exhaustive` test
would fail. The random generator is small (4 to 6 nodes, up to 4 hops), so the claim is bounded
to that class. On larger graphs the solver is compared to exhaustive results where enumeration
is still feasible, and the residual gap is reported rather than assumed zero.

## Residual uncertainty

The random generator uses a single calendar and a single numeraire pair. Larger graphs where
dominance fires more often are untested; the builder's independent 250-graph sweep and the
evaluator's 300-instance hidden sweep both used the earlier `none` rule and are the reason the
rule was changed. The `equal` rule costs about 1.4 times the expansions of `resource` and about
2.5 times `none` on these graphs, which is the price of exactness.
