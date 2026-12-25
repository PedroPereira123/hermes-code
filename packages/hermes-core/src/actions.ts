import { agentRef, openRuns } from "./ops.ts";
import { ancestors, appendTo, childIndex, descendants, nodeIndex, progressOf } from "./progress.ts";
import type { NodeIndex } from "./progress.ts";
import { isActive, isComplete, normalizeNode } from "./states.ts";
import type { Dependency, HermesNode, StateView } from "./types.ts";

export const GROUPS = {
  ready: "Prontas para execução",
  in_progress: "Em andamento",
  waiting_deps: "Aguardando dependências",
  waiting_human: "Aguardando decisão humana",
  waiting_review: "Aguardando revisão",
  needs_data: "Aguardando dados da origem",
  blocked: "Bloqueadas",
};
export type ActionGroup = keyof typeof GROUPS;

export interface ActionItem {
  node: HermesNode;
  group: ActionGroup;
  score: number;
  reasons: Array<string>;
  unblocks: number;
  alerts: Array<string>;
}

export interface NextActions {
  groups: Record<ActionGroup, Array<ActionItem>>;
  recommended: Array<ActionItem>;
}

const DAY_MS = 864e5;

function dependencyText(dependency: Dependency, byId: NodeIndex): string {
  if (!dependency.external) {
    const from = byId.get(dependency.from);
    if (!from) return dependency.from;
    const name = from.title || dependency.from;
    if (normalizeNode(from).execution === "cancelled") {
      return `${name} (cancelada: revise a dependência)`;
    }
    return isActive(from) ? name : `${name} (fora do trabalho ativo)`;
  }
  const title = dependency.title ? `${dependency.title} · ` : "";
  const situation =
    dependency.resolution === "pending"
      ? " (externa, pendente)"
      : " (externa, situação desconhecida)";
  return title + dependency.from.replace(/^ext:/, "") + situation;
}

interface Classification {
  group: ActionGroup;
  reason: string;
}

function classifyByState(node: HermesNode, missingDocs: ReadonlyArray<string>): Classification {
  if (node.review === "changes_requested" || node.approval === "rejected") {
    return { group: "ready", reason: "Correções solicitadas" };
  }
  if (node.execution === "executed") {
    const unreviewed = node.requiresReview && node.review !== "approved";
    if (node.review === "awaiting" || node.review === "in_review" || unreviewed) {
      return { group: "waiting_review", reason: "Execução entregue; falta revisão" };
    }
    if (node.approval === "awaiting") {
      return { group: "waiting_human", reason: "Execução entregue; falta aprovação humana" };
    }
    return { group: "ready", reason: "Faltam critérios de aceite" };
  }
  if (missingDocs.length > 0) {
    return { group: "waiting_deps", reason: `Requisito indisponível: ${missingDocs.join(", ")}` };
  }
  if (node.execution === "in_progress") {
    return { group: "in_progress", reason: "Execução já iniciada" };
  }
  return { group: "ready", reason: "Sem dependências ou bloqueios registrados" };
}

function overlapAlert(s: StateView<"nodes">, projectId: string, node: HermesNode): string | null {
  if (agentRef(node.agent).kind === "none") return null;
  const runs = (s.agentRuns ?? []).filter((run) => run.p === projectId);
  const others = openRuns(runs).filter((run) => run.agent === node.agent && run.node !== node.id);
  if (others.length === 0) return null;
  const count = others.length === 1 ? "1 sessão aberta" : `${others.length} sessões abertas`;
  return `Alerta de sobreposição: o agente tem ${count} em outra atividade`;
}

const byScore = (a: ActionItem, b: ActionItem) => b.score - a.score;

