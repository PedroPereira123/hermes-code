import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { nextActions } from "../src/actions.ts";
import { createAutoSync } from "../src/autosync.ts";
import { progressOf } from "../src/progress.ts";
import { editableFields, isComplete } from "../src/states.ts";
import { createStore } from "../src/store.ts";
import {
  DEFAULT_MAPPING,
  applyImport,
  fieldList,
  markSyncFailure,
  suggestMapping,
  type MappingInput,
} from "../src/sync.ts";
import { validate } from "../src/validate.ts";
import { GitHubClient, GitHubError } from "./support/githubClient.ts";
import {
  GitHubProvider,
  restrictRepositories,
  type ProviderItem,
  type ProviderSnapshot,
} from "./support/githubProvider.ts";
import { ref, richFetch, type RichOptions } from "./support/githubRich.ts";
import { memoryStorage } from "./support/memoryStorage.ts";
import { must } from "./support/must.ts";
import { seed } from "./support/seed.ts";
import { projectIds } from "./support/state.ts";
import { FIXED_ISO, createTestDeps } from "./support/testPorts.ts";

const NOW = Date.parse(FIXED_ISO);

const sync = (options?: RichOptions): Promise<ProviderSnapshot> =>
  new GitHubProvider(new GitHubClient(richFetch(options))).syncProject("PVT_1");

const itemOf = (snapshot: ProviderSnapshot, title: string): ProviderItem =>
  must(
    snapshot.items.find((item) => item.title === title),
    title,
  );

type Change = (snapshot: ProviderSnapshot, item: (title: string) => ProviderItem) => void;

async function imported(options?: RichOptions, mapping?: MappingInput) {
  const s = seed();
  const ports = createTestDeps();
  const original = await sync(options);
  const { projectId: p } = applyImport(s, original, ports, mapping);
  return {
    s,
    p,
    ports,
    node: (title: string) =>
      must(
        s.nodes.find((n) => n.p === p && n.title === title),
        title,
      ),
    dependencies: () => s.dependencies.filter((d) => d.p === p),
    milestones: () => s.milestones.filter((m) => m.p === p),
    connection: () => must(s.connections.find((c) => c.p === p)),
    /** Imports the first snapshot again, with one change made at the origin. */
    again(change: Change = () => {}) {
      const snapshot = structuredClone(original);
      change(snapshot, (title) => itemOf(snapshot, title));
      const current = must(s.connections.find((c) => c.p === p));
      return applyImport(s, snapshot, ports, current.mapping);
    },
  };
}

