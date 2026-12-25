import { isActive, isApprovalSettled, isReviewSettled, normalizeNode } from "./states.ts";
import type { HermesNode, HermesState, StateView } from "./types.ts";

export type NodeState = Pick<HermesState, "nodes">;
export type ChildIndex = ReadonlyMap<string, ReadonlyArray<HermesNode>>;
export type NodeIndex = ReadonlyMap<string, HermesNode>;

/** The formal conclusion, derived from the requirements and never from a percentage. */
export type FormalState =
  | "empty"
  | "cancelled"
  | "open"
  | "awaiting_approval"
  | "rejected"
  | "complete";

export interface ProgressMetrics {
  execution: number;
  completion: number;
  count: number;
  done: number;
  blocked: number;
  cancelled: number;
  unknown: number;
  inactive: number;
  invalidWeights: number;
  state: "empty" | "active" | "cancelled";
  formalState: FormalState;
  complete: boolean;
}

export function appendTo<K, V>(map: Map<K, Array<V>>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function childIndex(nodes: ReadonlyArray<HermesNode>): Map<string, Array<HermesNode>> {
  const map = new Map<string, Array<HermesNode>>();
  for (const node of nodes) appendTo(map, node.parent, node);
  return map;
}

export const nodeIndex = (nodes: ReadonlyArray<HermesNode>): Map<string, HermesNode> =>
  new Map(nodes.map((node) => [node.id, node]));

const zero = (): ProgressMetrics => ({
  execution: 0,
  completion: 0,
  count: 0,
  done: 0,
  blocked: 0,
  cancelled: 0,
  unknown: 0,
  inactive: 0,
  invalidWeights: 0,
  state: "empty",
  formalState: "empty",
  complete: false,
});

const SUMMED = [
  "count",
  "done",
  "blocked",
  "cancelled",
  "unknown",
  "inactive",
  "invalidWeights",
] as const;

/** `workComplete` covers execution and blocks: of the item itself, or of everything in a group. */
function formalStateOf(node: HermesNode | undefined, workComplete: boolean): FormalState {
  if (node?.approval === "rejected") return "rejected";
  if (!workComplete || (node && !isReviewSettled(node))) return "open";
  return !node || isApprovalSettled(node) ? "complete" : "awaiting_approval";
}

function leafProgress(node: HermesNode): ProgressMetrics {
  if (!isActive(node)) return { ...zero(), inactive: 1 };
  const progress = Number.isFinite(node.progress) ? node.progress : null;
  // On a GitHub item, "not started" with no value means its Status has no mapping.
  const known =
    node.execution === "executed" ||
    progress !== null ||
    (node.execution === "not_started" && !node.external?.connectionId);
  let execution = 0;
  if (node.execution === "executed") execution = 100;
  else if (node.execution !== "not_started" && progress !== null) {
    execution = Math.max(0, Math.min(100, progress));
  }
  const formalState = formalStateOf(node, node.execution === "executed" && !node.blocked);
  const complete = formalState === "complete";
  return {
    ...zero(),
    execution,
    completion: complete ? 100 : 0,
    count: 1,
    done: complete ? 1 : 0,
    blocked: node.blocked ? 1 : 0,
    unknown: known ? 0 : 1,
    state: "active",
    formalState,
    complete,
  };
}

/** Aggregates always come from the tree. Nothing here is persisted. */
export function progressOf(
  s: NodeState,
  id: string,
  index: ChildIndex = childIndex(s.nodes),
  byId: NodeIndex = nodeIndex(s.nodes),
  path: Set<string> = new Set(),
): ProgressMetrics {
  if (path.has(id)) throw new Error("Ciclo hierárquico");
  const raw = byId.get(id);
  const node = raw && normalizeNode(raw);
  const kids = index.get(id) ?? [];
  const out = zero();
  if (node?.execution === "cancelled") {
    return { ...out, cancelled: 1, state: "cancelled", formalState: "cancelled" };
  }
  if (kids.length === 0) return node ? leafProgress(node) : out;
  path.add(id);
  let total = 0;
  let execution = 0;
  let completion = 0;
  let allComplete = true;
  for (const kid of kids) {
    const metrics = progressOf(s, kid.id, index, byId, path);
    for (const key of SUMMED) out[key] += metrics[key];
    const valid = Number.isFinite(kid.weight) && kid.weight > 0;
    if (!valid) out.invalidWeights += 1;
    if (metrics.count === 0) continue;
    const weight = valid ? kid.weight : 1;
    total += weight;
    execution += metrics.execution * weight;
    completion += metrics.completion * weight;
    if (!metrics.complete) allComplete = false;
  }
  path.delete(id);
  if (node?.blocked) {
    out.blocked += 1;
    allComplete = false;
  }
  if (total > 0) {
    out.state = "active";
    out.formalState = formalStateOf(node, allComplete);
  } else {
    out.state = out.cancelled > 0 ? "cancelled" : "empty";
    out.formalState = out.state;
  }
  out.execution = total > 0 ? execution / total : 0;
  out.completion = total > 0 ? completion / total : 0;
  out.complete = out.formalState === "complete";
  return out;
}

/** From the root down to the node itself, which is included. */
export function ancestors(
  s: NodeState,
  id: string,
  byId: NodeIndex = nodeIndex(s.nodes),
): Array<HermesNode> {
  const out: Array<HermesNode> = [];
  const seen = new Set<string>();
  let node = byId.get(id);
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    out.unshift(node);
    node = byId.get(node.parent);
  }
  return out;
}

export function descendants(
  s: NodeState,
  id: string,
  index: ChildIndex = childIndex(s.nodes),
  seen: Set<string> = new Set(),
): Array<HermesNode> {
  const out: Array<HermesNode> = [];
  for (const kid of index.get(id) ?? []) {
    if (seen.has(kid.id)) continue;
    seen.add(kid.id);
    out.push(kid, ...descendants(s, kid.id, index, seen));
  }
  return out;
}

/** Missing information is never shown as a confirmed zero. */
export function progressText(metrics: ProgressMetrics): string {
  if (metrics.count === 0) return metrics.state === "cancelled" ? "cancelado" : "sem tarefas";
  if (metrics.unknown === metrics.count) return "desconhecido";
  return `${Math.round(metrics.execution)}%${metrics.unknown > 0 ? " · parcial" : ""}`;
}

export const milestonesApproved = (s: StateView<never>, projectId: string): number =>
  (s.milestones ?? []).filter((m) => m.p === projectId && m.approval === "approved").length;
