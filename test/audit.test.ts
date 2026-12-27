import { test } from "node:test";
import assert from "node:assert/strict";
import { SharedLedger } from "../src/executor.ts";
import { renderReceipts, runP1 } from "../src/p1.ts";
import { SPECS, verifyPublicFrontier } from "../src/verify.ts";
import { buildGraph } from "../src/graph.ts";
import { graphFor, loadRequest } from "../src/replay.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { decide } from "../src/router.ts";
import { runExplainer } from "../src/browser.ts";
import type { ObservedEvent, Plan } from "../src/types.ts";
import { readFileSync } from "node:fs";

const plan: Plan = JSON.parse(readFileSync("fixtures/plan-example.json","utf8"));
const leg = plan.legs[0], id = leg.legId, at = plan.asOf;
const event = (attemptId: string, status: ObservedEvent["status"]): ObservedEvent => ({
  version: plan.version, legId:id, attemptId, eventId:attemptId+status, providerRef:attemptId,
  status, occurredAt:at, recordedAt:at, evidenceRef:"test", actualCredit:status==="settled" ? leg.credit : undefined,
});

test("independent transfers can both settle on the same rail", () => {
  const ledger = new SharedLedger({[id]:"200000"});
  for (const p of [plan, {...plan, transferId:"T2",planId:"P2"}]) {
    const c = ledger.commit(p, at);
    assert.ok(c.ok, c.reason);
    const settled = event(c.attemptIds[0],"settled");
    assert.equal(ledger.observe(settled).secondPayoutBlocked, false);
    assert.equal(ledger.observe(settled).duplicate,true);
  }
  assert.equal(ledger.snapshot.payouts.length,2);
  assert.equal(ledger.snapshot.capacity[id],"0");
});

test("neither a new bank nor a renamed plan bypasses a hold", () => {
  const ledger = new SharedLedger({[id]:"200000", alternate:"200000"});
  const a = ledger.commit(plan, at).attemptIds[0];
  ledger.observe(event(a,"ambiguous_debit"));
  const backup = {...plan,planId:"alternate",legs:[{...leg,legId:"alternate",provider:"bankB"}]};
  assert.equal(ledger.commit(backup,at).ok,false);
  assert.equal(ledger.failover(backup,"alternate",at).ok,false);
  assert.equal(ledger.snapshot.capacity.alternate,"200000");
  ledger.observe(event(a,"settled"));
  ledger.reconcile(a,"refunded",at);
  assert.equal(ledger.snapshot.capacity[id],"100000");
  assert.equal(ledger.snapshot.payouts.length,1);
  assert.equal(ledger.snapshot.heldForReconcile.length,0);
});

test("a rejected attempt cannot authorize a stale or altered retry", () => {
  const ledger = new SharedLedger({[id]:"200000"});
  const a = ledger.commit(plan, at).attemptIds[0];
  ledger.observe(event(a,"rejected"));
  for (const when of [leg.quote.expiry,plan.deadline,"invalid"]) assert.equal(ledger.failover(plan,id,when).ok,false);
  assert.equal(ledger.failover({...plan,destinationId:"elsewhere"},id,at).ok,false);
  assert.equal(ledger.failover(plan,id,at).ok,true);
  assert.equal(ledger.snapshot.capacity[id],"100000");
});

test("missing or mismatched credits require reconciliation, never a made-up payout", () => {
  const ledger = new SharedLedger({[id]:"200000"});
  const a = ledger.commit(plan,at).attemptIds[0];
  ledger.observe({...event(a,"settled"),actualCredit:undefined});
  ledger.reconcile(a,"settled",at,{...leg.credit,assetId:"EUR"});
  assert.equal(ledger.snapshot.payouts.length,0);
  assert.deepEqual(ledger.snapshot.heldForReconcile,[a]);
  ledger.reconcile(a,"settled",at,leg.credit);
  assert.equal(ledger.snapshot.payouts[0].amountAtoms,leg.credit.atoms);
});

test("a receipt reflects actual state even if the simulation summary is stale", () => {
  const r = runP1();
  assert.match(renderReceipts(r).recipient,/18207\.25 MXN/);
  r.state.payouts = [];
  assert.match(renderReceipts(r).recipient,/cannot be confirmed/);
});

test("changing fees without changing frontier membership fails the frozen benchmark", () => {
  const c = SPECS.find(s=>s.id==="C")!;
  const before = c.cost;
  try {
    c.cost = 7;
    const v = verifyPublicFrontier();
    assert.equal(v.closedForm.find(row=>row.sequence==="B->C")?.expectedFee,"1.70");
    assert.equal(v.matchesFrozen,false);
  } finally { c.cost = before; }
});

test("pruning preserves a shared dependency when another outage would miss the floor", () => {
  const cfg = structuredClone(graphFor().config), direct = cfg.legs[0];
  const first = {...direct,rate:{num:"1",den:"1"},to:"usd-bankB",finality:"instant" as const,fixedFeeNumeraire:"0",feeBps:0};
  cfg.legs = [{...first,id:"first",deps:["a"]},{...first,id:"shared",deps:["b"]},{...direct,from:"usd-bankB",id:"end",deps:["b"],finality:"instant"}];
  cfg.outages = {a:{downProb:.02},b:{downProb:.03}};
  const r = loadRequest("fixtures/p1-request.json");
  for (const algorithm of ["exact","label_setting"] as const) {
    const d = decide(r,buildGraph(cfg),{...DEFAULT_POLICY,algorithm},{computeFlips:false});
    assert.deepEqual(d.chosen?.pathIds,["shared","end"]);
    assert.ok(Math.abs(d.chosen!.onTimeProbability - .97*.999*.999) < 1e-12);
  }
});

test("the explainer keeps the MXN scale and applies shocks with an additional bank", () => {
  const config = { amountUsd:1000, deadlineMin:360, costFirst:false, minOnTime:.95,disabledBanks:[],
    quoteExpirySec:0,congestion:1,capacityShock:1,addBankD:true };
  const live = runExplainer(config) as {plan:Plan};
  assert.equal(live.plan.promise.minDelivery!.atoms,"1810000");
  const dry = runExplainer({...config,capacityShock:0}) as {plan:Plan|null};
  assert.equal(dry.plan,null);
});
