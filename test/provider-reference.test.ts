import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SharedLedger, commit, observe, deserializeState, serializeState, type Plan, type ObservedEvent } from "../src/executor.ts";

const plan: Plan = JSON.parse(readFileSync("fixtures/plan-example.json","utf8"));
const {legId, credit} = plan.legs[0], at = plan.asOf;
function setup() {
  const ledger = new SharedLedger({[legId]:"200000"});
  const id = ledger.commit(plan,at).attemptIds[0];
  const s = ledger.snapshot;
  function send(status: ObservedEvent["status"], providerRef="A") {
    return observe(s, {version:plan.version,legId,attemptId:id,status,providerRef,
      eventId:status+providerRef,recordedAt:at,occurredAt:at,evidenceRef:"test",
      actualCredit:status==="settled"?credit:undefined});
  }
  return {s,id,send};
}

test("acceptance binds a reference across timeout and restart, then the matching settlement still pays",()=>{
  const {s,send} = setup();
  send("accepted"); send("timeout");
  Object.assign(s,deserializeState(serializeState(s)));
  send("settled","B");
  assert.equal(s.payouts.length,0);
  send("settled");
  assert.equal(s.payouts.length,1);
});

test("a stale timeout cannot undo a release",()=>{
  const {s,id,send} = setup();
  send("rejected"); send("timeout");
  assert.equal(s.attempts[id].status,"rejected");
});

test("legacy accepted then timeout requires reference verification before payout",()=>{
  const {s,id,send} = setup();
  send("accepted"); send("timeout");
  Reflect.deleteProperty(s.attempts[id],"operationRef");
  assert.throws(() => deserializeState(serializeState(s)), /Reconcile/);
});

test("late callback cannot rewrite the identity of a direct settlement",()=>{
  const {s,id,send} = setup();
  send("settled"); send("accepted","B");
  assert.equal(s.attempts[id].providerRef,"A");
});

test("late acceptance after release must preserve release or hold for review",()=>{
  const {s,id,send} = setup();
  send("rejected"); send("accepted");
  assert.ok(s.attempts[id].status==="rejected" || s.heldForReconcile.includes(id));
});

test("the same provider operation cannot settle two transfers, but another bank can reuse the ID",()=>{
  for (const sameBank of [true,false]) {
    const {s,send} = setup();
    const legs = sameBank ? plan.legs : [{...plan.legs[0],provider:"another-bank"}];
    const second = commit(s,{...plan,legs,planId:"P2",transferId:"T2"},at);
    assert.ok(second.ok);
    send("settled");
    observe(s,{version:plan.version,legId,attemptId:second.attemptIds[0],status:"settled",providerRef:"A",
      eventId:"other",recordedAt:at,occurredAt:at,evidenceRef:"test",actualCredit:credit});
    assert.equal(s.payouts.length,sameBank ? 1 : 2);
  }
});

test("legacy acceptance still binds after migration, conflicting rejection cannot release",()=>{
  const {s,id,send} = setup();
  send("accepted");
  Reflect.deleteProperty(s.attempts[id],"operationRef");
  Object.assign(s,deserializeState(serializeState(s)));
  send("timeout"); send("rejected","B");
  assert.equal(s.reservations[0].state,"reserved");
  send("rejected");
  assert.equal(s.reservations[0].state,"released");
});

test("a timeout before acceptance can carry a request reference",()=>{
  const {s,send} = setup();
  send("timeout","request");
  send("accepted"); send("settled");
  assert.equal(s.payouts.length,1);
});

test("late settlement after a direct rejection must reference the rejected operation",()=>{
  const {s,id,send} = setup();
  send("rejected");
  send("settled","B");
  assert.equal(s.payouts.length,0);
  send("settled");
  assert.equal(s.payouts.length,1);
  assert.deepEqual(s.heldForReconcile,[id]);
});
