// In-memory simulator. A transfer owns one recipient obligation. A rail owns capacity.
// A different transfer may use that rail, and a retry may switch rails.
import { PAYMENTS_V1, type ObservedEvent, type Plan } from "./types.ts";
import { amountEquals, cmpAmounts, rate, valueInNumeraire, type Amount } from "./money.ts";
import { validateEvent, validatePlan } from "./schema.ts";

type Leg = Plan["legs"][number];
type CapacityOptions = { legCapacityKey?: (legId: string) => string };
export interface CapacityReservation {
  attemptId: string;
  legId: string;
  capacityKey: string;
  amountNumeraire: string;
  state: "reserved" | "committed" | "released";
}

export interface AttemptState {
  attemptId: string;
  transferKey: string;
  legId: string;
  capacityKey: string;
  providerRef: string;
  // A timeout may carry only a request ID. Pin the actual operation separately.
  operationRef: string | null;
  status: "pending" | ObservedEvent["status"];
  payoutCount: number;
  events: string[];
}

export interface ExecutorState {
  version: string;
  transferId: string;
  planId: string;
  stateVersion: number;
  committedPlans: string[];
  contracts: Record<string, Plan>;
  capacity: Record<string, string>;
  reservations: CapacityReservation[];
  attempts: Record<string, AttemptState>;
  payouts: { transferKey: string; legId: string; capacityKey: string; attemptId: string; amountAtoms: string; assetId: string; scale: number }[];
  lineage: { at: string; action: string; detail: string }[];
  heldForReconcile: string[];
}

function scope(p: Plan) {
  return JSON.stringify([p.tenantId, p.entityId, p.transferId]);
}

export function newExecutorState(plan: Plan, initialCapacity: Record<string, string>, seed: { committedTransfers?: string[]; stateVersion?: number } = {}): ExecutorState {
  return {
    version: PAYMENTS_V1, transferId: plan.transferId, planId: plan.planId,
    stateVersion: seed.stateVersion ?? 0,
    committedPlans: (seed.committedTransfers ?? []).map(transferId => scope({ ...plan, transferId })),
    contracts: {}, capacity: { ...initialCapacity }, reservations: [], attempts: {}, payouts: [], lineage: [], heldForReconcile: [],
  };
}

export function serializeState(s: ExecutorState): string {
  return JSON.stringify(s);
}

export function deserializeState(json: string): ExecutorState {
  const s = JSON.parse(json) as ExecutorState;
  if (s.version !== PAYMENTS_V1 || !s.contracts || Object.values(s.attempts).some(a => !s.contracts[a.transferKey])) {
    throw new Error("Snapshot has no verified transfer scope. Reconcile before resuming.");
  }
  for (const a of Object.values(s.attempts)) {
    if (a.operationRef !== undefined) continue;
    // Earlier writers overwrote providerRef even on ignored callbacks. Only
    // pending or first-event acceptances have unambiguous provenance.
    if (a.status === "pending") a.operationRef = null;
    else if (a.status === "accepted" && a.events.length === 1 && a.providerRef &&
             !referenceTaken(s,a,a.providerRef)) a.operationRef = a.providerRef;
    else throw new Error("Legacy snapshot lacks a verified provider operation. Reconcile before resuming.");
  }
  return s;
}

function log(s: ExecutorState, at: string, action: string, detail: string) {
  s.lineage.push({ at, action, detail });
}

function positive(a: Amount) {
  return !!a && /^\d+$/.test(a.atoms) && BigInt(a.atoms) > 0n && Number.isInteger(a.scale) && a.scale >= 0 && a.scale <= 30;
}

function enough(actual: Amount, minimum: Amount) {
  return positive(actual) && positive(minimum) && actual.assetId === minimum.assetId && cmpAmounts(actual, minimum) >= 0;
}

