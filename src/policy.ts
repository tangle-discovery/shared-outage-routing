// Policies are versioned, data-only, cheap to evaluate and replayable from asOf.

export type ObjectiveOrder =
  | "safety_then_ontime_then_cost_then_speed"
  | "safety_then_cost_then_ontime_then_speed"
  | "safety_then_contribution_then_ontime";

export interface Policy {
  version: string;
  tier: "instant" | "standard" | "economy";
  objectiveOrder: ObjectiveOrder;
  maxHops: number;
  // hard contractual bounds
  hardDeadline: boolean; // deadline is a contractual bound, not a preference
  minOnTimeProbability: number; // conservative bound required to commit
  allowIndicative: boolean;
  // economics
  fxSpreadCapBps: number; // never quote worse than benchmark by more than this
  maxAllInCostBps: number;
  // routing algorithm selection
  algorithm: "exact" | "label_setting" | "cached_repricing";
  maxLabelExpansions: number;
  // contingent policy
  allowBackup: boolean;
  maxAttempts: number;
  // capacity
  reserveCapacityAtomically: boolean;
  // prediction
  usePredictions: boolean;
  predictionFallbackDeterministic: boolean;
  // uncertainty
  uncertainty: "conservative" | "point";
  declineIfEvidenceWeak: boolean;
}

export const DEFAULT_POLICY: Policy = {
  version: "policy-2026-12-21.1",
  tier: "standard",
  objectiveOrder: "safety_then_ontime_then_cost_then_speed",
  maxHops: 4,
  hardDeadline: true,
  minOnTimeProbability: 0.95,
  allowIndicative: false,
  fxSpreadCapBps: 40,
  maxAllInCostBps: 120,
  algorithm: "exact",
  maxLabelExpansions: 20000,
  allowBackup: true,
  maxAttempts: 3,
  reserveCapacityAtomically: true,
  usePredictions: false,
  predictionFallbackDeterministic: true,
  uncertainty: "conservative",
  declineIfEvidenceWeak: true,
};

export function policyDigest(p: Policy): string {
  let h = 2166136261;
  const s = JSON.stringify(p);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// Objective comparison. Returns true when a should be kept over b (a dominates).
// Lexicographic by the frozen objective order. Lower cost/duration is better.
export function betterThan(
  a: { feasible: boolean; onTimeProbability: number; processorCostNumeraire: bigint; p95DurationSec: number; contributionNumeraire: bigint },
  b: { feasible: boolean; onTimeProbability: number; processorCostNumeraire: bigint; p95DurationSec: number; contributionNumeraire: bigint },
  order: ObjectiveOrder,
): boolean {
  if (a.feasible !== b.feasible) return a.feasible;
  const seq = order === "safety_then_cost_then_ontime_then_speed"
    ? (["cost", "ontime", "speed"] as const)
    : order === "safety_then_contribution_then_ontime"
      ? (["contribution", "ontime", "speed"] as const)
      : (["ontime", "cost", "speed"] as const);
  for (const k of seq) {
    if (k === "ontime") {
      if (a.onTimeProbability !== b.onTimeProbability) return a.onTimeProbability > b.onTimeProbability;
    } else if (k === "cost") {
      if (a.processorCostNumeraire !== b.processorCostNumeraire) return a.processorCostNumeraire < b.processorCostNumeraire;
    } else if (k === "contribution") {
      if (a.contributionNumeraire !== b.contributionNumeraire) return a.contributionNumeraire > b.contributionNumeraire;
    } else {
      if (a.p95DurationSec !== b.p95DurationSec) return a.p95DurationSec < b.p95DurationSec;
    }
  }
  return false;
}
