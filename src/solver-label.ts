// Time-dependent route labels. Compare against exhaustive measurement on each workload.
import type { Graph, GraphConfig, LegSpec } from "./graph.ts";
import { isEligible, tierBps } from "./graph.ts";
import { type Amount, addAmounts, convert, makeAmount, parseAmount, rate, valueInNumeraire } from "./money.ts";
import { cutoffDelaySec } from "./calendar.ts";
import { forwardLeg } from "./evaluate.ts";

export interface Label {
  node: string;
  legs: LegSpec[];
  amount: Amount; // current amount at `node`
  costNumeraire: bigint;
  expectedSec: number;
  p95Sec: number;
  logProb: number; // sum of log success probabilities (0 best)
  deps: Set<string>;
}

export interface LabelResult {
  paths: LegSpec[][];
  expansions: number;
  pruned: number;
  truncated: boolean;
}

function dominates(a: Label, b: Label, mode: "none" | "resource" | "equal"): boolean {
  if (a.node !== b.node) return false;
  if (a.amount.assetId !== b.amount.assetId) return false;
  // The amount at a node is a resource only when fees are monotone in it. With fee tiers a
  // larger amount can cross a tier boundary and become more expensive downstream, so "more is
  // at least as good" is false. The safe rule is equal amounts: two labels that carry the same
  // value face identical downstream fees, but their shared outage dependencies may differ.
  const base =
    a.costNumeraire <= b.costNumeraire &&
    a.expectedSec <= b.expectedSec &&
    a.p95Sec <= b.p95Sec &&
    a.logProb >= b.logProb;
  if (mode === "none") return base;
  if (mode === "equal") {
    // The suffix can share an outage with only one prefix. Even equal money,
    // cost and probability cannot compensate for differing dependency sets.
    if (a.deps.size !== b.deps.size || [...a.deps].some(d => !b.deps.has(d))) return false;
    if (a.legs.length !== b.legs.length || a.legs.some((l,i) => l.to !== b.legs[i].to)) return false;
    return base && parseAmount(a.amount) === parseAmount(b.amount);
  }
  return base && parseAmount(a.amount) >= parseAmount(b.amount);
}

function feeInFrom(cfg: GraphConfig, leg: LegSpec, amount: Amount): Amount {
  const b = cfg.benchmarks[amount.assetId];
  if (!b) throw new Error(`no benchmark for ${amount.assetId}`);
  const bn = BigInt(b.rateToNumeraire.num);
  const bd = BigInt(b.rateToNumeraire.den);
  const scale = cfg.assetScales[amount.assetId];
  const fixedNum = BigInt(leg.fixedFeeNumeraire) * bd * 10n ** BigInt(scale);
  const fixedDen = bn * 10n ** BigInt(cfg.numeraireScale);
  const fixedAtoms = (fixedNum + fixedDen - 1n) / fixedDen;
  const bps = BigInt(tierBps(leg, valueInNumeraire(amount, rate(bn, bd), cfg.numeraireScale)));
  const propAtoms = (parseAmount(amount) * bps) / 10000n;
  return makeAmount(amount.assetId, fixedAtoms + propAtoms, scale);
}

