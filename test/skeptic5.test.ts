import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, graphDigest, type GraphConfig } from "../src/graph.ts";
import { defaultGraphConfig } from "../fixtures/graph.ts";
import { decide, buildPlan } from "../src/router.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { evaluatePath, type Request } from "../src/evaluate.ts";
import { enumeratePaths } from "../src/solver-exact.ts";
import { commit, newExecutorState, observe, totalPayouts } from "../src/executor.ts";
import { replayPlan } from "../src/replay.ts";
import { PAYMENTS_V1, type ObservedEvent } from "../src/types.ts";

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
  return { version: PAYMENTS_V1, legId, attemptId, eventId, providerRef: "ref", status, occurredAt: at, recordedAt: at, evidenceRef: `e://${eventId}` };
}

test("A1: a malformed or unpriceable promise declines instead of throwing", () => {
  const g = buildGraph(defaultGraphConfig);
  const cases: unknown[] = [
    { ...base, promise: { kind: "fixed_debit", exactDebit: base.promise.exactDebit, minDelivery: base.promise.minDelivery } },
    { ...base, promise: { kind: "fixed_debit", promisedCredit: base.promise.promisedCredit, minDelivery: base.promise.minDelivery } },
    { ...base, promise: { kind: "fixed_payout", exactDebit: base.promise.exactDebit, promisedCredit: { assetId: "JPY", atoms: "1000", scale: 2 } } },
  ];
  for (const c of cases) {
    let threw = false;
    let d: ReturnType<typeof decide> | null = null;
    try {
      d = decide(c as Request, g, DEFAULT_POLICY, { computeFlips: false });
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(d!.chosen, null);
  }
});

test("A2: a leg's eligibleDestinationOwners is enforced", () => {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const l3 = cfg.legs.find((l) => l.id === "L3-bankA-direct")!;
  l3.eligibleDestinationOwners = ["tenant:someone-else"];
  const g = buildGraph(cfg);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  assert.ok(!d.chosen || d.chosen.pathIds.join(">") !== "L3-bankA-direct");
});

test("A3: the digest keeps cutoff order and replay reports a changed graph", () => {
  const a: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const b: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  a.calendars["US-FED"].cutoffs = ["10:00", "16:00"];
  b.calendars["US-FED"].cutoffs = ["16:00", "10:00"];
  assert.notEqual(graphDigest(a), graphDigest(b));
  const g = buildGraph(a);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const r = replayPlan(plan, buildGraph(b));
  assert.equal(r.graphMatches, false);
});

test("A4: every feasible route's bps spread matches its numeraire spread", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  for (const e of d.feasible) {
    const expected = Math.round((Number(e.fxSpreadNumeraire) * 10000) / Number(e.customerDebitValueNumeraire));
    assert.equal(e.fxSpreadBps, expected, e.pathIds.join(">"));
  }
});

test("A6: commit refuses an impossible promise and a negative debit", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const impossible = { ...plan, promise: { ...plan.promise, minDelivery: { assetId: "MXN", atoms: "99999999", scale: 2 } } };
  const s1 = newExecutorState(impossible, { [legId]: "500000" });
  assert.equal(commit(s1, impossible, impossible.asOf).ok, false);
  const negative = { ...plan, legs: plan.legs.map((l) => ({ ...l, debitNumeraire: "-500000" })) };
  const s2 = newExecutorState(negative, { [legId]: "100" });
  const c2 = commit(s2, negative, negative.asOf);
  assert.equal(c2.ok, false);
  assert.ok(BigInt(s2.capacity[legId]) <= 100n);
});

test("A7: a leg whose quote expires during a calendar wait is infeasible", () => {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(defaultGraphConfig));
  const l9 = cfg.legs.find((l) => l.id === "L9-bankA-to-B")!;
  l9.durationSec = 70;
  l9.jitterSec = 0;
  const l11 = cfg.legs.find((l) => l.id === "L11-mxnB-to-A")!;
  l11.quoteTtlSec = 75;
  l11.calendar = "US-FED";
  const g = buildGraph(cfg);
  const req: Request = { ...base, asOf: "2026-12-21T15:59:00.000Z" };
  const path = enumeratePaths(g, "usd-bankA", "mxn-bankA", 4, { owner: "tenant:acme" }).paths.find((p) => p.map((l) => l.id).join(">") === "L9-bankA-to-B>L11-mxnB-to-A");
  assert.ok(path);
  const e = evaluatePath(cfg, path!, req, DEFAULT_POLICY);
  assert.equal(e.feasible, false);
});

test("A8: a first event labelled settled_duplicate holds and does not pay", () => {
  const g = buildGraph(defaultGraphConfig);
  const d = decide(base, g, DEFAULT_POLICY, { computeFlips: false });
  const plan = buildPlan(base, g, DEFAULT_POLICY, d, "P1");
  const legId = plan.legs[0].legId;
  const s = newExecutorState(plan, { [legId]: "500000" });
  const c = commit(s, plan, plan.asOf);
  const r = observe(s, ev(legId, c.attemptIds[0], "d1", "settled_duplicate", "2026-12-21T14:00:05.000Z"));
  assert.equal(r.secondPayoutBlocked, true);
  assert.equal(totalPayouts(s), 0);
  assert.equal(s.attempts[c.attemptIds[0]].status, "ambiguous_debit");
});
