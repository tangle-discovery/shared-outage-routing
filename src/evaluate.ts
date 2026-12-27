// Evaluate one path (ordered legs) against a request. Exact amounts, no floats.
// The clock runs to recipient funds usable; a chain confirmation alone never stops it.
//
// One forward walk produces the per-leg schedule, fees and timing. The reverse walk only
// fixes the debit for a fixed payout. Everything the plan reports is read from this
// schedule, so the itemized fees and the objective cannot drift apart.

import {
  type Amount,
  addAmounts,
  cmpAmounts,
  convert,
  formatAmount,
  makeAmount,
  parseAmount,
  pow10,
  rate,
  scaleAmount,
  valueInNumeraire,
} from "./money.ts";
import { cutoffDelaySec } from "./calendar.ts";
import { tierBps, type GraphConfig, type LegSpec } from "./graph.ts";
import type { CustomerPromise } from "./types.ts";
import type { Policy } from "./policy.ts";

export interface Request {
  tenantId: string;
  entityId: string;
  transferId: string;
  planId: string;
  asOf: string;
  deadline: string;
  sourceAccountId: string;
  destinationId: string;
  promise: CustomerPromise;
  owner?: string;
}

export interface LegSchedule {
  legId: string;
  startSec: number;
  expectedSec: number;
  p95Sec: number;
  fee: Amount;
  debit: Amount;
  credit: Amount;
  fxSpreadCostNumeraire: bigint;
}

export interface PathEval {
  pathIds: string[];
  legs: LegSpec[];
  feasible: boolean;
  infeasibleReasons: string[];
  debit: Amount;
  credit: Amount;
  feesNumeraire: bigint;
  gasNumeraire: bigint;
  fundingNumeraire: bigint;
  expectedLossNumeraire: bigint;
  processorCostNumeraire: bigint;
  customerDebitValueNumeraire: bigint;
  promisedCreditValueNumeraire: bigint;
  customerRevenueNumeraire: bigint;
  contributionNumeraire: bigint;
  fxSpreadNumeraire: bigint;
  allInCostNumeraire: bigint;
  fxSpreadBps: number;
  expectedDurationSec: number;
  p95DurationSec: number;
  onTimeProbability: number;
  deps: string[];
  bindingRule: string;
  schedule: LegSchedule[];
}

function assetScale(cfg: GraphConfig, asset: string): number {
  const s = cfg.assetScales[asset];
  if (s === undefined) throw new Error(`no scale for asset ${asset}`);
  return s;
}

function benchRate(cfg: GraphConfig, asset: string) {
  const b = cfg.benchmarks[asset];
  if (!b) throw new Error(`no benchmark for asset ${asset}`);
  return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den));
}

function ceilDiv(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error("ceilDiv: non-positive denominator");
  const q = n / d;
  const r = n % d;
  return r === 0n ? q : q + 1n;
}

// fixed fee in numeraire converted into the leg's from-asset.
function fixedFeeInFrom(cfg: GraphConfig, leg: LegSpec, fromAsset: string): Amount {
  const b = benchRate(cfg, fromAsset);
  const scale = assetScale(cfg, fromAsset);
  const num = BigInt(leg.fixedFeeNumeraire) * b.den * pow10(scale);
  const den = b.num * pow10(cfg.numeraireScale);
  return makeAmount(fromAsset, ceilDiv(num, den), scale);
}

export function legFee(cfg: GraphConfig, leg: LegSpec, fromAsset: string, input: Amount): Amount {
  const fixed = fixedFeeInFrom(cfg, leg, fromAsset);
  const bps = BigInt(tierBps(leg, valueInNumeraire(input, benchRate(cfg, fromAsset), cfg.numeraireScale)));
  const prop = scaleAmount(input, rate(bps, 10000n));
  return addAmounts(fixed, prop);
}

export function forwardLeg(cfg: GraphConfig, leg: LegSpec, fromAsset: string, input: Amount): { credit: Amount; fee: Amount } {
  const fee = legFee(cfg, leg, fromAsset, input);
  const net = addAmounts(input, makeAmount(fromAsset, -parseAmount(fee), fee.scale));
  const toNode = cfg.nodes.find((n) => n.id === leg.to)!;
  const credit = convert(net, rate(BigInt(leg.rate!.num), BigInt(leg.rate!.den)), toNode.asset, assetScale(cfg, toNode.asset));
  return { credit, fee };
}