describe("sync v0.2.1", () => {
  it("uma consulta consolidada dispensa chamadas REST por Issue", async () => {
    const calls: Array<string> = [];
    const snapshot = await sync({ calls });
    NodeAssert.equal(snapshot.complete, true);
    NodeAssert.deepEqual(calls, ["/graphql", "/graphql"]);
  });

  it("G01: corpo, datas, labels, responsáveis e rascunho com conteúdo", async () => {
    const { node } = await imported();
    const epic = node("Épico");
    NodeAssert.match(epic.description ?? "", /## Objetivo/);
    NodeAssert.deepEqual(epic.labels, [{ name: "prioridade", color: "ff0000" }]);
    NodeAssert.equal(epic.external?.createdAt, "2026-11-01T10:00:00Z");
    NodeAssert.deepEqual(epic.assignees, ["dev-ficticio"]);
    NodeAssert.equal(node("Rascunho").description, "Ideia ainda crua");
    NodeAssert.equal(node("Rascunho").kind, "draft");
  });

  it("corpo gigante é limitado e sinalizado", async () => {
    const { again, node } = await imported();
    again((_, item) => {
      item("Épico").body = "a".repeat(50000);
    });
    NodeAssert.equal(node("Épico").description?.length, 20000);
    NodeAssert.equal(node("Épico").descriptionTruncated, true);
  });

  it("G02: todos os tipos de campo são preservados e número não vira percentual", async () => {
    const { node } = await imported();
    const { fields, progress } = node("Épico");
    const list = fieldList(fields);
    const field = (name: string) => must(list.find((entry) => entry.name === name));
    NodeAssert.deepEqual([field("Pontos").type, field("Pontos").value], ["number", 40]);
    const sprint = field("Sprint");
    NodeAssert.deepEqual(
      [sprint.type, sprint.value, sprint.iterationId, sprint.duration],
      ["iteration", "Sprint 3", "it3", 14],
    );
    NodeAssert.deepEqual(
      [field("Status").optionId, field("Status").fieldId],
      ["opt-a", "F_status"],
    );
    NodeAssert.equal(field("Nota").value, "livre");
    NodeAssert.equal(field("Entrega").value, "2026-12-24");
    NodeAssert.equal(progress, null, "Pontos=40 sem mapeamento não é 40%");
  });

  it("G02: mapeamento configurável de progresso, prioridade, prazo e estimativa", async () => {
    const { node } = await imported(
      {},
      {
        ...DEFAULT_MAPPING,
        fields: { progress: "Pontos", priority: "Urgência", due: "Entrega", estimate: "Pontos" },
        progressScale: 100,
        priorities: { alta: 1 },
      },
    );
    const epic = node("Épico");
    NodeAssert.deepEqual(
      [epic.progress, epic.priority, epic.due, epic.estimate],
      [40, 1, "2026-12-24", 40],
    );
    for (const field of ["priority", "due"]) {
      NodeAssert.ok(!editableFields(epic).includes(field), `${field} pertence ao GitHub`);
    }
    const local = editableFields(node("Dependente"));
    NodeAssert.ok(local.includes("priority"), "sem valor na origem continua no Atlas");
  });

  it("sugestão de mapeamento respeita o tipo e não escolhe progresso sozinha", async () => {
    const { fields, available } = suggestMapping(await sync());
    NodeAssert.equal(fields.progress, null);
    NodeAssert.equal(fields.due, null);
    NodeAssert.deepEqual(available.number, ["Pontos"]);
    NodeAssert.deepEqual(available.date, ["Entrega"]);
  });

  it("S01: nomes de campos externos não corrompem o estado salvo", async () => {
    const { s, ports, again } = await imported();
    again((_, item) => {
      item("Épico").fields = ["target", "doc", "p", "id", "parent"].map((name) => ({
        name,
        type: "text",
        value: "Fim do trimestre",
        fieldId: "F x==",
      }));
    });
    const store = createStore(memoryStorage(), seed, ports);
    store.save(s);
    NodeAssert.equal(store.load().status, "loaded");
  });

  it("G03: troca, remoção, atualização e encerramento de marcos", async () => {
    const { p, node, again, milestones } = await imported();
    const { id } = node("Épico");
    const mark = (index: number) => must(milestones()[index]);
    mark(0).approval = "approved";
    again((_, item) => {
      item("Épico").milestone = { id: "M_2", title: "v2", state: "OPEN" };
    });
    NodeAssert.deepEqual(
      milestones().map((m) => [m.title, m.members?.length]),
      [
        ["v1", 0],
        ["v2", 1],
      ],
    );
    NodeAssert.equal(mark(0).availability, "unlinked");
    NodeAssert.equal(mark(0).approval, "approved", "aprovação local preservada");
    again((_, item) => {
      item("Épico").milestone = {
        id: "M_1",
        title: "v1 renomeado",
        state: "CLOSED",
        closedAt: "2026-12-01T00:00:00Z",
        progressPercentage: 50,
      };
    });
    const first = mark(0);
    NodeAssert.deepEqual(
      [first.title, first.externalState, first.externalProgress, first.availability, first.members],
      ["v1 renomeado", "closed", 50, "available", [id]],
    );
    again((_, item) => {
      item("Épico").milestone = null;
    });
    NodeAssert.ok(milestones().every((m) => !m.members?.includes(id)));
    NodeAssert.equal(node("Épico").parent, p);
  });

  it("consulta parcial não remove associações de itens não consultados", async () => {
    const { again, milestones } = await imported();
    const before = [...must(milestones()[0]?.members)];
    again((snapshot) => {
      snapshot.items = snapshot.items.filter((item) => item.title !== "Épico");
      snapshot.complete = false;
    });
    NodeAssert.deepEqual(milestones()[0]?.members, before);
  });

  it("G04: dependência externa resolvida, pendente e desconhecida", async () => {
    const { s, p, node, again, dependencies } = await imported();
    const to = node("Dependente").id;
    const dependency = () => dependencies().find((d) => d.external && d.to === to);
    const group = () =>
      Object.entries(nextActions(s, p, NOW).groups).find(([, items]) =>
        items.some((item) => item.node.id === to),
      )?.[0];
    // "Triagem" has no mapping and would ask for data; "Todo" isolates the dependency.
    const set = (...blockedBy: Array<ReturnType<typeof ref>>) =>
      again((_, item) => {
        const fields = fieldList(item("Dependente").fields);
        must(fields.find((field) => field.name === "Status")).value = "Todo";
        item("Dependente").blockedBy = blockedBy;
      });
    set(ref(9, "I_X", "outra/lib", { state: "OPEN" }));
    NodeAssert.deepEqual([dependency()?.resolution, group()], ["pending", "waiting_deps"]);
    set(ref(9, "I_X", "outra/lib", { state: "CLOSED", stateReason: "COMPLETED" }));
    NodeAssert.deepEqual(
      [dependency()?.resolution, dependency()?.resolved, group()],
      ["resolved", true, "ready"],
    );
    set(ref(9, "I_X", "outra/lib", { state: "CLOSED", stateReason: "NOT_PLANNED" }));
    NodeAssert.deepEqual([dependency()?.resolution, group()], ["unknown", "waiting_deps"]);
    set(ref(9, "I_X", "outra/lib", { state: null }));
    NodeAssert.equal(dependency()?.resolution, "unknown");
    NodeAssert.ok(dependency()?.checkedAt);
    NodeAssert.equal(node("Dependente").blocked, null);
    set();
    NodeAssert.equal(dependency(), undefined);
  });

  it("bloqueadores ocultos viram dependência desconhecida", async () => {
    const { dependencies, node } = await imported({ hiddenBlocker: true });
    const { id } = node("Dependente");
    NodeAssert.ok(dependencies().some((d) => d.to === id && d.resolution === "unknown"));
  });

  it("mais bloqueadores que uma página usam REST e falha marca parcial sem apagar relações", async () => {
    const whole = await sync({ manyBlockers: true });
    NodeAssert.equal(whole.complete, true);
    NodeAssert.equal(itemOf(whole, "Dependente").blockedBy?.length, 2);
    const { s, ports, dependencies } = await imported({ manyBlockers: true });
    const count = dependencies().length;
    const broken = await sync({ manyBlockers: true, failRest: true });
    NodeAssert.equal(broken.complete, false);
    NodeAssert.ok(broken.errors.length > 0);
    applyImport(s, broken, ports);
    NodeAssert.equal(dependencies().length, count);
  });

  it("consulta completa por item remove vínculo antigo mesmo quando outro item é parcial", async () => {
    const { again, dependencies, node } = await imported();
    again((snapshot, item) => {
      snapshot.complete = false;
      item("Dependente").blockedBy = [];
    });
    const { id } = node("Dependente");
    NodeAssert.equal(dependencies().filter((d) => d.to === id).length, 0);
  });

  it("G05: pai e sub-issues fora do Project ficam como referência, sem criar tarefas", async () => {
    const { s, p, again, node } = await imported();
    const count = s.nodes.length;
    again((_, item) => {
      item("Dependente").parent = ref(50, "I_OUT", "outra/lib", { title: "Pai externo" });
      item("Dependente").parentNodeId = "I_OUT";
      item("Épico").subIssuesTotal = 3;
    });
    NodeAssert.equal(node("Dependente").parent, p);
    NodeAssert.equal(node("Dependente").parentOutside?.title, "Pai externo");
    NodeAssert.equal(node("Épico").childrenOutside, 2);
    NodeAssert.equal(s.nodes.length, count);
    again();
    NodeAssert.equal(node("Dependente").parentOutside, null);
  });

  it("hierarquia em vários níveis, mudança de pai e consulta parcial", async () => {
    const { p, again, node } = await imported();
    const moveUnder = (parent: string | null, partial = false) => {
      again((snapshot, item) => {
        const target = parent ? item(parent) : null;
        const child = item("Dependente");
        child.parentNodeId = target?.nodeId ?? null;
        child.parent = target?.nodeId ? ref(target.number ?? 0, target.nodeId, "acme/web") : null;
        if (!partial) return;
        snapshot.complete = false;
        child.relationsComplete = false;
      });
      return node("Dependente").parent;
    };
    NodeAssert.equal(moveUnder("Subtarefa"), node("Subtarefa").id);
    NodeAssert.equal(moveUnder("Épico"), node("Épico").id);
    NodeAssert.equal(moveUnder(null, true), node("Épico").id);
    NodeAssert.equal(moveUnder(null), p);
  });

  it("G06: PRs em três estados, commits com vínculo e nada vira verificado", async () => {
    const { s, again, node } = await imported();
    const closed = node("Subtarefa");
    const evidence = () => s.evidence.filter((e) => e.node === closed.id);
    const pullRequests = () => evidence().filter((e) => e.type === "Pull Request");
    NodeAssert.deepEqual(
      evidence()
        .map((e) => `${e.type}: ${e.externalState}`)
        .sort(),
      ["Commit: citou a Issue", "Commit: encerrou a Issue", "Pull Request: mesclado"],
    );
    NodeAssert.ok(evidence().every((e) => e.verification === "imported"));
    NodeAssert.equal(isComplete(closed), false);
    again((_, item) => {
      const list = must(item("Subtarefa").pullRequests);
      must(list[0]).state = "CLOSED";
      list.push({
        id: "PR_2",
        number: 11,
        title: "Outro",
        url: "https://github.com/acme/api/pull/11",
        state: "OPEN",
      });
    });
    NodeAssert.deepEqual(
      pullRequests()
        .map((e) => e.externalState)
        .sort(),
      ["aberto", "fechado sem merge"],
    );
    again((_, item) => {
      item("Subtarefa").pullRequests = [];
    });
    NodeAssert.equal(pullRequests().length, 2, "histórico preservado");
    NodeAssert.ok(pullRequests().every((e) => e.linked === false));
  });

  it("PR colocado no Project é referência e não conta como tarefa", async () => {
    const { s, p, node } = await imported({ pullItem: true });
    const { id, kind } = node("PR solto");
    NodeAssert.equal(kind, "pull_request");
    NodeAssert.equal(progressOf(s, p).inactive, 1);
    NodeAssert.ok(!nextActions(s, p, NOW).recommended.some((item) => item.node.id === id));
    NodeAssert.equal(progressOf(s, id).count, 0);
  });

  it("C03 e D01: removidos e arquivados saem do progresso ativo e das ações", async () => {
    const { s, p, again, node } = await imported();
    const { count } = progressOf(s, p);
    const dependent = node("Dependente");
    again((snapshot) => {
      snapshot.items = snapshot.items.filter((item) => item.title !== "Dependente");
    });
    NodeAssert.equal(dependent.sync?.state, "removed");
    NodeAssert.equal(progressOf(s, p).count, count - 1);
    NodeAssert.equal(progressOf(s, p).inactive, 1);
    const listed = Object.values(nextActions(s, p, NOW).groups).flat();
    NodeAssert.ok(!listed.some((item) => item.node.id === dependent.id));
    again((_, item) => {
      item("Dependente").archived = true;
    });
    NodeAssert.equal(dependent.sync?.state, "archived");
    NodeAssert.equal(progressOf(s, p).count, count - 1);
    again();
    NodeAssert.equal(progressOf(s, p).count, count);
  });

  it("C05: falhas viram estados distintos sem excluir nada", async () => {
    const { s, p, ports, again, node, connection } = await imported();
    const total = s.nodes.length;
    for (const [code, status, failure] of [
      ["auth", "Credencial expirada ou revogada", "credential"],
      ["permission", "Sem autorização", "forbidden"],
      ["not_found", "Não encontrado", "not_found"],
      ["rate_limit", "Erro temporário", "temporary"],
      ["timeout", "Erro temporário", "temporary"],
      ["bad_response", "Erro", "error"],
    ] as const) {
      markSyncFailure(s, p, { code, message: "falha" }, ports);
      NodeAssert.deepEqual([connection().status, connection().failure], [status, failure], code);
    }
    NodeAssert.equal(s.nodes.length, total);
    NodeAssert.ok(s.nodes.filter((n) => n.p === p).every((n) => n.sync?.state === "stale"));
    again();
    NodeAssert.equal(connection().failure, null);
    NodeAssert.equal(node("Épico").sync?.state, "current");
  });

  it("em consulta parcial, o que não veio fica desatualizado", async () => {
    const { again, node } = await imported();
    again((snapshot) => {
      snapshot.complete = false;
      snapshot.items = snapshot.items.slice(0, 1);
    });
    NodeAssert.equal(node("Dependente").sync?.state, "stale");
  });

  it("C01: mudança relevante invalida o aceite e preserva o histórico", async () => {
    const changes: Array<[label: string, changed: Partial<ProviderItem>]> = [
      ["descrição", { body: "novo requisito" }],
      ["título", { title: "Subtarefa v2" }],
      ["reabertura", { state: "OPEN", stateReason: "REOPENED", fields: [] }],
    ];
    for (const [label, changed] of changes) {
      const { s, again, node } = await imported();
      const target = node("Subtarefa");
      target.review = "approved";
      target.approval = "approved";
      again((_, item) => {
        Object.assign(item("Subtarefa"), changed);
      });
      NodeAssert.deepEqual([target.review, target.approval], ["not_requested", "awaiting"], label);
      NodeAssert.ok(target.reviewStale?.reason, label);
      NodeAssert.equal(target.acceptanceHistory?.at(-1)?.review, "approved", label);
      const recorded = s.events.some(
        (event) => event.node === target.id && event.title.includes("Aceite desatualizado"),
      );
      NodeAssert.ok(recorded, label);
    }
  });

  it("mudança irrelevante não invalida; evidência nova apenas sinaliza", async () => {
    const { again, node } = await imported();
    const target = node("Subtarefa");
    target.review = "approved";
    again((_, item) => {
      item("Subtarefa").labels = [{ name: "x", color: "000000" }];
    });
    NodeAssert.equal(target.review, "approved");
    NodeAssert.equal(target.reviewStale, null);
    again((_, item) => {
      must(item("Subtarefa").pullRequests).push({
        id: "PR_3",
        number: 12,
        title: "Novo",
        url: "https://github.com/acme/api/pull/12",
        state: "OPEN",
      });
    });
    NodeAssert.equal(target.review, "approved");
    const stale = must(node("Subtarefa").reviewStale);
    NodeAssert.match(stale.reason, /evidência/i);
    NodeAssert.equal(stale.invalidated, false);
  });

  it("repetição idêntica não gera mudanças nem duplicidades e preserva metadados do Atlas", async () => {
    const { s, again, node } = await imported();
    const epic = node("Épico");
    epic.weight = 9;
    epic.criteria = [{ id: "c1", text: "meu", met: false }];
    const sizes = () => [
      s.nodes.length,
      s.dependencies.length,
      s.evidence.length,
      s.milestones.length,
    ];
    const before = sizes();
    const { added, updated } = again();
    NodeAssert.deepEqual([added, updated, sizes()], [0, 0, before]);
    NodeAssert.equal(epic.weight, 9);
    NodeAssert.equal(epic.criteria.length, 1);
    NodeAssert.deepEqual(validate(s, projectIds(s)), []);
  });

  it("SEC01: lista de repositórios oculta itens e referências fora do escopo", async () => {
    const isHidden = (item: ProviderItem) => item.type === "REDACTED";
    const restricted = restrictRepositories(await sync(), ["acme/web"]);
    NodeAssert.ok(restricted.items.some(isHidden));
    const text = JSON.stringify(restricted);
    NodeAssert.ok(!text.includes("Subtarefa") && !text.includes("acme/api"));
    NodeAssert.ok(!restrictRepositories(await sync(), []).items.some(isHidden));
  });

  it("sincronização automática: desligada por padrão, sem sobreposição, offline e recuo", async () => {
    type Scheduled = { fire: () => Promise<void>; delayMs: number };
    const timers: Array<Scheduled> = [];
    let online = true;
    let runs = 0;
    let failure: { code: string; retryAfter?: number } | null = null;
    let release = () => {};
    const auto = createAutoSync<Scheduled>({
      run() {
        runs += 1;
        return new Promise<void>((resolve, reject) => {
          release = () => {
            if (failure) reject(Object.assign(new GitHubError(failure.code), failure));
            else resolve();
          };
        });
      },
      isOnline: () => online,
      setTimer(fire, delayMs) {
        const timer = { fire, delayMs };
        timers.push(timer);
        return timer;
      },
      clearTimer(timer) {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const fire = () => must(timers.shift(), "timer").fire();
    const runUntilFailure = async (next: typeof failure) => {
      failure = next;
      const finished = fire();
      release();
      await finished;
    };
    NodeAssert.equal(auto.enabled, false);
    NodeAssert.equal(timers.length, 0);

    auto.configure({ enabled: true, minutes: 0.1 });
    NodeAssert.equal(timers[0]?.delayMs, 60000, "mínimo de 1 minuto");
    const first = fire();
    const second = auto.runNow();
    NodeAssert.equal(runs, 1);
    release();
    await Promise.all([first, second]);

    online = false;
    await fire();
    NodeAssert.equal(runs, 1);
    NodeAssert.equal(auto.status, "offline");

    online = true;
    await runUntilFailure({ code: "timeout" });
    NodeAssert.equal(timers[0]?.delayMs, 120000);
    await runUntilFailure({ code: "rate_limit", retryAfter: 900 });
    NodeAssert.equal(timers[0]?.delayMs, 900000);
    await runUntilFailure({ code: "auth" });
    NodeAssert.equal(timers.length, 0);
    NodeAssert.equal(auto.status, "stopped");

    auto.configure({ enabled: true, minutes: 5 });
    auto.pause();
    NodeAssert.equal(timers.length, 0);
  });

  it("SEC01: PRs e commits de repositório não autorizado não saem do servidor", async () => {
    const snapshot = await sync();
    const epic = itemOf(snapshot, "Épico");
    epic.pullRequests = [
      {
        id: "P",
        number: 1,
        title: "segredo do outro repo",
        url: "https://github.com/acme/api/pull/1",
        state: "OPEN",
      },
    ];
    epic.commits = [
      {
        oid: "c".repeat(40),
        url: "https://github.com/acme/api/commit/abc",
        message: "mensagem do outro repo",
        relation: "references",
      },
    ];
    const text = JSON.stringify(restrictRepositories(snapshot, ["acme/web"]));
    NodeAssert.ok(!text.includes("outro repo"));
  });
});
