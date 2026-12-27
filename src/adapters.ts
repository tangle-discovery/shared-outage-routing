// Adapters for redacted samples. A redacted sample never carries credentials or customer
// records; it carries the fields the router needs, with amounts and references already
// scrubbed. Nothing here contacts a live system.

import type { GraphNode, LegSpec } from "./graph.ts";
import type { ObservedEvent } from "./types.ts";

export interface RedactedLegSample {
  source: "provider" | "partner" | "internal";
  providerRef: string; // redacted, stable
  from: { location: string; asset: string };
  to: { location: string; asset: string };
  rail: string;
  provider: string;
  network?: string;
  // rate as a rational with the timestamp it was observed
  rate?: { num: string; den: string; asOf: string };
  benchmark?: { num: string; den: string; asOf: string };
  fixedFeeNumeraire: string;
  feeBps: number;
  minAmountNumeraire: string;
  maxAmountNumeraire: string;
  quoteType: "firm" | "indicative";
  quoteTtlSec: number;
  durationSec: number;
  jitterSec: number;
  finality: LegSpec["finality"];
  capacityNumeraire: string;
  deps: string[];
  calendar: string;
}

export interface RedactedEventSample {
  legRef: string;
  attemptRef: string;
  eventRef: string;
  providerRef: string;
  status: ObservedEvent["status"];
  occurredAt: string;
  recordedAt: string;
  actualDebitAtoms?: string;
  actualCreditAtoms?: string;
  assetId?: string;
  scale?: number;
}

export interface AdapterReport {
  accepted: number;
  rejected: { ref: string; reason: string }[];
}

// Convert a redacted leg sample into the internal LegSpec plus the two nodes it needs.
export function legFromSample(s: RedactedLegSample, nodeId: (loc: string, asset: string) => string): { nodes: GraphNode[]; leg: LegSpec; issues: string[] } {
  const issues: string[] = [];
  if (!/^-?\d+$/.test(s.fixedFeeNumeraire)) issues.push("fixedFeeNumeraire must be an integer string");
  if (!/^-?\d+$/.test(s.minAmountNumeraire) || !/^-?\d+$/.test(s.maxAmountNumeraire)) issues.push("amount bounds must be integer strings");
  if (BigInt(s.minAmountNumeraire) > BigInt(s.maxAmountNumeraire)) issues.push("min above max");
  if (s.quoteType === "firm" && s.quoteTtlSec <= 0) issues.push("a firm quote needs a positive TTL");
  if (s.rate && s.rate.asOf !== s.benchmark?.asOf) issues.push("rate and benchmark timestamps differ; spread would not be comparable");
  const fromId = nodeId(s.from.location, s.from.asset);
  const toId = nodeId(s.to.location, s.to.asset);
  const nodes: GraphNode[] = [
    { id: fromId, kind: "bank", location: s.from.location, asset: s.from.asset },
    { id: toId, kind: "bank", location: s.to.location, asset: s.to.asset },
  ];
  const leg: LegSpec = {
    id: `adapter-${s.provider}-${s.rail}-${s.from.asset}-${s.to.asset}`,
    from: fromId,
    to: toId,
    rail: s.rail,
    provider: s.provider,
    network: s.network,
    calendar: s.calendar,
    rate: s.rate ? { num: s.rate.num, den: s.rate.den } : undefined,
    benchmarkRate: s.benchmark ? { num: s.benchmark.num, den: s.benchmark.den } : undefined,
    fixedFeeNumeraire: s.fixedFeeNumeraire,
    feeBps: s.feeBps,
    minAmountNumeraire: s.minAmountNumeraire,
    maxAmountNumeraire: s.maxAmountNumeraire,
    quoteType: s.quoteType,
    quoteTtlSec: s.quoteTtlSec,
    durationSec: s.durationSec,
    jitterSec: s.jitterSec,
    finality: s.finality,
    capacityNumeraire: s.capacityNumeraire,
    deps: s.deps,
  };
  return { nodes, leg, issues };
}

export function eventFromSample(s: RedactedEventSample): ObservedEvent {
  return {
    version: "payments.v1",
    legId: s.legRef,
    attemptId: s.attemptRef,
    eventId: s.eventRef,
    providerRef: s.providerRef,
    status: s.status,
    occurredAt: s.occurredAt,
    recordedAt: s.recordedAt,
    actualDebit: s.actualDebitAtoms ? { assetId: s.assetId ?? "USD", atoms: s.actualDebitAtoms, scale: s.scale ?? 2 } : undefined,
    actualCredit: s.actualCreditAtoms ? { assetId: s.assetId ?? "USD", atoms: s.actualCreditAtoms, scale: s.scale ?? 2 } : undefined,
    evidenceRef: `evidence://redacted/${s.providerRef}/${s.eventRef}`,
  };
}

export function ingestLegSamples(samples: RedactedLegSample[], nodeId: (loc: string, asset: string) => string): { nodes: GraphNode[]; legs: LegSpec[]; report: AdapterReport } {
  const nodes: GraphNode[] = [];
  const legs: LegSpec[] = [];
  const report: AdapterReport = { accepted: 0, rejected: [] };
  for (const s of samples) {
    const { nodes: n, leg, issues } = legFromSample(s, nodeId);
    if (issues.length) {
      report.rejected.push({ ref: s.providerRef, reason: issues.join("; ") });
      continue;
    }
    nodes.push(...n);
    legs.push(leg);
    report.accepted++;
  }
  return { nodes, legs, report };
}