// Reverse: find minimal input that yields at least `desired` output. With fee tiers the
// inversion is nonlinear, so iterate the tier selection to a fixed point.
function reverseLeg(cfg: GraphConfig, leg: LegSpec, desired: Amount): Amount {
  const fromNode = cfg.nodes.find((n) => n.id === leg.from)!;
  const toNode = cfg.nodes.find((n) => n.id === leg.to)!;
  const fromScale = assetScale(cfg, fromNode.asset);
  const toScale = assetScale(cfg, toNode.asset);
  const rnum = BigInt(leg.rate!.num);
  const rden = BigInt(leg.rate!.den);
  const netFrom = ceilDiv(parseAmount(desired) * rden * pow10(fromScale), rnum * pow10(toScale));
  const net = makeAmount(fromNode.asset, netFrom, fromScale);
  const fixed = fixedFeeInFrom(cfg, leg, fromNode.asset);
  // seed the tier from the amount being solved for, not from the fallback feeBps, or the first
  // guess can cross a tier boundary and settle in the wrong tier
  let bps = BigInt(tierBps(leg, valueInNumeraire(net, benchRate(cfg, fromNode.asset), cfg.numeraireScale)));
  let inputAtoms = 0n;
  for (let i = 0; i < 8; i++) {
    const sum = addAmounts(net, fixed);
    inputAtoms = ceilDiv(parseAmount(sum) * 10000n, 10000n - bps);
    const next = BigInt(tierBps(leg, valueInNumeraire(makeAmount(fromNode.asset, inputAtoms, fromScale), benchRate(cfg, fromNode.asset), cfg.numeraireScale)));
    if (next === bps) break;
    bps = next;
  }
  return makeAmount(fromNode.asset, inputAtoms, fromScale);
}

function legReliability(leg: LegSpec): number {
  const base =
    leg.finality === "instant" ? 0.999 : leg.finality === "seconds" ? 0.997 : leg.finality === "minutes" ? 0.99 : 0.97;
  return leg.quoteType === "firm" ? base : base - 0.02;
}

function pathSuccessProb(cfg: GraphConfig, legs: LegSpec[]): number {
  const deps = new Set<string>();
  for (const l of legs) for (const d of l.deps) deps.add(d);
  let p = 1;
  for (const d of deps) p *= 1 - (cfg.outages[d]?.downProb ?? 0);
  for (const l of legs) p *= legReliability(l);
  return Math.max(0, Math.min(1, p));
}

// Benchmark units of to-asset per one from-asset unit. fromR and toR are numeraire per unit.
function pairBenchmarkRate(cfg: GraphConfig, fromAsset: string, toAsset: string): number {
  const from = cfg.benchmarks[fromAsset];
  const to = cfg.benchmarks[toAsset];
  if (!from || !to) return 0;
  const fromR = Number(from.rateToNumeraire.num) / Number(from.rateToNumeraire.den);
  const toR = Number(to.rateToNumeraire.num) / Number(to.rateToNumeraire.den);
  return fromR / toR;
}

