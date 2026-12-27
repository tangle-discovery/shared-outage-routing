import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, graphDigest, type GraphConfig } from "../src/graph.ts";
import { defaultGraphConfig } from "../fixtures/graph.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY, betterThan } from "../src/policy.ts";
import { evaluatePath, type Request } from "../src/evaluate.ts";
import { enumeratePaths } from "../src/solver-exact.ts";
import { commit, newExecutorState, observe, reconcile, failover, canFailover, totalPayouts, legPayoutCount } from "../src/executor.ts";
import { PAYMENTS_V1, type ObservedEvent } from "../src/types.ts";
import { formatAmount } from "../src/money.ts";

const req: Request = {
  tenantId: "tenant:acme",
  entityId: "entity:acme-us",
  transferId: "T1",
  planId: "P1",
  asOf: "2026-12-21T14:00:00.000Z",
  deadline: "2026-12-21T20:00:00.000Z",
  sourceAccountId: "usd-bankA",
  destinationId: "mxn-bankA",
  owner: "tenant:acme",
  promise: {
    kind: "fixed_debit",
    exactDebit: { assetId: "USD", atoms: "100000", scale: 2 },
    promisedCredit: { assetId: "MXN", atoms: "1820000", scale: 2 },
    minDelivery: { assetId: "MXN", atoms: "1820000", scale: 2 },
  },
};

function ev(legId: string, attemptId: string, eventId: string, status: ObservedEvent["status"], at: string, providerRef: string): ObservedEvent {
  return { version: PAYMENTS_V1, legId, attemptId, eventId, actualCredit:status==="settled" ? {assetId:"MXN",atoms:"1820725",scale:2} : undefined, providerRef, status, occurredAt: at, recordedAt: at, evidenceRef: `e://${eventId}` };
}

test("D1: FX spread in bps is the numeraire spread over the debit value", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const l3 = d.feasible.find((e) => e.pathIds.join(">") === "L3-bankA-direct")!;
  // route 18.22 MXN/USD against benchmark 18.20: a small gain, about -11 bps of the debit
  assert.ok(Math.abs(l3.fxSpreadBps) <= 15, `spread ${l3.fxSpreadBps}`);
  const expected = Math.round((Number(l3.fxSpreadNumeraire) * 10000) / Number(l3.customerDebitValueNumeraire));
  assert.equal(l3.fxSpreadBps, expected);
});

test("D2: itemized plan fees reconcile with the objective", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const num = plan.benchmarks["USD"]; // numeraire scale 2
  assert.ok(num);
  let sum = 0n;
  for (const leg of plan.legs) {
    for (const k of ["provider", "network", "funding", "other"] as const) sum += BigInt(leg.fees[k].atoms);
  }
  assert.equal(sum.toString(), plan.objective.expectedFeeNumeraire);
  assert.equal(plan.objective.processorCostNumeraire, plan.objective.expectedFeeNumeraire);
});

test("D3: cost-first objective picks the cheaper route", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, { ...DEFAULT_POLICY, objectiveOrder: "safety_then_cost_then_ontime_then_speed" }, { computeFlips: false });
  assert.ok(d.chosen);
  assert.ok(d.cheapest);
  assert.equal(d.chosen!.processorCostNumeraire, d.cheapest!.processorCostNumeraire);
});

test("D4: all-in cost cap is enforced", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, { ...DEFAULT_POLICY, maxAllInCostBps: 0 }, { computeFlips: false });
  assert.equal(d.chosen, null);
  assert.ok(d.noSafeRouteReason);
});

test("D5: capacity is compared in numeraire, not in raw asset atoms", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const leg = plan.legs[0];
  assert.ok(leg.debitNumeraire);
  const capacity: Record<string, string> = { [leg.legId]: "200000" };
  const s = newExecutorState(plan, capacity);
  const c = commit(s, plan, plan.asOf);
  assert.equal(c.ok, true, c.reason);
});

test("D6: graph digest changes when a nested leg field changes", () => {
  const a = graphDigest(defaultGraphConfig);
  const mutated: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  mutated.legs[0].rate = { num: "1999", den: "100" };
  const b = graphDigest(mutated);
  assert.notEqual(a, b);
});

test("I1: the planner rejects a route whose leg capacity is below the debit", () => {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const l3 = cfg.legs.find((l) => l.id === "L3-bankA-direct")!;
  l3.capacityNumeraire = "50000"; // below the 100000 debit
  const g = buildGraph(cfg);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  assert.ok(!d.chosen || d.chosen.pathIds.join(">") !== "L3-bankA-direct");
});

test("L1: a later leg whose quote expires before it starts is infeasible", () => {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const l2 = cfg.legs.find((l) => l.id === "L2-offramp-eth-mxn")!;
  l2.quoteTtlSec = 10; // leg starts at about 90s, so the quote is dead
  const g = buildGraph(cfg);
  const paths = enumeratePaths(g, "usd-bankA", "mxn-bankA", 4, { owner: "tenant:acme" }).paths;
  const crypto = paths.find((p) => p.map((l) => l.id).join(">") === "L1-onramp-eth>L2-offramp-eth-mxn")!;
  const e = evaluatePath(cfg, crypto, req, DEFAULT_POLICY);
  assert.equal(e.feasible, false);
  assert.ok(e.infeasibleReasons.some((r) => r.includes("quote expires")));
});

