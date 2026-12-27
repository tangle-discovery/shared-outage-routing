// Measures the label-setting pruning gap against exhaustive enumeration on random small
// graphs. Two configurations: with the amount as a dominance resource, and without it.
// This is the executable certificate for the soundness claim in docs/SOUNDNESS.md.

import { buildGraph, type GraphConfig, type GraphNode, type LegSpec } from "./graph.ts";
import { enumeratePaths } from "./solver-exact.ts";
import { labelSetting } from "./solver-label.ts";
import { evaluatePath, type PathEval, type Request } from "./evaluate.ts";
import { DEFAULT_POLICY } from "./policy.ts";

function mulberry32(a: number) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomGraph(seed: number, opts: { nodes?: number; density?: number } = {}): GraphConfig {
  const r = mulberry32(seed);
  const nodes: GraphNode[] = [];
  const legs: LegSpec[] = [];
  const N = opts.nodes ?? 4 + Math.floor(r() * 3);
  const density = opts.density ?? 0.55;
  for (let i = 0; i < N; i++) nodes.push({ id: `n${i}`, kind: "bank", location: `loc${i}`, asset: i % 2 === 0 ? "USD" : "MXN", owner: "o" });
  const calendars: GraphConfig["calendars"] = { C24: { id: "C24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" } };
  let li = 0;
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      if (i === j || r() < 1 - density) continue;
      const sameAsset = nodes[i].asset === nodes[j].asset;
      const rate = sameAsset ? { num: "100", den: "100" } : { num: String(1800 + Math.floor(r() * 80)), den: "100" };
      const tiered = r() < 0.35;
      const deps = r() < 0.45 ? [`dep${Math.floor(r() * 3)}`] : [];
      const minA = 100 + Math.floor(r() * 50000);
      const maxA = minA + Math.floor(r() * 2000000);
      const capacity = 20000 + Math.floor(r() * 2000000);
      legs.push({
        id: `L${li++}`,
        from: `n${i}`,
        to: `n${j}`,
        rail: "r",
        provider: "p",
        calendar: "C24",
        rate,
        benchmarkRate: rate,
        fixedFeeNumeraire: String(Math.floor(r() * 60)),
        feeBps: Math.floor(r() * 12),
        tiers: tiered
          ? [
              { upToNumeraire: 50000, feeBps: 0 },
              { upToNumeraire: 1000000000, feeBps: 15 },
            ]
          : undefined,
        minAmountNumeraire: String(minA),
        maxAmountNumeraire: String(maxA),
        quoteType: r() < 0.8 ? "firm" : "indicative",
        quoteTtlSec: 30 + Math.floor(r() * 86370),
        durationSec: Math.floor(r() * 400),
        jitterSec: Math.floor(r() * 60),
        finality: "minutes",
        capacityNumeraire: String(capacity),
        deps,
      });
    }
  return {
    version: "t",
    numeraireAsset: "USD",
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2 },
    benchmarks: { USD: { rateToNumeraire: { num: "100", den: "100" } }, MXN: { rateToNumeraire: { num: "100", den: "1820" } } },
    outages: { dep0: { downProb: 0.01 }, dep1: { downProb: 0.02 }, dep2: { downProb: 0.005 } },
    nodes,
    legs,
    calendars,
  };
}

function dominates(a: PathEval, b: PathEval): boolean {
  return (
    a.onTimeProbability >= b.onTimeProbability &&
    a.processorCostNumeraire <= b.processorCostNumeraire &&
    a.p95DurationSec <= b.p95DurationSec &&
    (a.onTimeProbability > b.onTimeProbability || a.processorCostNumeraire < b.processorCostNumeraire || a.p95DurationSec < b.p95DurationSec)
  );
}

function frontier(es: PathEval[]): PathEval[] {
  return es.filter((e) => !es.some((o) => o !== e && dominates(o, e)));
}

export interface EquivalenceResult {
  cases: number;
  feasibleCases: number;
  missedEqual: number;
  missedResource: number;
  missedNone: number;
  missedWithAmountResource: number; // alias for missedEqual
  missedWithoutAmountResource: number; // alias for missedNone
  expansionsEqual: number;
  expansionsResource: number;
  expansionsNone: number;
  examples: string[];
}

export interface AmountDependenceResult {
  exactFrontier: string[];
  labelFrontierWithAmountResource: string[];
  labelFrontierWithoutAmountResource: string[];
  missedWithoutAmountResource: string[];
  missedWithAmountResource: string[];
}

