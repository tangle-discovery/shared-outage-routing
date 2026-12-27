import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, graphDigest, type GraphConfig } from "../src/graph.ts";
import { defaultGraphConfig } from "../fixtures/graph.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { commit, newExecutorState, observe, totalPayouts } from "../src/executor.ts";
import { validatePlan } from "../src/schema.ts";
import { PAYMENTS_V1, type ObservedEvent } from "../src/types.ts";
import type { Request } from "../src/evaluate.ts";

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

function ev(legId: string, attemptId: string, eventId: string, status: ObservedEvent["status"], at: string): ObservedEvent {
  return { version: PAYMENTS_V1, legId, attemptId, eventId, actualCredit:status==="settled" ? {assetId:"MXN",atoms:"1820725",scale:2} : undefined, providerRef: "ref", status, occurredAt: at, recordedAt: at, evidenceRef: `e://${eventId}` };
}

test("E9: a fixed payout in a foreign asset declines instead of throwing", () => {
  const g = buildGraph(defaultGraphConfig);
  const bad: Request = { ...base, promise: { kind: "fixed_payout", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "EUR", atoms: "100000", scale: 2 } } };
  let threw = false;
  let d: ReturnType<typeof decide> | null = null;
  try {
    d = decide(bad, g, DEFAULT_POLICY, { computeFlips: false });
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
  assert.equal(d!.chosen, null);
});

test("E8: a fixed debit whose nominal promise is in a foreign asset declines", () => {
  const g = buildGraph(defaultGraphConfig);
  const bad: Request = { ...base, promise: { kind: "fixed_debit", exactDebit: base.promise.exactDebit, promisedCredit: { assetId: "EUR", atoms: "99999999", scale: 2 }, minDelivery: { assetId: "MXN", atoms: "1", scale: 2 } } };
  const d = decide(bad, g, DEFAULT_POLICY, { computeFlips: false });
  assert.equal(d.chosen, null);
});

test("E8: the schema refuses a plan whose promised credit and min delivery differ in asset", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const broken = { ...plan, promise: { ...plan.promise, promisedCredit: { assetId: "EUR", atoms: "1", scale: 2 } } };
  assert.ok(validatePlan(broken).length > 0);
});

test("F3: a fixed payout under label_setting returns the same route as exact", () => {
  const g = buildGraph(defaultGraphConfig);
  const payout: Request = { ...base, promise: { kind: "fixed_payout", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "MXN", atoms: "1820000", scale: 2 } } };
  const exact = decide(payout, g, { ...DEFAULT_POLICY, algorithm: "exact" }, { computeFlips: false });
  const label = decide(payout, g, { ...DEFAULT_POLICY, algorithm: "label_setting" }, { computeFlips: false });
  assert.ok(exact.chosen);
  assert.ok(label.chosen);
  assert.equal(label.chosen!.pathIds.join(">"), exact.chosen!.pathIds.join(">"));
});

test("H3: the digest is order independent for set-valued arrays", () => {
  const a = graphDigest(defaultGraphConfig);
  const m: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const l3 = m.legs.find((l) => l.id === "L3-bankA-direct")!;
  l3.deps = [...l3.deps].reverse();
  assert.equal(graphDigest(m), a);
  const m2: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  m2.calendars["US-FED"].holidays = [...m2.calendars["US-FED"].holidays].reverse();
  assert.equal(graphDigest(m2), a);
});

test("K1: a late settlement consumes its released capacity before another transfer can reserve it", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const leg = plan.legs[0];
  const s = newExecutorState(plan, { RAIL: "100000" });
  const c = commit(s, plan, plan.asOf, { legCapacityKey: () => "RAIL" });
  const a1 = c.attemptIds[0];
  observe(s, ev(leg.legId, a1, "r1", "rejected", "2026-12-21T14:00:05.000Z"));
  observe(s, ev(leg.legId, a1, "s1", "settled", "2026-12-21T14:00:06.000Z"));
  assert.equal(totalPayouts(s), 1);
  const plan2 = { ...plan, transferId: "T2", planId: "P2", legs: [{ ...leg, legId: leg.legId + "-copy" }] };
  const c2 = commit(s, plan2, plan2.asOf, { legCapacityKey: () => "RAIL" });
  assert.equal(c2.ok, false);
  assert.match(c2.reason!, /insufficient capacity/);
  assert.equal(s.capacity.RAIL, "0");
  assert.deepEqual(s.heldForReconcile,[a1]);
  assert.equal(totalPayouts(s), 1);
});
