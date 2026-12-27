import { test } from "node:test";
import assert from "node:assert/strict";
import { convert, rate, scaleAmount, addAmounts, makeAmount, parseAmount, formatAmount, valueInNumeraire } from "../src/money.ts";
import { publicExactTest, runPolicy, paretoFrontier, enumeratePolicies, type Attempt } from "../src/contingent.ts";
import { validatePlan, checkCompatibility } from "../src/schema.ts";
import { buildGraph } from "../src/graph.ts";
import { defaultGraphConfig, addSyntheticBank } from "../fixtures/graph.ts";
import { enumeratePaths } from "../src/solver-exact.ts";
import { labelSetting } from "../src/solver-label.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { runP1 } from "../src/p1.ts";
import { classifyIncident, INCIDENT_LOST_RESPONSE, INCIDENT_PROVED_REJECTION } from "../src/incidents.ts";
import { runEquivalence, amountDependenceCounterexample } from "../src/equivalence.ts";
import { evaluatePath, type Request } from "../src/evaluate.ts";

const p1Request: Request = {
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

test("money: exact conversion and rounding, no float drift", () => {
  const usd = makeAmount("USD", "100000", 2); // 1000.00
  const mxn = convert(usd, rate(1822n, 100n), "MXN", 2);
  assert.equal(mxn.atoms, "1822000");
  assert.equal(formatAmount(mxn), "18220.00 MXN");
  // half-even at .5
  assert.equal(convert(makeAmount("USD", "1", 0), rate(5n, 2n), "USD", 0).atoms, "2");
  assert.equal(convert(makeAmount("USD", "3", 0), rate(5n, 2n), "USD", 0).atoms, "8");
  // scale invariance
  assert.equal(convert(makeAmount("USD", "100000", 2), rate(100n, 100n), "USDC", 6).atoms, "1000000000");
});

test("public exact test: frontier is A, B, A->C, B->C", () => {
  const r = publicExactTest();
  const keys = r.frontier.map((p) => p.sequence.join("->")).sort();
  assert.deepEqual(keys, ["A", "A->C", "B", "B->C"]);
  const bc = r.frontier.find((p) => p.sequence.join("->") === "B->C")!;
  assert.ok(Math.abs(bc.expectedFee - 1.5) < 1e-9);
  assert.ok(Math.abs(bc.onTimeProbability - 0.99) < 1e-9);
  const ab = r.pairs.find((p) => p.sequence.join("->") === "A->B")!;
  assert.equal(ab.onTimeProbability, 0.9);
  // every attempt costs time and money even on rejection
  const A: Attempt = { id: "A", cost: 2, timeMinutes: 1, failsIn: new Set(Array.from({ length: 10 }, (_, i) => i)) };
  assert.equal(runPolicy([A], 100, 5).expectedFee, 2);
});

test("contingent: enumeratePolicies makes three singles and six ordered pairs", () => {
  const a: Attempt = { id: "A", cost: 1, timeMinutes: 1, failsIn: new Set() };
  const b: Attempt = { id: "B", cost: 1, timeMinutes: 1, failsIn: new Set() };
  const c: Attempt = { id: "C", cost: 1, timeMinutes: 1, failsIn: new Set() };
  const ps = enumeratePolicies([a, b, c], 2);
  assert.equal(ps.length, 3 + 6);
});

test("schema: valid plan passes, wrong version and missing leg fail", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(p1Request, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(p1Request, g, DEFAULT_POLICY, d, "P1");
  assert.equal(checkCompatibility(plan).ok, true);
  assert.equal(checkCompatibility({ ...plan, version: "payments.v2" }).ok, false);
  const noLegs = { ...plan, legs: [] };
  assert.equal(validatePlan(noLegs).length > 0, true);
  // forward compatible: unknown field warns, does not fail
  const extra = { ...plan, futureField: 1 };
  const c = checkCompatibility(extra);
  assert.equal(c.ok, true);
  assert.equal(c.warnings.length, 1);
});

test("graph: second bank is added by configuration alone", () => {
  const base = buildGraph(defaultGraphConfig);
  const withBank = buildGraph(addSyntheticBank(defaultGraphConfig, "bankD"));
  assert.equal(withBank.config.nodes.some((n) => n.id === "usd-bankD"), true);
  const basePaths = enumeratePaths(base, "usd-bankA", "mxn-bankA", 4, { owner: "tenant:acme" }).paths.length;
  const morePaths = enumeratePaths(withBank, "usd-bankA", "mxn-bankA", 4, { owner: "tenant:acme" }).paths.length;
  assert.ok(morePaths >= basePaths);
});

test("router: fastest feasible option is returned even when policy picks a cheaper one", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(p1Request, g, DEFAULT_POLICY, { computeFlips: false });
  assert.ok(d.chosen);
  assert.ok(d.fastest);
  assert.ok(d.cheapest);
  assert.ok(d.fastest!.p95DurationSec <= d.chosen!.p95DurationSec);
  assert.ok(d.cheapest!.processorCostNumeraire <= d.chosen!.processorCostNumeraire);
});