// A hand-built counterexample where ignoring the amount resource prunes the only feasible
// route. Two labels reach the same intermediate node: A costs more but carries more value,
// B costs less but carries less. Without the amount resource B dominates A and A is pruned,
// even though only A can clear the minimum delivery at the destination.
export function amountDependenceCounterexample(): AmountDependenceResult {
  const cfg: GraphConfig = {
    version: "counterexample",
    numeraireAsset: "USD",
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2 },
    benchmarks: { USD: { rateToNumeraire: { num: "100", den: "100" } }, MXN: { rateToNumeraire: { num: "100", den: "1820" } } },
    outages: {},
    nodes: [
      { id: "n0", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n1", kind: "bank", location: "US", asset: "USD", owner: "o" },
      { id: "n2", kind: "bank", location: "MX", asset: "MXN", owner: "o" },
    ],
    legs: [
      { id: "L-B", from: "n0", to: "n1", rail: "r", provider: "p", calendar: "C24", rate: { num: "99", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 60, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
      { id: "L-A", from: "n0", to: "n1", rail: "r", provider: "p", calendar: "C24", rate: { num: "101", den: "100" }, benchmarkRate: { num: "100", den: "100" }, fixedFeeNumeraire: "200", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 60, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
      { id: "L-end", from: "n1", to: "n2", rail: "r", provider: "p", calendar: "C24", rate: { num: "1820", den: "100" }, benchmarkRate: { num: "1820", den: "100" }, fixedFeeNumeraire: "0", feeBps: 0, minAmountNumeraire: "100", maxAmountNumeraire: "1000000", quoteType: "firm", quoteTtlSec: 60, durationSec: 1, jitterSec: 0, finality: "minutes", capacityNumeraire: "1000000", deps: [] },
    ],
    calendars: { C24: { id: "C24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" } },
  };
  const g = buildGraph(cfg);
  const req: Request = {
    tenantId: "t",
    entityId: "e",
    transferId: "T",
    planId: "P",
    asOf: "2026-12-21T14:00:00.000Z",
    deadline: "2026-12-22T14:00:00.000Z",
    sourceAccountId: "n0",
    destinationId: "n2",
    owner: "o",
    promise: {
      kind: "fixed_debit",
      exactDebit: { assetId: "USD", atoms: "100000", scale: 2 },
      promisedCredit: { assetId: "MXN", atoms: "1820000", scale: 2 },
      minDelivery: { assetId: "MXN", atoms: "1820000", scale: 2 },
    },
  };
  const exE = enumeratePaths(g, "n0", "n2", 4, { owner: "o" }).paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY)).filter((e) => e.feasible);
  const exF = frontier(exE).map((e) => e.pathIds.join(">"));
  const run = (mode: "equal" | "none") =>
    labelSetting(g, "n0", "n2", req.promise.exactDebit, 4, { owner: "o", maxExpansions: 5000, asOfMs: new Date(req.asOf).getTime(), dominanceAmount: mode })
      .paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY))
      .filter((e) => e.feasible);
  const labWith = frontier(run("equal")).map((e) => e.pathIds.join(">"));
  const labWithout = frontier(run("none")).map((e) => e.pathIds.join(">"));
  const exSet = new Set(exF);
  return {
    exactFrontier: exF,
    labelFrontierWithAmountResource: labWith,
    labelFrontierWithoutAmountResource: labWithout,
    missedWithoutAmountResource: exF.filter((k) => !new Set(labWithout).has(k)),
    missedWithAmountResource: exF.filter((k) => !new Set(labWith).has(k)),
  };
}

export interface ScaleResult {
  nodes: number;
  density: number;
  maxHops: number;
  seeds: number;
  feasibleCases: number;
  exactTruncatedCases: number;
  missedEqual: number;
  missedResource: number;
  missedNone: number;
  exactMsP50: number;
  exactMsP95: number;
  labelMsP50: number;
  labelMsP95: number;
  exactCallsP50: number;
  labelCallsP50: number;
  labelExpansionsP50: number;
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : 0;
}