test("S1: no second payout after a refund and a late settlement across a failover", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const capacity: Record<string, string> = { [legId]: "200000" };
  const s = newExecutorState(plan, capacity);
  const c = commit(s, plan, plan.asOf);
  const a1 = c.attemptIds[0];
  observe(s, ev(legId, a1, "x1", "ambiguous_debit", "2026-12-21T14:00:05.000Z", "ref"));
  reconcile(s, a1, "refunded", "2026-12-21T14:05:00.000Z");
  const f = failover(s, plan, legId, "2026-12-21T14:05:30.000Z");
  assert.equal(f.ok, true);
  observe(s, ev(legId, f.attemptId!, "x2", "settled", "2026-12-21T14:06:00.000Z", "ref-backup"));
  observe(s, ev(legId, a1, "x3", "settled", "2026-12-21T14:20:00.000Z", "ref"));
  assert.equal(totalPayouts(s), 1);
  assert.equal(legPayoutCount(s, legId), 1);
});

test("S2: a second commit for the same plan is refused", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const s = newExecutorState(plan, { [legId]: "500000" });
  assert.equal(commit(s, plan, plan.asOf).ok, true);
  const second = commit(s, plan, plan.asOf);
  assert.equal(second.ok, false);
  assert.equal(s.reservations.length, 1);
});

test("S3: failover is refused after a payout on the leg", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const s = newExecutorState(plan, { [legId]: "500000" });
  const c = commit(s, plan, plan.asOf);
  observe(s, ev(legId, c.attemptIds[0], "y1", "settled", "2026-12-21T14:01:00.000Z", "ref"));
  assert.equal(canFailover(s, legId), false);
});

test("A2a: two legs that share one capacity key cannot over-commit", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const leg = plan.legs[0];
  const twoLeg = { ...plan, legs: [{ ...leg, legId: "funding", toAsset:leg.fromAsset, credit:leg.debit, quote:{...leg.quote,toAsset:leg.fromAsset,rate:{num:"1",den:"1"}} }, leg] };
  const s = newExecutorState(twoLeg, { SHARED: "150000" });
  const c = commit(s, twoLeg, twoLeg.asOf, { legCapacityKey: () => "SHARED" });
  assert.equal(c.ok, false);
  assert.ok(BigInt(s.capacity.SHARED) >= 0n);
});

test("A2b: a stale state version cannot commit", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const s = newExecutorState(plan, { [plan.legs[0].legId]: "500000" });
  const v = s.stateVersion;
  assert.equal(commit(s, plan, plan.asOf, { expectStateVersion: v }).ok, true);
  const stale = { ...plan, planId: "P1b", transferId: "T1b" };
  assert.equal(commit(s, stale, stale.asOf, { expectStateVersion: v }).ok, false);
});

test("A2c: a re-plan of the same transfer does not reserve again", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const s = newExecutorState(plan, { [plan.legs[0].legId]: "500000" });
  assert.equal(commit(s, plan, plan.asOf).ok, true);
  const replan = { ...plan, planId: "P1b" };
  assert.equal(commit(s, replan, replan.asOf).ok, false);
  assert.equal(s.reservations.length, 1);
});

test("A3e: fixed debit below the promised credit is refused", () => {
  const g = buildGraph(defaultGraphConfig);
  const bad: Request = { ...req, promise: { ...req.promise, promisedCredit: { assetId: "MXN", atoms: "1900000", scale: 2 } } };
  const d = decide(bad, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
});

test("A4b: with hardDeadline false a route past the p95 window is returned by both solvers", () => {
  const g = buildGraph(defaultGraphConfig);
  const tight: Request = { ...req, deadline: "2026-12-21T14:06:40.000Z" };
  const policy = { ...DEFAULT_POLICY, hardDeadline: false, minOnTimeProbability: 0.1 };
  const exact = decide(tight, g, { ...policy, algorithm: "exact" }, { computeFlips: false });
  const label = decide(tight, g, { ...policy, algorithm: "label_setting" }, { computeFlips: false });
  assert.ok(exact.chosen, "exact found no route");
  assert.ok(label.chosen, "label found no route");
});

test("A6a: FX spread in numeraire agrees in sign with the bps spread", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const c = d.chosen!;
  if (c.fxSpreadBps < 0) assert.ok(c.fxSpreadNumeraire <= 0n, `bps ${c.fxSpreadBps} numeraire ${c.fxSpreadNumeraire}`);
  if (c.fxSpreadBps > 0) assert.ok(c.fxSpreadNumeraire >= 0n);
});

test("A6b: itemized fees reconcile with processor cost and all-in cost", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  let proc = 0n;
  let all = 0n;
  for (const leg of plan.legs) {
    proc += BigInt(leg.fees.provider.atoms) + BigInt(leg.fees.network.atoms) + BigInt(leg.fees.funding.atoms) + BigInt(leg.fees.other.atoms);
    all += BigInt(leg.fees.fx.atoms);
  }
  assert.equal(proc.toString(), plan.objective.processorCostNumeraire);
  assert.equal((proc + all).toString(), plan.objective.allInCostNumeraire);
});

test("A6c: the graph digest is wide and changes with a nested edit", () => {
  assert.equal(graphDigest(defaultGraphConfig).length, 32);
  const m: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  m.legs[3].deps = ["x"];
  assert.notEqual(graphDigest(defaultGraphConfig), graphDigest(m));
});

test("betterThan honors the frozen objective order on PathEval fields", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const a = d.feasible[0];
  const b = d.feasible[1] ?? a;
  // reflexive and antisymmetric sanity
  assert.equal(betterThan(a, a, DEFAULT_POLICY.objectiveOrder), false);
  if (a.processorCostNumeraire !== b.processorCostNumeraire) {
    const cheaper = a.processorCostNumeraire < b.processorCostNumeraire ? a : b;
    const dearer = cheaper === a ? b : a;
    assert.equal(betterThan(cheaper, dearer, "safety_then_cost_then_ontime_then_speed"), true);
  }
  assert.equal(formatAmount(a.credit).length > 0, true);
});