function checkPlan(plan: Plan, nowIso: string, retry?: string): string | undefined {
  const issue = validatePlan(plan)[0];
  if (issue) return `invalid ${issue.path}: ${issue.message}`;
  const now = Date.parse(nowIso);
  if (!(Date.parse(plan.asOf) <= now && now < Date.parse(plan.deadline))) return "invalid clock or outside plan window";
  const p = plan.promise, start = plan.legs[0].debit, last = plan.legs.at(-1)!.credit;
  if (!positive(p.exactDebit) || !positive(start) || start.assetId !== p.exactDebit.assetId ||
      (p.maxDebit && !enough(p.maxDebit, start)) || !enough(last, p.promisedCredit) ||
      (p.kind === "fixed_debit" && (!amountEquals(start, p.exactDebit) || !p.minDelivery || !enough(last, p.minDelivery)))) {
    return "amount violates customer promise";
  }
  const seen = new Set<string>();
  let earliest = now;
  for (const [i, leg] of plan.legs.entries()) {
    if (!leg.legId || seen.has(leg.legId)) return "missing or duplicate leg id";
    seen.add(leg.legId);
    if (!positive(leg.debit) || !positive(leg.credit) || leg.debit.assetId !== leg.fromAsset || leg.credit.assetId !== leg.toAsset ||
        (i > 0 && !amountEquals(plan.legs[i - 1].credit, leg.debit))) return "inconsistent cash flow";
    const b = plan.benchmarks?.[leg.fromAsset]?.rateToNumeraire;
    if (!b || !/^\d+$/.test(b.num) || !/^\d+$/.test(b.den) || !BigInt(b.den) ||
        !/^\d+$/.test(leg.debitNumeraire) || BigInt(leg.debitNumeraire) <= 0n || leg.fees.provider.scale > 30 ||
        valueInNumeraire(leg.debit, rate(BigInt(b.num), BigInt(b.den)), leg.fees.provider.scale) !== BigInt(leg.debitNumeraire)) {
      return "invalid capacity amount";
    }
    if (retry && leg.legId !== retry) continue;
    if (!leg.quote.firm || !(earliest < Date.parse(leg.quote.expiry))) return "expired or indicative quote";
    if (!Number.isFinite(leg.expectedDurationSec) || leg.expectedDurationSec < 0) return "invalid duration";
    earliest += leg.expectedDurationSec * 1000;
  }
  if (earliest > Date.parse(plan.deadline)) return "insufficient time for delivery";
}

function reserve(s: ExecutorState, plan: Plan, leg: Leg, key: string) {
  const transferKey = scope(plan);
  const attemptId = [plan.tenantId, plan.entityId, plan.transferId, leg.legId].map(encodeURIComponent).join("/") + "/a" + (s.reservations.length+1);
  s.capacity[key] = (BigInt(s.capacity[key]) - BigInt(leg.debitNumeraire)).toString();
  s.reservations.push({ attemptId, legId: leg.legId, capacityKey: key, amountNumeraire: leg.debitNumeraire, state: "reserved" });
  s.attempts[attemptId] = { attemptId, transferKey, legId: leg.legId, capacityKey: key, providerRef: "", operationRef: null, status: "pending", payoutCount: 0, events: [] };
  return attemptId;
}

export function commit(s: ExecutorState, plan: Plan, nowIso: string,
  opts: CapacityOptions & { expectStateVersion?: number } = {},
): { ok: boolean; reason?: string; attemptIds: string[] } {
  const refuse = (reason: string) => {
    log(s, nowIso, "commit_refused", reason);
    return { ok: false, reason, attemptIds: [] };
  };
  if (opts.expectStateVersion !== undefined && opts.expectStateVersion !== s.stateVersion) return refuse("stale state version");
  const error = checkPlan(plan, nowIso);
  if (error) return refuse(error);
  const id = scope(plan);
  const planKey = JSON.stringify([plan.tenantId, plan.entityId, "plan", plan.planId]);
  if (s.committedPlans.includes(id) || s.committedPlans.includes(planKey)) return refuse("transfer or plan already committed");
  const keys = plan.legs.map(l => opts.legCapacityKey?.(l.legId) ?? l.legId);
  const needs = new Map<string, bigint>();
  plan.legs.forEach((l,i) => needs.set(keys[i], (needs.get(keys[i]) ?? 0n) + BigInt(l.debitNumeraire)));
  for (const [k, need] of needs) {
    if (!Object.hasOwn(s.capacity,k) || need > BigInt(s.capacity[k])) return refuse(`insufficient capacity on ${k}`);
  }
  s.contracts[id] = structuredClone(plan);
  const attemptIds = plan.legs.map((leg, i) => reserve(s, plan, leg, keys[i]));
  s.committedPlans.push(id, planKey);
  s.stateVersion++;
  log(s, nowIso, "commit_ok", id);
  return { ok: true, attemptIds };
}

function release(s: ExecutorState, a: AttemptState) {
  const r = s.reservations.find(x => x.attemptId === a.attemptId)!;
  if (r.state !== "reserved") return;
  r.state = "released";
  s.capacity[r.capacityKey] = (BigInt(s.capacity[r.capacityKey]) + BigInt(r.amountNumeraire)).toString();
}

