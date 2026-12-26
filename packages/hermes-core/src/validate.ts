import { appendTo } from "./progress.ts";
import { APPROVAL, EXECUTION, REVIEW, normalizeNode } from "./states.ts";
import { supervisionIssues, type DomainIssue } from "./supervision.ts";
import type { AgentRun, HermesNode, StateView } from "./types.ts";

type AddIssue = (code: string, id: string, message: string) => void;

interface Edge {
  readonly from: string;
  readonly to: string;
}

/** Removes every item that waits for nothing; whatever remains is in a cycle or behind one. */
export function cyclic(edges: ReadonlyArray<Edge>): boolean {
  const next = new Map<string, Array<string>>();
  const waiting = new Map<string, number>();
  for (const { from, to } of edges) {
    appendTo(next, from, to);
    waiting.set(from, waiting.get(from) ?? 0);
    waiting.set(to, (waiting.get(to) ?? 0) + 1);
  }
  const free = [...waiting.keys()].filter((id) => waiting.get(id) === 0);
  let removed = 0;
  for (let id = free.pop(); id !== undefined; id = free.pop()) {
    removed += 1;
    for (const to of next.get(id) ?? []) {
      const left = (waiting.get(to) ?? 0) - 1;
      waiting.set(to, left);
      if (left === 0) free.push(to);
    }
  }
  return removed < waiting.size;
}

const startOf = (id: string) => `start:${id}`;
const endOf = (id: string) => `end:${id}`;

/**
 * A group ends after its children end, and they start only after it may start, because a leaf
 * inherits the dependencies of its groups. A single point per item would miss the second rule.
 */
function orderEdges(
  nodes: ReadonlyMap<string, HermesNode>,
  dependencies: ReadonlyArray<Edge>,
  inHierarchyCycle: ReadonlySet<string>,
): Array<Edge> {
  const edges = dependencies.map(({ from, to }) => ({ from: endOf(from), to: startOf(to) }));
  for (const { id, parent } of nodes.values()) {
    edges.push({ from: startOf(id), to: endOf(id) });
    if (!nodes.has(parent) || inHierarchyCycle.has(id)) continue;
    edges.push({ from: startOf(parent), to: startOf(id) }, { from: endOf(id), to: endOf(parent) });
  }
  return edges;
}

const RESUMABLE = ["paused", "interrupted", "finished"];
const present = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";
const runKey = (projectId: string, id: string) => `${projectId}\u0000${id}`;

function predecessorProblem(
  run: AgentRun,
  predecessor: string,
  previous: AgentRun | undefined,
  existsElsewhere: boolean,
): readonly [code: string, message: string] | null {
  if (predecessor === run.id) {
    return ["invalid-predecessor", "A sessão não pode ser predecessora de si mesma"];
  }
  if (!previous) {
    return existsElsewhere
      ? ["invalid-predecessor", "Sessão predecessora de outro projeto"]
      : ["missing-ref", `Sessão predecessora inexistente: ${predecessor}`];
  }
  if (present(run.ownerAccount) && previous.ownerAccount !== run.ownerAccount) {
    return [
      "invalid-predecessor",
      "Sessão predecessora de outra conta: a retomada exige o mesmo dono",
    ];
  }
  if (!RESUMABLE.includes(previous.state)) {
    return [
      "invalid-predecessor",
      "Sessão predecessora ainda aberta: precisa estar pausada, interrompida ou encerrada",
    ];
  }
  return null;
}

