// Offline probes of a shared, transfer-scoped executor.
import { PAYMENTS_V1, type ObservedEvent, type Plan } from "./types.ts";
import { canFailover, commit, failover, newExecutorState, observe, reconcile, totalPayouts, type ExecutorState } from "./executor.ts";
import { replay, loadRequest, graphFor } from "./replay.ts";
import type { Graph } from "./graph.ts";
import type { Amount } from "./money.ts";

const MXN_CREDIT: Amount = { assetId: "MXN", atoms: "1820725", scale: 2 };

function ev(legId: string, attemptId: string, eventId: string, status: ObservedEvent["status"], at: string, providerRef: string, credit: Amount = MXN_CREDIT): ObservedEvent {
  return {
    version: PAYMENTS_V1,
    legId,
    attemptId,
    eventId,
    providerRef,
    status,
    occurredAt: at,
    recordedAt: at,
    actualCredit: status === "settled" || status === "settled_duplicate" ? credit : undefined,
    evidenceRef: `evidence://${providerRef}/${eventId}`,
  };
}

export interface AttackStep {
  step: string;
  detail: string;
}

export interface AttackResult {
  p1: { payouts: number; duplicateBlocked: boolean; steps: AttackStep[] };
  uncertain: { payouts: number; failoverWhileHeld: boolean; failoverAfterSettle: boolean; blockedLate: boolean; creditedAmount: string; steps: AttackStep[] };
  race: { firstOk: boolean; secondOk: boolean; secondReason?: string; capacityAfter: string; naiveCapacityAfter: string; naiveBothReserved: boolean; steps: AttackStep[] };
  adversarial: { name: string; events: string[]; payouts: number; held: number; breach: boolean }[];
}

function graphCapacity(graph: Graph): Record<string, string> {
  const capacity: Record<string, string> = {};
  for (const l of graph.config.legs) capacity[l.id] = l.capacityNumeraire;
  return capacity;
}

function clonePlan(plan: Plan, transferId: string, planId: string): Plan {
  return { ...plan, transferId, planId };
}

