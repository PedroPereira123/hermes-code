// oxlint-disable effecttsgo/node-builtin-import -- These tests read the stored rows, the backup files, and the sources.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import type { HermesEvent } from "@t3tools/hermes-core/types";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import type { HermesLinkState } from "./HermesSqlite.ts";
import {
  NOW,
  SECRETS,
  authorization,
  call,
  countEvents,
  dumpRows,
  link,
  makeClient,
  moduleUrl,
  openHermes,
  operator,
} from "./HermesTestSupport.ts";

type Method = keyof typeof HERMES_WS_METHODS;
type Json = Record<string, any>;

const AUTHORSHIP = "decidido pela sessão desktop-bootstrap, método bearer-access-token";
const mcpClient = { ...operator, subject: "mcp-client", method: "oauth" };
const readOnly = { ...operator, scopes: [AuthOrchestrationReadScope] };

const recordId = (outcome: { readonly value: Json }): string => String(outcome.value.record?.id);

/** Two projects with one of everything that a write can point at. */
const twoProjects = Effect.fn("twoProjects")(function* () {
  const hermes = yield* openHermes();
  const seed = Effect.fn("seed")(function* (projectId: string) {
    const client = makeClient(hermes.service, projectId);
    yield* client.create();
    const criteria = [{ id: `${projectId}-c1`, text: "Conferido", met: false }];
    const node = recordId(
      yield* client.write("nodesCreate", {
        data: { title: "Etapa", parent: projectId, criteria },
      }),
    );
    const other = recordId(
      yield* client.write("nodesCreate", { data: { title: "Outra", parent: projectId } }),
    );
    const decision = recordId(
      yield* client.write("decisionsCreate", { data: { title: "Decisão", node } }),
    );
    const evidence = recordId(
      yield* client.write("evidenceCreate", {
        data: { node: other, type: "Commit", title: "Prova", author: "Equipe" },
      }),
    );
    const milestone = recordId(
      yield* client.write("milestonesCreate", { data: { title: "Marco", node } }),
    );
    const approval = recordId(
      yield* client.write("approvalsCreate", {
        data: { node, kind: "Aceite de risco", title: "Aceite", justification: "Motivo" },
      }),
    );
    return { client, node, other, decision, evidence, milestone, approval };
  });
  return { ...hermes, mine: yield* seed("p1"), foreign: yield* seed("p2") };
});
type Seeded = Effect.Success<ReturnType<typeof twoProjects>>;

describe("every method", () => {
  it.effect("creates, reads, changes, and deletes through all 28 methods", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      const used = new Set<Method>();
      const write = (method: Method, extra: Json = {}) => {
        used.add(method);
        return client.write(method, extra).pipe(
          Effect.map((outcome) => {
            expect(outcome).toMatchObject({ tag: "ok" });
            return outcome;
          }),
        );
      };
      const read = (method: Method, extra: Json = {}) => {
        used.add(method);
        return client.read(method, extra).pipe(
          Effect.map((outcome) => {
            expect(outcome).toMatchObject({ tag: "ok" });
            return outcome.value;
          }),
        );
      };

      used.add("projectsCreate");
      expect(yield* client.create("Primeiro")).toMatchObject({
        tag: "ok",
        value: { revision: 1, record: { id: "p1", name: "Primeiro", origin: "local" } },
      });
      yield* write("projectsUpdate", { patch: { name: "Renomeado", team: [1] } });
      const first = recordId(
        yield* write("nodesCreate", { data: { title: "Um", parent: "p1", weight: 3 } }),
      );
      const second = recordId(
        yield* write("nodesCreate", { data: { title: "Dois", parent: "p1" } }),
      );
      const spare = recordId(
        yield* write("nodesCreate", { data: { title: "Três", parent: second } }),
      );
      yield* write("nodesUpdate", {
        id: first,
        patch: { execution: "in_progress", progress: 50, blocked: { reason: "Falta acesso" } },
      });
      yield* write("nodesUpdate", { id: first, patch: { execution: "executed", blocked: null } });
      yield* write("dependenciesCreate", { from: first, to: second });
      const milestone = recordId(
        yield* write("milestonesCreate", { data: { title: "Marco", node: first } }),
      );
      yield* write("milestonesUpdate", {
        id: milestone,
        patch: { members: [second], approval: "approved" },
      });
      const decision = recordId(
        yield* write("decisionsCreate", {
          data: { title: "Banco separado", node: first, alternatives: ["Mesmo banco"] },
        }),
      );
      yield* write("decisionsUpdate", {
        id: decision,
        patch: { status: "Aprovada", reason: "Testado" },
      });
      const evidence = recordId(
        yield* write("evidenceCreate", {
          data: { node: first, type: "Commit", title: "Entrega", author: "Equipe" },
        }),
      );
      yield* write("evidenceVerify", { id: evidence });
      const approval = recordId(
        yield* write("approvalsCreate", {
          data: {
            node: first,
            kind: "Aprovação de entrega",
            title: "Aceite",
            justification: "Pronto",
          },
        }),
      );
      expect(
        yield* write("approvalsDecide", { id: approval, verdict: "Aprovar", reason: "Conferido" }),
      ).toMatchObject({
        value: {
          record: {
            status: "Aprovada",
            evidenceIds: [evidence],
            history: [{ at: NOW, by: AUTHORSHIP, account: "desktop-bootstrap" }],
          },
        },
      });
      yield* write("snapshotsCreate", { data: { label: "Primeira entrega" } });

      const roadmap = yield* read("roadmapGet");
      expect(roadmap).toMatchObject({
        revision: client.position.expectedRevision,
        linkState: "active",
        project: { name: "Renomeado" },
        dependencies: [{ record: { from: first, to: second } }],
        milestones: [{ record: { approval: "approved" } }],
        decisions: [
          {
            record: {
              status: "Aprovada",
              proposer: AUTHORSHIP,
              approver: AUTHORSHIP,
              approverAccount: "desktop-bootstrap",
              alternatives: ["Mesmo banco"],
            },
          },
        ],
        evidence: [{ record: { verification: "verified", verifiedBy: AUTHORSHIP } }],
        progress: { count: 2, done: 1, execution: 75, completion: 75, formalState: "open" },
      });
      expect(roadmap.nodes).toHaveLength(3);
      expect(yield* read("nodesGet", { id: first })).toMatchObject({
        record: { approval: "approved", progress: 100 },
        progress: { complete: true, formalState: "complete" },
      });
      expect(yield* read("projectsGet")).toMatchObject({ record: { team: [1] } });
      expect(yield* read("snapshotsList")).toMatchObject({
        snapshots: [{ record: { label: "Primeira entrega", metrics: { done: 1, count: 2 } } }],
      });
      used.add("projectsList");
      expect((yield* call(service, "projectsList", {})).value).toMatchObject({
        projects: [{ record: { id: "p1" } }],
      });

      const backup = yield* write("backupCreate");
      yield* client.refresh();
      const { backupId } = backup.value;
      expect(yield* read("backupVerify", { backupId })).toMatchObject({ valid: true });
      yield* write("evidenceDelete", { id: evidence });
      yield* write("dependenciesDelete", { from: first, to: second });
      yield* write("milestonesDelete", { id: milestone });
      yield* write("nodesDelete", { id: spare });
      expect((yield* read("roadmapGet")).evidence).toEqual([]);
      yield* write("backupRestore", { backupId });
      yield* client.refresh();
      expect((yield* read("roadmapGet")).evidence).toHaveLength(1);

      const page = yield* read("eventsList", { limit: 5 });
      expect(page.events).toHaveLength(5);
      const rest = yield* read("eventsList", { limit: 200, cursor: page.nextCursor });
      expect(rest.nextCursor).toBeNull();
      const events: ReadonlyArray<HermesEvent> = [...page.events, ...rest.events];
      expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
      expect(events[0]?.title).toBe("Projeto criado · Primeiro");
      expect(events.at(-1)?.title).toBe(`Backup restaurado · ${backupId}`);
      expect(new Set(events.map((event) => event.by))).toEqual(new Set([AUTHORSHIP]));
      yield* write("projectsDelete");
      expect((yield* client.read("projectsGet")).tag).toBe("HermesNotFoundError");
      expect([...used].toSorted()).toEqual(Object.keys(HERMES_WS_METHODS).toSorted());
    }),
  );

  it.effect("derives progress on every read and never stores it", () =>
    Effect.gen(function* () {
      const { mine, database } = yield* twoProjects();
      yield* mine.client.write("nodesUpdate", { id: mine.node, patch: { execution: "executed" } });
      const [project] = dumpRows(database.db).hermes_projects as ReadonlyArray<Json>;
      expect(project?.data_json).not.toMatch(/formalState|completion|"progress"/);
      const rows = dumpRows(database.db).hermes_nodes as ReadonlyArray<Json>;
      expect(rows.some((row) => /formalState|completion/.test(row.data_json))).toBe(false);
    }),
  );
});

