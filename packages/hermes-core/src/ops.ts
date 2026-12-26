import { normalizeText } from "./canonical.ts";
import type { DomainDeps } from "./ports.ts";
import { ancestors, childIndex, nodeIndex, progressOf, type NodeState } from "./progress.ts";
import {
  editableFields,
  isComplete,
  isReviewSettled,
  normalizeNode,
  resetAcceptance,
  setExecution,
} from "./states.ts";
import type {
  AcceptanceRecord,
  AgentReference,
  AgentRun,
  Approval,
  ApprovalRequest,
  ApprovalStatus,
  Blocked,
  Criterion,
  Decision,
  Evidence,
  Execution,
  HermesEvent,
  HermesNode,
  HermesState,
  Link,
  Nature,
  Review,
  RunState,
  Snapshot,
  StateView,
  Verification,
} from "./types.ts";
import { validate } from "./validate.ts";

export const NATURE: Record<Nature, string> = {
  fact: "Fato observado",
  agent_claim: "Declaração de agente",
  ai_suggestion: "Sugestão de IA",
  human_decision: "Decisão humana",
  sync: "Sincronização",
  evidence_import: "Evidência importada",
  operation: "Alteração local",
  external_change: "Alteração externa detectada",
};

export type EventInput = Pick<HermesEvent, "p" | "title"> &
  Partial<Omit<HermesEvent, "id" | "p" | "title">>;

export function logEvent(
  s: Pick<HermesState, "events">,
  input: EventInput,
  deps: DomainDeps,
): HermesEvent {
  const event: HermesEvent = {
    id: deps.ids.nextId("ev"),
    date: deps.clock.nowIso(),
    by: "Diretor",
    source: "Local",
    nature: "operation",
    ai: false,
    ...input,
  };
  s.events.unshift(event);
  return event;
}

type Acceptance = Pick<AcceptanceRecord, "review" | "approval" | "execution">;

const acceptanceOf = ({ review, approval, execution }: HermesNode): Acceptance => ({
  review,
  approval,
  execution,
});

/** An open request about an earlier delivery can no longer be decided, only asked again. */
function clearOpenDeliveryApprovals(
  s: Partial<Pick<HermesState, "approvals">>,
  node: Pick<HermesNode, "p" | "id">,
): void {
  for (const open of s.approvals ?? []) {
    if (
      open.p === node.p &&
      open.node === node.id &&
      open.kind === DELIVERY_APPROVAL &&
      OPEN_APPROVAL.includes(open.status)
    ) {
      open.deliveryRevision = null;
    }
  }
}

/**
 * An acceptance stays in the history but no longer holds for work that changed. A review that is
 * still open, or a rejection, was about the earlier work too, but there is no acceptance to record.
 */
export function invalidateAcceptance(
  s: Pick<HermesState, "events"> & Partial<Pick<HermesState, "approvals">>,
  node: HermesNode,
  previous: Acceptance,
  reason: string,
  deps: DomainDeps,
  origin: Partial<Pick<HermesEvent, "by" | "source" | "nature" | "date">> = {},
): void {
  clearOpenDeliveryApprovals(s, node);
  if (previous.review !== "approved" && previous.approval !== "approved") {
    resetAcceptance(node);
    return;
  }
  const at = origin.date ?? deps.clock.nowIso();
  (node.acceptanceHistory ??= []).push({ at, reason, ...previous });
  resetAcceptance(node);
  node.reviewStale = { at, reason, invalidated: true };
  logEvent(
    s,
    {
      p: node.p,
      node: node.id,
      title: `Aceite desatualizado · ${node.title}`,
      before: `${previous.review} / ${previous.approval}`,
      after: `${node.review} / ${node.approval}`,
      reason,
      ...origin,
      date: at,
    },
    deps,
  );
}

/** The accepted content changed in `node`, and with it the scope of every group above it. */
function invalidateChanged(
  s: HermesState,
  node: HermesNode,
  previous: Acceptance,
  reason: string,
  deps: DomainDeps,
): void {
  invalidateAcceptance(s, node, previous, reason, deps);
  for (const group of ancestors(s, node.id)) {
    if (group.id === node.id || group.p !== node.p) continue;
    const scope = `Escopo alterado em ${node.title}: ${reason}`;
    invalidateAcceptance(s, group, acceptanceOf(group), scope, deps);
  }
}