export function runAttacks(): AttackResult {
  const { plan } = replay({ request: loadRequest("fixtures/p1-request.json") });
  if (!plan) throw new Error("P1 has no chosen route");
  const graph = graphFor("default");
  const capacity = graphCapacity(graph);
  const lastLeg = plan.legs[plan.legs.length - 1].legId;

  const p1Steps: AttackStep[] = [];
  let p1Payouts = 0;
  let p1Blocked = false;
  {
    const s = newExecutorState(plan, capacity);
    const c = commit(s, plan, plan.asOf);
    const a = c.attemptIds[c.attemptIds.length - 1];
    p1Steps.push({ step: "commit", detail: `reserved ${c.attemptIds.join(", ")}` });
    observe(s, ev(lastLeg, a, "e1-accepted", "accepted", "2026-12-21T14:00:02.000Z", "ref-L3"));
    observe(s, ev(lastLeg, a, "e2-timeout", "timeout", "2026-12-21T14:08:00.000Z", "ref-L3"));
    const persisted = JSON.stringify(s);
    const restarted = JSON.parse(persisted) as ExecutorState;
    p1Steps.push({ step: "crash_restart", detail: `restored ${persisted.length} bytes, ${restarted.lineage.length} lineage entries` });
    observe(restarted, ev(lastLeg, a, "e3-settled", "settled", "2026-12-21T14:09:00.000Z", "ref-L3"));
    const r2 = observe(restarted, ev(lastLeg, a, "e4-settled-dup", "settled_duplicate", "2026-12-21T14:09:01.000Z", "ref-L3"));
    p1Steps.push({ step: "settle", detail: `first payout recorded=${restarted.attempts[a].payoutCount === 1}; duplicate blocked=${r2.secondPayoutBlocked}` });
    p1Steps.push({ step: "final_receipt", detail: `${totalPayouts(restarted)} payout(s), status ${restarted.attempts[a].status}` });
    p1Payouts = totalPayouts(restarted);
    p1Blocked = r2.secondPayoutBlocked;
  }

  const uncertainSteps: AttackStep[] = [];
  let uncertainPayouts = 0;
  let failoverWhileHeld = false;
  let failoverAfterSettle = false;
  let blockedLate = false;
  let creditedAmount = "";
  {
    const s = newExecutorState(plan, capacity);
    const c = commit(s, plan, plan.asOf);
    const a = c.attemptIds[c.attemptIds.length - 1];
    observe(s, ev(lastLeg, a, "u1-uncertain", "ambiguous_debit", "2026-12-21T14:00:05.000Z", "ref-L3"));
    failoverWhileHeld = canFailover(s, lastLeg);
    uncertainSteps.push({ step: "hold", detail: `status=${s.attempts[a].status}, heldForReconcile=${s.heldForReconcile.join(",")}, failoverAllowed=${failoverWhileHeld}` });
    reconcile(s, a, "settled", "2026-12-21T14:10:00.000Z", MXN_CREDIT);
    uncertainSteps.push({ step: "reconcile_settled", detail: `payouts=${totalPayouts(s)}, credited=${s.payouts[0]?.amountAtoms ?? "-"} ${s.payouts[0]?.assetId ?? "-"}` });
    const late = observe(s, ev(lastLeg, a, "u2-late-notify", "settled_duplicate", "2026-12-21T14:10:30.000Z", "ref-L3"));
    blockedLate = late.secondPayoutBlocked;
    failoverAfterSettle = canFailover(s, lastLeg);
    uncertainSteps.push({ step: "late_duplicate", detail: `blocked=${blockedLate}, failoverAllowedAfterSettle=${failoverAfterSettle}, payouts=${totalPayouts(s)}` });
    uncertainPayouts = totalPayouts(s);
    creditedAmount = `${s.payouts[0]?.amountAtoms} ${s.payouts[0]?.assetId}`;
  }

  const raceSteps: AttackStep[] = [];
  let firstOk = false;
  let secondOk = false;
  let secondReason: string | undefined;
  let capacityAfter = "";
  let naiveCapacityAfter = "";
  let naiveBothReserved = false;
  {
    const legId = plan.legs[0].legId;
    const raceCap: Record<string, string> = { ...capacity, [legId]: "150000" };
    const t1 = clonePlan(plan, "T1", "P1");
    const t2 = clonePlan(plan, "T2", "P2");
    const shared = newExecutorState(t1, raceCap);
    const r1 = commit(shared, t1, t1.asOf);
    const r2 = commit(shared, t2, t2.asOf);
    firstOk = r1.ok;
    secondOk = r2.ok;
    secondReason = r2.reason;
    capacityAfter = shared.capacity[legId];
    raceSteps.push({ step: "shared_ledger_sequential", detail: `T1 ok=${r1.ok}, T2 ok=${r2.ok} (${r2.reason ?? "ok"}), capacity ${raceCap[legId]} -> ${capacityAfter}` });
    const snapshot = raceCap[legId];
    const need = BigInt(t1.legs[0].debitNumeraire ?? t1.legs[0].debit.atoms);
    const have = BigInt(snapshot);
    const bothPassCheck = need <= have;
    naiveBothReserved = bothPassCheck;
    naiveCapacityAfter = (have - need - need).toString();
    raceSteps.push({ step: "interleaved_check_then_act", detail: `both see ${snapshot}, each needs ${need}; both pass check=${bothPassCheck}; merged capacity=${naiveCapacityAfter}` });
  }

  const adversarial: AttackResult["adversarial"] = [];
  const runAdversarial = (name: string, drive: (s: ExecutorState, a: string) => void) => {
    {
      const s = newExecutorState(plan, capacity);
      const c = commit(s, plan, plan.asOf);
      const a = c.attemptIds[c.attemptIds.length - 1];
      drive(s,a);
      const payouts = totalPayouts(s);
      adversarial.push({ name, events:s.lineage.map(e=>e.action), payouts, held:s.heldForReconcile.length, breach:payouts !== 1 });
    }
  };

  runAdversarial(
    "refund_then_late_settle_after_failover",
    (s, a) => {
      observe(s, ev(lastLeg, a, "a1-ambiguous", "ambiguous_debit", "2026-12-21T14:00:05.000Z", "ref-L3"));
      reconcile(s, a, "refunded", "2026-12-21T14:05:00.000Z", undefined);
      const f = failover(s, plan, lastLeg, "2026-12-21T14:05:30.000Z");
      if (!f.attemptId) throw new Error("expected retry after confirmed refund");
      observe(s, ev(lastLeg, f.attemptId, "a2-settled", "settled", "2026-12-21T14:06:00.000Z", "ref-L3-backup"));
      observe(s, ev(lastLeg, a, "a1-late-settled", "settled", "2026-12-21T14:20:00.000Z", "ref-L3"));
    },
  );

  runAdversarial(
    "late_reject_after_settle_then_failover",
    (s, a) => {
      observe(s, ev(lastLeg, a, "b1-settled", "settled", "2026-12-21T14:01:00.000Z", "ref-L3"));
      observe(s, ev(lastLeg, a, "b2-reject", "rejected", "2026-12-21T14:02:00.000Z", "ref-L3"));
      const f = failover(s, plan, lastLeg, "2026-12-21T14:02:30.000Z");
      if (!f.attemptId) { s.lineage.push({at:plan.asOf,action:"retry_refused",detail:f.reason ?? "refused"}); return; }
      observe(s, ev(lastLeg, f.attemptId, "b3-settled", "settled", "2026-12-21T14:03:00.000Z", "ref-L3-backup"));
    },
  );

  runAdversarial(
    "duplicate_settlement_on_second_attempt",
    (s, a) => {
      observe(s, ev(lastLeg, a, "c1-settled", "settled", "2026-12-21T14:01:00.000Z", "ref-L3"));
      const f = failover(s, plan, lastLeg, "2026-12-21T14:01:30.000Z");
      if (!f.attemptId) { s.lineage.push({at:plan.asOf,action:"retry_refused",detail:f.reason ?? "refused"}); return; }
      observe(s, ev(lastLeg, f.attemptId, "c2-settled", "settled", "2026-12-21T14:02:00.000Z", "ref-L3-backup"));
    },
  );

  return {
    p1: { payouts: p1Payouts, duplicateBlocked: p1Blocked, steps: p1Steps },
    uncertain: { payouts: uncertainPayouts, failoverWhileHeld, failoverAfterSettle, blockedLate, creditedAmount, steps: uncertainSteps },
    race: { firstOk, secondOk, secondReason, capacityAfter, naiveCapacityAfter, naiveBothReserved, steps: raceSteps },
    adversarial,
  };
}