export function labelSetting(
  graph: Graph,
  sourceId: string,
  destId: string,
  initialAmount: Amount,
  maxHops: number,
  opts: { owner?: string; maxExpansions?: number; deadlineSec?: number; asOfMs?: number; dominanceAmount?: "none" | "resource" | "equal"; hardDeadline?: boolean; allowIndicative?: boolean } = {},
): LabelResult {
  const cfg = graph.config;
  if (opts.asOfMs === undefined) throw new Error("labelSetting requires asOfMs so cutoffs never read the wall clock");
  const asOfMs = opts.asOfMs;
  const maxExpansions = opts.maxExpansions ?? 20000;
  const dominanceAmount: "none" | "resource" | "equal" = opts.dominanceAmount ?? "equal";
  const dest = graph.byId.get(destId);
  const paths: LegSpec[][] = [];
  if (!dest || !isEligible(dest, opts.owner)) return { paths, expansions: 0, pruned: 0, truncated: false };

  const start: Label = {
    node: sourceId,
    legs: [],
    amount: initialAmount,
    costNumeraire: 0n,
    expectedSec: 0,
    p95Sec: 0,
    logProb: 0,
    deps: new Set(),
  };
  // Debit value is fixed for the label search, so funding cost is monotone in time and can
  // be charged incrementally. Gas is charged per network leg. With these two included, the
  // label cost equals the full processor cost for a fixed debit, which is what makes
  // dominance sound. See docs/SOUNDNESS.md.
  const debitValue = valueInNumeraire(initialAmount, rate(BigInt(cfg.benchmarks[initialAmount.assetId].rateToNumeraire.num), BigInt(cfg.benchmarks[initialAmount.assetId].rateToNumeraire.den)), cfg.numeraireScale);
  const labelsByNode = new Map<string, Label[]>();
  labelsByNode.set(sourceId, [start]);
  const queue: Label[] = [start];
  let expansions = 0;
  let pruned = 0;
  let truncated = false;

  while (queue.length > 0) {
    const label = queue.shift()!;
    if (label.legs.length >= maxHops) continue;
    for (const leg of graph.outgoing.get(label.node) ?? []) {
      expansions++;
      if (expansions > maxExpansions) {
        truncated = true;
        break;
      }
      const nextNode = graph.byId.get(leg.to)!;
      if (leg.to === sourceId || (opts.allowIndicative === false && leg.quoteType !== "firm") || !isEligible(nextNode, opts.owner)) continue;
      if (leg.eligibleDestinationOwners && opts.owner && !leg.eligibleDestinationOwners.includes(opts.owner)) continue;
      if (label.legs.some((l) => l.to === leg.to)) continue; // simple path

      // A label that would violate a leg bound, a capacity, or a quote that expires before the
      // leg starts is not created at all, so a cheap-but-infeasible label cannot dominate a
      // feasible one. These are the same checks evaluatePath applies.
      const bench = cfg.benchmarks[label.amount.assetId];
      const val = valueInNumeraire(label.amount, rate(BigInt(bench.rateToNumeraire.num), BigInt(bench.rateToNumeraire.den)), cfg.numeraireScale);
      if (val < BigInt(leg.minAmountNumeraire) || val > BigInt(leg.maxAmountNumeraire)) continue;
      if (val > BigInt(leg.capacityNumeraire)) continue;
      const cal = cfg.calendars[leg.calendar];
      const startAt = new Date(asOfMs + label.expectedSec * 1000);
      const delay = cal ? cutoffDelaySec(cal, startAt) : 0;
      // the leg runs after any calendar wait, so its quote must outlive that wait
      if (label.expectedSec + delay >= leg.quoteTtlSec) continue;

      // use the same forward fee model as evaluatePath so a label's cost is exact
      const { credit, fee } = forwardLeg(cfg, leg, label.amount.assetId, label.amount);
      const expectedSec = label.expectedSec + delay + leg.durationSec;
      const p95Sec = label.p95Sec + delay + leg.durationSec + leg.jitterSec;
      if (opts.hardDeadline !== false && opts.deadlineSec !== undefined && p95Sec > opts.deadlineSec) continue; // hard bound only
      const reliability =
        leg.finality === "instant" ? 0.999 : leg.finality === "seconds" ? 0.997 : leg.finality === "minutes" ? 0.99 : 0.97;
      // a shared dependency is counted once per path, not once per leg, to match evaluatePath
      const newDeps = leg.deps.filter((d) => !label.deps.has(d));
      const depPenalty = newDeps.reduce((acc, d) => acc * (1 - (cfg.outages[d]?.downProb ?? 0)), 1);
      const logProb = label.logProb + Math.log((leg.quoteType === "firm" ? reliability : reliability - 0.02) * depPenalty);

      const next: Label = {
        node: leg.to,
        legs: [...label.legs, leg],
        amount: credit,
        costNumeraire:
          label.costNumeraire +
          valueInNumeraire(fee, rate(BigInt(cfg.benchmarks[fee.assetId].rateToNumeraire.num), BigInt(cfg.benchmarks[fee.assetId].rateToNumeraire.den)), cfg.numeraireScale) +
          (leg.network ? 5n : 0n) +
          (debitValue * 800n * BigInt(delay + leg.durationSec)) / (10000n * 86400n),
        expectedSec,
        p95Sec,
        logProb,
        deps: new Set([...label.deps, ...leg.deps]),
      };

      const existing = labelsByNode.get(leg.to) ?? [];
      if (existing.some((e) => dominates(e, next, dominanceAmount))) {
        pruned++;
        continue;
      }
      const kept = existing.filter((e) => !dominates(next, e, dominanceAmount));
      kept.push(next);
      labelsByNode.set(leg.to, kept);
      if (leg.to === destId) {
        paths.push(next.legs);
      } else {
        queue.push(next);
      }
    }
    if (truncated) break;
  }
  return { paths, expansions, pruned, truncated };
}
