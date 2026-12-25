import type { HermesNode, HermesState } from "../../src/types.ts";
import { must } from "./must.ts";
import { emptyState } from "./seed.ts";

export const testNode = (
  id: string,
  parent: string,
  extra: Partial<HermesNode> = {},
): HermesNode => ({
  id,
  p: "x",
  parent,
  title: id,
  weight: 1,
  progress: 0,
  execution: "not_started",
  review: "not_requested",
  approval: "not_required",
  blocked: null,
  requiresReview: false,
  criteria: [],
  priority: 3,
  ...extra,
});

export const EXECUTED = { execution: "executed", progress: 100 } as const;

export const testState = (
  nodes: Array<HermesNode>,
  extra: Partial<HermesState> = {},
): HermesState => ({ ...emptyState(), nodes, ...extra });

export const nodeById = (s: Pick<HermesState, "nodes">, id: string): HermesNode =>
  must(
    s.nodes.find((node) => node.id === id),
    id,
  );

export const projectIds = (s: Pick<HermesState, "projects">): Array<string> =>
  s.projects.map((project) => project.id);
