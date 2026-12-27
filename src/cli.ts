#!/usr/bin/env node
// Single offline replay command. No network, no credentials, synthetic inputs only.

import { publicExactTest } from "./contingent.ts";
import { replayFromFile, replay, loadRequest, graphFor, replayPlan } from "./replay.ts";
import { runP1, renderReceipts } from "./p1.ts";
import { runBench, runBankComparison, buildWorkload } from "./bench.ts";
import { checkCompatibility } from "./schema.ts";
import { INCIDENT_LOST_RESPONSE, INCIDENT_PROVED_REJECTION, decisionAid } from "./incidents.ts";
import { runEquivalence, amountDependenceCounterexample, runScale } from "./equivalence.ts";
import { runAttacks, renderAttack } from "./attack.ts";
import { renderCapacity } from "./capacity.ts";
import { verifyPublicFrontier, renderVerify } from "./verify.ts";
import { runCacheComparison, renderCache } from "./cached.ts";
import { formatAmount } from "./money.ts";
import type { PathEval } from "./evaluate.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_POLICY } from "./policy.ts";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

function printDecision(label: string, d: ReturnType<typeof replay>["decision"]) {
  console.log(`\n== ${label} ==`);
  console.log(`graph ${d.graphVersion} algorithm ${d.algorithm} providerCalls ${d.providerCalls}`);
  if (!d.chosen) {
    console.log(`NO SAFE ROUTE: ${d.noSafeRouteReason}`);
    for (const e of d.dominated) console.log(`  rejected ${e.pathIds.join(">")}: ${e.infeasibleReasons.join("; ")}`);
    return;
  }
  const row = (role: string, e: PathEval | null) =>
    e ? console.log(`  ${role.padEnd(16)} ${e.pathIds.join(">").padEnd(38)} cost=${e.processorCostNumeraire.toString().padStart(7)} p95=${String(e.p95DurationSec).padStart(6)}s onTime=${(e.onTimeProbability * 100).toFixed(2)}% contrib=${e.contributionNumeraire.toString().padStart(7)} credit=${formatAmount(e.credit)}`) : undefined;
  row("chosen", d.chosen);
  row("fastest", d.fastest);
  row("cheapest", d.cheapest);
  row("best_contribution", d.bestContribution);
  for (const e of d.frontier) if (e.pathIds.join(">") !== d.chosen!.pathIds.join(">")) row("frontier", e);
  console.log(`  decisive: ${d.decisiveConstraint}`);
  console.log(`  flips: ${d.flips.explanation}`);
  if (d.notes.length) console.log(`  notes: ${d.notes.join("; ")}`);
}

function cmdPublicTest() {
  const r = publicExactTest();
  const fmt = (p: (typeof r.singles)[number]) =>
    `${(p.sequence.join("->") || "-").padEnd(6)} fee=${p.expectedFee.toFixed(4)} onTime=${(p.onTimeProbability * 100).toFixed(0)}% p95=${p.p95Minutes} success=${(p.successProbability * 100).toFixed(0)}%`;
  console.log("singles:"); r.singles.forEach((p) => console.log("  " + fmt(p)));
  console.log("ordered pairs:"); r.pairs.forEach((p) => console.log("  " + fmt(p)));
  console.log("frontier:"); r.frontier.forEach((p) => console.log("  " + fmt(p)));
  const expected = ["A", "B", "A->C", "B->C"];
  const got = r.frontier.map((p) => p.sequence.join("->")).sort();
  const bc = r.frontier.find((p) => p.sequence.join("->") === "B->C")!;
  const ok = JSON.stringify(got) === JSON.stringify([...expected].sort()) && Math.abs(bc.expectedFee - 1.5) < 1e-9 && Math.abs(bc.onTimeProbability - 0.99) < 1e-9;
  console.log(`\nfrontier check: ${ok ? "PASS" : "FAIL"} (expected A, B, A->C, B->C; B->C 99% at 1.50)`);
  if (!ok) process.exitCode = 1;
}

function cmdReplay() {
  const path = arg("request", "fixtures/p1-request.json")!;
  const graph = (arg("graph", "default") as "default" | "add-bank") ?? "default";
  const { decision, plan, graphMatches } = replayFromFile(path, graph);
  printDecision(`replay ${path} graph=${graph}`, decision);
  console.log(`graph digest matches the plan: ${graphMatches}`);
  if (plan) {
    console.log("\npayments.v1 plan:");
    console.log(JSON.stringify(plan, null, 2));
    const compat = checkCompatibility(plan);
    console.log(`\nschema: ${compat.ok ? "valid" : "INVALID"} warnings=${compat.warnings.length}`);
  }
}

function cmdP1() {
  const r = runP1();
  const receipts = renderReceipts(r);
  console.log("P1 walkthrough");
  for (const s of r.steps) console.log(`- ${s.step}: ${s.detail}`);
  console.log(`\npayouts=${r.payoutCount} duplicateBlocked=${r.duplicateBlocked}`);
  console.log(`uncertain: payouts=${r.ambiguousVariant.payoutCount} secondPayoutBlocked=${r.ambiguousVariant.secondPayoutBlocked} failoverWhileHeld=${r.ambiguousVariant.failoverAllowedWhileHeld}`);
  console.log(`race: first=${r.raceVariant.first} second=${r.raceVariant.second} (${r.raceVariant.reason ?? "ok"}) capacityAfter=${r.raceVariant.capacityAfter}`);
  console.log("\n-- recipient receipt --\n" + receipts.recipient);
  console.log("\n-- operator receipt --\n" + receipts.operator);
  if (r.payoutCount !== 1) {
    console.log("P1 FAIL: expected exactly one payout");
    process.exitCode = 1;
  }
}

