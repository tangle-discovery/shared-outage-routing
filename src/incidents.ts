// Two nearly identical incidents. One lost its response, one was proved rejected.
// The decision aid classifies an event log into retry, hold or reconcile. This is an
// automation check only. No human has been tested; human results are marked unknown.

import { PAYMENTS_V1, type ObservedEvent } from "./types.ts";

export type IncidentAction = "retry_backup" | "hold_and_reconcile" | "do_not_retry";

export interface Incident {
  id: string;
  title: string;
  narrative: string;
  events: ObservedEvent[];
}

function ev(attemptId: string, eventId: string, status: ObservedEvent["status"], at: string, providerRef: string, note: string): ObservedEvent & { note: string } {
  return {
    version: PAYMENTS_V1,
    legId: "L3-bankA-direct",
    attemptId,
    eventId,
    providerRef,
    status,
    occurredAt: at,
    recordedAt: at,
    evidenceRef: `evidence://${providerRef}/${eventId}`,
    note,
  };
}

export const INCIDENT_LOST_RESPONSE: Incident = {
  id: "I1",
  title: "Lost response after acceptance",
  narrative:
    "We sent the payout, the provider accepted it, and then our connection dropped. No settlement arrived inside the window. Later a settlement notification arrives under a new event id.",
  events: [
    ev("a1", "e1", "accepted", "2026-12-21T14:00:02.000Z", "ref-L3", "provider acknowledged the instruction"),
    ev("a1", "e2", "timeout", "2026-12-21T14:08:00.000Z", "ref-L3", "no notification before our window closed"),
    ev("a1", "e3", "settled", "2026-12-21T14:09:00.000Z", "ref-L3", "late settlement notification"),
  ],
};

export const INCIDENT_PROVED_REJECTION: Incident = {
  id: "I2",
  title: "Proved rejection",
  narrative:
    "We sent the payout. The provider returned a definitive rejection with a provider reference and no debit. No settlement follows.",
  events: [
    ev("a1", "e1", "accepted", "2026-12-21T14:00:02.000Z", "ref-L3", "provider acknowledged the instruction"),
    ev("a1", "e2", "rejected", "2026-12-21T14:00:05.000Z", "ref-L3", "definitive rejection, no funds moved"),
  ],
};

export function classifyIncident(events: ObservedEvent[]): { action: IncidentAction; reason: string; changedBy: string } {
  const statuses = events.map((e) => e.status);
  const settled = statuses.includes("settled") || statuses.includes("settled_duplicate");
  const rejected = statuses.includes("rejected");
  const accepted = statuses.includes("accepted");
  const timeout = statuses.includes("timeout");
  const ambiguous = statuses.includes("ambiguous_debit");

  if (settled) {
    return { action: "do_not_retry", reason: "a settlement is already recorded; a retry would risk a second payout", changedBy: "the settlement notification" };
  }
  if (ambiguous) {
    return { action: "hold_and_reconcile", reason: "the debit is ambiguous; reconcile before any failover", changedBy: "the ambiguous debit status" };
  }
  if (accepted && timeout) {
    return { action: "hold_and_reconcile", reason: "accepted then timed out: the instruction may still settle, so hold and reconcile", changedBy: "the acceptance before the timeout" };
  }
  if (rejected) {
    return { action: "retry_backup", reason: "definitive rejection with no settlement: the backup is now safe", changedBy: "the definitive rejection" };
  }
  return { action: "hold_and_reconcile", reason: "no definitive outcome: hold", changedBy: "the absence of a definitive event" };
}

export function decisionAid(): { id: string; title: string; action: IncidentAction; reason: string; changedBy: string }[] {
  return [INCIDENT_LOST_RESPONSE, INCIDENT_PROVED_REJECTION].map((i) => ({ id: i.id, title: i.title, ...classifyIncident(i.events) }));
}