test("router: no safe route when the deadline cannot be met", () => {
  const g = buildGraph(defaultGraphConfig);
  const tight: Request = { ...p1Request, deadline: "2026-12-21T14:01:00.000Z" };
  const d = decide(tight, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
  assert.ok(d.noSafeRouteReason);
});

test("label setting matches exhaustive enumeration on frontier and chosen route", () => {
  const g = buildGraph(defaultGraphConfig);
  const exact = decide(p1Request, g, { ...DEFAULT_POLICY, algorithm: "exact" }, { computeFlips: false });
  const label = decide(p1Request, g, { ...DEFAULT_POLICY, algorithm: "label_setting" }, { computeFlips: false });
  const ek = exact.frontier.map((e) => e.pathIds.join(">")).sort();
  const lk = label.frontier.map((e) => e.pathIds.join(">")).sort();
  assert.deepEqual(lk, ek);
  assert.equal(label.chosen!.pathIds.join(">"), exact.chosen!.pathIds.join(">"));
  assert.equal(label.chosen!.processorCostNumeraire, exact.chosen!.processorCostNumeraire);
});

test("label setting frontier matches exhaustive on 200 random small graphs", () => {
  const r = runEquivalence(200);
  assert.ok(r.feasibleCases > 50);
  assert.equal(r.missedWithAmountResource, 0);
});

test("amount resource closes the pruning gap on the hand-built counterexample", () => {
  const c = amountDependenceCounterexample();
  assert.deepEqual(c.exactFrontier, ["L-A>L-end"]);
  assert.deepEqual(c.labelFrontierWithAmountResource, ["L-A>L-end"]);
  assert.deepEqual(c.labelFrontierWithoutAmountResource, []);
  assert.deepEqual(c.missedWithoutAmountResource, ["L-A>L-end"]);
});

test("incidents: lost response holds, proved rejection retries", () => {
  // before the late settlement, accepted plus timeout must hold
  assert.equal(classifyIncident(INCIDENT_LOST_RESPONSE.events.slice(0, 2)).action, "hold_and_reconcile");
  // once the settlement arrives, never retry
  assert.equal(classifyIncident(INCIDENT_LOST_RESPONSE.events).action, "do_not_retry");
  assert.equal(classifyIncident(INCIDENT_PROVED_REJECTION.events).action, "retry_backup");
});

test("P1: exactly one payout across crash, duplicate and uncertain acceptance", () => {
  const r = runP1();
  assert.equal(r.payoutCount, 1);
  assert.equal(r.duplicateBlocked, true);
  assert.equal(r.ambiguousVariant.payoutCount, 1);
  assert.equal(r.ambiguousVariant.failoverAllowedWhileHeld, false);
  assert.equal(r.raceVariant.first, true);
  assert.equal(r.raceVariant.second, false);
  assert.match(r.raceVariant.reason!,/insufficient capacity/);
  assert.equal(r.ambiguousVariant.secondPayoutBlocked,true);
});
