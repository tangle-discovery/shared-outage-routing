import { formatAmount } from "./money.ts";
import { fileURLToPath } from "node:url";
// P1 walkthrough: crash, duplicate notification, final receipt, exactly one payout.
// Also the uncertain-acceptance variant and a concurrent capacity race.

import { PAYMENTS_V1, type ObservedEvent, type Plan } from "./types.ts";
import {
  canFailover,
  commit,
  deserializeState,
  newExecutorState,
  observe,
  reconcile,
  serializeState,
  totalPayouts,
  type ExecutorState,
} from "./executor.ts";
import { replay, loadRequest, graphFor } from "./replay.ts";

function ev(legId: string, attemptId: string, eventId: string, status: ObservedEvent["status"], at: string, providerRef: string, credit = "1820725"): ObservedEvent {
  return {
    version: PAYMENTS_V1,
    legId,
    attemptId,
    eventId,
    providerRef,
    status,
    occurredAt: at,
    recordedAt: at,
    actualCredit: status === "settled" || status === "settled_duplicate" ? { assetId: "MXN", atoms: credit, scale: 2 } : undefined,
    evidenceRef: `evidence://${providerRef}/${eventId}`,
  };
}

export interface P1Result {
  plan: Plan;
  steps: { step: string; detail: string }[];
  payoutCount: number;
  duplicateBlocked: boolean;
  ambiguousVariant: { payoutCount: number; secondPayoutBlocked: boolean; failoverAllowedWhileHeld: boolean };
  raceVariant: { first: boolean; second: boolean; reason?: string; capacityAfter: string };
  state: ExecutorState;
}

