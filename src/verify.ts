// Independent recomputation of the public exact test. This file does not call
// contingent.ts. It derives each sequence's expected fee, on-time probability and
// nearest-rank p95 directly from the scenario table, then rebuilds the frontier.
// Agreement with publicExactTest is the check that the contingent policy recovers it.

export interface AttemptSpec {
  id: string;
  cost: number;
  timeMinutes: number;
  fails: (scenario1: number) => boolean;
}

export interface IndependentPolicy {
  sequence: string[];
  expectedFee: number;
  successProbability: number;
  onTimeProbability: number;
  p95Minutes: number;
}

const N = 100;
const DEADLINE = 5;

export const SPECS: AttemptSpec[] = [
  { id: "A", cost: 2, timeMinutes: 1, fails: (s) => s <= 10 },
  { id: "B", cost: 1, timeMinutes: 2, fails: (s) => s <= 10 },
  { id: "C", cost: 5, timeMinutes: 3, fails: (s) => s % 10 === 0 },
];

function evaluate(seq: AttemptSpec[]): IndependentPolicy {
  let successCount = 0;
  let onTimeCount = 0;
  let feeSum = 0;
  const successTimes: number[] = [];
  for (let s = 1; s <= N; s++) {
    let t = 0;
    let cost = 0;
    let success = false;
    for (const a of seq) {
      cost += a.cost;
      t += a.timeMinutes;
      if (!a.fails(s)) {
        success = true;
        break;
      }
    }
    feeSum += cost;
    if (success) {
      successCount++;
      successTimes.push(t);
      if (t <= DEADLINE) onTimeCount++;
    }
  }
  successTimes.sort((a, b) => a - b);
  const p95 = successTimes.length ? successTimes[Math.max(0, Math.ceil(0.95 * successTimes.length) - 1)] : Number.POSITIVE_INFINITY;
  return { sequence: seq.map((a) => a.id), expectedFee: feeSum / N, successProbability: successCount / N, onTimeProbability: onTimeCount / N, p95Minutes: p95 };
}

function dominates(a: IndependentPolicy, b: IndependentPolicy): boolean {
  const ge = a.onTimeProbability >= b.onTimeProbability && a.expectedFee <= b.expectedFee && a.p95Minutes <= b.p95Minutes;
  const strict = a.onTimeProbability > b.onTimeProbability || a.expectedFee < b.expectedFee || a.p95Minutes < b.p95Minutes;
  return ge && strict;
}

function allPolicies(): IndependentPolicy[] {
  const all: IndependentPolicy[] = [];
  for (const a of SPECS) all.push(evaluate([a]));
  for (const x of SPECS) for (const y of SPECS) if (x.id !== y.id) all.push(evaluate([x, y]));
  return all;
}

export function independentFrontier() {
  const all = allPolicies();
  return all.filter((r) => !all.some((o) => o !== r && dominates(o, r)));
}

export interface VerifyResult {
  frontier: string[];
  closedForm: { sequence: string; expectedFee: string; onTime: string; p95: string; derivation: string }[];
  matchesFrozen: boolean;
  notes: string[];
}

export function verifyPublicFrontier(): VerifyResult {
  const frontier = independentFrontier();
  const keys = frontier.map((f) => f.sequence.join("->")).sort();
  const expected = ["A", "B", "A->C", "B->C"].sort();
  const bc = frontier.find(row => row.sequence.join("->") === "B->C");
  const matchesFrozen = JSON.stringify(keys) === JSON.stringify(expected)
    && bc?.expectedFee === 1.5 && bc.onTimeProbability === .99 && bc.p95Minutes === 5;
  const closedForm = allPolicies().map(row => ({
    sequence:row.sequence.join("->"), expectedFee:row.expectedFee.toFixed(2),
    onTime:Math.round(row.onTimeProbability * 100)+"%", p95:String(row.p95Minutes),
    derivation: `${Math.round(row.successProbability*N)} successful out of ${N}`
  }));
  return { frontier:keys, closedForm, matchesFrozen, notes:[] };
}

export function renderVerify(v: VerifyResult): string {
  const lines: string[] = [];
  lines.push("separate scenario enumeration:");
  for (const c of v.closedForm) lines.push(`  ${c.sequence.padEnd(5)} fee=${c.expectedFee} onTime=${c.onTime} p95=${c.p95}  (${c.derivation})`);
  lines.push("");
  lines.push(`independent frontier: ${v.frontier.join(", ")}`);
  lines.push(`matches frozen frontier and B->C metrics: ${v.matchesFrozen}`);
  for (const n of v.notes) lines.push(`- ${n}`);
  return lines.join("\n");
}