/** Explains every open leaf. No critical path: the data has no durations. */
export function nextActions(
  s: StateView<"nodes">,
  projectId: string,
  now: number | Date,
): NextActions {
  const nowMs = Number(now);
  const index = childIndex(s.nodes);
  const byId = nodeIndex(s.nodes);
  // Adjacency is built once: scanning edges per node would cost nodes times dependencies.
  const incoming = new Map<string, Array<Dependency>>();
  const outgoing = new Map<string, Array<Dependency>>();
  for (const dependency of s.dependencies ?? []) {
    appendTo(incoming, dependency.to, dependency);
    appendTo(outgoing, dependency.from, dependency);
  }
  const groups: Record<ActionGroup, Array<ActionItem>> = {
    ready: [],
    in_progress: [],
    waiting_deps: [],
    waiting_human: [],
    waiting_review: [],
    needs_data: [],
    blocked: [],
  };
  const memo = new Map<string, boolean>();
  const groupDone = (id: string): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const { complete } = progressOf(s, id, index, byId);
    memo.set(id, complete);
    return complete;
  };
  const satisfied = (dependency: Dependency): boolean => {
    if (dependency.external) return dependency.resolved === true;
    const from = byId.get(dependency.from);
    if (!from) return false;
    return index.has(dependency.from) ? groupDone(dependency.from) : isComplete(from);
  };
  const impact = (ids: ReadonlyArray<string>): number => {
    const seen = new Set<string>();
    const queue = [...ids];
    for (let from = queue.pop(); from !== undefined; from = queue.pop()) {
      for (const { to } of outgoing.get(from) ?? []) {
        if (seen.has(to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    return seen.size;
  };
  const closed = (s.projects ?? []).some((project) => project.id === projectId && project.closed);
  for (const raw of closed ? [] : s.nodes) {
    if (raw.p !== projectId || index.has(raw.id)) continue;
    const node = normalizeNode(raw);
    const chain = ancestors(s, node.id, byId);
    if (!isActive(node) || isComplete(node)) continue;
    if (chain.some((a) => normalizeNode(a).execution === "cancelled")) continue;
    // A leaf also inherits the dependencies of every group above it.
    const scope = chain.map((a) => a.id);
    const unmet = scope.flatMap((id) => incoming.get(id) ?? []).filter((d) => !satisfied(d));
    const missingDocs = (node.requires ?? []).filter(
      (id) => !(s.docs ?? []).some((doc) => doc.id === id && doc.available !== false),
    );
    const pending = (s.approvals ?? []).find(
      (a) => a.node === node.id && a.gate && a.status === "Aguardando aprovação",
    );
    const blockedUp = chain.find((a) => a.blocked);
    // Stale data, or a Status with no mapping, cannot support a recommendation.
    const missingData =
      chain.some((a) => a.sync?.state === "stale") ||
      (!!node.external?.connectionId &&
        node.execution === "not_started" &&
        !Number.isFinite(node.progress));
    let found: Classification;
    if (blockedUp) {
      const reason = blockedUp.blocked?.reason || "sem motivo registrado";
      found = { group: "blocked", reason: `Bloqueio: ${reason}` };
    } else if (unmet.length > 0) {
      const names = new Set(unmet.map((d) => dependencyText(d, byId)));
      found = { group: "waiting_deps", reason: `Depende de ${[...names].join(", ")}` };
    } else if (pending) {
      found = { group: "waiting_human", reason: `Decisão pendente: ${pending.title}` };
    } else if (missingData) {
      found = {
        group: "needs_data",
        reason: "Dados incompletos ou desatualizados: sincronize e confira o mapeamento de status",
      };
    } else found = classifyByState(node, missingDocs);

    const { group } = found;
    const reasons = [found.reason];
    const unblocks = impact(scope);
    const priority = node.priority || 3;
    let score = (5 - priority) * 10 + unblocks * 3 + (group === "in_progress" ? 8 : 0);
    if (priority < 3) reasons.push(`Prioridade ${priority}`);
    if (node.due) {
      const days = Math.ceil((Date.parse(node.due) - nowMs) / DAY_MS);
      score += days < 0 ? 30 : Math.max(0, 14 - days);
      reasons.push(days < 0 ? `Prazo vencido em ${node.due}` : `Prazo em ${node.due}`);
    }
    if (unblocks > 0) {
      reasons.push(`Libera ${unblocks}${unblocks === 1 ? " atividade" : " atividades"}`);
    }
    const alert = overlapAlert(s, projectId, node);
    const alerts = alert ? [alert] : [];
    reasons.push(...alerts);
    groups[group].push({ node: raw, group, score, reasons, unblocks, alerts });
  }
  for (const list of Object.values(groups)) list.sort(byScore);
  return { groups, recommended: [...groups.in_progress, ...groups.ready].sort(byScore) };
}

export function scopedActions(
  s: StateView<"nodes">,
  projectId: string,
  id: string,
  now: number | Date,
): Array<ActionItem> {
  const { recommended } = nextActions(s, projectId, now);
  if (id === projectId) return recommended;
  const ids = new Set([id, ...descendants(s, id).map((node) => node.id)]);
  return recommended.filter((item) => ids.has(item.node.id));
}
