// Cached feasible paths with live repricing, measured against full enumeration.
//
// Full enumeration walks the graph for every request and evaluates every simple path.
// A topology cache walks once per (source, destination, maxHops, owner) and then only
// reprices the cached paths. An amount-band cache additionally drops paths that were
// infeasible at the amount it was built with; that is where it can miss the frontier.

import { buildGraph, type Graph, type LegSpec } from "./graph.ts";
import { defaultGraphConfig } from "../fixtures/graph.ts";
import { enumeratePaths } from "./solver-exact.ts";
import { evaluatePath, type PathEval, type Request } from "./evaluate.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";

function makeRequest(graph: Graph, amount: string): Request {
  void graph;
  const asOf = "2026-12-21T14:00:00.000Z";
  return {
    tenantId: "tenant:acme",
    entityId: "entity:acme-us",
    transferId: `cache-${amount}`,
    planId: `plan-cache-${amount}`,
    asOf,
    deadline: "2026-12-21T20:00:00.000Z",
    sourceAccountId: "usd-bankA",
    destinationId: "mxn-bankA",
    owner: "tenant:acme",
    promise: {
      kind: "fixed_debit",
      exactDebit: { assetId: "USD", atoms: amount, scale: 2 },
      promisedCredit: { assetId: "MXN", atoms: amount, scale: 2 },
      minDelivery: { assetId: "MXN", atoms: "1", scale: 2 },
    },
  };
}

function dominatesPath(a: PathEval, b: PathEval): boolean {
  const ge = a.onTimeProbability >= b.onTimeProbability && a.processorCostNumeraire <= b.processorCostNumeraire && a.p95DurationSec <= b.p95DurationSec && a.contributionNumeraire >= b.contributionNumeraire;
  const strict = a.onTimeProbability > b.onTimeProbability || a.processorCostNumeraire < b.processorCostNumeraire || a.p95DurationSec < b.p95DurationSec || a.contributionNumeraire > b.contributionNumeraire;
  return ge && strict;
}

export function frontierOf(evals: PathEval[]): PathEval[] {
  const feasible = evals.filter((e) => e.feasible);
  return feasible.filter((e) => !feasible.some((o) => o !== e && dominatesPath(o, e)));
}

function chosenOf(evals: PathEval[]): PathEval | null {
  const feasible = evals.filter((e) => e.feasible);
  if (feasible.length === 0) return null;
  let best = feasible[0];
  for (const e of feasible) {
    if (e.onTimeProbability > best.onTimeProbability) best = e;
    else if (e.onTimeProbability === best.onTimeProbability && e.processorCostNumeraire < best.processorCostNumeraire) best = e;
    else if (e.onTimeProbability === best.onTimeProbability && e.processorCostNumeraire === best.processorCostNumeraire && e.p95DurationSec < best.p95DurationSec) best = e;
  }
  return best;
}

function cheapestOf(evals: PathEval[]): PathEval | null {
  const feasible = evals.filter((e) => e.feasible);
  if (feasible.length === 0) return null;
  return feasible.reduce((a, b) => (b.processorCostNumeraire < a.processorCostNumeraire ? b : a));
}

function fastestOf(evals: PathEval[]): PathEval | null {
  const feasible = evals.filter((e) => e.feasible);
  if (feasible.length === 0) return null;
  return feasible.reduce((a, b) => (b.p95DurationSec < a.p95DurationSec ? b : a));
}

export interface CacheRow {
  requestId: string;
  amount: string;
  exactFeasible: number;
  exactFrontier: string[];
  cachedTopologyFrontier: string[];
  cachedTopologyMatch: boolean;
  cachedTopologyRegret: string;
  cachedBandFrontier: string[];
  cachedBandMatch: boolean;
  cachedBandRegret: string;
  cachedBandFastestMissed: boolean;
  cachedBandMissed: number;
  exactMs: number;
  cachedMs: number;
}

export interface CacheReport {
  rows: CacheRow[];
  topologyCacheKey: string;
  topologyCachedPaths: number;
  bandBuildAmount: string;
  bandCachedPaths: number;
  topologyFrontierMatchRate: number;
  bandFrontierMatchRate: number;
  topologyCoverage: number;
  bandCoverage: number;
  topologyRegretTotal: number;
  bandRegretTotal: number;
  bandMissedTotal: number;
  bandFastestMissedTotal: number;
  exactMsMedian: number;
  cachedMsMedian: number;
  expansionsExact: number;
  expansionsCached: number;
}

