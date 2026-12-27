// The smart order router. Given one cross-border request it returns the feasible frontier,
// the fastest allowed route, the cheapest that keeps the promise, the best processor
// contribution under policy, the chosen route, the decisive constraint and the smallest
// change that would flip the choice. It returns "no safe route" when nothing qualifies.

import {
  type Amount,
  addAmounts,
  cmpAmounts,
  convert,
  formatAmount,
  makeAmount,
  parseAmount,
  rate,
  scaleAmount,
  valueInNumeraire,
} from "./money.ts";
import type { Graph, GraphConfig, LegSpec } from "./graph.ts";
import { graphDigest, isEligible } from "./graph.ts";
import { enumeratePaths } from "./solver-exact.ts";
import { labelSetting } from "./solver-label.ts";
import { evaluatePath, type PathEval, type Request } from "./evaluate.ts";
import { betterThan, type Policy } from "./policy.ts";
import type { AlternativeSummary, ObservedEvent, Plan, PlanLeg } from "./types.ts";
import { PAYMENTS_V1 } from "./types.ts";

export interface Decision {
  chosen: PathEval | null;
  feasible: PathEval[];
  frontier: PathEval[];
  fastest: PathEval | null;
  cheapest: PathEval | null;
  bestContribution: PathEval | null;
  dominated: PathEval[];
  decisiveConstraint: string;
  flips: FlipReport;
  providerCalls: number;
  graphVersion: string;
  algorithm: string;
  notes: string[];
  noSafeRouteReason?: string;
}

export interface FlipReport {
  priceBpsToFlip: number | null;
  deadlineSecToFlip: number | null;
  liquidityNumeraireToFlip: string | null;
  cutoffSecToFlip: number | null;
  explanation: string;
}

function sameEcon(a: PathEval, b: PathEval): boolean {
  return a.pathIds.join(">") === b.pathIds.join(">");
}

function dominatesPath(a: PathEval, b: PathEval): boolean {
  // a dominates b on (onTime prob up, cost down, p95 down, contribution up)
  const ge = a.onTimeProbability >= b.onTimeProbability && a.processorCostNumeraire <= b.processorCostNumeraire && a.p95DurationSec <= b.p95DurationSec && a.contributionNumeraire >= b.contributionNumeraire;
  const strict =
    a.onTimeProbability > b.onTimeProbability || a.processorCostNumeraire < b.processorCostNumeraire || a.p95DurationSec < b.p95DurationSec || a.contributionNumeraire > b.contributionNumeraire;
  return ge && strict;
}

