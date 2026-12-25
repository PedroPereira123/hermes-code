import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { nextActions, type ActionGroup } from "../src/actions.ts";
import { addEvidence, agentState, checkpoint, decideApproval } from "../src/ops.ts";
import { progressOf } from "../src/progress.ts";
import { editableFields, isComplete, reopen, setExecution } from "../src/states.ts";
import { CORRUPT_KEY, KEY, LEGACY_KEY, createStore, migrate } from "../src/store.ts";
import { applyImport } from "../src/sync.ts";
import type { HermesState } from "../src/types.ts";
import { validate } from "../src/validate.ts";
import { demoSnapshot } from "./support/githubDemo.ts";
import { memoryStorage } from "./support/memoryStorage.ts";
import { nodesV1 } from "./support/modelV1.ts";
import { must } from "./support/must.ts";
import { seed } from "./support/seed.ts";
import { EXECUTED, nodeById, projectIds, testNode, testState } from "./support/state.ts";
import { FIXED_ISO, createTestDeps } from "./support/testPorts.ts";

const NOW = Date.parse(FIXED_ISO);

const stateV1 = () => ({
  nodes: [
    {
      id: "atlas-3",
      p: "atlas",
      parent: "atlas",
      title: "Título editado",
      progress: 100,
      status: "Em andamento",
      weight: 5,
      agent: 0,
      external: {},
    },
  ],
  docs: [],
  decisions: [],
  events: [],
  approvals: [],
  dependencies: [],
  evidence: [{ p: "atlas", node: "atlas-3", title: "ok", doc: "atlas-doc11" }],
  integrations: [],
});