function cmdBench() {
  const { rows, summary } = runBench();
  console.log("bench summary:", JSON.stringify(summary, null, 2));
  const bank = runBankComparison();
  console.log("add second bank by config:", JSON.stringify(bank));
  const bad = rows.filter((r) => r.regretVsExact !== "0");
  if (bad.length) {
    console.log(`label-setting regret on ${bad.length} cases:`);
    for (const r of bad.slice(0, 20)) console.log(`  ${r.caseId} regret=${r.regretVsExact} exact=${r.exactChosenKey} label=${r.labelChosenKey}`);
  } else {
    console.log("label-setting matches exact on every case");
  }
}

function cmdFrontier() {
  const path = arg("request", "fixtures/p1-request.json")!;
  const { decision } = replayFromFile(path);
  printDecision(`frontier ${path}`, decision);
}

function cmdSchema() {
  const { decision, plan } = replayFromFile("fixtures/p1-request.json");
  if (!plan) throw new Error("no plan");
  const c = checkCompatibility(plan);
  console.log("plan valid:", c.ok, "issues:", c.issues, "warnings:", c.warnings);
  const broken = { ...plan, version: "payments.v2" };
  const c2 = checkCompatibility(broken);
  console.log("wrong major version refused:", !c2.ok);
}

function cmdIncidents() {
  for (const i of [INCIDENT_LOST_RESPONSE, INCIDENT_PROVED_REJECTION]) {
    console.log(`\n== ${i.id}: ${i.title} ==`);
    console.log(i.narrative);
    for (const e of i.events) console.log(`  ${e.occurredAt} ${e.status.padEnd(10)} ${e.providerRef}`);
  }
  console.log("\n-- decision aid (automation check, human results unknown) --");
  for (const a of decisionAid()) console.log(`  ${a.id} ${a.title}: ${a.action} because ${a.reason}; changed by ${a.changedBy}`);
}

function cmdEquivalence() {
  const r = runEquivalence(400);
  const c = amountDependenceCounterexample();
  console.log("random small graphs:", JSON.stringify(r));
  console.log("amount-dependence counterexample:", JSON.stringify(c, null, 2));
  const ok = r.missedWithAmountResource === 0 && c.missedWithAmountResource.length === 0 && c.missedWithoutAmountResource.length === 1;
  console.log(ok ? "equivalence: PASS" : "equivalence: FAIL");
  if (!ok) process.exitCode = 1;
}

function cmdAttack() {
  const report = runAttacks();
  console.log(renderAttack(report));
  if (report.adversarial.some(a => a.breach) || report.p1.payouts !== 1 || !report.p1.duplicateBlocked ||
    report.uncertain.payouts !== 1 || report.uncertain.failoverWhileHeld ||
    !report.race.firstOk || report.race.secondOk || !report.race.secondReason?.includes("capacity")) process.exitCode = 1;
}

function cmdCapacity() {
  console.log(renderCapacity());
}

function cmdVerify() {
  const v = verifyPublicFrontier();
  console.log(renderVerify(v));
  if (!v.matchesFrozen) process.exitCode = 1;
}

function cmdCached() {
  console.log(renderCache(runCacheComparison()));
}

function cmdScale() {
  const small = runScale(10, 0.5, 60, 4);
  const larger = runScale(18, 0.3, 10, 6);
  console.log("scale comparison (larger graphs, exhaustive where feasible):");
  console.log("  10 nodes, 4 hops:", JSON.stringify(small));
  console.log("  18 nodes, 6 hops:", JSON.stringify(larger));
}

function cmdReplayPlan() {
  const path = arg("plan", "fixtures/plan-example.json")!;
  const graph = (arg("graph", "default") as "default" | "add-bank") ?? "default";
  const plan = JSON.parse(readFileSync(path, "utf8"));
  const r = replayPlan(plan, graphFor(graph));
  console.log(`stored graph ${r.storedGraphVersion} current ${r.currentGraphVersion} matches ${r.graphMatches}`);
  console.log(`same chosen route on replay: ${r.sameChosen} (${r.rebuilt ? r.rebuilt.legs.map((l) => l.legId).join(">") : "none"})`);
}

const cmd = process.argv[2];
switch (cmd) {
  case "publictest":
    cmdPublicTest();
    break;
  case "replay":
    cmdReplay();
    break;
  case "p1":
    cmdP1();
    break;
  case "bench":
    cmdBench();
    break;
  case "frontier":
    cmdFrontier();
    break;
  case "schema":
    cmdSchema();
    break;
  case "incidents":
    cmdIncidents();
    break;
  case "equivalence":
    cmdEquivalence();
    break;
  case "scale":
    cmdScale();
    break;
  case "attack":
    cmdAttack();
    break;
  case "capacity":
    cmdCapacity();
    break;
  case "verify":
    cmdVerify();
    break;
  case "cached":
    cmdCached();
    break;
  case "replay-plan":
    cmdReplayPlan();
    break;
  default:
    console.log("usage: node src/cli.ts <publictest|replay|replay-plan|p1|bench|frontier|schema|incidents|equivalence|scale|attack|capacity|verify|cached> [--request path] [--plan path] [--graph default|add-bank]");
}
