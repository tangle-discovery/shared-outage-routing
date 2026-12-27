// payments.v1: the shared handoff. A plan is the exact, replayable record of a routing
// decision. Observed events are a separate stream so a plan is never confused with what
// actually happened.

import type { Amount } from "./money.ts";

export const PAYMENTS_V1 = "payments.v1" as const;

export type LocationId = string;
export type RailId = string;
export type ProviderId = string;
export type NetworkId = string;
export type AssetId = string;

export type PromiseKind = "fixed_payout" | "fixed_debit";

export interface CustomerPromise {
  kind: PromiseKind;
  // fixed_payout: promised credit is exact, debit may vary within maxDebit.
  // fixed_debit: debit is exact, promised credit is a floor (minimum delivery).
  promisedCredit: Amount;
  exactDebit: Amount;
  minDelivery?: Amount; // required when kind === "fixed_debit"
  maxDebit?: Amount; // hard ceiling on what the customer can be charged
}

export interface QuoteRef {
  quoteId: string;
  firm: boolean; // firm = executable at commit; indicative = informational only
  expiry: string; // UTC ISO
  // exact rate used at decision time, quote units per base unit
  rate: { num: string; den: string };
  fromAsset: AssetId;
  toAsset: AssetId;
}

export interface LegFees {
  // every fee exactly once, itemized so no cost is double counted
  provider: Amount;
  fx: Amount; // spread against the same timestamped benchmark, in source asset
  network: Amount; // gas / chain fee
  funding: Amount; // cost of funding duration on scarce capital
  other: Amount;
}

export interface PlanLeg {
  legId: string;
  fromLocation: LocationId;
  toLocation: LocationId;
  rail: RailId;
  provider: ProviderId;
  network?: NetworkId;
  fromAsset: AssetId;
  toAsset: AssetId;
  debit: Amount; // exact amount entering this leg
  debitNumeraire: string; // debit value in numeraire minor units, for capacity checks
  credit: Amount; // exact amount leaving this leg after fees
  quote: QuoteRef;
  fees: LegFees;
  // timing model actually used, in seconds from asOf
  expectedDurationSec: number;
  finality: "instant" | "seconds" | "minutes" | "next_business_day";
  dependencies: string[]; // shared banks / providers / networks for correlated-outage reasoning
}

export interface Plan {
  version: typeof PAYMENTS_V1;
  tenantId: string;
  entityId: string;
  transferId: string;
  planId: string;
  policyVersion: string;
  asOf: string; // UTC ISO, the only clock the plan may use
  deadline: string; // UTC ISO
  sourceAccountId: string;
  destinationId: string;
  promise: CustomerPromise;
  legs: PlanLeg[];
  // frozen decision-time evidence so the plan replays exactly
  benchmarks: Record<AssetId, { rateToNumeraire: { num: string; den: string }; asOf: string }>;
  objective: ObjectiveVector;
  bindingRule: string;
  alternatives: AlternativeSummary[];
  evidence: PlanEvidence;
}

export interface ObjectiveVector {
  feasible: boolean;
  onTimeProbability: number; // hard contractual confidence, conservative bound
  expectedFeeNumeraire: string; // integer string, numeraire minor units; equals processor cost
  fxSpreadNumeraire: string; // spread vs the same timestamped benchmark, reported once
  p95DurationSec: number;
  expectedContributionNumeraire: string;
  customerPriceNumeraire: string;
  recipientProceedsNumeraire: string;
  processorCostNumeraire: string;
  allInCostNumeraire: string; // processor cost plus the FX spread, the full customer cost
  capitalReturnPerDay?: string;
}

export interface AlternativeSummary {
  planId: string;
  role: "fastest" | "cheapest" | "best_contribution" | "chosen" | "dominated";
  reason: string;
  expectedFeeNumeraire: string;
  onTimeProbability: number;
  p95DurationSec: number;
  feasible: boolean;
  // what you give up by choosing this instead of the chosen route
  costDeltaVsChosen: string;
  timeDeltaSecVsChosen: number;
  onTimeDeltaVsChosen: number;
}

export interface PlanEvidence {
  graphVersion: string;
  providerCalls: number;
  notes: string[];
}

// Observed events are kept apart from the plan.
export type EventStatus =
  | "accepted"
  | "rejected"
  | "timeout"
  | "settled"
  | "settled_duplicate"
  | "refunded"
  | "ambiguous_debit";

export interface ObservedEvent {
  version: typeof PAYMENTS_V1;
  legId: string;
  attemptId: string;
  eventId: string;
  providerRef: string;
  status: EventStatus;
  occurredAt: string; // UTC ISO, when it happened at the provider
  recordedAt: string; // UTC ISO, when we learned of it
  actualDebit?: Amount;
  actualCredit?: Amount;
  evidenceRef: string;
}