describe("negative matrix", () => {
  const CROSS_PROJECT: ReadonlyArray<
    readonly [name: string, method: Method, build: (seeded: Seeded) => Json, expected: string]
  > = [
    [
      "node update",
      "nodesUpdate",
      ({ foreign }) => ({ id: foreign.node, patch: { title: "Tomada" } }),
      "cross_project",
    ],
    ["node deletion", "nodesDelete", ({ foreign }) => ({ id: foreign.node }), "cross_project"],
    [
      "parent on creation",
      "nodesCreate",
      ({ foreign }) => ({ data: { title: "X", parent: foreign.node } }),
      "cross_project",
    ],
    [
      "parent that is another project",
      "nodesCreate",
      () => ({ data: { title: "X", parent: "p2" } }),
      "cross_project",
    ],
    [
      "parent on update",
      "nodesUpdate",
      ({ mine, foreign }) => ({ id: mine.node, patch: { parent: foreign.node } }),
      "cross_project",
    ],
    [
      "dependency source",
      "dependenciesCreate",
      ({ mine, foreign }) => ({ from: foreign.node, to: mine.node }),
      "cross_project",
    ],
    [
      "dependency target",
      "dependenciesCreate",
      ({ mine, foreign }) => ({ from: mine.node, to: foreign.node }),
      "cross_project",
    ],
    [
      "decision node",
      "decisionsCreate",
      ({ foreign }) => ({ data: { title: "X", node: foreign.node } }),
      "cross_project",
    ],
    [
      "replaced decision",
      "decisionsUpdate",
      ({ mine, foreign }) => ({ id: mine.decision, patch: { replaces: foreign.decision } }),
      "cross_project",
    ],
    [
      "decision of an approval",
      "approvalsCreate",
      ({ mine, foreign }) => ({
        data: {
          node: mine.node,
          kind: "Decisão arquitetural",
          title: "X",
          justification: "Y",
          decision: foreign.decision,
        },
      }),
      "cross_project",
    ],
    [
      "approval verdict",
      "approvalsDecide",
      ({ foreign }) => ({ id: foreign.approval, verdict: "Aprovar", reason: "Sim" }),
      "cross_project",
    ],
    [
      "evidence node",
      "evidenceCreate",
      ({ foreign }) => ({
        data: { node: foreign.node, type: "Commit", title: "X", author: "Y" },
      }),
      "cross_project",
    ],
    [
      "evidence verification",
      "evidenceVerify",
      ({ foreign }) => ({ id: foreign.evidence }),
      "cross_project",
    ],
    [
      "milestone member",
      "milestonesUpdate",
      ({ mine, foreign }) => ({ id: mine.milestone, patch: { members: [foreign.node] } }),
      "cross_project",
    ],
    [
      "criterion of another project",
      "evidenceCreate",
      ({ mine }) => ({
        data: { node: mine.node, type: "Commit", title: "X", author: "Y", criterion: "p2-c1" },
      }),
      "HermesNotFoundError",
    ],
    [
      "criterion of another step",
      "evidenceCreate",
      ({ mine }) => ({
        data: { node: mine.other, type: "Commit", title: "X", author: "Y", criterion: "p1-c1" },
      }),
      "HermesValidationError",
    ],
    [
      "step that does not exist",
      "nodesUpdate",
      () => ({ id: "node-nenhum", patch: { title: "X" } }),
      "HermesNotFoundError",
    ],
    [
      "document, which Hermes does not store",
      "decisionsCreate",
      ({ mine }) => ({ data: { title: "X", node: mine.node, doc: "doc-1" } }),
      "HermesNotFoundError",
    ],
    [
      "cycle in the hierarchy",
      "nodesUpdate",
      ({ mine }) => ({ id: mine.node, patch: { parent: mine.node } }),
      "HermesValidationError",
    ],
    [
      "step that others still use",
      "nodesDelete",
      ({ mine }) => ({ id: mine.node }),
      "HermesValidationError",
    ],
    [
      "unknown kind of approval",
      "approvalsCreate",
      ({ mine }) => ({
        data: { node: mine.node, kind: "Outro", title: "X", justification: "Y" },
      }),
      "HermesValidationError",
    ],
  ];

  it.effect.each(CROSS_PROJECT)("refuses a bad reference: %s", ([, method, build, expected]) =>
    Effect.gen(function* () {
      const seeded = yield* twoProjects();
      const before = dumpRows(seeded.database.db);
      const { tag, error } = yield* seeded.mine.client.write(method, build(seeded));
      expect(tag === "HermesAuthorizationError" ? error.reason : tag).toBe(expected);
      expect(dumpRows(seeded.database.db)).toEqual(before);
    }),
  );

  it.effect("refuses a dependency cycle and a repeated dependency", () =>
    Effect.gen(function* () {
      const { mine } = yield* twoProjects();
      const forward = { from: mine.node, to: mine.other };
      expect((yield* mine.client.write("dependenciesCreate", forward)).tag).toBe("ok");
      expect((yield* mine.client.write("dependenciesCreate", forward)).tag).toBe(
        "HermesConflictError",
      );
      const backward = { from: mine.other, to: mine.node };
      expect((yield* mine.client.write("dependenciesCreate", backward)).tag).toBe(
        "HermesValidationError",
      );
    }),
  );

  it.effect("refuses a project that never existed and one that was deleted", () =>
    Effect.gen(function* () {
      const { service, mine, database } = yield* twoProjects();
      const missing = makeClient(service, "p9");
      Object.assign(missing.position, mine.client.position);
      const data = { title: "X", parent: "p9" };
      expect((yield* missing.write("nodesCreate", { data })).tag).toBe("HermesNotFoundError");

      const removal = mine.client.input();
      const removed = yield* call(service, "projectsDelete", removal);
      expect(removed.tag).toBe("ok");
      const events = countEvents(database.db);
      expect(
        (yield* mine.client.write("nodesCreate", { data: { title: "X", parent: "p1" } })).tag,
      ).toBe("HermesNotFoundError");
      expect(yield* call(service, "projectsDelete", removal)).toEqual(removed);
      expect(countEvents(database.db)).toBe(events);
      expect((yield* makeClient(service, "p1").create()).value).toEqual(
        expect.objectContaining({ projectId: "p1", revision: 1 }),
      );
    }),
  );

  it.effect("does not let writes for a deleted project reach one that reuses its name", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const stale = client.input({ data: { title: "Antiga", parent: "p1" } });
      yield* client.write("projectsDelete");
      const again = { projectId: "p1", idempotencyKey: "de-novo", data: { name: "Outro" } };
      expect((yield* call(service, "projectsCreate", again)).tag).toBe("ok");
      expect((yield* call(service, "nodesCreate", stale)).tag).toBe("HermesLineageError");
    }),
  );

  const WRITES: ReadonlyArray<readonly [method: Method, build: (seeded: Seeded) => Json]> = [
    ["projectsUpdate", () => ({ patch: { name: "X" } })],
    ["projectsDelete", () => ({})],
    ["nodesCreate", () => ({ data: { title: "X", parent: "p1" } })],
    ["nodesUpdate", ({ mine }) => ({ id: mine.node, patch: { title: "X" } })],
    ["nodesDelete", ({ mine }) => ({ id: mine.other })],
    ["dependenciesCreate", ({ mine }) => ({ from: mine.node, to: mine.other })],
    ["dependenciesDelete", ({ mine }) => ({ from: mine.node, to: mine.other })],
    ["milestonesCreate", () => ({ data: { title: "X" } })],
    ["milestonesUpdate", ({ mine }) => ({ id: mine.milestone, patch: { title: "X" } })],
    ["milestonesDelete", ({ mine }) => ({ id: mine.milestone })],
    [
      "approvalsCreate",
      ({ mine }) => ({
        data: { node: mine.node, kind: "Aceite de risco", title: "X", justification: "Y" },
      }),
    ],
    ["approvalsDecide", ({ mine }) => ({ id: mine.approval, verdict: "Aprovar", reason: "Y" })],
    ["decisionsCreate", ({ mine }) => ({ data: { title: "X", node: mine.node } })],
    ["decisionsUpdate", ({ mine }) => ({ id: mine.decision, patch: { title: "X" } })],
    [
      "evidenceCreate",
      ({ mine }) => ({ data: { node: mine.node, type: "Commit", title: "X", author: "Y" } }),
    ],
    ["evidenceVerify", ({ mine }) => ({ id: mine.evidence })],
    ["evidenceDelete", ({ mine }) => ({ id: mine.evidence })],
    ["snapshotsCreate", () => ({ data: { label: "X" } })],
    ["backupCreate", () => ({})],
    ["backupRestore", () => ({ backupId: "bkp-1" })],
  ];

  it.effect.each(WRITES)(
    "%s refuses a session that may not write, and stale input",
    ([method, build]) =>
      Effect.gen(function* () {
        const seeded = yield* twoProjects();
        const { service, database, mine } = seeded;
        const before = dumpRows(database.db);
        const input = mine.client.input(build(seeded));
        const outcomes = [
          yield* call(service, method, input, mcpClient),
          yield* call(service, method, input, { ...mcpClient, scopes: readOnly.scopes }),
          yield* call(service, method, input, readOnly),
          yield* call(service, method, { ...input, lineageId: "lin-antiga" }),
          yield* call(service, method, { ...input, expectedRevision: input.expectedRevision - 1 }),
          yield* call(service, method, { ...input, at: NOW }),
        ];
        expect(outcomes.map(({ tag, error }) => error.reason ?? tag)).toEqual([
          "mcp_client",
          "mcp_client",
          "missing_scope",
          "HermesLineageError",
          "HermesConflictError",
          "HermesValidationError",
        ]);
        expect(dumpRows(database.db)).toEqual(before);
      }),
  );

  it.effect("refuses to read or create for an MCP client", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const created = yield* makeClient(service, "p1", mcpClient).create();
      const listed = yield* call(service, "projectsList", {}, mcpClient);
      expect([created.error.reason, listed.error.reason]).toEqual(["mcp_client", "mcp_client"]);
    }),
  );
});