const VERDICT: Record<string, ApprovalStatus> = {
  Aprovar: "Aprovada",
  Rejeitar: "Rejeitada",
  "Solicitar revisão": "Revisão solicitada",
};
export const OPEN_APPROVAL: ReadonlyArray<ApprovalStatus> = [
  "Aguardando aprovação",
  "Revisão solicitada",
];
export const DELIVERY_APPROVAL = "Aprovação de entrega";

/**
 * Whether the approval is the only thing that `node` still needs to be complete. A group follows
 * `progressOf`: cancelled and inactive children do not count, and one of the others must exist.
 */
export function canApproveDelivery(s: NodeState, node: HermesNode): boolean {
  if (node.blocked || !isReviewSettled(node)) return false;
  const index = childIndex(s.nodes);
  const children = index.get(node.id);
  if (children === undefined) return node.execution === "executed";
  const byId = nodeIndex(s.nodes);
  const work = children
    .map((kid) => progressOf(s, kid.id, index, byId))
    .filter((metrics) => metrics.count > 0);
  return (
    node.execution !== "cancelled" && work.length > 0 && work.every((metrics) => metrics.complete)
  );
}

function applyVerdictToDecision(
  s: HermesState,
  decision: Decision,
  approval: ApprovalRequest,
  at: string,
): void {
  if (approval.status === "Aprovada" || approval.status === "Rejeitada") {
    decision.status = approval.status;
  } else decision.status = "Proposta";
  decision.reason = approval.reason;
  decision.date = at.slice(0, 10);
  if (approval.status !== "Aprovada") {
    // The earlier approval stays in the history and in the events, but it no longer holds.
    decision.approver = null;
    decision.effective = null;
    Reflect.deleteProperty(decision, "approverAccount");
    return;
  }
  decision.approver = "Diretor";
  decision.effective = decision.date;
  const old =
    decision.replaces && s.decisions.find((d) => d.id === decision.replaces && d.p === approval.p);
  if (old && !old.supersededBy) {
    old.status = "Substituída";
    old.supersededBy = decision.id;
  }
}

export interface DecideOptions {
  /** Refuses to approve a delivery that is not ready, instead of leaving the request open. */
  readonly requireEligible?: boolean | undefined;
  /** The delivery as it is now. When given, a verdict on any other revision is refused. */
  readonly currentDeliveryRevision?: string | null | undefined;
}

/** Everything is checked before the first change, so a refused verdict leaves nothing behind. */
export function decideApproval(
  s: HermesState,
  approvalId: string,
  verdict: string,
  reason: string,
  deps: DomainDeps,
  options: DecideOptions = {},
): ApprovalRequest {
  const approval = s.approvals.find((a) => a.id === approvalId);
  if (!approval) throw new Error("Solicitação inexistente");
  const status = VERDICT[verdict];
  if (!status) throw new Error("Decisão inválida");
  if (!reason?.trim()) throw new Error("Informe uma justificativa.");
  if (!OPEN_APPROVAL.includes(approval.status)) throw new Error("Solicitação já decidida");
  const decision = approval.decision
    ? s.decisions.find((d) => d.id === approval.decision && d.p === approval.p)
    : undefined;
  const hasForeign = s.decisions.some((d) => d.id === approval.decision && d.p !== approval.p);
  if (approval.decision && hasForeign) throw new Error("Decisão fora deste projeto.");
  const node = s.nodes.find((n) => n.id === approval.node && n.p === approval.p);
  // Only a delivery approval touches the node; scope and architecture verdicts do not.
  const delivery = approval.kind === DELIVERY_APPROVAL ? node : undefined;
  if (approval.kind === DELIVERY_APPROVAL && !delivery) {
    throw new Error("Etapa fora deste projeto.");
  }
  const { deliveryRevision } = approval;
  const { requireEligible, currentDeliveryRevision } = options;
  if (delivery && currentDeliveryRevision !== undefined) {
    if (!deliveryRevision || deliveryRevision !== currentDeliveryRevision) {
      throw new Error("A entrega mudou depois da solicitação.");
    }
  }
  if (delivery && status === "Aprovada" && !canApproveDelivery(s, delivery)) {
    if (requireEligible) throw new Error("A entrega ainda não pode ser aprovada.");
    return approval;
  }
  const before = approval.status;
  const at = deps.clock.nowIso();
  approval.status = status;
  approval.reason = reason.trim();
  (approval.history ??= []).push({
    at,
    by: "Diretor",
    from: before,
    to: status,
    reason: approval.reason,
    ...(deliveryRevision ? { deliveryRevision } : {}),
  });
  if (decision) applyVerdictToDecision(s, decision, approval, at);
  if (delivery) {
    if (status === "Aprovada") {
      delivery.approval = "approved";
      delivery.reviewStale = null;
    }
    if (status === "Rejeitada") delivery.approval = "rejected";
    if (status === "Revisão solicitada") {
      delivery.review = "changes_requested";
      delivery.approval = "awaiting";
    }
  }
  logEvent(
    s,
    {
      p: approval.p,
      node: approval.node,
      title: `${status} · ${approval.title}`,
      nature: "human_decision",
      entity: approval.id,
      before,
      after: status,
      reason: approval.reason,
    },
    deps,
  );
  return approval;
}

