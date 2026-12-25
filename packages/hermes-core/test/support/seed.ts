import { checkpoint } from "../../src/ops.ts";
import { VERSION } from "../../src/store.ts";
import type { AgentRun, HermesEvent, HermesNode, HermesState } from "../../src/types.ts";
import { sheet, writeDoc, type ProjectId } from "./content.ts";
import { must } from "./must.ts";
import { createTestDeps } from "./testPorts.ts";

interface TreeBranch extends ReadonlyArray<Tree> {
  readonly 0: string;
}
type Tree = string | TreeBranch;

const AGENTS = ["Vega", "Nexus", "Argus", "Iris", "Kepler"];
const agentName = (index: unknown): string => must(AGENTS[Number(index)], "agent");

interface DemoProject {
  id: ProjectId;
  name: string;
  type: string;
  description: string;
  color: string;
  code: string;
  team: Array<number>;
  milestone: string;
  tree: Array<Tree>;
  leafValues: Array<number>;
  proposal: string;
  adopted: string;
  retired: string;
  approvalKind: string;
}

const PROJECTS: Array<DemoProject> = [
  {
    id: "atlas",
    name: "Atlas ERP",
    type: "Sistema empresarial",
    description: "Gestão integrada de operações, finanças e pessoas.",
    color: "#60e1b8",
    code: "AT",
    team: [0, 1, 2],
    milestone: "Planejamento",
    tree: [
      [
        "Planejamento",
        [
          "PRD",
          [
            "Entrevista de requisitos",
            ["Rodada 01", "Q01 — Objetivos", "Q02 — Escopo", "Q03 — Restrições"],
            ["Rodada 02", "Q04 — Regras de negócio", "Q05 — Permissões"],
          ],
          "Auditoria",
          "Reauditoria",
        ],
        "Arquitetura",
      ],
      ["Design", "Fluxos de navegação", "Biblioteca de componentes"],
      ["MVP", "Front-end", "Back-end", "Testes integrados"],
      ["Segurança", "Revisão de acessos"],
      ["Publicação", "Homologação"],
    ],
    leafValues: [100, 100, 100, 100, 100, 100, 100, 100, 100, 70, 55, 20, 0, 0, 0],
    proposal: "Separar cadastro e aprovação",
    adopted: "Adotar módulos independentes",
    retired: "Manter um módulo único",
    approvalKind: "Decisão arquitetural",
  },
  {
    id: "orion",
    name: "Orion",
    type: "Inteligência artificial",
    description: "Inteligência contextual para agentes autônomos.",
    color: "#b4a0f4",
    code: "OR",
    team: [1, 2, 4],
    milestone: "Descoberta",
    tree: [
      ["Descoberta", "Corpus inicial", "Taxonomia"],
      ["Treinamento", ["Avaliação", "Precisão", "Recuperação"], "Ajuste fino"],
      ["Piloto", "Sessões assistidas", "Parecer final"],
    ],
    leafValues: [100, 100, 100, 65, 30, 0, 0],
    proposal: "Fixar o corpus de avaliação",
    adopted: "Versionar os experimentos",
    retired: "Avaliar sem versionamento",
    approvalKind: "Aceite de risco",
  },
  {
    id: "alexandria",
    name: "Alexandria",
    type: "Plataforma de conhecimento",
    description: "Organização e descoberta de conhecimento coletivo.",
    color: "#7cbaf3",
    code: "AX",
    team: [3, 0],
    milestone: "Curadoria",
    tree: [
      ["Curadoria", "Inventário", "Seleção editorial"],
      ["Catalogação", "Índice temático", "Vocabulário controlado"],
      ["Publicação editorial", "Revisão do catálogo", "Liberação"],
    ],
    leafValues: [100, 100, 100, 100, 100, 0],
    proposal: "Validar o vocabulário editorial",
    adopted: "Preservar a autoria",
    retired: "Usar autoria coletiva",
    approvalKind: "Aprovação de entrega",
  },
  {
    id: "horizon",
    name: "Horizon",
    type: "Pesquisa e desenvolvimento",
    description: "Pesquisa aplicada e validação de novas tecnologias.",
    color: "#f0b379",
    code: "HZ",
    team: [4, 2],
    milestone: "Hipótese",
    tree: [
      ["Hipótese", "Revisão bibliográfica", "Protocolo"],
      ["Experimento", ["Bancada", "Calibração", "Coleta de amostras"], "Análise comparativa"],
      ["Síntese", "Relatório de resultados"],
    ],
    leafValues: [100, 100, 55, 0, 0, 0],
    proposal: "Recalibrar a bancada",
    adopted: "Isolar o grupo de controle",
    retired: "Usar uma única amostra",
    approvalKind: "Resolução de inconsistência",
  },
];