/** Resuming is linear: same project and owner, no cycles, and at most one direct successor. */
function runIssues(s: StateView<never>, add: AddIssue): void {
  const runs = s.agentRuns ?? [];
  const here = new Map(runs.map((run) => [runKey(run.p, run.id), run]));
  const anywhere = new Set(runs.map((run) => run.id));
  const successors = new Map<AgentRun, Array<AgentRun>>();
  for (const run of runs) {
    if (!present(run.predecessor)) continue;
    const previous = here.get(runKey(run.p, run.predecessor));
    const problem = predecessorProblem(
      run,
      run.predecessor,
      previous,
      anywhere.has(run.predecessor),
    );
    if (problem) add(problem[0], run.id, problem[1]);
    if (previous && previous !== run) appendTo(successors, previous, run);
  }
  for (const [previous, list] of successors) {
    if (list.length < 2) continue;
    for (const run of list) {
      add(
        "invalid-predecessor",
        run.id,
        `Sessão predecessora já tem outra sucessora: ${previous.id} (a retomada é linear)`,
      );
    }
  }
  // A session has at most one predecessor, so following the chain finds every cycle.
  const done = new Set<AgentRun>();
  for (const start of runs) {
    const path: Array<AgentRun> = [];
    const onPath = new Set<AgentRun>();
    let current: AgentRun | undefined = start;
    while (current && !done.has(current) && !onPath.has(current)) {
      path.push(current);
      onPath.add(current);
      const predecessor: string | null | undefined = current.predecessor;
      current =
        present(predecessor) && predecessor !== current.id
          ? here.get(runKey(current.p, predecessor))
          : undefined;
    }
    if (current && onPath.has(current)) {
      for (const run of path.slice(path.indexOf(current))) {
        add(
          "predecessor-cycle",
          run.id,
          "Ciclo na cadeia de retomada: a sessão volta a ser predecessora de si mesma por outras sessões",
        );
      }
    }
    for (const run of path) done.add(run);
  }
  for (const entry of s.learningLog ?? []) {
    if (!present(entry.curation)) {
      add("invalid-state", entry.id, "Learning Log sem estado de curadoria");
    }
    if (!entry.run) {
      add("missing-ref", entry.id, "Learning Log sem sessão");
      continue;
    }
    if (here.has(runKey(entry.p, entry.run))) continue;
    if (anywhere.has(entry.run)) {
      add("invalid-learning-run", entry.id, "Learning Log cita sessão de outro projeto");
    } else {
      add("missing-ref", entry.id, `Learning Log cita sessão inexistente: ${entry.run}`);
    }
  }
}

function duplicateIssues(s: StateView<"nodes">, add: AddIssue): void {
  for (const key of ["nodes", "docs", "decisions", "approvals", "evidence", "events"] as const) {
    const seen = new Set<string>();
    for (const record of s[key] ?? []) {
      if (record.id === undefined) continue;
      if (seen.has(record.id)) add("duplicate-id", record.id, `ID repetido em ${key}`);
      seen.add(record.id);
    }
  }
}

/** Evidence names a criterion by its ID inside the node, so two equal ones would be ambiguous. */
function criterionIssues(
  s: StateView<"nodes">,
  nodes: ReadonlyMap<string, HermesNode>,
  add: AddIssue,
) {
  for (const { id, criteria = [] } of s.nodes) {
    if (new Set(criteria.map((criterion) => criterion.id)).size < criteria.length) {
      add("duplicate-id", id, "Critério repetido na etapa");
    }
  }
  for (const { id, node, criterion } of s.evidence ?? []) {
    if (!present(criterion)) continue;
    if (nodes.get(node)?.criteria?.some((known) => known.id === criterion)) continue;
    add("missing-ref", id, `Evidência cita critério inexistente: ${criterion}`);
  }
}

function nodeStateIssues(raw: HermesNode, hasChildren: boolean, add: AddIssue): void {
  const node = normalizeNode(raw);
  if (!EXECUTION[node.execution] || !REVIEW[node.review] || !APPROVAL[node.approval]) {
    add("invalid-state", node.id, "Estado desconhecido");
  }
  const accepted = node.review === "approved" || node.approval === "approved";
  if (!hasChildren && node.execution !== "executed" && node.execution !== "cancelled" && accepted) {
    add("invalid-state", node.id, "Aceite sem execução concluída");
  }
  if (node.execution === "not_started" && (node.progress ?? 0) > 0) {
    add("invalid-state", node.id, "Progresso em atividade não iniciada");
  }
  if (node.progress !== null && !(node.progress >= 0 && node.progress <= 100)) {
    add("invalid-state", node.id, "Progresso fora de 0–100");
  }
}