describe("retries", () => {
  it.effect("answers a repeated request once, and refuses its key for another one", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      const client = makeClient(service, "p1");
      const created = yield* client.create();
      expect(yield* client.create()).toEqual(created);
      const input = client.input({ data: { title: "Única", parent: "p1" } });
      const first = yield* call(service, "nodesCreate", input);
      expect(first.tag).toBe("ok");
      const settled = dumpRows(database.db);

      expect(yield* call(service, "nodesCreate", input)).toEqual(first);
      const other = { ...input, data: { title: "Diferente", parent: "p1" } };
      expect((yield* call(service, "nodesCreate", other)).tag).toBe("HermesConflictError");
      expect((yield* client.create("Outro nome")).tag).toBe("HermesConflictError");
      expect(dumpRows(database.db)).toEqual(settled);
    }),
  );

  it.effect("answers a repeated verdict, whose record can no longer be decided", () =>
    Effect.gen(function* () {
      const { service, mine, database } = yield* twoProjects();
      const verdict = { id: mine.approval, verdict: "Rejeitar", reason: "Falta teste" };
      const input = mine.client.input(verdict);
      const first = yield* call(service, "approvalsDecide", input);
      expect(first.tag).toBe("ok");
      const events = countEvents(database.db);
      expect(yield* call(service, "approvalsDecide", input)).toEqual(first);
      yield* mine.client.refresh();
      expect(yield* mine.client.write("approvalsDecide", verdict)).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "forbidden_transition" },
      });
      expect(countEvents(database.db)).toBe(events);
    }),
  );
});