const DOCUMENTS: Array<[category: string, title: string]> = [
  ["Visão e estratégia", "Visão do projeto"],
  ["PRD", "Especificação de produto"],
  ["Requisitos", "Matriz de requisitos"],
  ["Regras de negócio", "Regras de operação"],
  ["Arquitetura", "Arquitetura de referência"],
  ["Design system", "Biblioteca visual"],
  ["Pesquisa", "Caderno de pesquisa"],
  ["Especificações técnicas", "Contrato técnico"],
  ["Auditorias", "Parecer de auditoria"],
  ["Backlog de validação", "Plano de validação"],
  ["Decisões", "Decisões de projeto"],
  ["Testes e evidências", "Evidências de aceite"],
  ["Changelog", "Registro de versões"],
  ["Handoff entre agentes", "Contexto de transferência"],
  ["Entrevistas e levantamentos de requisitos", "Entrevista de requisitos"],
  ["Perguntas e respostas", "Perguntas e respostas"],
  ["Hipóteses descartadas", "Hipóteses descartadas"],
  ["Questões abertas", "Questões abertas"],
  ["Mudanças de escopo", "Mudanças de escopo"],
  ["Retrospectivas", "Retrospectiva"],
  ["Relatórios de progresso", "Relatório de progresso"],
  ["Documentação de integrações", "Integrações da demonstração"],
  ["Registros de experimentos", "Registro de experimento"],
  ["Incidentes e lições aprendidas", "Incidente e lição"],
];

export const emptyState = (): HermesState => ({
  version: VERSION,
  projects: [],
  nodes: [],
  docs: [],
  decisions: [],
  events: [],
  approvals: [],
  dependencies: [],
  evidence: [],
  integrations: [],
  milestones: [],
  agentRuns: [],
  snapshots: [],
  links: [],
  syncRuns: [],
  connections: [],
  presets: [],
  supervision: [],
  learningLog: [],
});

function executionOf(progress: number): HermesNode["execution"] {
  if (progress === 100) return "executed";
  return progress > 0 ? "in_progress" : "not_started";
}

/** Returns a function that adds a tree and answers its root's ID, numbered in depth-first order. */
function nodeBuilder(s: HermesState, project: DemoProject) {
  const { id: p, name, team } = project;
  let leaf = 0;
  let index = 0;
  return function build(item: Tree, parent: string): string {
    const title = typeof item === "string" ? item : item[0];
    const children = typeof item === "string" ? [] : item.slice(1);
    index += 1;
    const id = `${p}-${index}`;
    const isLeaf = children.length === 0;
    const progress = isLeaf ? (project.leafValues[leaf++] ?? 0) : 0;
    const subject = title.toLowerCase();
    s.nodes.push({
      id,
      p,
      parent,
      title,
      progress,
      execution: executionOf(progress),
      review: "not_requested",
      approval: "not_required",
      blocked: null,
      requiresReview: false,
      criteria: isLeaf
        ? [
            {
              id: `${id}-c1`,
              text: `Resultado de ${subject} registrado com evidência`,
              met: progress === 100,
            },
          ]
        : [],
      priority: 3,
      due: null,
      weight: 1,
      agent: must(team[(index - 1) % team.length]),
      description: isLeaf
        ? `Validar ${subject} conforme os requisitos de ${name}.`
        : `Organiza as entregas de ${subject} para ${name}.`,
      external: {
        issueId: `DEMO-${index}`,
        parentIssueId: parent,
        milestoneId: `${p}-M1`,
        repositoryId: `repo-${p}`,
        githubProjectId: `gh-${p}`,
      },
    });
    for (const child of children) build(child, id);
    return id;
  };
}