// Larger graphs where exhaustive enumeration is still feasible. Measures coverage and the
// frontier gap, and reports where enumeration truncates rather than assuming it did not.
export function runScale(nodeCount = 10, density = 0.5, seeds = 60, maxHops = 4): ScaleResult {
  let feasibleCases = 0;
  let exactTruncatedCases = 0;
  const missed = { equal: 0, resource: 0, none: 0 };
  const exactMs: number[] = [];
  const labelMs: number[] = [];
  const exactCalls: number[] = [];
  const labelCalls: number[] = [];
  const labelExpansions: number[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const cfg = randomGraph(seed + 10000, { nodes: nodeCount, density });
    const g = buildGraph(cfg);
    const src = "n0";
    const dst = [...cfg.nodes].reverse().find((n) => n.asset === "MXN")!.id;
    if (src === dst) continue;
    const req: Request = {
      tenantId: "t",
      entityId: "e",
      transferId: "T",
      planId: "P",
      asOf: "2026-12-21T14:00:00.000Z",
      deadline: "2026-12-22T14:00:00.000Z",
      sourceAccountId: src,
      destinationId: dst,
      owner: "o",
      promise: { kind: "fixed_debit", exactDebit: { assetId: "USD", atoms: "100000", scale: 2 }, promisedCredit: { assetId: "MXN", atoms: "1700000", scale: 2 }, minDelivery: { assetId: "MXN", atoms: "1700000", scale: 2 } },
    };
    const t0 = performance.now();
    const ex = enumeratePaths(g, src, dst, maxHops, { owner: "o" });
    const exF = frontier(ex.paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY)).filter((e) => e.feasible));
    exactMs.push(performance.now() - t0);
    exactCalls.push(ex.expansions);
    if (ex.truncated) exactTruncatedCases++;
    if (exF.length) feasibleCases++;
    for (const mode of ["equal", "resource", "none"] as const) {
      const t1 = performance.now();
      const r = labelSetting(g, src, dst, req.promise.exactDebit, maxHops, { owner: "o", maxExpansions: 200000, asOfMs: new Date(req.asOf).getTime(), dominanceAmount: mode });
      const labF = frontier(r.paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY)).filter((e) => e.feasible));
      if (mode === "equal") {
        labelMs.push(performance.now() - t1);
        labelCalls.push(r.expansions);
        labelExpansions.push(r.expansions);
      }
      const labKeys = new Set(labF.map((e) => e.pathIds.join(">")));
      missed[mode] += exF.filter((e) => !labKeys.has(e.pathIds.join(">"))).length;
    }
  }
  return {
    nodes: nodeCount,
    density,
    maxHops,
    seeds,
    feasibleCases,
    exactTruncatedCases,
    missedEqual: missed.equal,
    missedResource: missed.resource,
    missedNone: missed.none,
    exactMsP50: pct(exactMs, 50),
    exactMsP95: pct(exactMs, 95),
    labelMsP50: pct(labelMs, 50),
    labelMsP95: pct(labelMs, 95),
    exactCallsP50: pct(exactCalls, 50),
    labelCallsP50: pct(labelCalls, 50),
    labelExpansionsP50: pct(labelExpansions, 50),
  };
}

export function runEquivalence(maxSeed = 400): EquivalenceResult {
  let cases = 0;
  let feasibleCases = 0;
  const missed: Record<string, number> = { equal: 0, resource: 0, none: 0 };
  const expansions: Record<string, number> = { equal: 0, resource: 0, none: 0 };
  const examples: string[] = [];
  for (let seed = 1; seed <= maxSeed; seed++) {
    const cfg = randomGraph(seed);
    const g = buildGraph(cfg);
    const src = "n0";
    const dst = [...cfg.nodes].reverse().find((n) => n.asset === "MXN")!.id;
    if (src === dst) continue;
    cases++;
    const req: Request = {
      tenantId: "t",
      entityId: "e",
      transferId: "T",
      planId: "P",
      asOf: "2026-12-21T14:00:00.000Z",
      deadline: "2026-12-22T14:00:00.000Z",
      sourceAccountId: src,
      destinationId: dst,
      owner: "o",
      promise: {
        kind: "fixed_debit",
        exactDebit: { assetId: "USD", atoms: String(50000 + (seed % 9) * 50000), scale: 2 },
        promisedCredit: { assetId: "MXN", atoms: "1700000", scale: 2 },
        minDelivery: { assetId: "MXN", atoms: "1700000", scale: 2 },
      },
    };
    const exE = enumeratePaths(g, src, dst, 4, { owner: "o" }).paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY)).filter((e) => e.feasible);
    const exF = frontier(exE);
    if (exF.length) feasibleCases++;
    for (const mode of ["equal", "resource", "none"] as const) {
      const r2 = labelSetting(g, src, dst, req.promise.exactDebit, 4, { owner: "o", maxExpansions: 50000, asOfMs: new Date(req.asOf).getTime(), dominanceAmount: mode });
      expansions[mode] += r2.expansions;
      const labF = frontier(r2.paths.map((p) => evaluatePath(cfg, p, req, DEFAULT_POLICY)).filter((e) => e.feasible));
      const labKeys = new Set(labF.map((e) => e.pathIds.join(">")));
      const miss = exF.filter((e) => !labKeys.has(e.pathIds.join(">")));
      missed[mode] += miss.length;
      for (const m of miss.slice(0, 2)) if (examples.length < 12) examples.push(`seed ${seed} dominance=${mode}: missed ${m.pathIds.join(">")} cost=${m.processorCostNumeraire}`);
    }
  }
  return {
    cases,
    feasibleCases,
    missedEqual: missed.equal,
    missedResource: missed.resource,
    missedNone: missed.none,
    missedWithAmountResource: missed.equal,
    missedWithoutAmountResource: missed.none,
    expansionsEqual: expansions.equal,
    expansionsResource: expansions.resource,
    expansionsNone: expansions.none,
    examples,
  };
}