export const EVIDENCE_TYPES = [
  "Commit",
  "Pull Request",
  "Teste automatizado",
  "Relatório de auditoria",
  "Documento",
  "Captura de tela",
  "Artefato produzido",
  "Aprovação humana",
  "Resultado de validação",
];
export const VERIFICATION: Record<Verification, string> = {
  declared: "Declarada",
  imported: "Importada",
  verified: "Verificada",
};

export type EvidenceInput = Pick<Evidence, "p" | "node" | "type" | "title" | "author"> &
  Partial<Omit<Evidence, "id" | "date">>;

/**
 * Whether evidence is part of what was submitted. Older records do not say so, and among them only
 * what was registered here counts, never what an import brought.
 */
export const isSubmittedEvidence = (
  evidence: Pick<Evidence, "submitted" | "verification" | "origin" | "ci">,
): boolean => {
  if (typeof evidence.submitted === "boolean") return evidence.submitted;
  return (
    evidence.verification !== "imported" &&
    evidence.origin !== "GitHub" &&
    evidence.origin !== "GitHub Actions" &&
    evidence.ci !== true
  );
};

/** Whoever registers evidence only declares it. Verification is a separate, explicit act. */
export function addEvidence(s: HermesState, input: EvidenceInput, deps: DomainDeps): Evidence {
  if (!EVIDENCE_TYPES.includes(input.type)) throw new Error("Tipo de evidência inválido");
  if (!input.title?.trim()) throw new Error("Descreva a evidência.");
  const node = inProject(s.nodes, input.node, input.p, "Etapa fora deste projeto.");
  const evidence: Evidence = {
    origin: "Local",
    ref: "",
    criterion: null,
    doc: null,
    ...input,
    id: deps.ids.nextId("evd"),
    date: deps.clock.nowIso(),
    verification: "declared",
  };
  s.evidence.push(evidence);
  logEvent(
    s,
    {
      p: evidence.p,
      node: evidence.node,
      title: `Evidência declarada · ${evidence.title}`,
      entity: evidence.id,
    },
    deps,
  );
  if (evidence.submitted === false) {
    if (node.review === "approved" || node.approval === "approved") {
      node.reviewStale = {
        at: evidence.date ?? deps.clock.nowIso(),
        reason: "Nova evidência incidental registrada após o aceite",
        invalidated: false,
      };
    }
  } else {
    invalidateChanged(s, node, acceptanceOf(node), "Evidência acrescentada", deps);
  }
  return evidence;
}

export function verifyEvidence(
  s: HermesState,
  id: string,
  deps: DomainDeps,
  verifier = "Diretor",
): Evidence {
  const evidence = s.evidence.find((e) => e.id === id);
  if (!evidence) throw new Error("Evidência inexistente");
  const before = evidence.verification;
  if (evidence.submitted === undefined && !isSubmittedEvidence(evidence)) {
    evidence.submitted = false;
  }
  evidence.verification = "verified";
  evidence.verifiedBy = verifier;
  evidence.verifiedAt = deps.clock.nowIso();
  logEvent(
    s,
    {
      p: evidence.p,
      node: evidence.node,
      title: `Evidência verificada · ${evidence.title}`,
      nature: "human_decision",
      entity: evidence.id,
      before,
      after: "verified",
    },
    deps,
  );
  return evidence;
}

