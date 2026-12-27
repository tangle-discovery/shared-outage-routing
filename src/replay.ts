// Replay a decision exactly from the information available at decision time.
// The request fixture carries asOf, deadline, graph version and policy version.

import { readFileSync } from "node:fs";
import { buildGraph, graphDigest, type Graph } from "./graph.ts";
import { defaultGraphConfig, addSyntheticBank } from "../fixtures/graph.ts";
import { decide, buildPlan, type Decision } from "./router.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import type { Request } from "./evaluate.ts";
import type { Plan } from "./types.ts";

export interface ReplayInput {
  request: Request;
  graph?: "default" | "add-bank";
  policy?: Partial<Policy>;
}

export function loadRequest(path: string): Request {
  return JSON.parse(readFileSync(path, "utf8")) as Request;
}

export function graphFor(kind: ReplayInput["graph"] = "default"): Graph {
  const cfg = kind === "add-bank" ? addSyntheticBank(defaultGraphConfig) : defaultGraphConfig;
  return buildGraph(cfg);
}

export function replay(input: ReplayInput): { decision: Decision; plan: Plan | null; policy: Policy; graphMatches: boolean } {
  const graph = graphFor(input.graph);
  const policy: Policy = { ...DEFAULT_POLICY, ...(input.policy ?? {}) };
  const decision = decide(input.request, graph, policy);
  const plan = decision.chosen ? buildPlan(input.request, graph, policy, decision, input.request.planId) : null;
  // bind the plan to the graph actually in use: a replay of a plan against a changed graph
  // reports the mismatch instead of silently returning a different decision
  const graphMatches = plan ? plan.evidence.graphVersion === graphDigest(graph.config) : true;
  return { decision, plan, policy, graphMatches };
}

export function replayFromFile(path: string, graph: ReplayInput["graph"] = "default", policyOverride?: Partial<Policy>) {
  return replay({ request: loadRequest(path), graph, policy: policyOverride });
}

// Replay a stored payments.v1 plan against a graph: rebuild the decision from the plan's own
// decision-time fields and compare the stored graph digest to the graph actually in use. A
// changed graph is reported, not silently re-decided.
export function replayPlan(plan: Plan, graph: Graph, policyOverride?: Partial<Policy>) {
  const policy: Policy = { ...DEFAULT_POLICY, ...(policyOverride ?? {}) };
  const request: Request = {
    tenantId: plan.tenantId,
    entityId: plan.entityId,
    transferId: plan.transferId,
    planId: plan.planId,
    asOf: plan.asOf,
    deadline: plan.deadline,
    sourceAccountId: plan.sourceAccountId,
    destinationId: plan.destinationId,
    promise: plan.promise,
  };
  const decision = decide(request, graph, policy);
  const rebuilt = decision.chosen ? buildPlan(request, graph, policy, decision, plan.planId) : null;
  const currentGraphVersion = graphDigest(graph.config);
  const graphMatches = plan.evidence.graphVersion === currentGraphVersion;
  const sameChosen = rebuilt ? rebuilt.legs.map((l) => l.legId).join(">") === plan.legs.map((l) => l.legId).join(">") : false;
  return { decision, rebuilt, graphMatches, sameChosen, storedGraphVersion: plan.evidence.graphVersion, currentGraphVersion };
}