const AMOUNTS = ["50000", "100000", "250000", "500000", "900000"];
const BAND_BUILD_AMOUNT = "250000";

export function runCacheComparison(graph: Graph = buildGraph(defaultGraphConfig), policy: Policy = DEFAULT_POLICY): CacheReport {
  const source = "usd-bankA";
  const dest = "mxn-bankA";
  const cacheKey = `${source}>${dest}|hops=${policy.maxHops}|owner=tenant:acme`;

  const exactByRequest = new Map<string, { evals: PathEval[]; expansions: number; ms: number }>();
  let expansionsExact = 0;
  for (const amount of AMOUNTS) {
    const req = makeRequest(graph, amount);
    const t0 = performance.now();
    const e = enumeratePaths(graph, source, dest, policy.maxHops, { owner: req.owner });
    const evals = e.paths.map((p) => evaluatePath(graph.config, p, req, policy));
    exactByRequest.set(amount, { evals, expansions: e.expansions, ms: performance.now() - t0 });
    expansionsExact += e.expansions;
  }

  const topoPaths: LegSpec[][] = enumeratePaths(graph, source, dest, policy.maxHops, { owner: "tenant:acme" }).paths;
  const expansionsCached = 0;
  const topoByRequest = new Map<string, { evals: PathEval[]; ms: number }>();
  for (const amount of AMOUNTS) {
    const req = makeRequest(graph, amount);
    const t0 = performance.now();
    topoByRequest.set(amount, { evals: topoPaths.map((p) => evaluatePath(graph.config, p, req, policy)), ms: performance.now() - t0 });
  }

  const bandReq = makeRequest(graph, BAND_BUILD_AMOUNT);
  const bandPaths = topoPaths.filter((p) => evaluatePath(graph.config, p, bandReq, policy).feasible);
  const bandByRequest = new Map<string, { evals: PathEval[] }>();
  for (const amount of AMOUNTS) {
    const req = makeRequest(graph, amount);
    bandByRequest.set(amount, { evals: bandPaths.map((p) => evaluatePath(graph.config, p, req, policy)) });
  }

  const rows: CacheRow[] = [];
  for (const amount of AMOUNTS) {
    const exact = exactByRequest.get(amount)!;
    const topo = topoByRequest.get(amount)!;
    const band = bandByRequest.get(amount)!;
    const exactKeys = new Set(frontierOf(exact.evals).map((e) => e.pathIds.join(">")));
    const topoKeys = new Set(frontierOf(topo.evals).map((e) => e.pathIds.join(">")));
    const bandKeys = new Set(frontierOf(band.evals).map((e) => e.pathIds.join(">")));
    const topoMatch = exactKeys.size === topoKeys.size && [...exactKeys].every((k) => topoKeys.has(k));
    const bandMatch = exactKeys.size === bandKeys.size && [...exactKeys].every((k) => bandKeys.has(k));
    const exactChosen = chosenOf(exact.evals);
    const topoChosen = chosenOf(topo.evals);
    const bandChosen = chosenOf(band.evals);
    const exactFastest = fastestOf(exact.evals);
    const bandFastest = fastestOf(band.evals);
    const bandFastestKey = bandFastest ? bandFastest.pathIds.join(">") : null;
    const regret = (a: PathEval | null, b: PathEval | null) => (a && b ? (b.processorCostNumeraire - a.processorCostNumeraire).toString() : a === b ? "0" : "n/a");
    rows.push({
      requestId: `amt=${amount}`,
      amount,
      exactFeasible: exact.evals.filter((e) => e.feasible).length,
      exactFrontier: [...exactKeys].sort(),
      cachedTopologyFrontier: [...topoKeys].sort(),
      cachedTopologyMatch: topoMatch,
      cachedTopologyRegret: regret(exactChosen, topoChosen),
      cachedBandFrontier: [...bandKeys].sort(),
      cachedBandMatch: bandMatch,
      cachedBandRegret: regret(exactChosen, bandChosen),
      cachedBandFastestMissed: !!exactFastest && bandFastestKey !== exactFastest.pathIds.join(">"),
      cachedBandMissed: [...exactKeys].filter((k) => !bandKeys.has(k)).length,
      exactMs: exact.ms,
      cachedMs: topo.ms,
    });
  }

  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const exactFrontierTotal = sum(rows.map((r) => r.exactFrontier.length));
  const topoRecovered = sum(rows.map((r) => r.exactFrontier.filter((k) => r.cachedTopologyFrontier.includes(k)).length));
  const bandRecovered = sum(rows.map((r) => r.exactFrontier.filter((k) => r.cachedBandFrontier.includes(k)).length));
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  return {
    rows,
    topologyCacheKey: cacheKey,
    topologyCachedPaths: topoPaths.length,
    bandBuildAmount: BAND_BUILD_AMOUNT,
    bandCachedPaths: bandPaths.length,
    topologyFrontierMatchRate: rows.filter((r) => r.cachedTopologyMatch).length / rows.length,
    bandFrontierMatchRate: rows.filter((r) => r.cachedBandMatch).length / rows.length,
    topologyCoverage: exactFrontierTotal ? topoRecovered / exactFrontierTotal : 1,
    bandCoverage: exactFrontierTotal ? bandRecovered / exactFrontierTotal : 1,
    topologyRegretTotal: sum(rows.map((r) => Number(r.cachedTopologyRegret === "n/a" ? "0" : r.cachedTopologyRegret))),
    bandRegretTotal: sum(rows.map((r) => Number(r.cachedBandRegret === "n/a" ? "0" : r.cachedBandRegret))),
    bandMissedTotal: sum(rows.map((r) => r.cachedBandMissed)),
    bandFastestMissedTotal: rows.filter((r) => r.cachedBandFastestMissed).length,
    exactMsMedian: median(rows.map((r) => r.exactMs)),
    cachedMsMedian: median(rows.map((r) => r.cachedMs)),
    expansionsExact,
    expansionsCached,
  };
}