export function decide(req: Request, graph: Graph, policy: Policy, opts: { computeFlips?: boolean } = {}): Decision {
  const cfg = graph.config;
  const notes: string[] = [];
  // a malformed or unpriceable promise declines, it never throws
  const promiseProblem = checkPromise(req, cfg);
  if (promiseProblem) return noRoute(graph, promiseProblem);
  const source = graph.byId.get(req.sourceAccountId);
  if (!source) return noRoute(graph, "source account not found");
  if (source.asset !== req.promise.exactDebit.assetId) return noRoute(graph,"debit asset does not match the source");
  if (!isEligible(source, req.owner)) return noRoute(graph, "source account not eligible for owner");
  const dest = graph.byId.get(req.destinationId);
  if (!dest) return noRoute(graph, "destination not found");
  if (dest.asset !== req.promise.promisedCredit.assetId) return noRoute(graph,"credit asset does not match the destination");
  if (!isEligible(dest, req.owner)) return noRoute(graph, "destination not eligible for owner");

  let paths: LegSpec[][];
  let providerCalls = 0;
  const algorithm = policy.algorithm === "exact" || req.promise.kind === "fixed_payout" ? "exact" : "label_setting";
  if (policy.algorithm === "cached_repricing") notes.push("No cache supplied. Used " + algorithm);
  // The label setter's amount at a node is exact only when the debit is fixed. For a fixed
  // payout the required debit is path dependent, so the label start would be a guess that can
  // prune a feasible route. Use exhaustive enumeration for fixed payout, label setting for
  // fixed debit.
  if (algorithm === "exact") {
    const r = enumeratePaths(graph, req.sourceAccountId, req.destinationId, policy.maxHops, { owner: req.owner });
    paths = r.paths;
    providerCalls = r.expansions;
    if (r.truncated) notes.push("exact enumeration truncated");
  } else {
    const startAmount = req.promise.exactDebit;
    const r = labelSetting(graph, req.sourceAccountId, req.destinationId, startAmount, policy.maxHops, {
      owner: req.owner,
      maxExpansions: policy.maxLabelExpansions,
      deadlineSec: (new Date(req.deadline).getTime() - new Date(req.asOf).getTime()) / 1000,
      asOfMs: new Date(req.asOf).getTime(),
      hardDeadline: policy.hardDeadline,
      allowIndicative: policy.allowIndicative,
    });
    paths = r.paths;
    providerCalls = r.expansions;
    if (r.truncated) notes.push("label setting truncated");
  }

  const evals: PathEval[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const key = p.map((l) => l.id).join(">");
    if (seen.has(key)) continue;
    seen.add(key);
    // skip indicative quotes when policy forbids them
    if (!policy.allowIndicative && p.some((l) => l.quoteType === "indicative")) continue;
    evals.push(evaluatePath(cfg, p, req, policy));
  }

  const feasible = evals.filter((e) => e.feasible && (!policy.declineIfEvidenceWeak || e.onTimeProbability >= policy.minOnTimeProbability));
  if (feasible.length === 0) {
    const anyFeasible = evals.filter((e) => e.feasible);
    const reason =
      anyFeasible.length > 0
        ? `no route meets the on-time probability floor ${policy.minOnTimeProbability}`
        : evals.length === 0
          ? "no path reaches the destination under owner/eligibility rules"
          : "no feasible route meets the promise, deadline and policy bounds";
    const d = noRoute(graph, reason);
    d.notes = notes;
    d.dominated = evals;
    d.providerCalls = providerCalls;
    d.algorithm = algorithm;
    return d;
  }

  const frontier = feasible.filter((e) => !feasible.some((o) => !sameEcon(o, e) && dominatesPath(o, e)));
  const fastest = feasible.reduce((a, b) => (b.p95DurationSec < a.p95DurationSec ? b : a));
  const cheapest = feasible.reduce((a, b) => (b.processorCostNumeraire < a.processorCostNumeraire ? b : a));
  const bestContribution = feasible.reduce((a, b) => (b.contributionNumeraire > a.contributionNumeraire ? b : a));

  let chosen = feasible[0];
  for (const e of feasible) {
    if (betterThan(e, chosen, policy.objectiveOrder)) chosen = e;
    else if (!betterThan(chosen, e, policy.objectiveOrder)) {
      // a tie on the frozen order is broken deterministically, so the chosen route does not
      // depend on the solver's enumeration order
      if (e.contributionNumeraire > chosen.contributionNumeraire) chosen = e;
      else if (e.contributionNumeraire === chosen.contributionNumeraire && e.pathIds.join(">") < chosen.pathIds.join(">")) chosen = e;
    }
  }

  // hard policy gates applied to the chosen route
  if (chosen.fxSpreadBps > policy.fxSpreadCapBps) notes.push(`chosen spread ${chosen.fxSpreadBps}bps above cap ${policy.fxSpreadCapBps}bps`);
  if (chosen.onTimeProbability < policy.minOnTimeProbability) notes.push(`chosen on-time prob below floor`);

  const decisiveConstraint = decisive(chosen, req, policy, frontier);
  const flips = opts.computeFlips === false ? emptyFlips("flip search skipped") : computeFlips(req, graph, policy, chosen, feasible, frontier);
  const dominated = evals.filter((e) => !frontier.some((f) => sameEcon(f, e)));

  return {
    chosen,
    feasible,
    frontier,
    fastest,
    cheapest,
    bestContribution,
    dominated,
    decisiveConstraint,
    flips,
    providerCalls,
    graphVersion: graphDigest(cfg),
    algorithm,
    notes,
  };
}

