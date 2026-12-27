// Browser entry for the interactive explainer. Bundled with esbuild so the page runs the
// same engine as the CLI, not a hand-written copy.

import { buildGraph, type GraphConfig } from "./graph.ts";
import { defaultGraphConfig, addSyntheticBank } from "../fixtures/graph.ts";
import { decide, buildPlan } from "./router.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import type { Request } from "./evaluate.ts";
import { formatAmount } from "./money.ts";

export interface ExplainerConfig {
  amountUsd: number;
  deadlineMin: number;
  costFirst: boolean;
  minOnTime: number;
  disabledBanks: string[];
  quoteExpirySec: number;
  congestion: number; // duration multiplier, 1 = nominal
  capacityShock: number; // capacity multiplier, 1 = nominal
  addBankD: boolean;
}

function mutate(c: ExplainerConfig): GraphConfig {
  const out: GraphConfig = c.addBankD ? addSyntheticBank(defaultGraphConfig, "bankD") : structuredClone(defaultGraphConfig);
  const dropNodes = new Set<string>();
  const dropLegs = new Set<string>();
  for (const bank of c.disabledBanks) {
    const suffix = bank.replace("bank", "");
    dropNodes.add(`usd-bank${suffix}`);
    dropNodes.add(`mxn-bank${suffix}`);
    for (const l of out.legs) if (l.id.includes(`bank${suffix}`)) dropLegs.add(l.id);
  }
  out.nodes = out.nodes.filter((n) => !dropNodes.has(n.id));
  out.legs = out.legs
    .filter((l) => !dropLegs.has(l.id) && !dropNodes.has(l.from) && !dropNodes.has(l.to))
    .filter((l) => l.quoteTtlSec >= c.quoteExpirySec)
    .map((l) => ({
      ...l,
      durationSec: Math.round(l.durationSec * c.congestion),
      jitterSec: Math.round(l.jitterSec * c.congestion),
      capacityNumeraire: String(Math.round(Number(l.capacityNumeraire) * c.capacityShock)),
    }));
  return out;
}

export function runExplainer(c: ExplainerConfig): unknown {
  const cfg = mutate(c);
  const graph = buildGraph(cfg);
  const asOf = "2026-12-21T14:00:00.000Z";
  const deadline = new Date(new Date(asOf).getTime() + c.deadlineMin * 60000).toISOString();
  const atoms = String(Math.round(c.amountUsd * 100));
  const minCredit = String(Math.round(Number(atoms) * 18.10));
  const req: Request = {
    tenantId: "tenant:acme",
    entityId: "entity:acme-us",
    transferId: "T1",
    planId: "P1",
    asOf,
    deadline,
    sourceAccountId: "usd-bankA",
    destinationId: "mxn-bankA",
    owner: "tenant:acme",
    promise: {
      kind: "fixed_debit",
      exactDebit: { assetId: "USD", atoms, scale: 2 },
      promisedCredit: { assetId: "MXN", atoms: minCredit, scale: 2 },
      minDelivery: { assetId: "MXN", atoms: minCredit, scale: 2 },
    },
  };
  const policy: Policy = {
    ...DEFAULT_POLICY,
    objectiveOrder: c.costFirst ? "safety_then_cost_then_ontime_then_speed" : "safety_then_ontime_then_cost_then_speed",
    minOnTimeProbability: c.minOnTime,
  };
  const d = decide(req, graph, policy, { computeFlips: true });
  const plan = d.chosen ? buildPlan(req, graph, policy, d, "P1") : null;
  const row = (e: NonNullable<typeof d.chosen>) => ({
    key: e.pathIds.join(">"),
    cost: e.processorCostNumeraire.toString(),
    costUsd: (Number(e.processorCostNumeraire) / 100).toFixed(2),
    p95Sec: e.p95DurationSec,
    onTime: +(e.onTimeProbability * 100).toFixed(2),
    contribution: (Number(e.contributionNumeraire) / 100).toFixed(2),
    credit: formatAmount(e.credit),
    spreadBps: e.fxSpreadBps,
    deps: e.deps,
  });
  return {
    feasible: d.feasible.map(row),
    frontier: d.frontier.map(row),
    rejected: d.dominated.map((e) => ({ key: e.pathIds.join(">"), reasons: e.infeasibleReasons, onTime: +(e.onTimeProbability * 100).toFixed(2), costUsd: (Number(e.processorCostNumeraire) / 100).toFixed(2) })),
    chosen: d.chosen ? row(d.chosen) : null,
    fastest: d.fastest ? row(d.fastest) : null,
    cheapest: d.cheapest ? row(d.cheapest) : null,
    bestContribution: d.bestContribution ? row(d.bestContribution) : null,
    decisive: d.decisiveConstraint,
    flips: d.flips,
    noSafeRoute: d.noSafeRouteReason ?? null,
    plan: plan ? JSON.parse(JSON.stringify(plan, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) : null,
  };
}

(globalThis as unknown as { SOR: { runExplainer: typeof runExplainer } }).SOR = { runExplainer };