describe("retries under other conditions", () => {
  it.effect("NB-03 does not answer one subject with what another one received", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const input = client.input({ data: { title: "Compartilhada", parent: "p1" } });
      const first = yield* call(service, "nodesCreate", input);
      expect(first.tag).toBe("ok");
      const settled = dumpRows(database.db);

      const second = { ...operator, subject: "outro-operador" };
      expect(yield* call(service, "nodesCreate", input, second)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "projects" },
      });
      const denied = yield* call(service, "nodesCreate", input, {
        ...second,
        scopes: readOnly.scopes,
      });
      expect(denied).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "missing_scope" },
      });
      expect(dumpRows(database.db)).toEqual(settled);

      const current = { ...input, expectedRevision: first.value.revision };
      const own = yield* call(service, "nodesCreate", current, second);
      expect(own.tag).toBe("ok");
      expect(recordId(own)).not.toBe(recordId(first));
      const kept = database.db
        .prepare("SELECT subject FROM hermes_idempotency WHERE idempotency_key = ? ORDER BY rowid")
        .all(input.idempotencyKey);
      expect(kept.map(({ subject }) => subject)).toEqual([operator.subject, second.subject]);
      expect(yield* call(service, "nodesCreate", input)).toEqual(first);
      expect(yield* call(service, "nodesCreate", current, second)).toEqual(own);
    }),
  );

  it.effect("NB-03 repeats an answer from before GitHub took the step over, and no change", () =>
    Effect.gen(function* () {
      const { service, mine, database } = yield* twoProjects();
      const input = mine.client.input({ id: mine.node, patch: { title: "Antes do GitHub" } });
      const first = yield* call(service, "nodesUpdate", input);
      expect(first.tag).toBe("ok");
      yield* mine.client.refresh();
      database.db
        .prepare(
          `UPDATE hermes_nodes SET data_json = json_set(data_json, '$.title', 'Do GitHub',
             '$.external', json('{"connectionId":"con-1"}')) WHERE id = ?`,
        )
        .run(mine.node);
      const imported = dumpRows(database.db);

      expect(yield* call(service, "nodesUpdate", input)).toEqual(first);
      expect(dumpRows(database.db)).toEqual(imported);
      const { id, patch } = input;
      expect(yield* mine.client.write("nodesUpdate", { id, patch })).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "locked_by_origin", path: "title" },
      });
      expect(dumpRows(database.db)).toEqual(imported);
    }),
  );
});

