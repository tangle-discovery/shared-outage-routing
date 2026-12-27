// Rolling capacity allocation: when the cheapest first trade consumes the only rail the
// next trade needed. Per-trade greedy is compared with a future-aware allocation that
// sees both trades. Synthetic, offline, exact integer arithmetic.

export interface Rail {
  id: string;
  fixedFee: number; // numeraire minor units
  feeBps: number;
  capacity: number; // numeraire minor units
}

export interface Trade {
  id: string;
  debit: number; // numeraire minor units
  eligibleRails?: string[]; // default: every rail
}

function eligible(rail: Rail, trade: Trade): boolean {
  return !trade.eligibleRails || trade.eligibleRails.includes(rail.id);
}

export interface Assignment {
  tradeId: string;
  railId: string | null; // null = declined, no rail fits
  cost: number;
}

export interface AllocationResult {
  strategy: string;
  assignments: Assignment[];
  totalCost: number;
  delivered: number;
  declined: string[];
}

export function legCost(rail: Rail, debit: number): number {
  return rail.fixedFee + Math.ceil((debit * rail.feeBps) / 10000);
}

// Process trades in arrival order, each on its cheapest rail that still has room.
export function greedyByArrival(trades: Trade[], rails: Rail[]): AllocationResult {
  const remaining = new Map(rails.map((r) => [r.id, r.capacity]));
  const assignments: Assignment[] = [];
  for (const t of trades) {
    const candidates = rails
      .filter((r) => eligible(r, t) && (remaining.get(r.id) ?? 0) >= t.debit)
      .map((r) => ({ rail: r, cost: legCost(r, t.debit) }))
      .sort((a, b) => a.cost - b.cost || a.rail.id.localeCompare(b.rail.id));
    if (candidates.length === 0) {
      assignments.push({ tradeId: t.id, railId: null, cost: 0 });
      continue;
    }
    const pick = candidates[0];
    remaining.set(pick.rail.id, (remaining.get(pick.rail.id) ?? 0) - t.debit);
    assignments.push({ tradeId: t.id, railId: pick.rail.id, cost: pick.cost });
  }
  const delivered = assignments.filter((a) => a.railId !== null).length;
  return {
    strategy: "greedy_by_arrival",
    assignments,
    totalCost: assignments.reduce((a, x) => a + x.cost, 0),
    delivered,
    declined: assignments.filter((a) => a.railId === null).map((a) => a.tradeId),
  };
}

// Enumerate every assignment of trades to rails (or decline), keep the feasible ones,
// and choose by (delivered desc, total cost asc, id order). Small n by design.
export function optimalAllocation(trades: Trade[], rails: Rail[]): AllocationResult {
  let best: AllocationResult = { strategy: "optimal", assignments: [], totalCost: 0, delivered: 0, declined: [] };
  let bestKey = "";
  const rec = (i: number, remaining: Map<string, number>, assignments: Assignment[]) => {
    if (i === trades.length) {
      const delivered = assignments.filter((a) => a.railId !== null).length;
      const totalCost = assignments.reduce((a, x) => a + x.cost, 0);
      const declined = assignments.filter((a) => a.railId === null).map((a) => a.tradeId);
      const key = `${String(delivered).padStart(4, "0")}:${String(1_000_000_000 - totalCost).padStart(12, "0")}`;
      if (bestKey === "" || key > bestKey) {
        bestKey = key;
        best = { strategy: "optimal", assignments: assignments.map((a) => ({ ...a })), totalCost, delivered, declined };
      }
      return;
    }
    const t = trades[i];
    rec(i + 1, remaining, [...assignments, { tradeId: t.id, railId: null, cost: 0 }]);
    for (const r of rails) {
      if (!eligible(r, t)) continue;
      if ((remaining.get(r.id) ?? 0) < t.debit) continue;
      const next = new Map(remaining);
      next.set(r.id, (next.get(r.id) ?? 0) - t.debit);
      rec(i + 1, next, [...assignments, { tradeId: t.id, railId: r.id, cost: legCost(r, t.debit) }]);
    }
  };
  rec(0, new Map(rails.map((r) => [r.id, r.capacity])), []);
  return best;
}

export interface CapacityScenario {
  id: string;
  note: string;
  trades: Trade[];
  rails: Rail[];
  greedy: AllocationResult;
  optimal: AllocationResult;
  saving: number;
}

export function buildScenarios(): CapacityScenario[] {
  const scenarios: CapacityScenario[] = [];
  {
    const rails: Rail[] = [
      { id: "R1-cheap", fixedFee: 1, feeBps: 1, capacity: 100000 },
      { id: "R2-exp", fixedFee: 50, feeBps: 20, capacity: 1000000 },
    ];
    const trades: Trade[] = [
      { id: "T1-small", debit: 40000 },
      { id: "T2-large", debit: 70000 },
    ];
    scenarios.push({
      id: "shared-rail-two-sizes",
      note: "cheapest first trade T1-small takes R1, leaving 60000 which T2-large (70000) cannot use",
      trades,
      rails,
      greedy: greedyByArrival(trades, rails),
      optimal: optimalAllocation(trades, rails),
      saving: 0,
    });
  }
  {
    const rails: Rail[] = [
      { id: "R1-only-for-T2", fixedFee: 1, feeBps: 1, capacity: 70000 },
      { id: "R2-general", fixedFee: 40, feeBps: 10, capacity: 1000000 },
    ];
    const trades: Trade[] = [
      { id: "T1-flex", debit: 40000 },
      { id: "T2-rail1-only", debit: 70000, eligibleRails: ["R1-only-for-T2"] },
    ];
    const g = greedyByArrival(trades, rails);
    const o = optimalAllocation(trades, rails);
    scenarios.push({
      id: "only-rail-for-next-trade",
      note: "T2 can only use R1; greedy puts T1-flex on R1 and then T2 is declined",
      trades,
      rails,
      greedy: g,
      optimal: o,
      saving: g.totalCost - o.totalCost,
    });
  }
  scenarios[0].saving = scenarios[0].greedy.totalCost - scenarios[0].optimal.totalCost;
  return scenarios;
}

export function renderCapacity(scenarios = buildScenarios()): string {
  const lines: string[] = [];
  for (const s of scenarios) {
    lines.push(`== ${s.id} ==`);
    lines.push(s.note);
    lines.push(`rails: ${s.rails.map((r) => `${r.id}(cap=${r.capacity},fixed=${r.fixedFee},bps=${r.feeBps})`).join("  ")}`);
    lines.push(`trades: ${s.trades.map((t) => `${t.id}(debit=${t.debit}${t.eligibleRails ? `,only=${t.eligibleRails.join("|")}` : ""})`).join("  ")}`);
    const row = (r: AllocationResult) =>
      `  ${r.strategy.padEnd(20)} delivered=${r.delivered}/${s.trades.length} totalCost=${r.totalCost} ` +
      r.assignments.map((a) => `${a.tradeId}->${a.railId ?? "DECLINED"}${a.railId ? `(${a.cost})` : ""}`).join(" ");
    lines.push(row(s.greedy));
    lines.push(row(s.optimal));
    lines.push(`  greedy minus optimal total cost = ${s.saving}`);
    lines.push("");
  }
  return lines.join("\n");
}