export function renderCache(r: CacheReport): string {
  const lines: string[] = [];
  lines.push(`cache key: ${r.topologyCacheKey}`);
  lines.push(`topology cache paths: ${r.topologyCachedPaths}; amount-band cache built at ${r.bandBuildAmount} paths: ${r.bandCachedPaths}`);
  lines.push("");
  lines.push("amount   exactFeas exactFrontier                     topoFrontier                      topoMatch topoRegret  bandFrontier                      bandMatch bandMissed");
  for (const row of r.rows) {
    lines.push(
      `${row.amount.padEnd(8)} ${String(row.exactFeasible).padEnd(9)} ${row.exactFrontier.join(",").padEnd(33)} ${row.cachedTopologyFrontier.join(",").padEnd(33)} ${String(row.cachedTopologyMatch).padEnd(9)} ${row.cachedTopologyRegret.padEnd(10)} ${row.cachedBandFrontier.join(",").padEnd(33)} ${String(row.cachedBandMatch).padEnd(9)} ${row.cachedBandMissed}`,
    );
  }
  lines.push("");
  lines.push(`topology frontier match rate: ${(r.topologyFrontierMatchRate * 100).toFixed(0)}%, coverage ${(r.topologyCoverage * 100).toFixed(0)}%, regret total ${r.topologyRegretTotal}`);
  lines.push(`amount-band frontier match rate: ${(r.bandFrontierMatchRate * 100).toFixed(0)}%, coverage ${(r.bandCoverage * 100).toFixed(0)}%, regret total ${r.bandRegretTotal}, missed frontier points ${r.bandMissedTotal}`);
  lines.push(`amount-band cache misses the exact fastest feasible route on ${r.bandFastestMissedTotal}/${r.rows.length} requests`);
  lines.push(`graph expansions: full enumeration ${r.expansionsExact}, cached repricing ${r.expansionsCached}`);
  lines.push(`median decision time: full enumeration ${r.exactMsMedian.toFixed(3)}ms, cached repricing ${r.cachedMsMedian.toFixed(3)}ms`);
  return lines.join("\n");
}