function hold(s: ExecutorState, a: AttemptState, at: string, reason: string) {
  if (!s.heldForReconcile.includes(a.attemptId)) s.heldForReconcile.push(a.attemptId);
  if (!a.payoutCount) a.status = "ambiguous_debit";
  log(s, at, reason, a.attemptId);
  return true;
}

function paid(s: ExecutorState, key: string) {
  return s.payouts.some(p => p.transferKey === key);
}

function settle(s: ExecutorState, a: AttemptState, at: string, actual?: Amount): boolean {
  const p = s.contracts[a.transferKey];
  const leg = p.legs.find(l => l.legId === a.legId)!;
  const final = leg === p.legs.at(-1);
  if (a.payoutCount || a.status === "settled") {
    log(s, at, "duplicate_settlement", a.attemptId);
    return true;
  }
  if (final && paid(s, a.transferKey)) return hold(s, a, at, "conflicting_settlement");
  if (!actual || !amountEqualsSafe(actual, leg.credit)) return hold(s, a, at, "credit_requires_review");
  const r = s.reservations.find(x => x.attemptId === a.attemptId)!;
  if (r.state === "released") {
    // A previously released debit subsequently settled. Charge back the exposure,
    // even if it leaves a deficit, and surface the contradiction for review.
    s.capacity[r.capacityKey] = (BigInt(s.capacity[r.capacityKey]) - BigInt(r.amountNumeraire)).toString();
    hold(s, a, at, "late_settlement_after_release");
  } else {
    s.heldForReconcile = s.heldForReconcile.filter(id => id !== a.attemptId);
  }
  r.state = "committed";
  a.status = "settled";
  if (final) {
    a.payoutCount = 1;
    s.payouts.push({ transferKey: a.transferKey, legId: a.legId, capacityKey: a.capacityKey, attemptId: a.attemptId,
      amountAtoms: actual.atoms, assetId: actual.assetId, scale: actual.scale });
  }
  log(s, at, final ? "payout_recorded" : "intermediate_settled", a.attemptId);
  return false;
}

function amountEqualsSafe(a: Amount, b: Amount) {
  return positive(a) && amountEquals(a,b);
}

// Provider references are scoped to the sending account and rail. A plan,
// transfer, or leg identifier can change without creating a new operation.
function providerScope(s: ExecutorState, a: AttemptState) {
  const p = s.contracts[a.transferKey];
  const leg = p.legs.find(l => l.legId === a.legId)!;
  return JSON.stringify([p.tenantId, p.entityId, p.sourceAccountId, leg.fromLocation, leg.provider, leg.rail, leg.network]);
}

function referenceTaken(s: ExecutorState, a: AttemptState, ref: string) {
  return Object.values(s.attempts).some(other => other !== a && other.operationRef === ref &&
    providerScope(s,other) === providerScope(s,a));
}

export function observe(s: ExecutorState, e: ObservedEvent): { duplicate: boolean; secondPayoutBlocked: boolean } {
  const a = s.attempts[e.attemptId];
  if (!a) throw new Error(`unknown attempt ${e.attemptId}`);
  const blocked = { duplicate: false, secondPayoutBlocked: true };
  if (e.legId !== a.legId || validateEvent(e).length) {
    log(s,e.recordedAt,"invalid_event",e.eventId);
    return blocked;
  }
  if (a.events.includes(e.eventId)) return { duplicate: true, secondPayoutBlocked: false };
  if (a.status === "settled") {
    log(s,e.recordedAt,"late_event_after_settlement",e.eventId);
    return blocked;
  }
  if ((a.status === "rejected" || a.status === "refunded") &&
      (e.status === "timeout" || e.status === "accepted")) {
    log(s,e.recordedAt,"late_event_after_release",e.eventId);
    return blocked;
  }
  const bound = a.operationRef ?? (a.status === "rejected" ? a.providerRef : null);
  if (bound !== null && bound !== e.providerRef) {
    log(s,e.recordedAt,"provider_reference_conflict",e.eventId);
    return blocked;
  }
  if (a.operationRef === null && e.status !== "timeout") {
    if (referenceTaken(s,a,e.providerRef)) {
      log(s,e.recordedAt,"provider_reference_already_used",e.eventId);
      return blocked;
    }
    // A definitive rejection before acceptance creates no payable operation.
    if (e.status !== "rejected") a.operationRef = e.providerRef;
  }
  a.events.push(e.eventId);
  s.stateVersion++;
  a.providerRef = e.providerRef;
  if (e.status === "settled") return { duplicate: false, secondPayoutBlocked: settle(s,a,e.recordedAt,e.actualCredit) };
  if (e.status === "settled_duplicate" || e.status === "ambiguous_debit") {
    hold(s,a,e.recordedAt,e.status);
    return { duplicate:false, secondPayoutBlocked:e.status === "settled_duplicate" };
  }
  a.status = e.status;
  if (e.status === "rejected" || e.status === "refunded") {
    release(s,a);
    s.heldForReconcile = s.heldForReconcile.filter(id => id !== a.attemptId);
  }
  log(s,e.recordedAt,e.status,e.eventId);
  return { duplicate:false, secondPayoutBlocked:false };
}

