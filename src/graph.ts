// Directed graph over location, currency, provider, rail, network and time.
// Everything is configuration: adding a second bank is data, not code.

import type { Amount } from "./money.ts";
import { CALENDARS, type BusinessCalendar } from "./calendar.ts";

export type NodeKind = "bank" | "onramp" | "offramp" | "chain" | "psp" | "account";

export interface GraphNode {
  id: string;
  kind: NodeKind;
  location: string;
  asset: string;
  // owner rules / eligibility
  owner?: string;
  eligible?: boolean;
}

export interface Tier {
  upToNumeraire: number; // upper bound in numeraire minor units (inclusive)
  feeBps: number;
}

export interface LegSpec {
  id: string;
  from: string;
  to: string;
  rail: string;
  provider: string;
  network?: string;
  calendar: string;
  // FX
  rate?: { num: string; den: string }; // to-asset units per from-asset unit
  benchmarkRate?: { num: string; den: string }; // same timestamped benchmark for spread
  // fees in numeraire minor units (deterministic synthetic)
  fixedFeeNumeraire: string;
  feeBps: number;
  tiers?: Tier[];
  minAmountNumeraire: string;
  maxAmountNumeraire: string;
  quoteType: "firm" | "indicative";
  quoteTtlSec: number;
  // timing model: base + jitter, plus finality class
  durationSec: number;
  jitterSec: number;
  finality: "instant" | "seconds" | "minutes" | "next_business_day";
  // capacity / prefunding at the source location
  capacityNumeraire: string;
  deps: string[];
  // recipient eligibility rules
  eligibleDestinationOwners?: string[];
}

export interface Benchmark {
  // numeraire units per 1 unit of the asset, at the shared timestamp asOf
  rateToNumeraire: { num: string; den: string };
}

export interface GraphConfig {
  version: string;
  numeraireAsset: string;
  numeraireScale: number;
  assetScales: Record<string, number>;
  benchmarks: Record<string, Benchmark>;
  outages: Record<string, { downProb: number }>; // synthetic, per shared dependency
  nodes: GraphNode[];
  legs: LegSpec[];
  calendars: Record<string, BusinessCalendar>;
}

export interface Graph {
  config: GraphConfig;
  byId: Map<string, GraphNode>;
  outgoing: Map<string, LegSpec[]>;
  incoming: Map<string, LegSpec[]>;
}

export function buildGraph(config: GraphConfig): Graph {
  const byId = new Map<string, GraphNode>();
  for (const n of config.nodes) {
    if (byId.has(n.id)) throw new Error(`duplicate node ${n.id}`);
    byId.set(n.id, n);
  }
  const outgoing = new Map<string, LegSpec[]>();
  const incoming = new Map<string, LegSpec[]>();
  for (const l of config.legs) {
    if (!byId.has(l.from)) throw new Error(`leg ${l.id}: unknown from ${l.from}`);
    if (!byId.has(l.to)) throw new Error(`leg ${l.id}: unknown to ${l.to}`);
    if (!config.calendars[l.calendar]) throw new Error(`leg ${l.id}: unknown calendar ${l.calendar}`);
    (outgoing.get(l.from) ?? outgoing.set(l.from, []).get(l.from)!).push(l);
    (incoming.get(l.to) ?? incoming.set(l.to, []).get(l.to)!).push(l);
  }
  return { config, byId, outgoing, incoming };
}

export function graphDigest(config: GraphConfig): string {
  // stable recursive digest: every nested field participates, keys sorted at every level.
  // 64-bit FNV-1a over the canonical string, so a collision is not reachable by small
  // mutations the way a 32-bit hash was. The digest is bound into the plan and replay checks it.
  const SET_VALUED = new Set(["deps", "holidays", "weekend"]);
  const stable = (v: unknown, key?: string): unknown => {
    if (Array.isArray(v)) {
      const mapped = v.map((x) => stable(x));
      // only genuinely set-valued arrays are order independent; cutoffs is ordered and its
      // order changes routing, so it must stay in order
      if (key && SET_VALUED.has(key) && mapped.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
        return [...mapped].sort();
      }
      return mapped;
    }
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(o).sort()) out[k] = stable(o[k], k);
      return out;
    }
    return v;
  };
  const canonical = JSON.stringify(
    stable({
      ...config,
      nodes: [...config.nodes].sort((a, b) => a.id.localeCompare(b.id)),
      legs: [...config.legs].sort((a, b) => a.id.localeCompare(b.id)),
    }),
  );
  const prime = 1099511628211n;
  const mask = (1n << 64n) - 1n;
  const fnv = (offset: bigint) => {
    let h = offset;
    for (let i = 0; i < canonical.length; i++) {
      h ^= BigInt(canonical.charCodeAt(i));
      h = (h * prime) & mask;
    }
    return h.toString(16).padStart(16, "0");
  };
  // two independent 64-bit passes over a canonical, order-independent form: a 128-bit digest
  return fnv(1469598103934665603n) + fnv(14695981039346656037n);
}

export function isEligible(node: GraphNode, owner?: string): boolean {
  if (node.eligible === false) return false;
  if (node.owner && owner && node.owner !== owner) return false;
  return true;
}

export function legAmountOk(leg: LegSpec, amountNumeraire: bigint): boolean {
  return amountNumeraire >= BigInt(leg.minAmountNumeraire) && amountNumeraire <= BigInt(leg.maxAmountNumeraire);
}

export function tierBps(leg: LegSpec, amountNumeraire: bigint): number {
  if (!leg.tiers || leg.tiers.length === 0) return leg.feeBps;
  for (const t of leg.tiers) {
    if (amountNumeraire <= BigInt(t.upToNumeraire)) return t.feeBps;
  }
  return leg.tiers[leg.tiers.length - 1].feeBps;
}

export { CALENDARS };
export type { BusinessCalendar, Amount };
