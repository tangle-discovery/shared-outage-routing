// Exhaustive enumeration of simple paths on small graphs. This is the ground truth the
// label-setting solver is measured against.

import type { Graph, LegSpec } from "./graph.ts";
import { isEligible } from "./graph.ts";

export interface EnumResult {
  paths: LegSpec[][];
  expansions: number;
  truncated: boolean;
}

export function enumeratePaths(
  graph: Graph,
  sourceId: string,
  destId: string,
  maxHops: number,
  opts: { owner?: string; maxPaths?: number } = {},
): EnumResult {
  const paths: LegSpec[][] = [];
  let expansions = 0;
  let truncated = false;
  const maxPaths = opts.maxPaths ?? 100000;

  const dest = graph.byId.get(destId);
  if (!dest || !isEligible(dest, opts.owner)) return { paths, expansions, truncated };

  const walk = (nodeId: string, visited: Set<string>, path: LegSpec[]) => {
    if (path.length >= maxHops) return;
    for (const leg of graph.outgoing.get(nodeId) ?? []) {
      expansions++;
      if (expansions > 2_000_000) {
        truncated = true;
        return;
      }
      const next = graph.byId.get(leg.to)!;
      if (!isEligible(next, opts.owner)) continue;
      if (visited.has(leg.to)) continue;
      const newPath = [...path, leg];
      if (leg.to === destId) {
        paths.push(newPath);
        if (paths.length >= maxPaths) {
          truncated = true;
          return;
        }
      } else {
        visited.add(leg.to);
        walk(leg.to, visited, newPath);
        visited.delete(leg.to);
      }
    }
  };
  walk(sourceId, new Set([sourceId]), []);
  return { paths, expansions, truncated };
}