describe("domain", () => {
  it("árvore vazia não é concluída", () => {
    const metrics = progressOf(testState([]), "x");
    NodeAssert.equal(metrics.state, "empty");
    NodeAssert.equal(metrics.complete, false);
    NodeAssert.equal(metrics.execution, 0);
  });

  it("subárvore toda cancelada não é concluída", () => {
    const metrics = progressOf(testState([testNode("a", "x", { execution: "cancelled" })]), "x");
    NodeAssert.equal(metrics.state, "cancelled");
    NodeAssert.equal(metrics.complete, false);
    NodeAssert.equal(metrics.cancelled, 1);
  });

  it("execução e conclusão efetiva são separadas", () => {
    const s = testState([
      testNode("a", "x", { ...EXECUTED, requiresReview: true, review: "awaiting" }),
      testNode("b", "x", EXECUTED),
    ]);
    const metrics = progressOf(s, "x");
    NodeAssert.equal(metrics.execution, 100);
    NodeAssert.equal(metrics.completion, 50);
    NodeAssert.equal(metrics.done, 1);
    NodeAssert.equal(metrics.complete, false);
  });

  it("pesos inválidos valem 1 e são contados", () => {
    const s = testState([
      testNode("a", "x", { ...EXECUTED, weight: -2 }),
      testNode("b", "x", { weight: Number.NaN }),
    ]);
    const metrics = progressOf(s, "x");
    NodeAssert.equal(metrics.execution, 50);
    NodeAssert.equal(metrics.invalidWeights, 2);
  });

  it("progresso desconhecido é contado e não inventado", () => {
    const s = testState([testNode("a", "x", { execution: "in_progress", progress: null })]);
    const metrics = progressOf(s, "x");
    NodeAssert.equal(metrics.unknown, 1);
    NodeAssert.equal(metrics.execution, 0);
  });

  it("conclusão exige revisão, aprovação, critérios e ausência de bloqueio", () => {
    const complete = (extra: Parameters<typeof testNode>[2]) =>
      isComplete(testNode("a", "x", { ...EXECUTED, ...extra }));
    NodeAssert.equal(complete({}), true);
    NodeAssert.equal(complete({ requiresReview: true }), false);
    NodeAssert.equal(complete({ review: "changes_requested" }), false);
    NodeAssert.equal(complete({ approval: "awaiting" }), false);
    NodeAssert.equal(complete({ blocked: { reason: "z" } }), false);
    NodeAssert.equal(complete({ criteria: [{ id: "c", text: "t", met: false }] }), false);
  });

  it("reabertura zera revisão e exige nova aprovação", () => {
    const node = testNode("a", "x", { ...EXECUTED, review: "approved", approval: "approved" });
    reopen(node);
    NodeAssert.deepEqual(
      [node.execution, node.review, node.approval],
      ["in_progress", "not_requested", "awaiting"],
    );
    setExecution(node, "not_started");
    NodeAssert.equal(node.progress, 0);
  });

  it("motor: bloqueada e dependente não são executáveis; paralelas aparecem com motivo", () => {
    const s = testState(
      [
        testNode("a", "x", { priority: 1 }),
        testNode("b", "x"),
        testNode("c", "x", { blocked: { reason: "sem acesso" } }),
        testNode("d", "x"),
        testNode("e", "x", { ...EXECUTED, approval: "awaiting" }),
        testNode("f", "x", { ...EXECUTED, requiresReview: true, review: "awaiting" }),
      ],
      { dependencies: [{ from: "a", to: "d" }] },
    );
    const { groups, recommended } = nextActions(s, "x", NOW);
    const ids = (group: ActionGroup) => groups[group].map((item) => item.node.id);
    NodeAssert.deepEqual(ids("ready"), ["a", "b"]);
    NodeAssert.deepEqual(ids("blocked"), ["c"]);
    NodeAssert.deepEqual(ids("waiting_deps"), ["d"]);
    NodeAssert.deepEqual(ids("waiting_human"), ["e"]);
    NodeAssert.deepEqual(ids("waiting_review"), ["f"]);
    NodeAssert.ok(groups.ready[0]?.reasons.some((reason) => reason.includes("1 atividade")));
    NodeAssert.deepEqual(
      recommended.map((item) => item.node.id),
      ["a", "b"],
    );
  });

  it("motor: dependência de grupo e dependência externa", () => {
    const s = testState(
      [testNode("g", "x"), testNode("g1", "g", EXECUTED), testNode("h", "x"), testNode("i", "x")],
      {
        dependencies: [
          { from: "g", to: "h" },
          { from: "ext:owner/repo#1", to: "i", external: true, resolved: false },
        ],
      },
    );
    const { groups } = nextActions(s, "x", NOW);
    NodeAssert.deepEqual(
      groups.ready.map((item) => item.node.id),
      ["h"],
    );
    NodeAssert.deepEqual(
      groups.waiting_deps.map((item) => item.node.id),
      ["i"],
    );
  });

  it("validação aponta problemas de integridade", () => {
    const s = testState(
      [
        testNode("a", "b"),
        testNode("b", "a"),
        testNode("c", "x", { weight: 0 }),
        testNode("c", "x"),
        testNode("d", "nada"),
        testNode("e", "x", { review: "approved" }),
        testNode("f", "y", { p: "y" }),
      ],
      {
        dependencies: [
          { from: "c", to: "zz" },
          { from: "f", to: "c" },
        ],
      },
    );
    const codes = new Set(validate(s, ["x", "y"]).map((issue) => issue.code));
    for (const code of [
      "hierarchy-cycle",
      "invalid-weight",
      "duplicate-id",
      "missing-ref",
      "invalid-state",
      "cross-project",
    ]) {
      NodeAssert.ok(codes.has(code), code);
    }
  });

  it("semente íntegra, com quatro projetos e ao menos 54 nós e 56 documentos", () => {
    const s = seed();
    NodeAssert.deepEqual(validate(s, projectIds(s)), []);
    NodeAssert.equal(s.projects.length, 4);
    NodeAssert.ok(s.nodes.length >= 54);
    NodeAssert.ok(s.docs.length >= 56);
  });

  it("decisão de supervisão preserva histórico e separa eixos", () => {
    const s = seed();
    const deps = createTestDeps();
    const approval = must(
      s.approvals.find((a) => a.status === "Aguardando aprovação" && a.p === "atlas"),
    );
    const count = s.events.length;
    NodeAssert.throws(() => decideApproval(s, approval.id, "Aprovar", "  ", deps));
    decideApproval(s, approval.id, "Rejeitar", "sem evidência", deps);
    NodeAssert.equal(approval.status, "Rejeitada");
    NodeAssert.equal(s.events.length, count + 1);
    NodeAssert.equal(s.events[0]?.nature, "human_decision");
    NodeAssert.equal(s.events[0]?.before, "Aguardando aprovação");
    NodeAssert.equal(approval.history?.length, 1);
    NodeAssert.throws(() => decideApproval(s, approval.id, "Aprovar", "de novo", deps));
  });

  it("evidência declarada não nasce verificada", () => {
    const evidence = addEvidence(
      seed(),
      {
        p: "atlas",
        node: "atlas-3",
        type: "Commit",
        title: "c",
        author: "Diretor",
        verification: "verified",
      },
      createTestDeps(),
    );
    NodeAssert.equal(evidence.verification, "declared");
    NodeAssert.ok(evidence.id);
  });

  it("checkpoint registra o estado daquele momento", () => {
    const s = seed();
    const snapshot = checkpoint(s, "atlas", "antes", createTestDeps());
    const first = must(snapshot.nodes[0]);
    const before = first.execution;
    nodeById(s, first.id).execution = "cancelled";
    NodeAssert.equal(first.execution, before);
    NodeAssert.equal(snapshot.kind, "recorded");
  });

  it("agente só aparece em execução com AgentRun aberto", () => {
    const s = testState([testNode("a", "x", { agent: 0 })]);
    NodeAssert.equal(agentState(s, 0, "x").key, "assigned");
    NodeAssert.equal(agentState(s, 1, "x").key, "available");
    s.agentRuns.push({
      id: "r",
      agent: 0,
      p: "x",
      node: "a",
      start: "2026-11-30T10:00:00Z",
      end: null,
      state: "started",
    });
    NodeAssert.equal(agentState(s, 0, "x").key, "started");
  });

  it("migração v1 preserva edições e separa os estados", () => {
    const s = migrate(stateV1());
    const node = nodeById(s, "atlas-3");
    NodeAssert.equal(s.version, 3);
    NodeAssert.equal(node.weight, 5);
    NodeAssert.equal(node.title, "Título editado");
    NodeAssert.deepEqual([node.execution, node.review], ["executed", "awaiting"]);
    NodeAssert.equal(s.evidence[0]?.verification, "declared");
  });

  it("armazenamento migra a chave antiga sem apagá-la", () => {
    const storage = memoryStorage({ [LEGACY_KEY]: JSON.stringify(stateV1()) });
    NodeAssert.equal(createStore(storage, seed, createTestDeps()).load().status, "migrated");
    NodeAssert.ok(storage.getItem(LEGACY_KEY));
  });

  it("estado corrompido é guardado e a demonstração é recuperada", () => {
    const storage = memoryStorage({ [KEY]: "{quebrado" });
    const result = createStore(storage, seed, createTestDeps()).load();
    NodeAssert.equal(result.status, "recovered");
    NodeAssert.equal(storage.getItem(CORRUPT_KEY), "{quebrado");
    NodeAssert.ok(result.state.nodes.length > 0);
  });

  it("backup exporta, importa e recusa conteúdo inválido", () => {
    const store = createStore(memoryStorage(), seed, createTestDeps());
    const s = seed();
    const text = store.exportBackup(s);
    NodeAssert.equal(store.importBackup(text).nodes.length, s.nodes.length);
    NodeAssert.throws(() => store.importBackup('{"nodes":1}'));
    const repeated = JSON.parse(text) as { state: HermesState };
    repeated.state.nodes.push(must(repeated.state.nodes[0]));
    NodeAssert.throws(() => store.importBackup(JSON.stringify(repeated)));
  });

  it("IDs e títulos da v0.1 permanecem estáveis", () => {
    const now = new Map(seed().nodes.map((node) => [node.id, node.title]));
    const old = nodesV1();
    NodeAssert.ok(old.length > 0);
    for (const node of old) NodeAssert.equal(now.get(node.id), node.title, node.id);
  });

  it("backup com identificador capaz de quebrar o HTML é recusado", () => {
    const store = createStore(memoryStorage(), seed, createTestDeps());
    for (const field of ["id", "parent"] as const) {
      const data = JSON.parse(store.exportBackup(seed())) as { state: HermesState };
      must(data.state.nodes[3])[field] = 'x"><img src=x onerror=alert(1)>';
      NodeAssert.throws(() => store.importBackup(JSON.stringify(data)), /inseguro/, field);
    }
  });

  it("estado com decisão, edição e importação recarrega sem ser tratado como corrompido", () => {
    const deps = createTestDeps();
    const store = createStore(memoryStorage(), seed, deps);
    const s = seed();
    decideApproval(s, "atlas-ap", "Rejeitar", "falta evidência", deps);
    addEvidence(
      s,
      { p: "atlas", node: "atlas-3", type: "Commit", title: "x", author: "Diretor" },
      deps,
    );
    checkpoint(s, "atlas", "c", deps);
    applyImport(s, demoSnapshot(), deps);
    store.save(s);
    const { state, status } = store.load();
    NodeAssert.equal(status, "loaded");
    NodeAssert.equal(state.approvals.find((a) => a.id === "atlas-ap")?.status, "Rejeitada");
  });

  it("em item do GitHub só os metadados do Atlas são editáveis", () => {
    NodeAssert.ok(editableFields(testNode("a", "x")).includes("execution"));
    const github = editableFields(testNode("a", "x", { external: { connectionId: "conn-x" } }));
    for (const field of ["execution", "progress", "blocked"]) {
      NodeAssert.ok(!github.includes(field), field);
    }
    for (const field of [
      "weight",
      "priority",
      "due",
      "review",
      "approval",
      "requiresReview",
      "criteria",
    ]) {
      NodeAssert.ok(github.includes(field), field);
    }
  });
});