/** An empty list means the model is sound. */
export function validate(
  s: StateView<"nodes">,
  projectIds: ReadonlyArray<string>,
): Array<DomainIssue> {
  const issues: Array<DomainIssue> = [];
  const add: AddIssue = (code, id, message) => {
    issues.push({ code, id, message });
  };
  const projects = new Set(projectIds);
  const nodes = new Map<string, HermesNode>();
  duplicateIssues(s, add);
  const external = new Set<string>();
  for (const node of s.nodes) {
    nodes.set(node.id, node);
    if (!projects.has(node.p)) add("missing-ref", node.id, `Projeto inexistente: ${node.p}`);
    const ref = node.external?.nodeId;
    if (!ref) continue;
    const key = `${node.p}|${ref}`;
    if (external.has(key)) add("duplicate-external", node.id, `Registro externo repetido: ${ref}`);
    external.add(key);
  }
  const inHierarchyCycle = new Set<string>();
  const parents = new Set(s.nodes.map((node) => node.parent));
  for (const raw of s.nodes) {
    const parent = nodes.get(raw.parent);
    if (!parent && raw.parent !== raw.p) {
      const code = projects.has(raw.parent) ? "cross-project" : "missing-ref";
      add(code, raw.id, `Pai inválido: ${raw.parent}`);
    }
    if (parent && parent.p !== raw.p) {
      add("cross-project", raw.id, "Pai pertence a outro projeto");
    }
    if (!(Number.isFinite(raw.weight) && raw.weight > 0)) {
      add("invalid-weight", raw.id, "Peso deve ser maior que zero");
    }
    nodeStateIssues(raw, parents.has(raw.id), add);
    const path = new Set<string>();
    for (let node: HermesNode | undefined = raw; node; node = nodes.get(node.parent)) {
      if (path.has(node.id)) {
        add("hierarchy-cycle", raw.id, "Ciclo hierárquico");
        inHierarchyCycle.add(raw.id);
        break;
      }
      path.add(node.id);
    }
  }
  const internal = (s.dependencies ?? []).filter((dependency) => !dependency.external);
  for (const { from, to } of internal) {
    const source = nodes.get(from);
    const target = nodes.get(to);
    if (!source || !target) {
      add("missing-ref", `${from}>${to}`, "Dependência aponta para nó inexistente");
    } else if (source.p !== target.p) {
      add("cross-project", `${from}>${to}`, "Dependência entre projetos");
    }
  }
  if (cyclic(orderEdges(nodes, internal, inHierarchyCycle))) {
    add("dependency-cycle", "", "Dependência circular");
  }
  runIssues(s, add);
  const related = (
    item: { readonly id: string; readonly p: string },
    ids: ReadonlyArray<string>,
    label: string,
  ) => {
    for (const id of ids) {
      if (!id) continue;
      const node = nodes.get(id);
      if (!node) add("missing-ref", item.id, `${label} cita nó inexistente: ${id}`);
      else if (node.p !== item.p) {
        add("cross-project", item.id, `${label} cita nó de outro projeto`);
      }
    }
  };
  for (const doc of s.docs ?? []) related(doc, doc.nodes ?? [], "Documento");
  for (const decision of s.decisions ?? []) related(decision, decision.nodes ?? [], "Decisão");
  for (const approval of s.approvals ?? []) {
    related(approval, [approval.node], "Aprovação");
    const known = (s.decisions ?? []).some(
      (decision) => decision.id === approval.decision && decision.p === approval.p,
    );
    if (approval.decision && !known) add("missing-ref", approval.id, "Decisão inexistente");
  }
  for (const link of s.links ?? []) related(link, [link.node], "Vínculo");
  for (const evidence of s.evidence ?? []) {
    related(evidence, [evidence.node], "Evidência");
    const known = (s.docs ?? []).some((doc) => doc.id === evidence.doc && doc.p === evidence.p);
    if (evidence.doc && !known) {
      add("missing-ref", evidence.id, "Documento de evidência inexistente");
    }
  }
  criterionIssues(s, nodes, add);
  issues.push(...supervisionIssues(s));
  return issues;
}