function checkPromise(req: Request, cfg: GraphConfig): string | null {
  const p = req.promise;
  if (!p || !p.promisedCredit || !p.exactDebit) return "promise requires promisedCredit and exactDebit";
  if (p.kind !== "fixed_payout" && p.kind !== "fixed_debit") return "promise kind must be fixed_payout or fixed_debit";
  const badAmount = (a: { atoms: string; scale: number } | undefined) =>
    !a || typeof a.atoms !== "string" || !/^-?\d+$/.test(a.atoms) || typeof a.scale !== "number" || !Number.isInteger(a.scale) || a.scale < 0 || a.scale > 30 || BigInt(a.atoms) <= 0n;
  if (badAmount(p.promisedCredit) || badAmount(p.exactDebit)) return "promise amounts must have integer atoms and a non-negative scale";
  if (p.minDelivery && badAmount(p.minDelivery)) return "minDelivery amount is malformed";
  if (p.maxDebit && badAmount(p.maxDebit)) return "maxDebit amount is malformed";
  if (p.maxDebit && p.maxDebit.assetId !== p.exactDebit.assetId) return "maxDebit must share the debit asset";
  for (const asset of [p.promisedCredit.assetId, p.exactDebit.assetId]) {
    if (!cfg.benchmarks[asset]) return `no benchmark for asset ${asset}`;
    if (cfg.assetScales[asset] === undefined) return `no scale for asset ${asset}`;
  }
  if (Number.isNaN(Date.parse(req.asOf)) || Number.isNaN(Date.parse(req.deadline))) return "asOf and deadline must be valid dates";
  if (p.kind === "fixed_debit" && !p.minDelivery) return "fixed_debit promise requires a minDelivery";
  return null;
}

function emptyFlips(explanation: string): FlipReport {
  return { priceBpsToFlip: null, deadlineSecToFlip: null, liquidityNumeraireToFlip: null, cutoffSecToFlip: null, explanation };
}

function noRoute(graph: Graph, reason: string): Decision {
  return {
    chosen: null,
    feasible: [],
    frontier: [],
    fastest: null,
    cheapest: null,
    bestContribution: null,
    dominated: [],
    decisiveConstraint: reason,
    flips: { priceBpsToFlip: null, deadlineSecToFlip: null, liquidityNumeraireToFlip: null, cutoffSecToFlip: null, explanation: reason },
    providerCalls: 0,
    graphVersion: graphDigest(graph.config),
    algorithm: "none",
    notes: [],
    noSafeRouteReason: reason,
  };
}

// Which rule binds the chosen route most tightly.
function decisive(chosen: PathEval, req: Request, policy: Policy, frontier: PathEval[]): string {
  const remaining = (new Date(req.deadline).getTime() - new Date(req.asOf).getTime()) / 1000;
  const deadlineSlack = remaining - chosen.p95DurationSec;
  const probSlack = chosen.onTimeProbability - policy.minOnTimeProbability;
  const spreadSlack = policy.fxSpreadCapBps - chosen.fxSpreadBps;
  const parts: { name: string; slack: number; frac: number }[] = [
    { name: "deadline", slack: deadlineSlack, frac: remaining > 0 ? deadlineSlack / remaining : -1 },
    { name: "on-time probability floor", slack: probSlack, frac: policy.minOnTimeProbability > 0 ? probSlack / policy.minOnTimeProbability : 1 },
    { name: "FX spread cap", slack: spreadSlack, frac: policy.fxSpreadCapBps > 0 ? spreadSlack / policy.fxSpreadCapBps : 1 },
  ];
  parts.sort((a, b) => a.frac - b.frac);
  const binding = parts[0];
  const rival = frontier.filter((f) => f.pathIds.join(">") !== chosen.pathIds.join(">"));
  if (binding.slack < 0) return `${binding.name} is violated by the chosen route`;
  const gapToRival = rival.length ? rival.map((r) => (r.processorCostNumeraire > chosen.processorCostNumeraire ? r.processorCostNumeraire - chosen.processorCostNumeraire : chosen.processorCostNumeraire - r.processorCostNumeraire)).reduce((a, b) => (b < a ? b : a)) : 0n;
  if (binding.name === "deadline") return `deadline binds: ${chosen.p95DurationSec}s p95 against ${remaining}s left, nearest rival differs by ${gapToRival} numeraire minor units`;
  if (binding.name === "on-time probability floor") return `on-time probability floor binds: ${(chosen.onTimeProbability * 100).toFixed(2)}% against floor ${(policy.minOnTimeProbability * 100).toFixed(2)}%`;
  return `FX spread cap binds: route spread ${chosen.fxSpreadBps}bps against cap ${policy.fxSpreadCapBps}bps`;
}

