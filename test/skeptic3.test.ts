import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, type GraphConfig, type GraphNode, type LegSpec } from "../src/graph.ts";
import { defaultGraphConfig, addSyntheticBank } from "../fixtures/graph.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { evaluatePath, type Request } from "../src/evaluate.ts";
import { enumeratePaths } from "../src/solver-exact.ts";
import { labelSetting } from "../src/solver-label.ts";
import { commit, newExecutorState, observe, failover, totalPayouts, SharedLedger } from "../src/executor.ts";
import { PAYMENTS_V1, type ObservedEvent } from "../src/types.ts";
import { replayPlan } from "../src/replay.ts";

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

function ev(legId: string, attemptId: string, eventId: string, status: ObservedEvent["status"], at: string): ObservedEvent {
  return { version: PAYMENTS_V1, legId, attemptId, eventId, actualCredit:status==="settled" ? {assetId:"MXN",atoms:"1820725",scale:2} : undefined, providerRef: "ref", status, occurredAt: at, recordedAt: at, evidenceRef: `e://${eventId}` };
}

test("A1: a settlement whose event legId differs from the attempt legId cannot pay twice", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const s = newExecutorState(plan, { [legId]: "500000" });
  const c = commit(s, plan, plan.asOf);
  const a1 = c.attemptIds[0];
  observe(s, ev(legId, a1, "r1", "rejected", "2026-12-21T14:00:05.000Z"));
  const f = failover(s, plan, legId, "2026-12-21T14:00:06.000Z");
  assert.equal(f.ok, true);
  observe(s, ev(legId, f.attemptId!, "s1", "settled", "2026-12-21T14:00:07.000Z"));
  const ghost = observe(s, ev("ghost-leg", a1, "s2", "settled", "2026-12-21T14:00:08.000Z"));
  assert.equal(ghost.secondPayoutBlocked, true);
  assert.equal(totalPayouts(s), 1);
});

test("A2: fixed debit whose exactDebit exceeds maxDebit is refused", () => {
  const g = buildGraph(defaultGraphConfig);
  const bad: Request = { ...req, promise: { ...req.promise, maxDebit: { assetId: "USD", atoms: "50000", scale: 2 } } };
  const d = decide(bad, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
});

test("A3: fixed debit without minDelivery is refused by the planner", () => {
  const g = buildGraph(defaultGraphConfig);
  const bad: Request = { ...req, promise: { kind: "fixed_debit", exactDebit: req.promise.exactDebit, promisedCredit: req.promise.promisedCredit } };
  const d = decide(bad, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
});

test("A10: a shared-key release credits the key it was drawn from, not a phantom bucket", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const leg = plan.legs[0];
  const twoLeg = { ...plan, legs: [{ ...leg, legId: "funding", toAsset:leg.fromAsset, credit:leg.debit, quote:{...leg.quote,toAsset:leg.fromAsset,rate:{num:"1",den:"1"}} }, leg] };
  const s = newExecutorState(twoLeg, { SHARED: "300000" });
  const c = commit(s, twoLeg, twoLeg.asOf, { legCapacityKey: () => "SHARED" });
  assert.equal(c.ok, true);
  assert.equal(s.capacity.SHARED, "100000");
  observe(s, ev(twoLeg.legs[0].legId, c.attemptIds[0], "r1", "rejected", "2026-12-21T14:00:05.000Z"));
  assert.equal(s.capacity.SHARED, "200000");
  assert.equal(s.capacity[leg.legId], undefined);
});

test("A17: itemized fees on a multi-leg plan sum exactly to the objective", () => {
  const g = buildGraph(defaultGraphConfig);
  const tight: Request = { ...req, deadline: "2026-12-21T14:08:20.000Z" }; // 500s, only the crypto route fits
  const d = decide(tight, g, DEFAULT_POLICY, { computeFlips: false });
  assert.ok(d.chosen && d.chosen.legs.length >= 2, `chosen ${d.chosen?.pathIds.join(">")}`);
  const plan = buildPlan(tight, g, DEFAULT_POLICY, d, "P1");
  let proc = 0n;
  let all = 0n;
  for (const leg of plan.legs) {
    proc += BigInt(leg.fees.provider.atoms) + BigInt(leg.fees.network.atoms) + BigInt(leg.fees.funding.atoms) + BigInt(leg.fees.other.atoms);
    all += BigInt(leg.fees.fx.atoms);
  }
  assert.equal(proc.toString(), plan.objective.processorCostNumeraire);
  assert.equal((proc + all).toString(), plan.objective.allInCostNumeraire);
});

test("A18: contribution equals customer price minus actual recipient proceeds minus processor cost", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const o = plan.objective;
  assert.equal(
    (BigInt(o.customerPriceNumeraire) - BigInt(o.recipientProceedsNumeraire) - BigInt(o.processorCostNumeraire)).toString(),
    o.expectedContributionNumeraire,
  );
});