describe("restore", () => {
  it.effect("B-01 restores one project while the other one keeps working", () =>
    Effect.gen(function* () {
      const { service, mine, foreign, database, stateDir } = yield* twoProjects();
      const { client } = mine;
      const original = yield* client.read("roadmapGet");
      const { value: backup } = yield* client.write("backupCreate");
      yield* client.refresh();
      const old = { ...client.position };
      yield* client.write("nodesUpdate", { id: mine.node, patch: { title: "Mudada" } });
      yield* client.write("evidenceDelete", { id: mine.evidence });
      yield* foreign.client.write("nodesUpdate", {
        id: foreign.node,
        patch: { title: "Alheia mudada" },
      });
      const stale = client.input({ data: { title: "Antiga", parent: "p1" } });
      const untouched = yield* foreign.client.read("roadmapGet");
      const events = dumpRows(database.db).hermes_events ?? [];

      const { backupId } = backup;
      const restored = yield* client.write("backupRestore", { backupId });
      expect(restored).toMatchObject({ tag: "ok", value: { previousLineageId: old.lineageId } });
      const { value: roadmap } = yield* client.read("roadmapGet");
      const { lineageId, revision, ...content } = original.value;
      expect(roadmap).toMatchObject(content);
      expect(roadmap.lineageId).toBe(restored.value.lineageId);
      expect(roadmap.lineageId).not.toBe(lineageId);
      expect(roadmap.revision).toBe(restored.value.revision);
      expect(roadmap.revision).toBeGreaterThan(revision);

      const kept = dumpRows(database.db).hermes_events ?? [];
      expect(kept.slice(0, events.length)).toEqual(events);
      expect(kept).toHaveLength(events.length + 1);
      const { value: page } = yield* client.read("eventsList", { limit: 200 });
      expect(restored.value.records.events).toBe(page.events.length);
      expect((yield* call(service, "nodesCreate", stale)).tag).toBe("HermesLineageError");
      const renewed = { ...stale, idempotencyKey: "nova", expectedRevision: roadmap.revision };
      expect((yield* call(service, "nodesCreate", renewed)).tag).toBe("HermesLineageError");
      expect(countEvents(database.db)).toBe(kept.length);

      expect(yield* foreign.client.read("roadmapGet")).toEqual(untouched);
      const position = { ...foreign.client.position };
      const data = { title: "Segue", parent: "p2" };
      expect(yield* foreign.client.write("nodesCreate", { data })).toMatchObject({
        tag: "ok",
        value: { lineageId: position.lineageId, revision: position.expectedRevision + 1 },
      });
      const saved = NodeFS.readdirSync(stateDir).filter((name) => name.includes("before-restore"));
      expect(saved).toHaveLength(1);
    }),
  );

  const putLinks = (
    { repository }: Pick<Seeded, "repository">,
    projectId: string,
    refs: ReadonlyArray<string>,
  ) =>
    repository.withTransaction({ projectId }, (tx) => {
      tx.authorize(authorization());
      for (const [index, ref] of refs.entries()) {
        const record = link(`l${index + 1}`, ref, projectId);
        tx.links.put({ projectId, record, expectedRevision: null });
      }
    });

  it.effect("NB-02 checks the links of the restored project, and only those", () =>
    Effect.gen(function* () {
      const states = new Map<string, HermesLinkState>([
        ["dono/repo#1", "orphan"],
        ["dono/repo#2", "unavailable"],
      ]);
      const asked = new Set<string>();
      const hermes = yield* openHermes(undefined, {
        reconcileLinks({ projectId, externalId }) {
          asked.add(projectId);
          return states.get(externalId) ?? "active";
        },
      });
      const { service, database } = hermes;
      const client = makeClient(service, "p1");
      yield* client.create();
      yield* makeClient(service, "p2").create();
      putLinks(hermes, "p1", ["dono/repo#1", "dono/repo#2", "dono/repo#3"]);
      putLinks(hermes, "p2", ["dono/repo#1"]);
      const links = () =>
        database.db
          .prepare(
            "SELECT project_id, id, state, last_known_json FROM hermes_links ORDER BY project_id, id",
          )
          .all();
      const known = links();
      yield* client.refresh();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();

      const input = client.input({ backupId });
      const first = yield* call(service, "backupRestore", input);
      expect(first.tag).toBe("ok");
      const expected = ["orphan", "unavailable", "active", "active"];
      expect(links()).toEqual(known.map((row, index) => ({ ...row, state: expected[index] })));
      expect([...asked]).toEqual(["p1"]);
      expect((yield* client.read("projectsGet")).value.linkState).toBe("unavailable");

      yield* client.refresh();
      const settled = links();
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      expect(links()).toEqual(settled);

      // The first request names the lineage that its own restore ended, so it cannot run again.
      const rows = dumpRows(database.db);
      expect((yield* call(service, "backupRestore", input)).tag).toBe("HermesLineageError");
      expect(dumpRows(database.db)).toEqual(rows);
    }),
  );

  it.effect("NB-02 keeps an unavailable link as it was when nothing can check it", () =>
    Effect.gen(function* () {
      const hermes = yield* openHermes();
      const { service, repository, database } = hermes;
      const client = makeClient(service, "p1");
      yield* client.create();
      putLinks(hermes, "p1", ["dono/repo#1"]);
      repository.reconcileLinks(() => "unavailable");
      const links = () => dumpRows(database.db).hermes_links;
      const before = links();
      yield* client.refresh();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      expect(before).toMatchObject([{ state: "unavailable" }]);
      expect(links()).toEqual(before);
    }),
  );
});