export function reconcile(s: ExecutorState, attemptId: string, outcome: "settled" | "refunded", at: string, actualCredit?: Amount) {
  const a = s.attempts[attemptId];
  if (!a) throw new Error(`unknown attempt ${attemptId}`);
  if (a.status === "settled") return { secondPayoutBlocked: true };
  s.stateVersion++;
  if (outcome === "settled") return { secondPayoutBlocked: settle(s,a,at,actualCredit) };
  if (outcome !== "refunded") throw new Error("unsupported outcome");
  a.status = "refunded";
  release(s,a);
  s.heldForReconcile = s.heldForReconcile.filter(id => id !== attemptId);
  log(s,at,"reconcile_refunded",attemptId);
  return { secondPayoutBlocked:false };
}

export function canFailover(s: ExecutorState, legId: string, plan?: Plan): boolean {
  const attempts = Object.values(s.attempts).filter(a => a.legId === legId && (!plan || a.transferKey === scope(plan)));
  const id = attempts[0]?.transferKey;
  return !!id && !paid(s,id) && attempts.every(a => a.transferKey === id && (a.status === "rejected" || a.status === "refunded"))
    && !s.heldForReconcile.some(a => s.attempts[a].transferKey === id);
}

// Retry only the committed leg. A change of route requires a separately reviewed replacement.
export function failover(s: ExecutorState, plan: Plan, legId: string, nowIso: string, opts: CapacityOptions = {}) {
  const original = s.contracts[scope(plan)];
  if (!original || JSON.stringify(original) !== JSON.stringify(plan) || !canFailover(s,legId,plan)) {
    return {ok:false,reason:"no retryable committed leg"};
  }
  const issue = checkPlan(original, nowIso, legId);
  if (issue) return {ok:false,reason:issue};
  const leg = original.legs.find(l => l.legId === legId)!;
  const key = Object.values(s.attempts).find(a => a.transferKey === scope(plan) && a.legId === legId)!.capacityKey;
  if (opts.legCapacityKey && opts.legCapacityKey(legId) !== key) return {ok:false,reason:"capacity key changed"};
  if (BigInt(s.capacity[key]) < BigInt(leg.debitNumeraire)) return {ok:false,reason:"insufficient capacity"};
  const attemptId = reserve(s,original,leg,key);
  s.stateVersion++;
  log(s,nowIso,"retry_committed",attemptId);
  return {ok:true,attemptId};
}

export function legPayoutCount(s: ExecutorState, legId: string) {
  return s.payouts.filter(p => p.legId === legId).length;
}
export function totalPayouts(s: ExecutorState) { return s.payouts.length; }

export class SharedLedger {
  private state: ExecutorState;
  constructor(initialCapacity: Record<string,string>) {
    this.state = newExecutorState({ transferId:"ledger",planId:"ledger" } as Plan,initialCapacity);
  }
  get snapshot() { return structuredClone(this.state); }
  commit(plan: Plan, nowIso: string, opts?: CapacityOptions & {expectStateVersion?:number}) {
    return commit(this.state,plan,nowIso,opts);
  }
  failover(plan: Plan, legId: string, nowIso: string, opts?: CapacityOptions) {
    return failover(this.state,plan,legId,nowIso,opts);
  }
  observe(e: ObservedEvent) { return observe(this.state,e); }
  reconcile(attemptId:string, outcome:"settled"|"refunded", at:string, actualCredit?:Amount) {
    return reconcile(this.state,attemptId,outcome,at,actualCredit);
  }
}

export { PAYMENTS_V1 };
export type { ObservedEvent, Plan };