export function evaluatePath(cfg: GraphConfig, legs: LegSpec[], req: Request, policy: Policy): PathEval {
  const reasons: string[] = [];
  const asOf = new Date(req.asOf);
  const sourceNode = cfg.nodes.find((n) => n.id === req.sourceAccountId);
  const destNode = cfg.nodes.find((n) => n.id === req.destinationId);
  if (!sourceNode || !destNode) throw new Error("source/destination node missing");

  // structural continuity
  for (let i = 1; i < legs.length; i++) if (legs[i - 1].to !== legs[i].from) reasons.push(`leg ${legs[i].id} does not connect`);

  // 1. fix the debit
  let debit: Amount;
  if (req.promise.kind === "fixed_debit") {
    debit = req.promise.exactDebit;
  } else {
    let cur = req.promise.promisedCredit;
    for (let i = legs.length - 1; i >= 0; i--) cur = reverseLeg(cfg, legs[i], cur);
    debit = cur;
  }

  // 2. forward walk: schedule, per-leg fees, bounds, capacity, quote expiry at leg start
  const schedule: LegSchedule[] = [];
  let feesNumeraire = 0n;
  let cur: Amount = debit;
  let startSec = 0;
  for (const leg of legs) {
    const fromAsset = cur.assetId;
    const val = valueInNumeraire(cur, benchRate(cfg, fromAsset), cfg.numeraireScale);
    if (val < BigInt(leg.minAmountNumeraire)) reasons.push(`leg ${leg.id} input below minimum`);
    if (val > BigInt(leg.maxAmountNumeraire)) reasons.push(`leg ${leg.id} input above maximum`);
    if (val > BigInt(leg.capacityNumeraire)) reasons.push(`leg ${leg.id} capacity ${leg.capacityNumeraire} below input ${val}`);
    if (leg.eligibleDestinationOwners && req.owner && !leg.eligibleDestinationOwners.includes(req.owner)) {
      reasons.push(`leg ${leg.id} is not eligible for destination owner ${req.owner}`);
    }
    // the leg's actual start includes any calendar wait, so the quote must be valid then
    const cal = cfg.calendars[leg.calendar];
    const startAt = new Date(asOf.getTime() + startSec * 1000);
    const delay = cal ? cutoffDelaySec(cal, startAt) : 0;
    if (startSec + delay >= leg.quoteTtlSec) reasons.push(`leg ${leg.id} quote expires at ${leg.quoteTtlSec}s before the leg starts at ${startSec + delay}s`);

    const { credit, fee } = forwardLeg(cfg, leg, fromAsset, cur);
    const legExpected = delay + leg.durationSec;
    const legP95 = delay + leg.durationSec + leg.jitterSec;

    // fx spread cost on this leg vs benchmark, exactly once: value of the net input minus
    // value of the credit, both at the same timestamped benchmark. Positive means a loss.
    const net = addAmounts(cur, makeAmount(fromAsset, -parseAmount(fee), fee.scale));
    const fxCostNumeraire =
      valueInNumeraire(net, benchRate(cfg, fromAsset), cfg.numeraireScale) -
      valueInNumeraire(credit, benchRate(cfg, credit.assetId), cfg.numeraireScale);

    feesNumeraire += valueInNumeraire(fee, benchRate(cfg, fromAsset), cfg.numeraireScale);
    schedule.push({ legId: leg.id, startSec, expectedSec: legExpected, p95Sec: legP95, fee, debit: cur, credit, fxSpreadCostNumeraire: fxCostNumeraire });
    startSec += legExpected;
    cur = credit;
  }
  const credit = cur;

  if (req.promise.kind === "fixed_payout") {
    if (credit.assetId !== req.promise.promisedCredit.assetId) {
      reasons.push(`destination asset ${credit.assetId} does not match promised credit asset ${req.promise.promisedCredit.assetId}`);
    } else if (cmpAmounts(credit, req.promise.promisedCredit) < 0) {
      reasons.push(`credit ${formatAmount(credit)} below promised ${formatAmount(req.promise.promisedCredit)}`);
    }
  }
  if (req.promise.kind === "fixed_debit") {
    if (req.promise.promisedCredit && req.promise.minDelivery && req.promise.promisedCredit.assetId !== req.promise.minDelivery.assetId) {
      reasons.push(`promised credit asset ${req.promise.promisedCredit.assetId} does not match min delivery asset ${req.promise.minDelivery.assetId}`);
    }
    if (req.promise.promisedCredit && credit.assetId === req.promise.promisedCredit.assetId && cmpAmounts(credit, req.promise.promisedCredit) < 0) {
      reasons.push(`credit ${formatAmount(credit)} below promised ${formatAmount(req.promise.promisedCredit)}`);
    }
    if (req.promise.minDelivery) {
      if (credit.assetId !== req.promise.minDelivery.assetId) reasons.push(`destination asset ${credit.assetId} does not match promise asset ${req.promise.minDelivery.assetId}`);
      else if (cmpAmounts(credit, req.promise.minDelivery) < 0) reasons.push(`credit ${formatAmount(credit)} below min delivery ${formatAmount(req.promise.minDelivery)}`);
    }
  }
  if (req.promise.kind === "fixed_payout" && req.promise.maxDebit && cmpAmounts(debit, req.promise.maxDebit) > 0) {
    reasons.push(`required debit ${formatAmount(debit)} exceeds max ${formatAmount(req.promise.maxDebit)}`);
  }
  if (req.promise.kind === "fixed_debit") {
    if (!req.promise.minDelivery) reasons.push("fixed_debit promise requires a minDelivery");
    if (req.promise.maxDebit && cmpAmounts(req.promise.exactDebit, req.promise.maxDebit) > 0) {
      reasons.push(`exactDebit ${formatAmount(req.promise.exactDebit)} exceeds maxDebit ${formatAmount(req.promise.maxDebit)}`);
    }
  }

  const expectedDurationSec = schedule.reduce((a, s) => a + s.expectedSec, 0);
  const p95DurationSec = schedule.reduce((a, s) => a + s.p95Sec, 0);
  const deadlineMs = new Date(req.deadline).getTime();
  const remainingSec = (deadlineMs - asOf.getTime()) / 1000;
  const successProb = pathSuccessProb(cfg, legs);
  let onTimeProbability = successProb;
  if (p95DurationSec > remainingSec) {
    onTimeProbability = expectedDurationSec <= remainingSec ? successProb * 0.5 : 0;
    if (policy.hardDeadline) reasons.push(`p95 ${p95DurationSec}s exceeds deadline window ${remainingSec}s`);
  }

  // 3. economics, each item once
  const customerDebitValue = valueInNumeraire(debit, benchRate(cfg, debit.assetId), cfg.numeraireScale);
  const promisedCreditValue = valueInNumeraire(req.promise.promisedCredit, benchRate(cfg, req.promise.promisedCredit.assetId), cfg.numeraireScale);
  // contribution uses the actual recipient proceeds, so an over-delivering route does not
  // overstate profit by the extra value it hands over
  const recipientCreditValue = valueInNumeraire(credit, benchRate(cfg, credit.assetId), cfg.numeraireScale);
  const customerRevenue = customerDebitValue - recipientCreditValue;
  const gasNumeraire = BigInt(legs.filter((l) => l.network).length) * 5n;
  const fundingNumeraire = (customerDebitValue * 800n * BigInt(expectedDurationSec)) / (10000n * 86400n);
  const expectedLossNumeraire = (customerDebitValue * 10n * BigInt(Math.round((1 - successProb) * 1e6))) / (10000n * 1000000n);
  const processorCost = feesNumeraire + gasNumeraire + fundingNumeraire + expectedLossNumeraire;
  const contribution = customerRevenue - processorCost;
  const fxSpreadNumeraire = schedule.reduce((a, s) => a + s.fxSpreadCostNumeraire, 0n);
  const allInCost = processorCost + fxSpreadNumeraire;
  // one spread definition: the numeraire spread as bps of the debit value, so the cap and the
  // report agree. Positive means the customer pays above the benchmark.
  const fxSpreadBps = customerDebitValue > 0n ? Math.round((Number(fxSpreadNumeraire) * 10000) / Number(customerDebitValue)) : 0;
  const routeRate = routeEffectiveRate(debit, credit);
  void routeRate;

  // all-in cost cap: processor cost plus the FX spread, the full cost above mid
  if (customerDebitValue > 0n && allInCost * 10000n > BigInt(policy.maxAllInCostBps) * customerDebitValue) {
    reasons.push(`all-in cost ${allInCost} exceeds cap ${policy.maxAllInCostBps} bps of debit value`);
  }
  if (fxSpreadBps > policy.fxSpreadCapBps) reasons.push(`FX spread ${fxSpreadBps}bps exceeds cap ${policy.fxSpreadCapBps}bps`);

  return {
    pathIds: legs.map((l) => l.id),
    legs,
    feasible: reasons.length === 0,
    infeasibleReasons: reasons,
    debit,
    credit,
    feesNumeraire,
    gasNumeraire,
    fundingNumeraire,
    expectedLossNumeraire,
    processorCostNumeraire: processorCost,
    customerDebitValueNumeraire: customerDebitValue,
    promisedCreditValueNumeraire: promisedCreditValue,
    customerRevenueNumeraire: customerRevenue,
    contributionNumeraire: contribution,
    fxSpreadNumeraire,
    allInCostNumeraire: allInCost,
    fxSpreadBps,
    expectedDurationSec,
    p95DurationSec,
    onTimeProbability,
    deps: [...new Set(legs.flatMap((l) => l.deps))],
    bindingRule: "",
    schedule,
  };
}

function routeEffectiveRate(debit: Amount, credit: Amount): number {
  if (parseAmount(debit) === 0n) return 0;
  const debitUnits = Number(parseAmount(debit)) / 10 ** debit.scale;
  const creditUnits = Number(parseAmount(credit)) / 10 ** credit.scale;
  return creditUnits / debitUnits;
}