function cloneGraphWith(graph: Graph, mutate: (cfg: GraphConfig) => void): Graph {
  const cfg: GraphConfig = JSON.parse(JSON.stringify(graph.config));
  mutate(cfg);
  return { config: cfg, byId: new Map(cfg.nodes.map((n) => [n.id, n])), outgoing: new Map(), incoming: new Map() } as Graph;
}

function rebuild(graph: Graph): Graph {
  // re-link outgoing/incoming after a mutation
  const outgoing = new Map<string, LegSpec[]>();
  const incoming = new Map<string, LegSpec[]>();
  for (const l of graph.config.legs) {
    (outgoing.get(l.from) ?? outgoing.set(l.from, []).get(l.from)!).push(l);
    (incoming.get(l.to) ?? incoming.set(l.to, []).get(l.to)!).push(l);
  }
  return { config: graph.config, byId: new Map(graph.config.nodes.map((n) => [n.id, n])), outgoing, incoming };
}

function chosenKey(d: Decision): string {
  return d.chosen ? d.chosen.pathIds.join(">") : "none";
}

function computeFlips(req: Request, graph: Graph, policy: Policy, chosen: PathEval, feasible: PathEval[], frontier: PathEval[]): FlipReport {
  const explanationParts: string[] = [];

  // price: scale chosen path's effective rate down (worse for customer / more cost) until it loses
  let priceBpsToFlip: number | null = null;
  {
    const chosenKeyStr = chosen.pathIds.join(">");
    for (let bps = 0; bps <= 500; bps += 1) {
      const g = cloneGraphWith(graph, (cfg) => {
        for (const l of cfg.legs) {
          if (chosen.pathIds.includes(l.id) && l.rate) {
            l.rate = { num: String(BigInt(l.rate.num) * BigInt(10000 - bps)), den: String(BigInt(l.rate.den) * 10000n) };
          }
        }
      });
      const d = decide(req, rebuild(g), policy, { computeFlips: false });
      if (chosenKey(d) !== chosenKeyStr) {
        priceBpsToFlip = bps;
        explanationParts.push(`worsening the chosen route rate by ${bps} bps flips the choice`);
        break;
      }
    }
  }

  // deadline: extend the deadline until a faster route wins (or chosen stays)
  let deadlineSecToFlip: number | null = null;
  {
    const baseKey = chosen.pathIds.join(">");
    for (let extra = 0; extra <= 86400; extra += Math.max(30, Math.floor(86400 / 200))) {
      const r2: Request = { ...req, deadline: new Date(new Date(req.deadline).getTime() + extra * 1000).toISOString() };
      const d = decide(r2, graph, policy, { computeFlips: false });
      if (chosenKey(d) !== baseKey) {
        deadlineSecToFlip = extra;
        explanationParts.push(`extending the deadline by ${extra}s flips the choice`);
        break;
      }
    }
  }

  // liquidity: reduce the chosen route's capacity until it drops out
  let liquidityToFlip: string | null = null;
  {
    const totalCap = chosen.legs.reduce((acc, l) => acc + BigInt(l.capacityNumeraire), 0n);
    const baseKey = chosen.pathIds.join(">");
    for (let pct = 0; pct <= 100; pct += 1) {
      const factor = BigInt(100 - pct);
      const g = cloneGraphWith(graph, (cfg) => {
        for (const l of cfg.legs) {
          if (chosen.pathIds.includes(l.id)) l.capacityNumeraire = ((BigInt(l.capacityNumeraire) * factor) / 100n).toString();
        }
      });
      const d = decide(req, rebuild(g), policy, { computeFlips: false });
      if (chosenKey(d) !== baseKey) {
        liquidityToFlip = `-${pct}% of ${totalCap.toString()} numeraire minor units across the chosen legs`;
        explanationParts.push(`removing ${pct}% of chosen-leg capacity flips the choice`);
        break;
      }
    }
  }

  // cutoff: shift cutoffs earlier until the chosen route misses its deadline
  let cutoffSecToFlip: number | null = null;
  {
    const baseKey = chosen.pathIds.join(">");
    for (let shiftMin = 0; shiftMin <= 1440; shiftMin += 5) {
      const g = cloneGraphWith(graph, (cfg) => {
        for (const l of cfg.legs) {
          if (!chosen.pathIds.includes(l.id)) continue;
          const cal = cfg.calendars[l.calendar];
          if (!cal) continue;
          const [h, m] = cal.cutoffs.length ? cal.cutoffs[cal.cutoffs.length - 1].split(":").map(Number) : [23, 59];
          const total = Math.max(0, h * 60 + m - shiftMin);
          cal.cutoffs = [String(Math.floor(total / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0")];
        }
      });
      const d = decide(req, rebuild(g), policy, { computeFlips: false });
      if (chosenKey(d) !== baseKey) {
        cutoffSecToFlip = shiftMin * 60;
        explanationParts.push(`moving the chosen-leg cutoff earlier by ${shiftMin} min flips the choice`);
        break;
      }
    }
  }

  return {
    priceBpsToFlip,
    deadlineSecToFlip,
    liquidityNumeraireToFlip: liquidityToFlip,
    cutoffSecToFlip,
    explanation: explanationParts.join("; ") || "no single small change flips the choice within the searched range",
  };
}

// Build the payments.v1 plan from the chosen route.
export function buildPlan(req: Request, graph: Graph, policy: Policy, decision: Decision, planId: string, events: ObservedEvent[] = []): Plan {
  const chosen = decision.chosen;
  if (!chosen) throw new Error("cannot build a plan with no chosen route");
  const cfg = graph.config;

  const num = cfg.numeraireAsset;
  const numScale = cfg.numeraireScale;
  const benchOf = (asset: string) => {
    const b = cfg.benchmarks[asset];
    return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den));
  };
  const totalExpected = chosen.schedule.reduce((a, s) => a + s.expectedSec, 0) || 1;
  // allocate funding and expected loss proportionally, then give the integer remainder to the
  // last leg so the itemized shares sum exactly to the objective (no truncation drift)
  const shareOf = (total: bigint) => {
    const shares = chosen.schedule.map((s) => (total * BigInt(s.expectedSec)) / BigInt(totalExpected));
    const allocated = shares.reduce((a, b) => a + b, 0n);
    if (shares.length > 0) shares[shares.length - 1] = shares[shares.length - 1] + (total - allocated);
    return shares;
  };
  const fundingShares = shareOf(chosen.fundingNumeraire);
  const lossShares = shareOf(chosen.expectedLossNumeraire);
  const legs: PlanLeg[] = chosen.schedule.map((s, i) => {
    const leg = chosen.legs.find((l) => l.id === s.legId)!;
    const fromNode = cfg.nodes.find((n) => n.id === leg.from)!;
    const toNode = cfg.nodes.find((n) => n.id === leg.to)!;
    const feeNumeraire = valueInNumeraire(s.fee, benchOf(s.debit.assetId), numScale);
    const fundingShare = fundingShares[i];
    const lossShare = lossShares[i];
    const gas = leg.network ? 5n : 0n;
    return {
      legId: leg.id,
      fromLocation: fromNode.location,
      toLocation: toNode.location,
      rail: leg.rail,
      provider: leg.provider,
      network: leg.network,
      fromAsset: s.debit.assetId,
      toAsset: s.credit.assetId,
      debit: s.debit,
      debitNumeraire: valueInNumeraire(s.debit, benchOf(s.debit.assetId), numScale).toString(),
      credit: s.credit,
      quote: {
        quoteId: `${leg.id}-q-${req.asOf}`,
        firm: leg.quoteType === "firm",
        expiry: new Date(new Date(req.asOf).getTime() + leg.quoteTtlSec * 1000).toISOString(),
        rate: { num: leg.rate!.num, den: leg.rate!.den },
        fromAsset: s.debit.assetId,
        toAsset: s.credit.assetId,
      },
      fees: {
        provider: makeAmount(num, feeNumeraire, numScale),
        fx: makeAmount(num, s.fxSpreadCostNumeraire, numScale),
        network: makeAmount(num, gas, numScale),
        funding: makeAmount(num, fundingShare, numScale),
        other: makeAmount(num, lossShare, numScale),
      },
      expectedDurationSec: s.expectedSec,
      finality: leg.finality,
      dependencies: leg.deps,
    };
  });

  const alternatives: AlternativeSummary[] = [];
  const pushAlt = (e: PathEval | null, role: AlternativeSummary["role"]) => {
    if (!e) return;
    alternatives.push({
      planId: `${planId}:${e.pathIds.join(">")}`,
      role,
      reason: role === "chosen" ? decision.decisiveConstraint : role,
      expectedFeeNumeraire: e.processorCostNumeraire.toString(),
      onTimeProbability: e.onTimeProbability,
      p95DurationSec: e.p95DurationSec,
      feasible: e.feasible,
      costDeltaVsChosen: (e.processorCostNumeraire - chosen.processorCostNumeraire).toString(),
      timeDeltaSecVsChosen: e.p95DurationSec - chosen.p95DurationSec,
      onTimeDeltaVsChosen: +(e.onTimeProbability - chosen.onTimeProbability).toFixed(6),
    });
  };
  pushAlt(decision.chosen, "chosen");
  pushAlt(decision.fastest, "fastest");
  pushAlt(decision.cheapest, "cheapest");
  pushAlt(decision.bestContribution, "best_contribution");
  for (const f of decision.frontier) if (f.pathIds.join(">") !== chosen.pathIds.join(">")) pushAlt(f, "dominated");

  return {
    version: PAYMENTS_V1,
    tenantId: req.tenantId,
    entityId: req.entityId,
    transferId: req.transferId,
    planId,
    policyVersion: policy.version,
    asOf: req.asOf,
    deadline: req.deadline,
    sourceAccountId: req.sourceAccountId,
    destinationId: req.destinationId,
    promise: req.promise,
    legs,
    benchmarks: Object.fromEntries(
      Object.entries(cfg.benchmarks).map(([a, b]) => [a, { rateToNumeraire: b.rateToNumeraire, asOf: req.asOf }]),
    ),
    objective: {
      feasible: true,
      onTimeProbability: chosen.onTimeProbability,
      expectedFeeNumeraire: chosen.processorCostNumeraire.toString(),
      fxSpreadNumeraire: chosen.fxSpreadNumeraire.toString(),
      p95DurationSec: chosen.p95DurationSec,
      expectedContributionNumeraire: chosen.contributionNumeraire.toString(),
      customerPriceNumeraire: chosen.customerDebitValueNumeraire.toString(),
      recipientProceedsNumeraire: valueInNumeraire(chosen.credit, (() => { const b = cfg.benchmarks[chosen.credit.assetId]; return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den)); })(), numScale).toString(),
      processorCostNumeraire: chosen.processorCostNumeraire.toString(),
      allInCostNumeraire: chosen.allInCostNumeraire.toString(),
      capitalReturnPerDay: (() => {
        if (chosen.customerDebitValueNumeraire === 0n) return undefined;
        const days = chosen.expectedDurationSec > 0 ? chosen.expectedDurationSec / 86400 : 1 / 24;
        const daily = (chosen.contributionNumeraire * 10n ** 6n) / chosen.customerDebitValueNumeraire;
        return (Number(daily) / 1e6 / (days || 1 / 24)).toFixed(6);
      })(),
    },
    bindingRule: decision.decisiveConstraint,
    alternatives,
    evidence: {
      graphVersion: decision.graphVersion,
      providerCalls: decision.providerCalls,
      notes: [...decision.notes, ...events.map((e) => `event ${e.eventId} ${e.status}`)],
    },
  };
}