describe("authorship", () => {
  it.effect.each([
    ["decisionsCreate", { proposer: "Diretor" }, "stamp_field"],
    ["decisionsCreate", { account: "outra-conta" }, "stamp_field"],
    ["evidenceCreate", { verifiedBy: "Diretor" }, "stamp_field"],
    ["evidenceCreate", { date: "2020-01-01T00:00:00.000Z" }, "server_field"],
    ["evidenceCreate", { verification: "verified" }, "forbidden_transition"],
    ["approvalsCreate", { created: "2020-01-01" }, "server_field"],
    ["snapshotsCreate", { date: "2020-01-01T00:00:00.000Z" }, "server_field"],
  ] as const)("%s refuses a forged %o", ([method, forged, reason]) =>
    Effect.gen(function* () {
      const { mine, database } = yield* twoProjects();
      const events = countEvents(database.db);
      const { node } = mine;
      const valid = {
        decisionsCreate: { node, title: "X" },
        evidenceCreate: { node, type: "Commit", title: "X", author: "Y" },
        approvalsCreate: { node, kind: "Aceite de risco", title: "X", justification: "Y" },
        snapshotsCreate: { label: "X" },
      };
      const outcome = yield* mine.client.write(method, { data: { ...valid[method], ...forged } });
      expect(outcome).toMatchObject({ tag: "HermesAuthorizationError", error: { reason } });
      expect(countEvents(database.db)).toBe(events);
    }),
  );

  it.effect("stamps the session and the server clock on records and events", () =>
    Effect.gen(function* () {
      const { mine } = yield* twoProjects();
      const { value } = yield* mine.client.read("roadmapGet");
      expect(value.evidence).toMatchObject([
        {
          record: {
            date: NOW,
            author: "Equipe",
            verification: "declared",
            account: "desktop-bootstrap",
          },
        },
      ]);
      expect(value.approvals).toMatchObject([{ record: { account: "desktop-bootstrap" } }]);
      const { value: page } = yield* mine.client.read("eventsList");
      const events: ReadonlyArray<Json> = page.events;
      expect(events.every((event) => event.by === AUTHORSHIP && event.date === NOW)).toBe(true);
      expect(events.every((event) => event.account === "desktop-bootstrap")).toBe(true);
    }),
  );

  it.effect("keeps the events and the snapshots of each project apart", () =>
    Effect.gen(function* () {
      const { mine, foreign } = yield* twoProjects();
      yield* foreign.client.write("snapshotsCreate", { data: { label: "Alheio" } });
      expect((yield* mine.client.read("snapshotsList")).value.snapshots).toEqual([]);
      const { value } = yield* mine.client.read("eventsList", { limit: 200 });
      expect(new Set(value.events.map((event: Json) => event.p))).toEqual(new Set(["p1"]));
      expect((yield* mine.client.read("eventsList", { cursor: "abc" })).tag).toBe(
        "HermesValidationError",
      );
      expect((yield* mine.client.read("eventsList", { limit: 201 })).tag).toBe(
        "HermesValidationError",
      );
    }),
  );
});

describe("acceptance", () => {
  const accepted = Effect.fn("accepted")(function* () {
    const { service, repository } = yield* openHermes();
    const client = makeClient(service, "p1");
    yield* client.create();
    const group = recordId(
      yield* client.write("nodesCreate", { data: { title: "Grupo", parent: "p1" } }),
    );
    const leaf = recordId(
      yield* client.write("nodesCreate", { data: { title: "Folha", parent: group } }),
    );
    yield* client.write("nodesUpdate", { id: leaf, patch: { execution: "executed" } });
    const approve = Effect.fn("approve")(function* (node: string) {
      const request = yield* client.write("approvalsCreate", {
        data: { node, kind: "Aprovação de entrega", title: "Aceite", justification: "Pronto" },
      });
      return yield* client.write("approvalsDecide", {
        id: recordId(request),
        verdict: "Aprovar",
        reason: "Conferido",
      });
    });
    yield* approve(leaf);
    yield* approve(group);
    const approvals = () =>
      client
        .read("roadmapGet")
        .pipe(
          Effect.map(({ value }) =>
            Object.fromEntries(
              value.nodes.map(({ record }: Json) => [record.title, record.approval]),
            ),
          ),
        );
    const deliveries = (nodeId: string) =>
      repository.read({ projectId: "p1" }, (tx) => tx.lineage.list({ projectId: "p1" }, nodeId));
    return { client, group, leaf, approvals, deliveries };
  });

  it.effect("records one delivery revision per submitted content", () =>
    Effect.gen(function* () {
      const { client, leaf, group, deliveries } = yield* accepted();
      const hash = expect.stringMatching(/^[0-9a-f]{64}$/);
      expect(deliveries(leaf)).toEqual([
        {
          projectId: "p1",
          nodeId: leaf,
          sequence: 1,
          deliveryContentHash: hash,
          deliveryRevision: hash,
          recordedAt: NOW,
        },
      ]);
      expect(deliveries(group)).toHaveLength(1);
      yield* client.write("nodesUpdate", { id: leaf, patch: { priority: 1 } });
      expect(deliveries(leaf)).toHaveLength(1);
      yield* client.write("evidenceCreate", {
        data: { node: leaf, type: "Commit", title: "Nova", author: "Equipe" },
      });
      expect(deliveries(leaf).map(({ sequence }) => sequence)).toEqual([1, 2]);
      expect(new Set(deliveries(leaf).map((entry) => entry.deliveryContentHash)).size).toBe(2);
    }),
  );

  it.effect.each([
    ["a new step", "nodesCreate", () => ({ data: { title: "Nova", parent: "GROUP" } })],
    ["a new title", "nodesUpdate", () => ({ id: "LEAF", patch: { title: "Folha revista" } })],
    ["a step moved away", "nodesUpdate", () => ({ id: "LEAF", patch: { parent: "p1" } })],
  ] as const)("a group loses its approval after %s", ([, method, build]) =>
    Effect.gen(function* () {
      const { client, group, leaf, approvals } = yield* accepted();
      expect(yield* approvals()).toEqual({ Grupo: "approved", Folha: "approved" });
      const input = JSON.parse(
        JSON.stringify(build()).replace("GROUP", group).replace("LEAF", leaf),
      ) as Json;
      expect((yield* client.write(method, input)).tag).toBe("ok");
      expect((yield* approvals()).Grupo).toBe("awaiting");
    }),
  );

  it.effect(
    "an approval replaces the earlier decision, and withdrawing it clears the approver",
    () =>
      Effect.gen(function* () {
        const { mine } = yield* twoProjects();
        const { client, node, decision } = mine;
        const next = recordId(
          yield* client.write("decisionsCreate", {
            data: { title: "Nova decisão", node, replaces: decision },
          }),
        );
        const request = yield* client.write("approvalsCreate", {
          data: {
            node,
            kind: "Decisão arquitetural",
            title: "X",
            justification: "Y",
            decision: next,
          },
        });
        const verdict = { id: recordId(request), verdict: "Aprovar", reason: "Sim" };
        yield* client.write("approvalsDecide", verdict);
        const decisions = () =>
          client
            .read("roadmapGet")
            .pipe(Effect.map(({ value }) => value.decisions.map(({ record }: Json) => record)));
        expect(yield* decisions()).toMatchObject([
          { status: "Substituída", supersededBy: next },
          { status: "Aprovada", approver: AUTHORSHIP, approverAccount: "desktop-bootstrap" },
        ]);
        yield* client.write("decisionsUpdate", { id: next, patch: { status: "Em análise" } });
        expect((yield* decisions())[1]).toMatchObject({ approver: null, effective: null });
      }),
  );
});