test("A20: replaying a stored plan against a changed graph reports the mismatch", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const same = replayPlan(plan, buildGraph(defaultGraphConfig));
  assert.equal(same.graphMatches, true);
  assert.equal(same.sameChosen, true);
  const changed = replayPlan(plan, buildGraph(addSyntheticBank(defaultGraphConfig, "bankD")));
  assert.equal(changed.graphMatches, false);
});

test("SharedLedger: two commits that share one rail cannot both reserve it", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(req, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(req, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const ledger = new SharedLedger({ [legId]: "150000" });
  const other = { ...plan, transferId: "T2", planId: "P2" };
  assert.equal(ledger.commit(plan, plan.asOf).ok, true);
  assert.equal(ledger.commit(other, other.asOf).ok, false);
});

test("A7/A8: a cheap but infeasible leg cannot prune the feasible route in the label solver", () => {
  const cfg: GraphConfig = {
    version: "cheap-infeasible",
    numeraireAsset: "USD",
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2 },
    benchmarks: { USD: { rateToNumeraire: { num: "100", den: "100" } }, MXN: { rateToNumeraire: { num: "100", den: "1820" } } },
    outages: {},
    nodes: [
      { id: "n0", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "nM", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n2", kind: "bank", location: "MX", asset: "MXN", owner: "o" },
    ] as GraphNode[],
    legs: [
      { id: "L-cheap", from: "n0", to: "nM", rail: "r", provider: "p", calendar: "C24", rate: { num: "100", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "50000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
      { id: "L-slow", from: "n0", to: "nM", rail: "r", provider: "p", calendar: "C24", rate: { num: "100", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 100, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
      { id: "L-end", from: "nM", to: "n2", rail: "r", provider: "p", calendar: "C24", rate: { num: "1820", den: "100" }, benchmarkRate: { num: "1820", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
    ] as LegSpec[],
    calendars: { C24: { id: "C24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" } },
  };
  const g = buildGraph(cfg);
  const r: Request = { ...req, sourceAccountId: "n0", destinationId: "n2", owner: "o", promise: { kind: "fixed_debit", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "MXN", atoms: "1", scale: 2 }, minDelivery: { assetId: "MXN", atoms: "1", scale: 2 } } };
  const exact = enumeratePaths(g, "n0", "n2", 4, { owner: "o" }).paths.map((p) => evaluatePath(cfg, p, r, DEFAULT_POLICY)).filter((e) => e.feasible).map((e) => e.pathIds.join(">"));
  const label = labelSetting(g, "n0", "n2", r.promise.exactDebit, 4, { owner: "o", asOfMs: new Date(r.asOf).getTime() }).paths
    .map((p) => evaluatePath(cfg, p, r, DEFAULT_POLICY))
    .filter((e) => e.feasible)
    .map((e) => e.pathIds.join(">"));
  assert.deepEqual(exact, ["L-slow>L-end"]);
  assert.deepEqual(label, ["L-slow>L-end"]);
});