function addProject(s: HermesState, project: DemoProject, i: number): void {
  const { id: p, name, team, proposal, adopted } = project;
  s.projects.push({
    id: p,
    name,
    type: project.type,
    description: project.description,
    color: project.color,
    code: project.code,
    team: [...team],
    origin: "demo",
  });
  const build = nodeBuilder(s, project);
  const phases = project.tree.map((tree) => build(tree, p));
  // New nodes come after the original ones, so existing IDs are not renumbered.
  if (p === "atlas") {
    const review = must(s.nodes.find((n) => n.p === p && n.title === "Reauditoria"));
    Object.assign(review, { criteria: [], progress: 0, execution: "in_progress" });
    for (const [title, progress] of [
      ["Validação", 100],
      ["Parecer revisado", 0],
    ] as const) {
      const id = build(title, review.id);
      const added = must(s.nodes.find((n) => n.id === id));
      added.progress = progress;
      added.execution = executionOf(progress);
      must(added.criteria?.[0]).met = progress === 100;
    }
  }
  const nodes = s.nodes.filter((n) => n.p === p);
  const leaves = nodes.filter((n) => !nodes.some((child) => child.parent === n.id));
  const open = leaves.filter((n) => (n.progress ?? 0) < 100);
  const last = must(leaves.at(-1));
  const focus = open[0] ?? last;
  focus.priority = 1;
  focus.due = `2026-12-0${3 + i}`;
  if (open[1]) open[1].priority = 2;
  if (p === "alexandria") {
    Object.assign(focus, { execution: "executed", progress: 100, review: "awaiting" });
    must(focus.criteria?.[0]).met = true;
  }
  if (p === "horizon") focus.blocked = { reason: "Calibração de referência ainda não conferida" };
  else Object.assign(focus, { requiresReview: true, approval: "awaiting" });
  s.dependencies.push({ from: focus === last ? must(leaves.at(-2)).id : focus.id, to: last.id });
  if (open.length > 3) s.dependencies.push({ from: must(open[1]).id, to: must(open[3]).id });

  const done = leaves.find((n) => n.execution === "executed") ?? focus;
  const firstPhase = must(phases[0]);
  const secondPhase = must(phases[1]);
  const second = must(nodes[1]).id;
  const third = must(nodes[2]).id;
  const byTitle = (title: string) => nodes.find((n) => n.title === title)?.id;
  const targets = [
    firstPhase,
    second,
    third,
    second,
    byTitle("Arquitetura") ?? secondPhase,
    secondPhase,
    third,
    secondPhase,
    focus.id,
    focus.id,
    focus.id,
    done.id,
    firstPhase,
    focus.id,
    byTitle("Entrevista de requisitos") ?? second,
    byTitle("Rodada 01") ?? third,
    firstPhase,
    focus.id,
    firstPhase,
    firstPhase,
    firstPhase,
    secondPhase,
    done.id,
    focus.id,
  ];
  const documentRefs: Record<number, Array<string>> = {
    1: [`${p}-doc2`, `${p}-doc3`],
    8: [`${p}-doc2`, `${p}-doc11`],
    13: [`${p}-doc8`, `${p}-doc17`],
  };
  DOCUMENTS.forEach(([category, baseTitle], j) => {
    const id = `${p}-doc${j}`;
    const fromNotion = j % 3 !== 0;
    const version = `1.${j % 3}`;
    const updated = `2026-11-${20 + (j % 10)}`;
    let title = baseTitle;
    if (j === 0) title = `${name} — visão do projeto`;
    if (j >= 14) title = `${baseTitle} · ${name}`;
    const related = [must(targets[j])];
    if (j === 1) related.push(third);
    if (j === 8 || j === 13) related.push(focus.parent === p ? focus.id : focus.parent);
    s.docs.push({
      id,
      p,
      title,
      category,
      cat: category,
      source: fromNotion ? "Notion" : "GitHub",
      version,
      author: must(team[j % team.length]),
      created: "2026-11-15",
      updated,
      nodes: [...new Set(related)],
      status: j === 8 ? "Em revisão" : "Publicado",
      origin: "demo",
      available: true,
      revisions: fromNotion
        ? [
            { version, date: updated, note: "Revisão demonstrativa atual" },
            { version: "1.0", date: "2026-11-15", note: "Publicação inicial demonstrativa" },
          ]
        : [],
      refs: documentRefs[j] ?? [],
      ref: {
        notionPageId: fromNotion ? `demo-page-${p}${j}` : null,
        url: `#/${p}/source/${id}`,
      },
      summary: `${category} de ${name} (conteúdo fictício).`,
      content: writeDoc(p, category, title, { name, focus: focus.title, decision: adopted }),
    });
  });

  const facts = sheet(p);
  [proposal, adopted].forEach((title, j) => {
    s.decisions.push({
      id: `${p}-adr${j}`,
      p,
      title,
      status: j ? "Aprovada" : "Em análise",
      category: j ? "Arquitetura" : "Operação",
      node: focus.id,
      nodes: [...new Set([focus.id, focus.parent].filter((id) => id !== p))],
      doc: `${p}-doc${j ? 4 : 8}`,
      date: "2026-11-29",
      context: focus.description ?? "",
      problem: facts.problem,
      alternatives: ["Manter o procedimento atual", title],
      rejected: [facts.dropped],
      why: "Permite validar o resultado em uma amostra controlada e registrar evidências antes da entrega.",
      consequence: "A próxima entrega requer uma revisão registrada.",
      risks: [must(facts.risks[j])[0]],
      proposer: `${agentName(team[0])} (demonstrativo)`,
      approver: j ? "Diretor (demonstrativo)" : null,
      effective: j ? "2026-11-29" : null,
      evidence: [],
      relations: j ? [] : [{ type: "Depende de", target: `${p}-adr1` }],
    });
  });
  const current = must(s.decisions.at(-1));
  s.decisions.push({
    ...structuredClone(current),
    id: `${p}-adr-old`,
    title: project.retired,
    status: "Substituída",
    date: "2026-11-17",
    effective: "2026-11-17",
    supersededBy: current.id,
    relations: [],
  });
  current.replaces = `${p}-adr-old`;

  s.approvals.push({
    id: `${p}-ap`,
    p,
    title: proposal,
    node: focus.id,
    decision: `${p}-adr0`,
    status: "Aguardando aprovação",
    reason: "",
    kind: project.approvalKind,
    gate: false,
    priority: p === "horizon" ? "Alta" : "Média",
    impact: `Afeta a etapa ${focus.title}`,
    created: `2026-11-2${5 + i}`,
    proposal: `${proposal}.`,
    justification: "Reduz a incerteza antes da entrega.",
    alternatives: ["Manter o procedimento atual"],
    consequences: "A próxima entrega passa a exigir revisão registrada.",
    evidenceIds: [],
    docs: [`${p}-doc8`],
    history: [],
  });
  if (p === "atlas" || p === "orion") {
    const title = p === "orion" ? "Reordenar lotes do piloto" : "Priorizar homologação por módulo";
    s.decisions.push({
      ...structuredClone(current),
      id: `${p}-change`,
      title,
      status: "Proposta",
      replaces: null,
      category: "Estratégia",
      approver: null,
      effective: null,
      relations: [{ type: "Deriva de", target: current.id }],
    });
    s.approvals.push({
      ...structuredClone(must(s.approvals.at(-1))),
      id: `${p}-ap2`,
      title,
      decision: `${p}-change`,
      kind: p === "orion" ? "Mudança de planejamento" : "Mudança de escopo",
      priority: "Baixa",
      proposal: `${title}.`,
    });
  }

  for (const node of leaves) {
    if (node.execution !== "executed" || node === focus) continue;
    s.evidence.push({
      id: `${node.id}-evd`,
      p,
      node: node.id,
      criterion: `${node.id}-c1`,
      type: "Documento",
      origin: "Demonstração",
      author: agentName(node.agent),
      date: "2026-11-28",
      ref: "",
      verification: "declared",
      title: `Checklist registrado · ${node.title}`,
      doc: `${p}-doc11`,
    });
  }
  s.milestones.push({
    id: `${p}-M1`,
    p,
    title: `Marco 1 · ${project.milestone}`,
    node: firstPhase,
    approval: p === "alexandria" ? "approved" : "awaiting",
  });

  const addEvent = (
    event: Pick<HermesEvent, "title" | "by" | "source" | "nature" | "date">,
    node = focus.id,
  ) => {
    const ai = event.nature === "ai_suggestion";
    s.events.push({ id: `${p}-ev${s.events.length}`, p, node, ai, demo: true, ...event });
  };
  const recent: Array<Pick<HermesEvent, "title" | "by" | "source" | "nature">> = [
    { title: "Documento atualizado", by: "Iris", source: "Notion", nature: "sync" },
    { title: "Pull request revisado", by: "Nexus", source: "GitHub", nature: "agent_claim" },
    { title: "Recomendação de revisão", by: "Argus", source: "Local", nature: "ai_suggestion" },
    { title: "Etapa criada", by: "Vega", source: "GitHub", nature: "operation" },
  ];
  recent.forEach((event, j) => {
    addEvent({ ...event, date: `2026-11-${30 - j}T${12 + i}:24:00Z` });
  });
  const older = [
    "Alteração de escopo",
    "Conclusão de tarefa",
    "Auditoria de requisitos",
    "Correção de referência",
    "Alteração de prioridade",
    "Bloqueio registrado",
    "Commit de implementação",
    "Handoff entre agentes",
    "Decisão aprovada",
  ];
  const natures: Record<string, HermesEvent["nature"]> = {
    "Commit de implementação": "evidence_import",
    "Decisão aprovada": "human_decision",
  };
  older.forEach((title, j) => {
    addEvent(
      {
        title,
        by: agentName(team[j % team.length]),
        source: title === "Commit de implementação" ? "GitHub" : "Local",
        nature: natures[title] ?? "fact",
        date: `2026-11-${23 - j}T14:00:00Z`,
      },
      title === "Conclusão de tarefa" ? done.id : focus.id,
    );
  });

  const addRun = (
    node: HermesNode,
    run: Pick<AgentRun, "state" | "start" | "end"> & Partial<AgentRun>,
  ) => {
    s.agentRuns.push({
      id: `${p}-run${s.agentRuns.length}`,
      demo: true,
      agent: node.agent ?? null,
      p,
      node: node.id,
      objective: `Avançar ${node.title.toLowerCase()}`,
      context: [`${p}-doc13`],
      actions: ["Leitura do handoff demonstrativo"],
      artifacts: [],
      errors: [],
      evidence: [],
      handoff: `${p}-doc13`,
      ...run,
    });
  };
  addRun(done, {
    state: "finished",
    start: "2026-11-27T09:00:00Z",
    end: "2026-11-27T11:00:00Z",
    actions: ["Checklist registrado"],
    evidence: [`${done.id}-evd`],
  });
  if (focus.blocked) {
    addRun(focus, {
      state: "interrupted",
      start: "2026-11-29T09:00:00Z",
      end: "2026-11-29T09:40:00Z",
      errors: [must(focus.blocked.reason)],
    });
  } else {
    const finished = p === "alexandria";
    addRun(focus, {
      state: finished ? "finished" : "started",
      start: "2026-11-30T09:00:00Z",
      end: finished ? "2026-11-30T11:00:00Z" : null,
    });
  }

  s.links.push({
    id: `${p}-link1`,
    p,
    node: focus.id,
    githubRef: `DEMO:${String(focus.external?.issueId)}`,
    notionRef: `demo-page-${p}8`,
    doc: `${p}-doc8`,
    decision: `${p}-adr0`,
    evidence: `${done.id}-evd`,
    demo: true,
  });
  for (const source of ["GitHub", "Notion"]) {
    s.integrations.push({ p, source, time: "2026-11-30T12:24:00Z" });
  }
  const snapshot = checkpoint(s, p, "Checkpoint demonstrativo inicial", createTestDeps(), "demo");
  snapshot.id = `${p}-snap0`;
  snapshot.date = "2026-11-30T12:30:00Z";
}

export function seed(): HermesState {
  const s = emptyState();
  PROJECTS.forEach((project, i) => addProject(s, project, i));
  return s;
}