describe("secrets", () => {
  const all = Object.values(SECRETS);
  const leaks = (text: string) => all.filter((secret) => text.includes(secret));

  it.effect("BY-10 stores none of them in rows, events, retries, or backups", () =>
    Effect.gen(function* () {
      const { mine, database, stateDir } = yield* twoProjects();
      const { client, node, decision, approval } = mine;
      const text = all.join("\n");
      const answers = [
        yield* client.write("projectsUpdate", { patch: { description: text } }),
        yield* client.write("nodesUpdate", {
          id: node,
          patch: { description: text, blocked: { reason: text } },
        }),
        yield* client.write("evidenceCreate", {
          data: { node, type: "Commit", title: text, author: text, ref: text },
        }),
        yield* client.write("decisionsUpdate", {
          id: decision,
          patch: { why: text, alternatives: [text], reason: text },
        }),
        yield* client.write("approvalsDecide", { id: approval, verdict: "Aprovar", reason: text }),
        yield* client.write("snapshotsCreate", { data: { label: text } }),
        yield* client.write("milestonesCreate", { data: { title: text } }),
      ];
      expect(answers.map(({ tag }) => tag)).toEqual(answers.map(() => "ok"));
      expect(leaks(JSON.stringify(answers))).toEqual([]);
      const rows = JSON.stringify(dumpRows(database.db));
      expect(rows.split("[segredo removido]").length).toBeGreaterThan(30);
      expect(leaks(rows)).toEqual([]);

      const backup = yield* client.write("backupCreate");
      const file = NodePath.join(stateDir, "hermes-backups", `${backup.value.backupId}.sqlite`);
      expect(leaks(NodeFS.readFileSync(file, "latin1"))).toEqual([]);
    }),
  );

  it.effect("BY-10 repeats none of them in errors, and refuses them as keys", () =>
    Effect.gen(function* () {
      const { service, mine, database } = yield* twoProjects();
      const before = dumpRows(database.db);
      const { github } = SECRETS;
      const outcomes = [
        yield* mine.client.write("nodesUpdate", { id: github, patch: { title: "X" } }),
        yield* mine.client.write("backupRestore", { backupId: github }),
        yield* mine.client.write("nodesCreate", {
          idempotencyKey: github,
          data: { title: "X", parent: "p1" },
        }),
        yield* makeClient(service, github).create(),
        yield* call(service, "nodesCreate", {
          ...mine.client.input({ data: { title: "X", parent: "p1" } }),
          lineageId: github,
        }),
      ];
      expect(outcomes.map(({ tag }) => tag)).toEqual([
        "HermesNotFoundError",
        "HermesNotFoundError",
        "HermesValidationError",
        "HermesValidationError",
        "HermesLineageError",
      ]);
      const texts = outcomes.map(({ error }) => `${JSON.stringify(error)} ${error.message}`);
      expect(leaks(texts.join("\n"))).toEqual([]);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );

  it.effect("BY-10 logs a storage failure without them, and reports only its reason", () =>
    Effect.gen(function* () {
      const { mine, database } = yield* twoProjects();
      database.db.exec(`CREATE TRIGGER quebra BEFORE INSERT ON hermes_nodes
        BEGIN SELECT RAISE(ABORT, 'falha com ${SECRETS.github}'); END`);
      const lines: Array<string> = [];
      const capture = Logger.make<unknown, void>(({ message }) => {
        lines.push(JSON.stringify(message));
      });
      const outcome = yield* mine.client
        .write("nodesCreate", { data: { title: "X", parent: "p1" } })
        .pipe(Effect.provide(Logger.layer([capture]).pipe(Layer.provide(Layer.empty))));
      expect(outcome).toMatchObject({
        tag: "HermesUnavailableError",
        error: { operation: "hermes.nodes.create", reason: "storage_failed" },
      });
      expect(lines.join("\n")).toContain("falha com [segredo removido]");
      expect(leaks(lines.join("\n") + JSON.stringify(outcome))).toEqual([]);
    }),
  );
});

describe("BY-12 ingestion", () => {
  const event = (sequence: number, extra: Partial<HermesEvent> = {}) => ({
    sequence,
    event: {
      id: `ev-in-${sequence}`,
      p: "p1",
      title: `Evento ${sequence}`,
      date: NOW,
      by: "Agente",
      source: "Teste",
      nature: "agent_claim" as const,
      ai: true,
      ...extra,
    },
  });

  it.effect("takes repeated, late, and unordered events once, and moves no state", () =>
    Effect.gen(function* () {
      const { mine, repository, database } = yield* twoProjects();
      yield* mine.client.write("nodesUpdate", {
        id: mine.node,
        patch: { execution: "executed", review: "awaiting", approval: "awaiting" },
      });
      const before = dumpRows(database.db);
      const ingest = (...events: ReadonlyArray<ReturnType<typeof event>>) =>
        repository.ingestSyntheticEvents("agente", events);

      expect(ingest(event(2), event(1), event(2))).toEqual({
        inserted: 2,
        duplicates: 1,
        lastSequence: 2,
      });
      expect(ingest(event(5), event(4))).toEqual({ inserted: 2, duplicates: 0, lastSequence: 2 });
      const approval = event(3, {
        node: mine.node,
        nature: "human_decision",
        title: `Aprovada ${SECRETS.github}`,
      });
      expect(ingest(approval)).toEqual({ inserted: 1, duplicates: 0, lastSequence: 3 });
      expect(ingest(event(4), event(5))).toEqual({ inserted: 0, duplicates: 2, lastSequence: 5 });

      const after = dumpRows(database.db);
      const changed = Object.keys(after).filter(
        (table) => JSON.stringify(after[table]) !== JSON.stringify(before[table]),
      );
      expect(changed.filter((table) => !table.startsWith("sqlite_"))).toEqual([
        "hermes_events",
        "hermes_ingestion_checkpoints",
      ]);
      expect(JSON.stringify(after)).not.toContain(SECRETS.github);
    }),
  );

  it.effect("pauses inside the transaction, so a failure there leaves nothing", () =>
    Effect.gen(function* () {
      const { repository, database } = yield* openHermes();
      const seen: Array<readonly [number, boolean, number]> = [];
      const stop = () =>
        repository.ingestSyntheticEvents("agente", [event(1), event(2), event(3)], {
          pauseAfterInsert(checkpoint) {
            seen.push([checkpoint, database.db.isTransaction, countEvents(database.db)]);
            if (checkpoint === 3) throw new Error("interrupted");
          },
        });
      expect(stop).toThrow("interrupted");
      expect(seen).toEqual([
        [1, true, 1],
        [2, true, 2],
        [3, true, 3],
      ]);
      expect(countEvents(database.db)).toBe(2);
      expect(repository.ingestSyntheticEvents("agente", [event(3)])).toEqual({
        inserted: 1,
        duplicates: 0,
        lastSequence: 3,
      });
    }),
  );
});

describe("boundaries", () => {
  const SERVER = NodePath.resolve(import.meta.dirname, "..");
  const read = (path: string) => NodeFS.readFileSync(path, "utf8");
  const sourcesOf = (directory: string) =>
    NodeFS.readdirSync(directory)
      .filter((name) => name.endsWith(".ts") && !/\.test\.ts$|TestSupport/.test(name))
      .map((name) => NodePath.join(directory, name));

  it.effect("BY-05 offers no Hermes tool to an MCP client", () =>
    Effect.gen(function* () {
      const toolkits = NodePath.join(SERVER, "mcp", "toolkits");
      const files = NodeFS.readdirSync(toolkits)
        .map((name) => NodePath.join(toolkits, name, "tools.ts"))
        .filter((path) => NodeFS.existsSync(path));
      const modules = yield* Effect.forEach(files, (path) =>
        Effect.promise(
          () => import(moduleUrl(NodePath.relative(import.meta.dirname, path))) as Promise<Json>,
        ),
      );
      const tools = modules
        .flatMap((module) => Object.values(module))
        .filter((value) => typeof value === "function" && "tools" in value)
        .flatMap((toolkit) => Object.entries<Json>(toolkit.tools));
      expect(files.length).toBeGreaterThan(10);
      expect(tools.length).toBeGreaterThan(50);
      const found = tools.filter(([name, tool]) => /hermes/i.test(`${name} ${tool.description}`));
      expect(found.map(([name]) => name)).toEqual([]);
      expect(read(NodePath.join(SERVER, "mcp", "McpHttpServer.ts"))).not.toMatch(/hermes/i);
    }),
  );

  it("BY-08 reaches no network, model, or agent driver", () => {
    const core = NodePath.resolve(SERVER, "../../../packages/hermes-core/src");
    const sources = [...sourcesOf(core), ...sourcesOf(import.meta.dirname)];
    expect(sources.length).toBeGreaterThan(20);
    const imports = sources.flatMap((path) =>
      [...read(path).matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1] ?? ""),
    );
    expect(imports.length).toBeGreaterThan(60);
    const forbidden =
      /^node:(?:https?|http2|net|tls|dgram|dns|child_process)|undici|axios|^ws$|openai|anthropic|\bai\b|\/(?:http|socket)\b|[Pp]rovider|[Dd]river|orchestration/;
    expect(imports.filter((name) => forbidden.test(name))).toEqual([]);
    const calls = sources.filter((path) =>
      /\bfetch\(|new WebSocket\(|XMLHttpRequest/.test(read(path)),
    );
    expect(calls).toEqual([]);
  });
});