export function checkpoint(
  s: HermesState,
  projectId: string,
  label: string,
  deps: DomainDeps,
  kind = "recorded",
): Snapshot {
  const nodes = s.nodes
    .filter((node) => node.p === projectId)
    .map((raw) => {
      const node = normalizeNode(raw);
      return structuredClone({
        id: node.id,
        p: projectId,
        parent: node.parent,
        title: node.title,
        weight: node.weight,
        execution: node.execution,
        review: node.review,
        approval: node.approval,
        blocked: node.blocked,
        progress: node.progress,
        requiresReview: node.requiresReview,
        criteria: node.criteria,
      });
    });
  const metrics = progressOf({ nodes }, projectId);
  const snapshot: Snapshot = {
    id: deps.ids.nextId("snap"),
    p: projectId,
    label: label || "Checkpoint",
    date: deps.clock.nowIso(),
    kind,
    metrics: {
      execution: metrics.execution,
      completion: metrics.completion,
      done: metrics.done,
      count: metrics.count,
      blocked: metrics.blocked,
    },
    nodes,
  };
  (s.snapshots ??= []).push(snapshot);
  return snapshot;
}

export const APPROVAL_KINDS = [
  DELIVERY_APPROVAL,
  "Mudança de escopo",
  "Decisão arquitetural",
  "Resolução de inconsistência",
  "Alteração de prioridade",
  "Mudança de planejamento",
  "Aceite de risco",
  "Autorização de operação externa",
];

function required(value: string | undefined, message: string): string {
  const text = (value ?? "").trim();
  if (!text) throw new Error(message);
  return text;
}