export function runP1(): P1Result {
  const { decision, plan } = replay({ request: loadRequest(fileURLToPath(new URL("../fixtures/p1-request.json", import.meta.url))) });
  if (!plan) throw new Error("P1 has no chosen route");
  const graph = graphFor("default");
  const capacity: Record<string, string> = {};
  for (const l of graph.config.legs) capacity[l.id] = l.capacityNumeraire;

  const steps: { step: string; detail: string }[] = [];
  const s = newExecutorState(plan, capacity);
  const lastLeg = plan.legs[plan.legs.length - 1];
  const c = commit(s, plan, plan.asOf);
  steps.push({ step: "commit", detail: c.ok ? `reserved legs: ${c.attemptIds.join(", ")}` : `refused: ${c.reason}` });
  const attemptId = c.attemptIds[c.attemptIds.length - 1];

  observe(s, ev(lastLeg.legId, attemptId, "e1-accepted", "accepted", "2026-12-21T14:00:02.000Z", "ref-L3"));
  steps.push({ step: "accepted", detail: `L3 accepted at ${plan.asOf}` });

  observe(s, ev(lastLeg.legId, attemptId, "e2-timeout", "timeout", "2026-12-21T14:08:00.000Z", "ref-L3"));
  steps.push({ step: "timeout", detail: "no settlement notification within the window" });

  // CRASH: persist and restart
  const persisted = serializeState(s);
  const restarted = deserializeState(persisted);
  steps.push({ step: "crash_restart", detail: `state ${persisted.length} bytes restored, lineage ${restarted.lineage.length} entries` });

  // duplicate notification: same settlement delivered twice under two event ids
  observe(restarted, ev(lastLeg.legId, attemptId, "e3-settled", "settled", "2026-12-21T14:09:00.000Z", "ref-L3", "1820725"));
  const r2 = observe(restarted, ev(lastLeg.legId, attemptId, "e4-settled-dup", "settled_duplicate", "2026-12-21T14:09:01.000Z", "ref-L3", "1820725"));
  steps.push({ step: "settle", detail: `first payout recorded: ${restarted.attempts[attemptId].payoutCount === 1}; duplicate blocked: ${r2.secondPayoutBlocked}` });

  const payoutCount = totalPayouts(restarted);
  steps.push({ step: "final_receipt", detail: `${payoutCount} payout(s), status ${restarted.attempts[attemptId].status}` });

  // Uncertain acceptance variant: ambiguous debit is held, never failed over, reconciled once.
  const s2 = newExecutorState(plan, capacity);
  const c2 = commit(s2, plan, plan.asOf);
  const a2 = c2.attemptIds[c2.attemptIds.length - 1];
  observe(s2, ev(lastLeg.legId, a2, "u1-accepted-uncertain", "ambiguous_debit", "2026-12-21T14:00:05.000Z", "ref-L3"));
  const failoverWhileHeld = canFailover(s2, lastLeg.legId);
  reconcile(s2, a2, "settled", "2026-12-21T14:10:00.000Z", lastLeg.credit);
  const rec = observe(s2, ev(lastLeg.legId, a2, "u2-late-notify", "settled_duplicate", "2026-12-21T14:10:30.000Z", "ref-L3"));
  steps.push({
    step: "uncertain_acceptance",
    detail: `held: failover allowed while held = ${failoverWhileHeld}; reconciled once; second payout blocked = ${rec.secondPayoutBlocked}; payouts = ${totalPayouts(s2)}`,
  });

  // Concurrent capacity race: two transfers, capacity fits only one.
  const legId = plan.legs[0].legId;
  const raceCap: Record<string, string> = { ...capacity, [legId]: "150000" };
  const s3 = newExecutorState(plan, raceCap);
  const first = commit(s3, plan, plan.asOf);
  const s3b = newExecutorState(plan, { ...raceCap });
  // both see the same starting capacity; the second must be refused because the first reserved it
  const other = { ...plan, transferId: "T2", planId: "P2" };
  const second = commit(s3b, other, plan.asOf);
  // simulate the true race: apply the first reservation to the shared ledger, then try the second
  const shared = newExecutorState(plan, raceCap);
  const okA = commit(shared, plan, plan.asOf);
  const okB = commit(shared, other, plan.asOf); // second sees reduced capacity
  steps.push({
    step: "capacity_race",
    detail: `independent view first=${first.ok} second=${second.ok}; shared ledger first=${okA.ok} second=${okB.ok} (${okB.reason ?? "ok"}), capacity now ${shared.capacity[legId]}`,
  });

  return {
    plan,
    steps,
    payoutCount,
    duplicateBlocked: r2.secondPayoutBlocked,
    ambiguousVariant: { payoutCount: totalPayouts(s2), secondPayoutBlocked: rec.secondPayoutBlocked, failoverAllowedWhileHeld: failoverWhileHeld },
    raceVariant: { first: okA.ok, second: okB.ok, reason: okB.reason, capacityAfter: shared.capacity[legId] },
    state: restarted,
  };
}

// Plain-language receipt for a recipient and an operator view.
export function renderReceipts(r: P1Result): { recipient: string; operator: string } {
  const last = r.plan.legs[r.plan.legs.length - 1];
  const payment = r.state.payouts.find(p => p.legId === last.legId);
  const result = payment && r.state.payouts.length === 1 && r.payoutCount === 1 && !r.state.heldForReconcile.length
    ? `Recorded one payout of ${formatAmount({assetId: payment.assetId, atoms: payment.amountAtoms, scale: payment.scale})} to ${last.toLocation}.`
    : "A single completed payout cannot be confirmed. Contact support before retrying.";
  const recipient = `Promised ${formatAmount(r.plan.promise.promisedCredit)} from ${formatAmount(r.plan.promise.exactDebit)}. ${result} Reference ${r.plan.planId}.`;
  const operator =
    `plan ${r.plan.planId} policy ${r.plan.policyVersion} graph ${r.plan.evidence.graphVersion}\n` +
    `chosen ${r.plan.legs.map((l) => l.legId).join(">")}\n` +
    `binding rule: ${r.plan.bindingRule}\n` +
    `on-time ${(r.plan.objective.onTimeProbability * 100).toFixed(2)}% p95 ${r.plan.objective.p95DurationSec}s cost ${r.plan.objective.expectedFeeNumeraire} contribution ${r.plan.objective.expectedContributionNumeraire}\n` +
    r.steps.map((s) => `- ${s.step}: ${s.detail}`).join("\n");
  return { recipient, operator };
}
