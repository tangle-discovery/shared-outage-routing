import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, type GraphConfig, type GraphNode, type LegSpec } from "../src/graph.ts";
import { defaultGraphConfig } from "../fixtures/graph.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { evaluatePath, type Request } from "../src/evaluate.ts";
import { enumeratePaths } from "../src/solver-exact.ts";
import { labelSetting } from "../src/solver-label.ts";
import { commit, newExecutorState } from "../src/executor.ts";

const base: Request = {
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

test("B1: malformed promise amounts decline instead of throwing", () => {
  const g = buildGraph(defaultGraphConfig);
  const cases: Request[] = [
    { ...base, promise: { ...base.promise, promisedCredit: { assetId: "MXN", atoms: "abc", scale: 2 } } },
    { ...base, promise: { ...base.promise, promisedCredit: { assetId: "MXN", atoms: "1", scale: -1 } } },
    { ...base, promise: { ...base.promise, maxDebit: { assetId: "EUR", atoms: "1", scale: 2 } } },
    { ...base, asOf: "not-a-date" },
  ];
  for (const c of cases) {
    let threw = false;
    let d: ReturnType<typeof decide> | null = null;
    try {
      d = decide(c, g, DEFAULT_POLICY, { computeFlips: false });
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(d!.chosen, null);
  }
});

test("B2: the source account owner rule is enforced", () => {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  cfg.nodes.find((n) => n.id === "usd-bankA")!.owner = "tenant:someone-else";
  const g = buildGraph(cfg);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
});

test("B3: the label solver honors eligibleDestinationOwners", () => {
  const cfg: GraphConfig = {
    version: "elig",
    numeraireAsset: "USD",
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2 },
    benchmarks: { USD: { rateToNumeraire: { num: "100", den: "100" } }, MXN: { rateToNumeraire: { num: "100", den: "1820" } } },
    outages: {},
    nodes: [
      { id: "n0", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n1", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n2", kind: "bank", location: "MX", asset: "MXN", owner: "o" },
    ] as GraphNode[],
    legs: [
      { id: "L-cheap", from: "n0", to: "n1", rail: "r", provider: "p", calendar: "C24", rate: { num: "100", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [], eligibleDestinationOwners: ["someone-else"] },
      { id: "L-good", from: "n0", to: "n1", rail: "r", provider: "p", calendar: "C24", rate: { num: "100", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
      { id: "L-end", from: "n1", to: "n2", rail: "r", provider: "p", calendar: "C24", rate: { num: "1820", den: "100" }, benchmarkRate: { num: "1820", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
    ] as LegSpec[],
    calendars: { C24: { id: "C24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" } },
  };
  const g = buildGraph(cfg);
  const r: Request = { ...base, sourceAccountId: "n0", destinationId: "n2", owner: "o", promise: { kind: "fixed_debit", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "MXN", atoms: "1", scale: 2 }, minDelivery: { assetId: "MXN", atoms: "1", scale: 2 } } };
  const exact = enumeratePaths(g, "n0", "n2", 4, { owner: "o" }).paths.map((p) => evaluatePath(cfg, p, r, DEFAULT_POLICY)).filter((e) => e.feasible).map((e) => e.pathIds.join(">"));
  const label = labelSetting(g, "n0", "n2", r.promise.exactDebit, 4, { owner: "o", asOfMs: new Date(r.asOf).getTime() }).paths
    .map((p) => evaluatePath(cfg, p, r, DEFAULT_POLICY))
    .filter((e) => e.feasible)
    .map((e) => e.pathIds.join(">"));
  assert.deepEqual(exact, ["L-good>L-end"]);
  assert.deepEqual(label, ["L-good>L-end"]);
});

test("B4: commit refuses a malformed promise, an empty plan and a corrupt debit", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const noPromise = { ...plan, promise: undefined as unknown as typeof plan.promise };
  let threw = false;
  try {
    commit(newExecutorState(plan, { [legId]: "500000" }), noPromise, plan.asOf);
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
  const empty = { ...plan, legs: [] };
  assert.equal(commit(newExecutorState(plan, { [legId]: "500000" }), empty, plan.asOf).ok, false);
  const corrupt = { ...plan, legs: plan.legs.map((l) => ({ ...l, debit: { ...l.debit, atoms: "abc" } })) };
  assert.equal(commit(newExecutorState(plan, { [legId]: "500000" }), corrupt, plan.asOf).ok, false);
});

test("B6: the fixed-payout reverse walk seeds the tier from the solved amount", () => {
  const cfg: GraphConfig = {
    version: "tier",
    numeraireAsset: "USD",
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2 },
    benchmarks: { USD: { rateToNumeraire: { num: "100", den: "100" } }, MXN: { rateToNumeraire: { num: "100", den: "1820" } } },
    outages: {},
    nodes: [
      { id: "n0", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n1", kind: "bank", location: "MX", asset: "MXN", owner: "o" },
    ] as GraphNode[],
    legs: [
      { id: "L-A", from: "n0", to: "n1", rail: "r", provider: "p", calendar: "C24", rate: { num: "1820", den: "100" }, benchmarkRate: { num: "1820", den: "100" }, fixedFeeNumeraire: "0", feeBps: 3, tiers: [{ upToNumeraire: 100000, feeBps: 0 }, { upToNumeraire: 1000000000, feeBps: 20 }], minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 86400, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
    ] as LegSpec[],
    calendars: { C24: { id: "C24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" } },
  };
  const g = buildGraph(cfg);
  const payout: Request = { ...base, sourceAccountId: "n0", destinationId: "n1", owner: "o", promise: { kind: "fixed_payout", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "MXN", atoms: "1820000", scale: 2 } } };
  const d = decide(payout, g, DEFAULT_POLICY, { computeFlips: false });
  assert.ok(d.chosen);
  assert.equal(d.chosen!.debit.atoms, "100000");
  assert.equal(d.chosen!.feesNumeraire, 0n);
});
