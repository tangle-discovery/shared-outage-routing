// Bounded contingent policies: attempt one route, and try a backup only after a definitive
// rejection. Every attempt costs time and money even when it is rejected.
//
// The public exact test lives here. It is deliberately tiny so an outside reader can
// recompute the whole frontier by hand.

export interface Attempt {
  id: string;
  cost: number; // numeraire minor units or USD
  timeMinutes: number;
  // scenarios (0-based ids) in which this attempt is rejected
  failsIn: Set<number>;
}

export interface ScenarioOutcome {
  success: boolean;
  onTime: boolean;
  timeMinutes: number;
  cost: number;
  usedAttempts: string[];
}

export interface PolicyResult {
  sequence: string[];
  expectedFee: number;
  successProbability: number;
  onTimeProbability: number;
  p95Minutes: number; // nearest-rank among successes
  outcomes: ScenarioOutcome[];
}

export function runPolicy(seq: Attempt[], nScenarios: number, deadlineMinutes: number): PolicyResult {
  const outcomes: ScenarioOutcome[] = [];
  for (let s = 0; s < nScenarios; s++) {
    let t = 0;
    let cost = 0;
    let success = false;
    const used: string[] = [];
    for (const a of seq) {
      used.push(a.id);
      cost += a.cost;
      t += a.timeMinutes;
      if (!a.failsIn.has(s)) {
        success = true;
        break;
      }
    }
    outcomes.push({ success, onTime: success && t <= deadlineMinutes, timeMinutes: t, cost, usedAttempts: used });
  }
  const successes = outcomes.filter((o) => o.success);
  const onTime = outcomes.filter((o) => o.onTime);
  const times = successes.map((o) => o.timeMinutes).sort((a, b) => a - b);
  const p95 = times.length === 0 ? Number.POSITIVE_INFINITY : times[Math.max(0, Math.ceil(0.95 * times.length) - 1)];
  const expectedFee = outcomes.reduce((a, o) => a + o.cost, 0) / outcomes.length;
  return {
    sequence: seq.map((a) => a.id),
    expectedFee,
    successProbability: successes.length / outcomes.length,
    onTimeProbability: onTime.length / outcomes.length,
    p95Minutes: p95,
    outcomes,
  };
}

export function isDominated(
  a: PolicyResult,
  b: PolicyResult,
  opts: { maximizeOnTime: boolean; minimizeFee: boolean; minimizeP95: boolean },
): boolean {
  // a dominates b if a is at least as good on every objective and strictly better on one
  const onTimeBetterOrEqual = opts.maximizeOnTime ? a.onTimeProbability >= b.onTimeProbability : true;
  const feeBetterOrEqual = opts.minimizeFee ? a.expectedFee <= b.expectedFee : true;
  const p95BetterOrEqual = opts.minimizeP95 ? a.p95Minutes <= b.p95Minutes : true;
  if (!(onTimeBetterOrEqual && feeBetterOrEqual && p95BetterOrEqual)) return false;
  const strictly =
    (opts.maximizeOnTime && a.onTimeProbability > b.onTimeProbability) ||
    (opts.minimizeFee && a.expectedFee < b.expectedFee) ||
    (opts.minimizeP95 && a.p95Minutes < b.p95Minutes);
  return strictly;
}

export function paretoFrontier(results: PolicyResult[]): PolicyResult[] {
  const opts = { maximizeOnTime: true, minimizeFee: true, minimizeP95: true };
  return results.filter((r) => !results.some((o) => o !== r && isDominated(o, r, opts)));
}

// Enumerate all ordered sequences of distinct attempts up to maxAttempts.
export function enumeratePolicies(attempts: Attempt[], maxAttempts: number): Attempt[][] {
  const out: Attempt[][] = [];
  const rec = (cur: Attempt[]) => {
    if (cur.length > 0) out.push([...cur]);
    if (cur.length >= maxAttempts) return;
    for (const a of attempts) {
      if (cur.some((x) => x.id === a.id)) continue;
      rec([...cur, a]);
    }
  };
  rec([]);
  return out;
}

// ---- The public exact test ----
export interface PublicTestAttemptSpec {
  id: string;
  cost: number;
  timeMinutes: number;
}

export interface PublicTestResult {
  singles: PolicyResult[];
  pairs: PolicyResult[];
  frontier: PolicyResult[];
  notes: string[];
}

export function publicExactTest(): PublicTestResult {
  const N = 100;
  const deadline = 5;
  const mk = (id: string, cost: number, time: number, fails: (s: number) => boolean): Attempt => {
    const set = new Set<number>();
    for (let s = 0; s < N; s++) if (fails(s)) set.add(s);
    return { id, cost, timeMinutes: time, failsIn: set };
  };
  // scenarios are 1-based in the statement; internally 0-based s means scenario s+1
  const A = mk("A", 2, 1, (s) => s + 1 <= 10);
  const B = mk("B", 1, 2, (s) => s + 1 <= 10);
  const C = mk("C", 5, 3, (s) => (s + 1) % 10 === 0);

  const attempts = [A, B, C];
  const singles = attempts.map((a) => runPolicy([a], N, deadline));
  const orderedPairs: PolicyResult[] = [];
  for (const x of attempts) for (const y of attempts) if (x.id !== y.id) orderedPairs.push(runPolicy([x, y], N, deadline));
  const all = [...singles, ...orderedPairs];
  const frontier = paretoFrontier(all);
  return { singles, pairs: orderedPairs, frontier, notes: [] };
}