export function renderAttack(r: AttackResult): string {
  const lines: string[] = [];
  lines.push("== P1: crash, duplicate notification, final receipt ==");
  for (const s of r.p1.steps) lines.push(`- ${s.step}: ${s.detail}`);
  lines.push(`payouts=${r.p1.payouts} duplicateBlocked=${r.p1.duplicateBlocked}`);
  lines.push("");
  lines.push("== uncertain acceptance: hold and reconcile ==");
  for (const s of r.uncertain.steps) lines.push(`- ${s.step}: ${s.detail}`);
  lines.push(`payouts=${r.uncertain.payouts} credited=${r.uncertain.creditedAmount} failoverWhileHeld=${r.uncertain.failoverWhileHeld} failoverAfterSettle=${r.uncertain.failoverAfterSettle}`);
  lines.push("");
  lines.push("== concurrent capacity race on one shared rail ==");
  for (const s of r.race.steps) lines.push(`- ${s.step}: ${s.detail}`);
  lines.push("");
  lines.push("== adversarial event orders ==");
  for (const a of r.adversarial) {
    lines.push(`- ${a.name}: recorded payouts=${a.payouts}, held=${a.held}, breach=${a.breach}`);
    for (const e of a.events) lines.push(`    ${e}`);
  }
  return lines.join("\n");
}
