import type {
  Approval,
  Execution,
  HermesNode,
  LegacyNode,
  NodeExternal,
  NodeSync,
  Review,
} from "./types.ts";

export const EXECUTION: Record<Execution, string> = {
  not_started: "Não iniciada",
  in_progress: "Em andamento",
  executed: "Executada",
  cancelled: "Cancelada",
};
export const REVIEW: Record<Review, string> = {
  not_requested: "Não solicitada",
  awaiting: "Aguardando revisão",
  in_review: "Em revisão",
  approved: "Revisão aprovada",
  changes_requested: "Correções necessárias",
};
export const APPROVAL: Record<Approval, string> = {
  not_required: "Não exigida",
  awaiting: "Aguardando aprovação",
  approved: "Aprovada",
  rejected: "Rejeitada",
};

const LEGACY_STATUS: Record<string, Execution> = {
  Pendente: "not_started",
  "Em andamento": "in_progress",
  Concluído: "executed",
  Cancelado: "cancelled",
};

export function normalizeNode(node: HermesNode | LegacyNode): HermesNode {
  if (node.execution) return node;
  const legacy = node as LegacyNode;
  const isBlocked = legacy.status === "Bloqueado";
  const mapped = LEGACY_STATUS[legacy.status] ?? "not_started";
  const started: Execution = legacy.progress > 0 ? "in_progress" : "not_started";
  // v1 left finished but unaccepted work as "Em andamento" at 100%.
  const unaccepted = legacy.status === "Em andamento" && legacy.progress === 100;
  const execution = unaccepted ? "executed" : isBlocked ? started : mapped;
  return {
    ...legacy,
    execution,
    review: unaccepted ? "awaiting" : "not_requested",
    approval: "not_required",
    blocked: isBlocked ? { reason: "Bloqueio registrado na versão anterior" } : null,
    requiresReview: unaccepted,
    criteria: [],
    priority: 3,
  };
}

export const isApprovalSettled = (node: Pick<HermesNode, "approval">): boolean =>
  node.approval === "approved" || node.approval === "not_required";

export const isReviewSettled = (
  node: Pick<HermesNode, "review" | "requiresReview" | "criteria">,
): boolean =>
  (node.review === "approved" || (node.review === "not_requested" && !node.requiresReview)) &&
  (node.criteria ?? []).every((criterion) => criterion.met || criterion.required === false);

export function isComplete(node: HermesNode | LegacyNode): boolean {
  const n = normalizeNode(node);
  return n.execution === "executed" && !n.blocked && isReviewSettled(n) && isApprovalSettled(n);
}

export function resetAcceptance(node: HermesNode): void {
  node.review = "not_requested";
  if (node.approval !== "not_required") node.approval = "awaiting";
}

export function setExecution(
  node: HermesNode,
  execution: Execution,
  progress: number | string | null = node.progress,
): HermesNode {
  if (!EXECUTION[execution]) throw new Error("Estado de execução inválido");
  if (node.execution === "executed" && execution !== "executed" && execution !== "cancelled") {
    resetAcceptance(node);
  }
  node.execution = execution;
  if (execution === "executed") node.progress = 100;
  else if (execution === "not_started") node.progress = 0;
  else if (progress === null || progress === "") node.progress = null;
  else node.progress = Math.max(0, Math.min(99, Number(progress) || 0));
  return node;
}

export function reopen(node: HermesNode): HermesNode {
  resetAcceptance(node);
  node.execution = "in_progress";
  node.progress = Math.min(node.progress ?? 0, 90);
  for (const criterion of node.criteria ?? []) criterion.met = false;
  return node;
}

/** GitHub owns the operational state of imported items, and every field mapped from it. */
export function editableFields(node: {
  readonly external?: NodeExternal | undefined;
}): Array<string> {
  const local = node.external?.connectionId ? [] : ["execution", "progress", "blocked"];
  return [
    "weight",
    "priority",
    "due",
    "review",
    "approval",
    "requiresReview",
    "criteria",
    ...local,
  ].filter((field) => !node.external?.ownedFields?.includes(field));
}

/** Archived items, items removed at the origin, and loose pull requests are references, not work. */
export const isActive = (node: {
  readonly sync?: NodeSync | undefined;
  readonly kind?: string | undefined;
}): boolean =>
  !["removed", "archived"].includes(node.sync?.state ?? "") && node.kind !== "pull_request";

export function statusLabel(node: HermesNode | LegacyNode): string {
  const n = normalizeNode(node);
  if (n.execution === "cancelled") return "Cancelada";
  if (n.blocked) return "Bloqueada";
  if (isComplete(n)) return "Concluída";
  if (n.approval === "rejected") return "Rejeitada";
  if (n.review === "changes_requested") return "Correções necessárias";
  if (n.execution === "executed") {
    return n.approval === "awaiting" && n.review !== "awaiting"
      ? "Aguardando aprovação"
      : "Aguardando revisão";
  }
  return EXECUTION[n.execution];
}