const lines = (value: string | undefined): Array<string> =>
  (value ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

function inProject<T extends { readonly id: string; readonly p: string }>(
  list: ReadonlyArray<T> | undefined,
  id: string,
  projectId: string,
  message: string,
): T {
  const item = (list ?? []).find((x) => x.id === id && x.p === projectId);
  if (!item) throw new Error(message);
  return item;
}

export interface ApprovalInput {
  p: string;
  node: string;
  kind: string;
  title: string;
  justification: string;
  decision?: string;
  gate?: boolean;
  priority?: string;
  impact?: string;
  proposal?: string;
  alternatives?: string;
  consequences?: string;
  docs?: Array<string>;
}

export function createApproval(
  s: HermesState,
  input: ApprovalInput,
  deps: DomainDeps,
): ApprovalRequest {
  const node = inProject(s.nodes, input.node, input.p, "Etapa fora deste projeto.");
  if (!APPROVAL_KINDS.includes(input.kind)) throw new Error("Tipo de solicitação inválido.");
  const title = required(input.title, "Dê um título à solicitação.");
  const justification = required(input.justification, "Informe uma justificativa.");
  if (input.decision) {
    inProject(s.decisions, input.decision, input.p, "Decisão fora deste projeto.");
  }
  const approval: ApprovalRequest = {
    id: deps.ids.nextId("ap"),
    p: input.p,
    node: node.id,
    kind: input.kind,
    title,
    decision: input.decision || null,
    status: "Aguardando aprovação",
    reason: "",
    gate: !!input.gate,
    priority: input.priority || "Média",
    impact: input.impact || `Afeta a etapa ${node.title}`,
    created: deps.clock.nowIso().slice(0, 10),
    proposal: input.proposal?.trim() || title,
    justification,
    alternatives: lines(input.alternatives),
    consequences: input.consequences?.trim() ?? "",
    evidenceIds: [],
    docs: input.docs ?? [],
    history: [],
  };
  s.approvals.push(approval);
  if (approval.kind === DELIVERY_APPROVAL && node.approval !== "approved") {
    node.approval = "awaiting";
  }
  logEvent(
    s,
    {
      p: approval.p,
      node: approval.node,
      title: `Solicitação criada · ${title}`,
      entity: approval.id,
    },
    deps,
  );
  return approval;
}

export interface DecisionInput {
  p: string;
  node: string;
  title: string;
  category?: string;
  doc?: string;
  context?: string;
  problem?: string;
  alternatives?: string;
  rejected?: string;
  why?: string;
  consequence?: string;
  risks?: string;
  replaces?: string;
  relationTarget?: string;
  relationType?: string;
}

export function createDecision(s: HermesState, input: DecisionInput, deps: DomainDeps): Decision {
  const node = inProject(s.nodes, input.node, input.p, "Etapa fora deste projeto.");
  const title = required(input.title, "Dê um título à decisão.");
  if (input.replaces) {
    inProject(s.decisions, input.replaces, input.p, "Decisão substituída fora deste projeto.");
  }
  if (input.relationTarget) {
    inProject(
      s.decisions,
      input.relationTarget,
      input.p,
      "Decisão relacionada fora deste projeto.",
    );
  }
  const decision: Decision = {
    id: deps.ids.nextId("dec"),
    p: input.p,
    title,
    status: "Proposta",
    category: input.category?.trim() || "Operação",
    node: node.id,
    nodes: [node.id],
    doc: input.doc || null,
    date: deps.clock.nowIso().slice(0, 10),
    context: input.context?.trim() ?? "",
    problem: input.problem?.trim() ?? "",
    alternatives: lines(input.alternatives),
    rejected: lines(input.rejected),
    why: input.why?.trim() ?? "",
    consequence: input.consequence?.trim() ?? "",
    risks: lines(input.risks),
    proposer: "Diretor",
    approver: null,
    effective: null,
    evidence: [],
    replaces: input.replaces || null,
    relations:
      input.relationTarget && input.relationType
        ? [{ type: input.relationType, target: input.relationTarget }]
        : [],
  };
  s.decisions.push(decision);
  logEvent(
    s,
    {
      p: decision.p,
      node: decision.node,
      title: `Decisão proposta · ${title}`,
      entity: decision.id,
    },
    deps,
  );
  return decision;
}

const GITHUB_REF = /^([\w.-]+\/[\w.-]+#\d{1,9}|DEMO:[\w-]+)$/;
const NOTION_REF = /^(https:\/\/(www\.)?notion\.(so|site)\/[^\s"<>]+|[\w-]{8,64})$/;
const HTTPS_URL = /^https:\/\/[^\s"<>]+$/;

export interface LinkInput {
  p: string;
  node: string;
  githubRef?: string;
  notionRef?: string;
  doc?: string;
  decision?: string;
  evidence?: string;
  url?: string;
  note?: string;
}

/** Stores references only; the linked page's content is never fetched. */
export function createLink(s: HermesState, input: LinkInput, deps: DomainDeps): Link {
  inProject(s.nodes, input.node, input.p, "Etapa fora deste projeto.");
  const githubRef = (input.githubRef ?? "").trim();
  const notionRef = (input.notionRef ?? "").trim();
  const doc = (input.doc ?? "").trim();
  const decision = (input.decision ?? "").trim();
  const evidence = (input.evidence ?? "").trim();
  const url = (input.url ?? "").trim();
  if (![githubRef, notionRef, doc, decision, evidence, url].some(Boolean)) {
    throw new Error("Informe ao menos um destino para o vínculo.");
  }
  if (url && !HTTPS_URL.test(url)) throw new Error("A URL externa precisa começar com https://.");
  if (githubRef && !GITHUB_REF.test(githubRef)) {
    throw new Error("Use o formato dono/repositorio#numero.");
  }
  if (notionRef && !NOTION_REF.test(notionRef)) {
    throw new Error("Informe a URL do Notion ou o ID da página.");
  }
  if (doc) inProject(s.docs, doc, input.p, "Documento fora deste projeto.");
  if (decision) inProject(s.decisions, decision, input.p, "Decisão fora deste projeto.");
  if (evidence) inProject(s.evidence, evidence, input.p, "Evidência fora deste projeto.");
  const link: Link = {
    id: deps.ids.nextId("link"),
    p: input.p,
    node: input.node,
    githubRef,
    notionRef,
    doc,
    decision,
    evidence,
    url,
    note: (input.note ?? "").trim(),
    createdAt: deps.clock.nowIso(),
    createdBy: "Diretor",
  };
  if (notionRef) link.notionContent = "not_retrieved";
  (s.links ??= []).push(link);
  logEvent(s, { p: link.p, node: link.node, title: "Vínculo criado", entity: link.id }, deps);
  return link;
}

export function removeLink(s: HermesState, id: string, deps: DomainDeps): Link {
  const link = (s.links ?? []).find((l) => l.id === id && !l.removedAt);
  if (!link) throw new Error("Vínculo inexistente.");
  link.removedAt = deps.clock.nowIso();
  logEvent(s, { p: link.p, node: link.node, title: "Vínculo removido", entity: link.id }, deps);
  return link;
}

/** Sync preserves a block that GitHub did not set, so removing one is a justified local act. */
export function removeLegacyBlock(
  s: HermesState,
  nodeId: string,
  reason: string,
  deps: DomainDeps,
): HermesNode {
  const node = s.nodes.find((n) => n.id === nodeId);
  if (!node?.external?.connectionId || !node.blocked || node.blocked.source === "github") {
    throw new Error("Este item não tem um bloqueio sem origem no GitHub.");
  }
  const why = required(reason, "Informe por que o bloqueio pode ser removido.");
  const before = node.blocked.reason;
  node.blocked = null;
  logEvent(
    s,
    {
      p: node.p,
      node: node.id,
      title: `Bloqueio sem origem no GitHub removido · ${node.title}`,
      nature: "human_decision",
      before,
      after: "sem bloqueio",
      reason: why,
    },
    deps,
  );
  return node;
}

const CI_URL = /^https:\/\/github\.com\/[^\s"<>]+$/;

export interface CiRun {
  name: string;
  status?: string | null;
  conclusion?: string | null;
  url?: string | null;
  app?: string | null;
  completedAt?: string | null;
}

export interface CiResults {
  repository: string;
  sha: string;
  pullRequest?: number | null;
  runs: ReadonlyArray<CiRun>;
  at?: string;
}

/** A CI result is imported evidence: not an agent claim, a verification, or an approval. */
export function importCiResults(
  s: HermesState,
  nodeId: string,
  results: CiResults,
  deps: DomainDeps,
): { added: number; updated: number; skipped: number } {
  const node = s.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error("Etapa inexistente.");
  const { repository, sha, pullRequest = null, runs, at = deps.clock.nowIso() } = results;
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const run of runs) {
    const url = run.url ?? "";
    if (!CI_URL.test(url)) {
      skipped += 1;
      continue;
    }
    const state = run.conclusion || run.status || "desconhecido";
    const known = s.evidence.find((e) => e.node === node.id && e.ref === url);
    if (known) {
      if (known.externalState === state) continue;
      Object.assign(known, { externalState: state, date: run.completedAt || at });
      updated += 1;
      continue;
    }
    s.evidence.push({
      id: deps.ids.nextId("evd"),
      p: node.p,
      node: node.id,
      criterion: null,
      doc: null,
      type: "Teste automatizado",
      origin: run.app === "github-actions" ? "GitHub Actions" : "GitHub",
      author: run.app || "GitHub",
      date: run.completedAt || at,
      verification: "imported",
      ref: url,
      externalState: state,
      title: `CI · ${run.name} · ${sha.slice(0, 7)}`,
      commit: sha,
      repository,
      pullRequest,
      linked: true,
      ci: true,
      submitted: false,
    });
    added += 1;
  }
  if (added > 0 || updated > 0) {
    logEvent(
      s,
      {
        p: node.p,
        node: node.id,
        title: `Resultados de CI importados · ${added} novos, ${updated} atualizados`,
        by: "Atlas Connect",
        source: "GitHub",
        nature: "evidence_import",
        date: at,
      },
      deps,
    );
  }
  return { added, updated, skipped };
}

export function markReviewed(
  s: Pick<HermesState, "events">,
  node: HermesNode,
  deps: DomainDeps,
): void {
  if (!node.reviewStale) return;
  logEvent(
    s,
    {
      p: node.p,
      node: node.id,
      title: `Aviso de aceite desatualizado resolvido · ${node.title}`,
      nature: "human_decision",
      reason: node.reviewStale.reason,
    },
    deps,
  );
  node.reviewStale = null;
}

export interface NodePatch {
  title?: string;
  description?: string;
  weight?: number;
  priority?: number;
  due?: string | null;
  agent?: AgentReference;
  execution?: Execution;
  progress?: number | string | null;
  review?: Review;
  approval?: Approval;
  requiresReview?: boolean;
  blocked?: Blocked | null;
  criteria?: Array<Criterion>;
}

const stateSummary = (node: HermesNode): string =>
  JSON.stringify([node.execution, node.review, node.approval, !!node.blocked, node.weight]);

/** An absent description is not an empty one, here as in the hash of the delivery. */
const canonicalText = (value: string | null | undefined): string | null | undefined =>
  typeof value === "string" ? normalizeText(value) : value;

const criteriaContentChanged = (
  before: ReadonlyArray<Criterion>,
  after: ReadonlyArray<Criterion>,
): boolean =>
  before.length !== after.length ||
  before.some((old, i) => {
    const now = after[i];
    return (
      old.id !== now?.id ||
      normalizeText(old.text) !== normalizeText(now.text) ||
      old.required !== now.required
    );
  });

/** Whether a criterion that was met no longer is. One that was removed is a change of content. */
function criteriaRegressed(
  before: ReadonlyArray<Criterion>,
  after: ReadonlyArray<Criterion>,
): boolean {
  const afterById = new Map(after.map((criterion) => [criterion.id, criterion]));
  return before.some((old) => {
    const now = afterById.get(old.id);
    return old.met && now !== undefined && !now.met;
  });
}

/**
 * Names what changed in the content that an acceptance covers; planning fields do not count. Texts
 * compare as `deliveryContentHash` reads them, so both always agree on what a new delivery is.
 */
function materialChange(before: HermesNode, after: HermesNode): string | null {
  const changed: Array<string> = [];
  if (normalizeText(before.title) !== normalizeText(after.title)) changed.push("título");
  if (canonicalText(before.description) !== canonicalText(after.description)) {
    changed.push("descrição");
  }
  const oldCriteria = before.criteria ?? [];
  const newCriteria = after.criteria ?? [];
  if (criteriaContentChanged(oldCriteria, newCriteria)) changed.push("critérios");
  if (criteriaRegressed(oldCriteria, newCriteria)) changed.push("regressão de critério");
  return changed.length > 0 ? `Conteúdo alterado: ${changed.join(", ")}` : null;
}

/** A local edit, validated against the whole state before anything is written. */
export function updateNode(
  s: HermesState,
  nodeId: string,
  patch: NodePatch,
  deps: DomainDeps,
): HermesNode {
  const node = s.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error("Etapa inexistente.");
  if (node.external?.connectionId) {
    const editable = new Set([...editableFields(node), "agent"]);
    const refused = Object.keys(patch).find((field) => !editable.has(field));
    if (refused) throw new Error(`Campo mantido pelo GitHub: ${refused}`);
  }
  const before = stateSummary(node);
  const { execution, progress, ...fields } = structuredClone(patch);
  const draft: HermesNode = { ...structuredClone(node), ...fields };
  if (execution !== undefined || progress !== undefined) {
    setExecution(
      draft,
      execution ?? draft.execution,
      progress === undefined ? draft.progress : progress,
    );
  }
  const hasChildren = s.nodes.some((n) => n.parent === node.id && n.p === node.p);
  const stateChanged =
    draft.execution !== node.execution ||
    draft.review !== node.review ||
    draft.approval !== node.approval;
  if (
    !hasChildren &&
    stateChanged &&
    draft.execution !== "executed" &&
    draft.execution !== "cancelled"
  ) {
    if (draft.review === "approved") draft.review = "not_requested";
    if (draft.approval === "approved") draft.approval = "awaiting";
  }
  const [problem] = validate(
    { ...s, nodes: s.nodes.map((n) => (n.id === node.id ? draft : n)) },
    s.projects.map((project) => project.id),
  ).filter((issue) => issue.id === node.id);
  if (problem) throw new Error(problem.message);
  const reason = materialChange(node, draft);
  if (reason && (patch.review !== undefined || patch.approval !== undefined)) {
    throw new Error("Alteração material não pode combinar revisão ou aprovação no mesmo patch.");
  }
  const accepted = acceptanceOf(node);
  const reopenedExecution =
    node.execution === "executed" &&
    draft.execution !== "executed" &&
    draft.execution !== "cancelled";
  Object.assign(node, draft);
  if (reopenedExecution) clearOpenDeliveryApprovals(s, node);
  if (reason) invalidateChanged(s, node, accepted, reason, deps);
  if (node.review === "approved") markReviewed(s, node, deps);
  logEvent(
    s,
    {
      p: node.p,
      node: node.id,
      title: `Etapa atualizada · ${node.title}`,
      before,
      after: stateSummary(node),
    },
    deps,
  );
  return node;
}

export const RUN_STATES: Record<RunState, string> = {
  started: "Em execução",
  awaiting_approval: "Aguardando aprovação",
  awaiting_supervision: "Aguardando supervisão",
  paused: "Pausada",
  interrupted: "Interrompida",
  finished: "Encerrada",
};
const isRunState = (state: string): state is RunState => Object.hasOwn(RUN_STATES, state);

export const runLabel = (state: string | null | undefined): string =>
  isRunState(state ?? "") ? RUN_STATES[state as RunState] : "Estado desconhecido";

export const isOpenRun = (run: AgentRun): boolean =>
  isRunState(run.state ?? "") && run.state !== "finished" && !run.end;

/** A resumed session no longer counts as open: the work continues in its successor. */
export const isResumed = (run: AgentRun, runs: ReadonlyArray<AgentRun>): boolean =>
  runs.some((other) => other !== run && other.p === run.p && other.predecessor === run.id);

export const openRuns = (runs: ReadonlyArray<AgentRun>): Array<AgentRun> =>
  runs.filter((run) => isOpenRun(run) && !isResumed(run, runs));

export const PRESENCE = { active: "Ativa", unknown: "Desconhecida", closed: "Encerrada" };
export type Presence = keyof typeof PRESENCE;
export const PRESENCE_LIMIT_MS = 5 * 60 * 1000;

/** Whole minutes from 1 to 1440; an invalid value is refused, never replaced by the default. */
export function presenceLimitMs(minutes: string | number | null | undefined): number {
  if (minutes === undefined || minutes === null || minutes === "") return PRESENCE_LIMIT_MS;
  const text = String(minutes).trim();
  if (!/^\d{1,4}$/.test(text) || Number(text) < 1 || Number(text) > 1440) {
    throw new Error("ATLAS_PRESENCE_MINUTES aceita minutos inteiros de 1 a 1440.");
  }
  return Number(text) * 60 * 1000;
}

/** Derived from the last server-stamped signal; a signal too far in the future proves nothing. */
export function runPresence(
  run: Pick<AgentRun, "state" | "lastSignal"> | null | undefined,
  now: number | Date,
  limitMs: number = PRESENCE_LIMIT_MS,
): Presence {
  if (run?.state === "finished") return "closed";
  const signal = Date.parse(run?.lastSignal ?? "");
  const at = Number(now);
  const fresh = Number.isFinite(signal) && Number.isFinite(at) && Math.abs(at - signal) <= limitMs;
  return fresh ? "active" : "unknown";
}

const IDENTITY = /^usr-[A-Za-z0-9_-]{1,100}$/;

export type ParsedAgentReference =
  | { kind: "demo"; index: number }
  | { kind: "identity"; id: string }
  | { kind: "none" };

export function agentRef(value: unknown): ParsedAgentReference {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { kind: "demo", index: value };
  }
  if (typeof value === "string" && IDENTITY.test(value)) return { kind: "identity", id: value };
  return { kind: "none" };
}

export const AGENT_STATES = {
  registered: "Agente cadastrado",
  available: "Agente disponível",
  assigned: "Com atividade atribuída",
  ...RUN_STATES,
  waiting_review: "Aguardando revisão",
  waiting_approval: "Aguardando aprovação",
};
export type AgentStateKey = keyof typeof AGENT_STATES;

export interface AgentState {
  key: AgentStateKey;
  label: string;
  run: AgentRun | null;
  demo: boolean;
  runs: Array<AgentRun>;
  overlap: boolean;
}

// Most active first: with several open sessions, this one is the state shown.
const OPEN_ORDER: ReadonlyArray<RunState> = [
  "started",
  "awaiting_approval",
  "awaiting_supervision",
  "paused",
  "interrupted",
];

/** Without an open session, no agent is ever shown as running. */
export function agentState(
  s: StateView<"nodes">,
  agent: AgentReference,
  projectId: string,
): AgentState {
  const parents = childIndex(s.nodes);
  const mine = s.nodes
    .filter((n) => n.p === projectId && n.agent === agent && !parents.has(n.id))
    .map(normalizeNode);
  const runs = (s.agentRuns ?? [])
    .filter((run) => run.agent === agent && run.p === projectId)
    .sort((a, b) => String(b.start || "").localeCompare(String(a.start || "")));
  const open = openRuns(runs);
  const result = (key: AgentStateKey, run?: AgentRun): AgentState => ({
    key,
    label: AGENT_STATES[key],
    run: run ?? null,
    demo: !!run?.demo,
    runs: open,
    overlap: open.length > 1,
  });
  for (const state of OPEN_ORDER) {
    const run = open.find((r) => r.state === state);
    if (run) return result(state, run);
  }
  const last = runs[0];
  if (last) {
    const node = mine.find((n) => n.id === last.node);
    if (last.state === "interrupted") return result("interrupted", last);
    if (node?.execution === "executed" && !isComplete(node)) {
      if (["awaiting", "in_review"].includes(node.review)) return result("waiting_review", last);
      if (node.approval === "awaiting") return result("waiting_approval", last);
    }
    if (last.state === "finished") return result("finished", last);
  }
  if (mine.some((n) => !isComplete(n) && n.execution !== "cancelled")) return result("assigned");
  return result(s.nodes.some((n) => n.p === projectId) ? "available" : "registered");
}
