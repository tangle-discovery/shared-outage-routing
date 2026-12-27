// Reproducible benchmark. Exact enumeration is ground truth; label setting is measured
// against it, and a fixed-priority proxy reconstructs the hard-coded table it replaces.

import { buildGraph, type Graph } from "./graph.ts";
import { defaultGraphConfig, addSyntheticBank } from "../fixtures/graph.ts";
import { decide, type Decision } from "./router.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import type { Request } from "./evaluate.ts";
import type { PathEval } from "./evaluate.ts";

export interface WorkloadCase {
  id: string;
  request: Request;
  kind: "seconds" | "minutes" | "next_business_day";
}

function req(partial: Partial<Request> & { id: string }): Request {
  const base: Request = {
    tenantId: "tenant:acme",
    entityId: "entity:acme-us",
    transferId: partial.id,
    planId: "plan-" + partial.id,
    asOf: "2026-12-21T14:00:00.000Z",
    deadline: "2026-12-21T20:00:00.000Z",
    sourceAccountId: "usd-bankA",
    destinationId: "mxn-bankA",
    owner: "tenant:acme",
    promise: {
      kind: "fixed_debit",
      exactDebit: { assetId: "USD", atoms: "100000", scale: 2 },
      promisedCredit: { assetId: "MXN", atoms: "1810000", scale: 2 },
      minDelivery: { assetId: "MXN", atoms: "1810000", scale: 2 },
    },
  };
  return { ...base, ...partial, promise: partial.promise ?? base.promise };
}

export function buildWorkload(): WorkloadCase[] {
  const cases: WorkloadCase[] = [];
  const pairs: [string, string][] = [
    ["usd-bankA", "mxn-bankA"],
    ["usd-bankA", "mxn-bankB"],
    ["usd-bankB", "mxn-bankA"],
    ["usd-bankB", "mxn-bankB"],
    ["usd-bankC", "mxn-bankA"],
  ];
  const amounts = [1000n, 2000n, 4000n]; // USD units
  const deadlines: { kind: WorkloadCase["kind"]; iso: string }[] = [
    { kind: "seconds", iso: "2026-12-21T14:05:00.000Z" },
    { kind: "minutes", iso: "2026-12-21T15:00:00.000Z" },
    { kind: "next_business_day", iso: "2026-12-22T14:00:00.000Z" },
  ];
  let i = 0;
  for (const [src, dst] of pairs) {
    for (const usd of amounts) {
      for (const dl of deadlines) {
        i++;
        const amt = usd * 100n;
        const credit = (amt * 1818n) / 100n;
        cases.push({
          id: `w${i}-${src}-${dst}-${dl.kind}`,
          kind: dl.kind,
          request: req({
            id: `w${i}-${src}-${dst}-${dl.kind}`,
            sourceAccountId: src,
            destinationId: dst,
            deadline: dl.iso,
            promise: {
              kind: "fixed_debit",
              exactDebit: { assetId: "USD", atoms: amt.toString(), scale: 2 },
              promisedCredit: { assetId: "MXN", atoms: credit.toString(), scale: 2 },
              minDelivery: { assetId: "MXN", atoms: credit.toString(), scale: 2 },
            },
          }),
        });
      }
    }
  }
  return cases;
}

// Hard-coded priority proxy: the corridor table this router replaces.
const PRIORITY: string[][] = [
  ["L3-bankA-direct"],
  ["L4-bankB-direct"],
  ["L1-onramp-eth", "L2-offramp-eth-mxn"],
  ["L9-bankA-to-B", "L11-mxnB-to-A"],
  ["L10-bankB-to-A"],
  ["L6-onramp-sol", "L5-offramp-sol-mxn"],
  ["L7-usd-eur", "L8-eur-mxn"],
];

function proxyChoose(d: Decision): PathEval | null {
  for (const priority of PRIORITY) {
    const key = priority.join(">");
    const hit = d.feasible.find((e) => e.pathIds.join(">") === key);
    if (hit) return hit;
  }
  return d.feasible[0] ?? null;
}

export interface BenchRow {
  caseId: string;
  kind: string;
  corridor: string;
  size: string;
  exactFeasible: number;
  labelFeasible: number;
  frontierMatch: boolean;
  exactChosenCost: string | null;
  labelChosenCost: string | null;
  proxyChosenCost: string | null;
  exactChosenKey: string | null;
  labelChosenKey: string | null;
  proxyChosenKey: string | null;
  regretVsExact: string;
  exactMs: number;
  labelMs: number;
  exactCalls: number;
  labelCalls: number;
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t0 };
}

function costOf(e: PathEval | null): bigint {
  return e ? e.processorCostNumeraire : 0n;
}

