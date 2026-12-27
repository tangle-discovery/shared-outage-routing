// payments.v1 validation and backward/forward compatibility. The schema is small and the
// tests are the contract: an old plan must still parse, a new required field must fail loudly.

import { PAYMENTS_V1, type Plan } from "./types.ts";

export interface ValidationIssue {
  path: string;
  message: string;
}

const AMOUNT = (a: unknown, path: string, out: ValidationIssue[]) => {
  if (!a || typeof a !== "object") return out.push({ path, message: "amount must be an object" });
  const o = a as Record<string, unknown>;
  if (typeof o.assetId !== "string" || o.assetId === "") out.push({ path: path + ".assetId", message: "assetId required" });
  if (typeof o.atoms !== "string" || !/^-?\d+$/.test(o.atoms)) out.push({ path: path + ".atoms", message: "atoms must be a decimal integer string" });
  if (typeof o.scale !== "number" || !Number.isInteger(o.scale) || o.scale < 0) out.push({ path: path + ".scale", message: "scale must be a non-negative integer" });
};

export function validatePlan(p: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!p || typeof p !== "object") return [{ path: "$", message: "plan must be an object" }];
  const o = p as Record<string, unknown>;
  if (o.version !== PAYMENTS_V1) issues.push({ path: "version", message: `expected ${PAYMENTS_V1}` });
  for (const f of ["tenantId", "entityId", "transferId", "planId", "policyVersion", "asOf", "deadline", "sourceAccountId", "destinationId"]) {
    if (typeof o[f] !== "string" || o[f] === "") issues.push({ path: f, message: "required non-empty string" });
  }
  const prom = o.promise as Record<string, unknown> | undefined;
  if (!prom || typeof prom !== "object") issues.push({ path: "promise", message: "required" });
  else {
    if (prom.kind !== "fixed_payout" && prom.kind !== "fixed_debit") issues.push({ path: "promise.kind", message: "fixed_payout or fixed_debit" });
    AMOUNT(prom.promisedCredit, "promise.promisedCredit", issues);
    AMOUNT(prom.exactDebit, "promise.exactDebit", issues);
    if (prom.kind === "fixed_debit" && prom.minDelivery) AMOUNT(prom.minDelivery, "promise.minDelivery", issues);
    if (prom.kind === "fixed_debit" && !prom.minDelivery) issues.push({ path: "promise.minDelivery", message: "required for fixed_debit" });
    if (prom.kind === "fixed_debit" && prom.promisedCredit && prom.minDelivery) {
      const pc = prom.promisedCredit as Record<string, unknown>;
      const md = prom.minDelivery as Record<string, unknown>;
      if (pc.assetId !== md.assetId) issues.push({ path: "promise", message: "promisedCredit and minDelivery must share an asset" });
    }
  }
  const legs = o.legs as unknown[] | undefined;
  if (!Array.isArray(legs) || legs.length === 0) issues.push({ path: "legs", message: "at least one leg required" });
  else {
    legs.forEach((leg, i) => {
      if (!leg || typeof leg !== "object") { issues.push({path: `legs[${i}]`, message:"leg required"}); return; }
      const l = leg as Record<string, unknown>;
      for (const f of ["legId", "fromLocation", "toLocation", "rail", "provider", "fromAsset", "toAsset"]) {
        if (typeof l[f] !== "string") issues.push({ path: `legs[${i}].${f}`, message: "required string" });
      }
      AMOUNT(l.debit, `legs[${i}].debit`, issues);
      AMOUNT(l.credit, `legs[${i}].credit`, issues);
      const q = l.quote as Record<string, unknown> | undefined;
      if (!q) issues.push({ path: `legs[${i}].quote`, message: "required" });
      else {
        if (typeof q.quoteId !== "string") issues.push({ path: `legs[${i}].quote.quoteId`, message: "required" });
        if (typeof q.firm !== "boolean") issues.push({ path: `legs[${i}].quote.firm`, message: "must be boolean" });
        if (typeof q.expiry !== "string") issues.push({ path: `legs[${i}].quote.expiry`, message: "required" });
      }
      const fees = l.fees as Record<string, unknown> | undefined;
      if (!fees) issues.push({ path: `legs[${i}].fees`, message: "required" });
      else for (const k of ["provider", "fx", "network", "funding", "other"]) AMOUNT(fees[k], `legs[${i}].fees.${k}`, issues);
    });
  }
  return issues;
}

export function validateEvent(e: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!e || typeof e !== "object") return [{ path: "$", message: "event must be an object" }];
  const o = e as Record<string, unknown>;
  if (o.version !== PAYMENTS_V1) issues.push({ path: "version", message: `expected ${PAYMENTS_V1}` });
  for (const f of ["legId", "attemptId", "eventId", "providerRef", "status", "occurredAt", "recordedAt", "evidenceRef"]) {
    if (typeof o[f] !== "string" || o[f] === "") issues.push({ path: f, message: "required non-empty string" });
  }
  if (!["accepted","rejected","timeout","refunded","ambiguous_debit","settled","settled_duplicate"].includes(String(o.status))) issues.push({path:"status",message:"unknown status"});
  if (o.actualDebit) AMOUNT(o.actualDebit, "actualDebit", issues);
  if (o.actualCredit) AMOUNT(o.actualCredit, "actualCredit", issues);
  return issues;
}

// Compatibility: v1 readers ignore unknown fields (forward compatible) and refuse a wrong
// major version (loud failure). Returns { ok, issues, warnings }.
export function checkCompatibility(plan: unknown): { ok: boolean; issues: ValidationIssue[]; warnings: ValidationIssue[] } {
  const warnings: ValidationIssue[] = [];
  const issues = validatePlan(plan);
  const o = plan as Record<string, unknown>;
  const known = new Set([
    "version", "tenantId", "entityId", "transferId", "planId", "policyVersion", "asOf", "deadline",
    "sourceAccountId", "destinationId", "promise", "legs", "benchmarks", "objective", "bindingRule",
    "alternatives", "evidence",
  ]);
  for (const k of Object.keys(o ?? {})) if (!known.has(k)) warnings.push({ path: k, message: "unknown field ignored by v1 reader" });
  return { ok: issues.length === 0, issues, warnings };
}

export function isPlan(x: unknown): x is Plan {
  return validatePlan(x).length === 0;
}