export function runBench(graph: Graph = buildGraph(defaultGraphConfig), policy: Policy = DEFAULT_POLICY): { rows: BenchRow[]; summary: Record<string, unknown> } {
  const rows: BenchRow[] = [];
  for (const c of buildWorkload()) {
    const exact = timed(() => decide(c.request, graph, { ...policy, algorithm: "exact" }, { computeFlips: false }));
    const label = timed(() => decide(c.request, graph, { ...policy, algorithm: "label_setting" }, { computeFlips: false }));
    const eChosen = exact.value.chosen;
    const lChosen = label.value.chosen;
    const pChosen = proxyChoose(exact.value);
    const exactFrontierKeys = new Set(exact.value.frontier.map((e) => e.pathIds.join(">")));
    const labelFrontierKeys = new Set(label.value.frontier.map((e) => e.pathIds.join(">")));
    const frontierMatch = exactFrontierKeys.size === labelFrontierKeys.size && [...exactFrontierKeys].every((k) => labelFrontierKeys.has(k));
    const regret = costOf(lChosen) - costOf(eChosen);
    rows.push({
      caseId: c.id,
      kind: c.kind,
      corridor: `${c.request.sourceAccountId}->${c.request.destinationId}`,
      size: c.request.promise.exactDebit.atoms,
      exactFeasible: exact.value.feasible.length,
      labelFeasible: label.value.feasible.length,
      frontierMatch,
      exactChosenCost: eChosen ? eChosen.processorCostNumeraire.toString() : null,
      labelChosenCost: lChosen ? lChosen.processorCostNumeraire.toString() : null,
      proxyChosenCost: pChosen ? pChosen.processorCostNumeraire.toString() : null,
      exactChosenKey: eChosen ? eChosen.pathIds.join(">") : null,
      labelChosenKey: lChosen ? lChosen.pathIds.join(">") : null,
      proxyChosenKey: pChosen ? pChosen.pathIds.join(">") : null,
      regretVsExact: regret.toString(),
      exactMs: exact.ms,
      labelMs: label.ms,
      exactCalls: exact.value.providerCalls,
      labelCalls: label.value.providerCalls,
    });
  }

  const withData = rows.filter((r) => r.exactChosenCost !== null);
  const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
  const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)] : 0);
  const exactMs = sorted(rows.map((r) => r.exactMs));
  const labelMs = sorted(rows.map((r) => r.labelMs));
  const proxyRegret = withData.map((r) => Number(BigInt(r.proxyChosenCost ?? "0") - BigInt(r.exactChosenCost ?? "0")));
  const byCorridor: Record<string, { cases: number; feasible: number; rejects: number }> = {};
  const bySize: Record<string, { cases: number; feasible: number; rejects: number }> = {};
  for (const r of rows) {
    const key = r.corridor;
    byCorridor[key] = byCorridor[key] ?? { cases: 0, feasible: 0, rejects: 0 };
    byCorridor[key].cases++;
    if (r.exactChosenCost) byCorridor[key].feasible++;
    else byCorridor[key].rejects++;
    const sz = r.size;
    bySize[sz] = bySize[sz] ?? { cases: 0, feasible: 0, rejects: 0 };
    bySize[sz].cases++;
    if (r.exactChosenCost) bySize[sz].feasible++;
    else bySize[sz].rejects++;
  }
  const summary = {
    cases: rows.length,
    feasibleCases: withData.length,
    coverage: rows.length ? withData.length / rows.length : 0,
    frontierMatchRate: rows.length ? rows.filter((r) => r.frontierMatch).length / rows.length : 0,
    labelRegretNonZero: rows.filter((r) => r.regretVsExact !== "0").length,
    proxyRegretNonZero: proxyRegret.filter((x) => x !== 0).length,
    proxyRegretMean: proxyRegret.length ? proxyRegret.reduce((a, b) => a + b, 0) / proxyRegret.length : 0,
    exactMsMedian: pct(exactMs, 50),
    exactMsP95: pct(exactMs, 95),
    labelMsMedian: pct(labelMs, 50),
    labelMsP95: pct(labelMs, 95),
    exactCallsMedian: pct(sorted(rows.map((r) => r.exactCalls)), 50),
    labelCallsMedian: pct(sorted(rows.map((r) => r.labelCalls)), 50),
    byCorridor,
    bySize,
  };
  return { rows, summary };
}

export function runBankComparison() {
  const base = buildGraph(defaultGraphConfig);
  const withBank = buildGraph(addSyntheticBank(defaultGraphConfig, "bankD"));
  const workload = buildWorkload();
  let improved = 0;
  let unchanged = 0;
  let worse = 0;
  for (const c of workload) {
    const a = decide(c.request, base, DEFAULT_POLICY, { computeFlips: false });
    const b = decide(c.request, withBank, DEFAULT_POLICY, { computeFlips: false });
    if (!a.chosen || !b.chosen) continue;
    const d = costOf(b.chosen) - costOf(a.chosen);
    if (d < 0n) improved++;
    else if (d > 0n) worse++;
    else unchanged++;
  }
  return { improved, unchanged, worse, workload: workload.length };
}
