// oxlint-disable effecttsgo/node-builtin-import -- These tests read the stored rows, the backup files, and the sources.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeSqlite from "node:sqlite";

import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import { deliveryContentHash } from "@t3tools/hermes-core/canonical";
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
  it.effect("creates, reads, changes, and deletes through all 49 methods", () =>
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

      const selection = {
        profile: "briefing",
        scope: { type: "project" },
        allowedCategories: ["overview"],
        maxChars: 5000,
      };
      const preview = yield* read("contextPreview", selection);
      expect(preview.presentedMarkdown).toContain("Renomeado");
      const sent = yield* write("contextSend", {
        ...selection,
        target: { kind: "governed_export" },
        consent: true,
        consentSha256: preview.presentedSha256,
      });
      expect(yield* read("contextManifests")).toMatchObject({
        manifests: [{ record: { id: recordId(sent), sentSha256: preview.presentedSha256 } }],
      });

      const session = { node: second, environment: "local" };
      const thread = recordId(
        yield* write("linksCreate", {
          data: { ...session, targetKind: "thread", externalId: "thread-1", role: "primary" },
        }),
      );
      // Nothing answers for T3 in this test, so the link is unavailable and not an orphan.
      expect(yield* write("linksReconcile")).toMatchObject({
        value: { hasChanges: true, changedLinks: [{ record: { id: thread } }] },
      });
      expect(yield* read("linksList")).toMatchObject({
        links: [{ record: { id: thread, state: "unavailable", by: AUTHORSHIP } }],
      });
      const captured = recordId(
        yield* write("linksCaptureEvidence", {
          node: second,
          source: { kind: "link", id: thread },
        }),
      );
      yield* write("evidenceDelete", { id: captured });
      const handoff = { fromThreadId: "thread-1", toThreadId: "thread-2", summary: "Falta testar" };
      yield* write("handoffsCreate", {
        data: { ...session, ...handoff, manifestId: recordId(sent) },
      });
      expect(yield* read("handoffsList")).toMatchObject({
        handoffs: [{ record: { manifestSha256: preview.presentedSha256, by: AUTHORSHIP } }],
      });
      yield* write("linksDelete", { id: thread });
      expect(yield* read("linksList")).toEqual({ links: [] });
      expect(yield* read("fatigueGet")).toMatchObject({ invalidationsTotal: 0 });
      expect(yield* read("gitEvidenceList")).toEqual({ evidence: [] });
      expect(yield* read("ciEvidenceList")).toEqual({ evidence: [] });
      expect(yield* read("terminalEvidenceList")).toEqual({ evidence: [] });
      expect(yield* read("runtimePolicyGet")).toEqual({ policies: [] });
      expect(yield* read("capabilitiesList")).toMatchObject({
        capabilities: [
          { record: { provider: "local", capability: "thread_dispatch", status: "homologated" } },
        ],
      });
      expect(yield* read("interruptedApprovalsList")).toEqual({ approvals: [] });
      const source = recordId(
        yield* write("memorySourcesAuthorize", {
          data: { label: "Notas", vault: "Vault", scope: ["Notas"] },
        }),
      );
      // Nothing can read a source in this test, so it is declared as unavailable.
      expect(yield* write("memorySourcesObserve", { id: source })).toMatchObject({
        value: { record: { availability: "unavailable", reason: "source_reader_missing" } },
      });
      yield* write("memorySourcesRevoke", { id: source });
      expect(yield* read("memorySourcesList")).toMatchObject({
        sources: [{ record: { id: source, state: "revoked", revokedBy: AUTHORSHIP } }],
        observations: [],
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
  type Names = Pick<Seeded, "mine"> & {
    readonly foreign: Omit<Seeded["foreign"], "client"> & {
      readonly client: Pick<Seeded["foreign"]["client"], "projectId">;
    };
  };
  const FOREIGN: ReadonlyArray<
    readonly [name: string, method: Method, build: (names: Names) => Json]
  > = [
    [
      "node update",
      "nodesUpdate",
      ({ foreign }) => ({ id: foreign.node, patch: { title: "Tomada" } }),
    ],
    ["node deletion", "nodesDelete", ({ foreign }) => ({ id: foreign.node })],
    [
      "parent on creation",
      "nodesCreate",
      ({ foreign }) => ({ data: { title: "X", parent: foreign.node } }),
    ],
    [
      "parent that is another project",
      "nodesCreate",
      ({ foreign }) => ({ data: { title: "X", parent: foreign.client.projectId } }),
    ],
    [
      "parent on update",
      "nodesUpdate",
      ({ mine, foreign }) => ({ id: mine.node, patch: { parent: foreign.node } }),
    ],
    [
      "dependency source",
      "dependenciesCreate",
      ({ mine, foreign }) => ({ from: foreign.node, to: mine.node }),
    ],
    [
      "dependency target",
      "dependenciesCreate",
      ({ mine, foreign }) => ({ from: mine.node, to: foreign.node }),
    ],
    [
      "decision node",
      "decisionsCreate",
      ({ foreign }) => ({ data: { title: "X", node: foreign.node } }),
    ],
    [
      "replaced decision",
      "decisionsUpdate",
      ({ mine, foreign }) => ({ id: mine.decision, patch: { replaces: foreign.decision } }),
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
    ],
    [
      "approval verdict",
      "approvalsDecide",
      ({ foreign }) => ({ id: foreign.approval, verdict: "Aprovar", reason: "Sim" }),
    ],
    [
      "evidence node",
      "evidenceCreate",
      ({ foreign }) => ({
        data: { node: foreign.node, type: "Commit", title: "X", author: "Y" },
      }),
    ],
    ["evidence verification", "evidenceVerify", ({ foreign }) => ({ id: foreign.evidence })],
    [
      "milestone member",
      "milestonesUpdate",
      ({ mine, foreign }) => ({ id: mine.milestone, patch: { members: [foreign.node] } }),
    ],
  ];

  it.effect.each(FOREIGN)(
    "NB-01 answers for a record of another project as for one that does not exist: %s",
    ([, method, build]) =>
      Effect.gen(function* () {
        const { mine, foreign, database } = yield* twoProjects();
        const before = dumpRows(database.db);
        const missing = {
          node: "node-nenhum",
          other: "node-nenhum",
          decision: "dec-nenhuma",
          evidence: "evd-nenhuma",
          milestone: "ms-nenhum",
          approval: "ap-nenhuma",
          client: { projectId: "p-nenhum" },
        };
        const taken = yield* mine.client.write(method, build({ mine, foreign }));
        const absent = yield* mine.client.write(method, build({ mine, foreign: missing }));
        expect(absent.tag).toBe("HermesNotFoundError");
        expect(taken.tag).toBe(absent.tag);
        expect(Object.keys(taken.error).toSorted()).toEqual(Object.keys(absent.error).toSorted());
        expect(taken.error.collection).toBe(absent.error.collection);
        expect(dumpRows(database.db)).toEqual(before);
      }),
  );

  const BAD_REFERENCES: ReadonlyArray<
    readonly [name: string, method: Method, build: (seeded: Seeded) => Json, expected: string]
  > = [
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

  it.effect.each(BAD_REFERENCES)("refuses a bad reference: %s", ([, method, build, expected]) =>
    Effect.gen(function* () {
      const seeded = yield* twoProjects();
      const before = dumpRows(seeded.database.db);
      expect((yield* seeded.mine.client.write(method, build(seeded))).tag).toBe(expected);
      expect(dumpRows(seeded.database.db)).toEqual(before);
    }),
  );

  it.effect("NB-01 does not tell that a backup belongs to another project", () =>
    Effect.gen(function* () {
      const { mine, foreign } = yield* twoProjects();
      const { backupId } = (yield* foreign.client.write("backupCreate")).value;
      for (const id of [backupId, "bkp-nenhum"]) {
        const refusal = { tag: "HermesNotFoundError", error: { collection: "backups", id } };
        expect(yield* mine.client.read("backupVerify", { backupId: id })).toMatchObject(refusal);
        expect(yield* mine.client.write("backupRestore", { backupId: id })).toMatchObject(refusal);
      }
      const { node } = foreign;
      expect(yield* mine.client.read("nodesGet", { id: node })).toMatchObject({
        tag: "HermesNotFoundError",
        error: { collection: "nodes", id: node },
      });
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
      expect(first).toMatchObject({
        tag: "ok",
        value: { linkReport: { active: 1, orphan: 1, unavailable: 1 } },
      });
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
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject({
        tag: "ok",
        value: { linkReport: { active: 0, orphan: 0, unavailable: 1 } },
      });
      expect(before).toMatchObject([{ state: "unavailable" }]);
      expect(links()).toEqual(before);
    }),
  );

  const REFUSE_RETRY_RECORD = `CREATE TRIGGER quebra BEFORE INSERT ON hermes_idempotency
    WHEN NEW.operation = 'hermes.backup.restore' BEGIN SELECT RAISE(ABORT, 'falha'); END`;

  it.effect.each([
    ["before the event", true, ""],
    ["at the retry record, after the event", false, REFUSE_RETRY_RECORD],
  ] as const)("B-03 leaves everything as it was when a restore fails %s", ([, throws, trigger]) =>
    Effect.gen(function* () {
      let failing = true;
      const hermes = yield* openHermes(undefined, {
        reconcileLinks: () => "orphan",
        onBeforeRestoreAudit() {
          if (throws && failing) throw new Error("falha");
        },
      });
      const { service, database } = hermes;
      const client = makeClient(service, "p1");
      yield* client.create();
      yield* client.write("nodesCreate", { data: { title: "Antes", parent: "p1" } });
      putLinks(hermes, "p1", ["dono/repo#1"]);
      yield* client.refresh();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      yield* client.write("nodesCreate", { data: { title: "Depois", parent: "p1" } });
      database.db.exec(trigger);

      const before = dumpRows(database.db);
      const input = client.input({ backupId });
      expect(yield* call(service, "backupRestore", input)).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: "storage_failed" },
      });
      expect(database.db.isTransaction).toBe(false);
      expect(dumpRows(database.db)).toEqual(before);
      const data = { title: "Segue", parent: "p1" };
      expect(yield* client.write("nodesCreate", { data })).toMatchObject({
        tag: "ok",
        value: { lineageId: input.lineageId, revision: input.expectedRevision + 1 },
      });

      failing = false;
      if (trigger) database.db.exec("DROP TRIGGER quebra");
      const events = countEvents(database.db);
      const restored = yield* client.write("backupRestore", { backupId });
      expect(restored).toMatchObject({
        tag: "ok",
        value: { linkReport: { active: 0, orphan: 1, unavailable: 0 }, records: { nodes: 1 } },
      });
      expect(countEvents(database.db)).toBe(events + 1);
      const [kept, ...others] = dumpRows(database.db).hermes_idempotency as ReadonlyArray<Json>;
      expect(others).toEqual([]);
      expect(kept).toMatchObject({ lineage_id: restored.value.lineageId });
      expect(JSON.parse(kept?.response_json)).toEqual(restored.value);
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

  it.effect.each([
    ["Rejeitar", "Rejeitada"],
    ["Solicitar revisão", "Proposta"],
  ] as const)("B-05 %s takes the approval of a decision back", ([verdict, status]) =>
    Effect.gen(function* () {
      const { mine } = yield* twoProjects();
      const { client, node, decision } = mine;
      const decide = Effect.fn("decide")(function* (answer: string) {
        const kind = "Decisão arquitetural";
        const request = yield* client.write("approvalsCreate", {
          data: { node, kind, title: "X", justification: "Y", decision },
        });
        const id = recordId(request);
        yield* client.write("approvalsDecide", { id, verdict: answer, reason: "Motivo" });
        const { value } = yield* client.read("roadmapGet");
        const { value: page } = yield* client.read("eventsList", { limit: 200 });
        return {
          decision: value.decisions[0].record as Json,
          request: value.approvals.find(({ record }: Json) => record.id === id).record as Json,
          approvals: value.approvals.map(({ record }: Json) => record) as ReadonlyArray<Json>,
          events: page.events as ReadonlyArray<Json>,
        };
      });
      const approved = yield* decide("Aprovar");
      expect(approved.decision).toMatchObject({
        status: "Aprovada",
        approver: AUTHORSHIP,
        approverAccount: "desktop-bootstrap",
        effective: NOW.slice(0, 10),
      });
      const withdrawn = yield* decide(verdict);
      expect(withdrawn.decision).toMatchObject({ status, approver: null, effective: null });
      expect(withdrawn.decision).not.toHaveProperty("approverAccount");
      expect(withdrawn.approvals).toContainEqual(approved.request);
      expect(withdrawn.events.slice(0, approved.events.length)).toEqual(approved.events);
    }),
  );
});

describe("delivery approvals", () => {
  const scope = { projectId: "p1" };
  const digest = {
    sha256Hex: (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex"),
  };

  const openProject = Effect.fn("openProject")(function* () {
    const { service, repository, database } = yield* openHermes();
    const client = makeClient(service, "p1");
    yield* client.create();
    const add = (title: string, parent = "p1", extra: Json = {}) =>
      client.write("nodesCreate", { data: { title, parent, ...extra } }).pipe(Effect.map(recordId));
    const update = (id: string, patch: Json) => client.write("nodesUpdate", { id, patch });
    const request = (node: string) =>
      client
        .write("approvalsCreate", {
          data: { node, kind: "Aprovação de entrega", title: "Aceite", justification: "Pronto" },
        })
        .pipe(Effect.map(({ value }) => value.record as Json));
    const decide = (id: string, verdict = "Aprovar") =>
      client.write("approvalsDecide", { id, verdict, reason: "Conferido" });
    const node = (id: string) =>
      repository.read(scope, (tx) => tx.nodes.get({ ...scope, id })?.record);
    const approval = (id: string) =>
      repository.read(scope, (tx) => tx.approvals.get({ ...scope, id })?.record);
    const latest = (id: string) => repository.read(scope, (tx) => tx.lineage.latest(scope, id));
    const rows = () => dumpRows(database.db);
    return { client, database, add, update, request, decide, node, approval, latest, rows };
  });

  it.effect("B-01 approves only the delivery that was submitted with the request", () =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const { add, update, request, decide, node, approval, latest, rows } = project;
      const id = yield* add("Entrega A");
      yield* update(id, { execution: "executed" });
      const old = yield* request(id);
      expect(old).toMatchObject({
        deliveryRevision: latest(id)?.deliveryRevision,
        deliveryContentHash: latest(id)?.deliveryContentHash,
      });
      yield* update(id, { title: "Entrega B" });

      const before = rows();
      for (const verdict of ["Aprovar", "Rejeitar", "Solicitar revisão"]) {
        expect(yield* decide(old.id, verdict)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "approvals", id: old.id },
        });
      }
      expect(rows()).toEqual(before);
      expect(node(id)?.approval).toBe("awaiting");
      expect(approval(old.id)).toMatchObject({ status: "Aguardando aprovação", history: [] });

      const renewed = yield* request(id);
      expect(renewed.deliveryRevision).not.toBe(old.deliveryRevision);
      expect((yield* decide(renewed.id)).tag).toBe("ok");
      expect(node(id)?.approval).toBe("approved");
      const { deliveryRevision } = renewed;
      expect(deliveryRevision).toBe(latest(id)?.deliveryRevision);
      expect(approval(renewed.id)).toMatchObject({
        status: "Aprovada",
        deliveryRevision,
        history: [{ to: "Aprovada", deliveryRevision }],
      });
    }),
  );

  it.effect("B-01 follows the content of a group into its steps, and its evidence", () =>
    Effect.gen(function* () {
      const { client, add, update, request, decide, node } = yield* openProject();
      const group = yield* add("Grupo");
      const step = yield* add("Folha", group);
      yield* update(step, { execution: "executed" });
      const first = yield* request(group);
      yield* update(step, { title: "Folha revista" });
      expect((yield* decide(first.id)).tag).toBe("HermesConflictError");
      // Returning to the original title advances the sequence instead of reviving the old request.
      yield* update(step, { title: "Folha" });
      expect((yield* decide(first.id)).tag).toBe("HermesConflictError");
      const second = yield* request(group);
      yield* client.write("evidenceCreate", {
        data: { node: step, type: "Commit", title: "Prova", author: "Equipe" },
      });
      expect((yield* decide(second.id)).tag).toBe("HermesConflictError");
      const third = yield* request(group);
      yield* update(step, { priority: 1 });
      expect((yield* decide(third.id)).tag).toBe("ok");
      expect(node(group)?.approval).toBe("approved");
    }),
  );

  it.effect("B-01 refuses a request that names no revision", () =>
    Effect.gen(function* () {
      const { database, add, update, request, decide, rows } = yield* openProject();
      const id = yield* add("Entrega");
      yield* update(id, { execution: "executed" });
      const { id: approvalId } = yield* request(id);
      database.db.exec(
        "UPDATE hermes_approvals SET data_json = json_remove(data_json, '$.deliveryRevision')",
      );
      const before = rows();
      expect((yield* decide(approvalId)).tag).toBe("HermesConflictError");
      expect(rows()).toEqual(before);
    }),
  );

  it.effect("B-02 a group with a step that waits is approved by no patch and by no verdict", () =>
    Effect.gen(function* () {
      const { client, add, update, request, decide, node, rows } = yield* openProject();
      const group = yield* add("Grupo");
      const inner = yield* add("Subgrupo", group);
      const step = yield* add("Folha", inner);
      yield* update(step, { execution: "executed" });
      yield* update(inner, { approval: "awaiting" });
      yield* update(group, { execution: "executed", approval: "awaiting" });
      const early = yield* request(group);

      const before = rows();
      for (const approval of ["approved", "rejected", "not_required"]) {
        expect(yield* update(group, { approval })).toMatchObject({
          tag: "HermesAuthorizationError",
          error: { reason: "forbidden_transition", path: "approval" },
        });
      }
      expect((yield* decide(early.id)).tag).toBe("HermesValidationError");
      expect(rows()).toEqual(before);

      yield* decide((yield* request(inner)).id);
      expect(node(inner)?.approval).toBe("approved");
      const waiting = yield* client.read("nodesGet", { id: group });
      expect(waiting.value.progress).toMatchObject({
        completion: 100,
        formalState: "awaiting_approval",
        complete: false,
      });
      expect((yield* decide(early.id)).tag).toBe("ok");
      const { value } = yield* client.read("nodesGet", { id: group });
      expect(value.progress.complete).toBe(true);
      for (const approval of ["not_required", "awaiting"]) {
        expect((yield* update(group, { approval })).error.reason).toBe("forbidden_transition");
      }

      const rejectedLeaf = yield* add("Rejeitada");
      yield* update(rejectedLeaf, { execution: "executed" });
      const rejectedReq = yield* request(rejectedLeaf);
      expect((yield* decide(rejectedReq.id, "Rejeitar")).tag).toBe("ok");
      expect(node(rejectedLeaf)?.approval).toBe("rejected");
      expect(yield* update(rejectedLeaf, { approval: "not_required" })).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "forbidden_transition", path: "approval" },
      });
    }),
  );

  const criterion = (id: string) => ({ id, text: "Conferido", met: true });

  it.effect("B-04 hashes the content as it is stored, without its secrets", () =>
    Effect.gen(function* () {
      const { add, update, request, decide, node, approval, latest } = yield* openProject();
      const { github, bearer } = SECRETS;
      const group = yield* add("Grupo");
      const id = yield* add(`Entrega ${github}`, group, {
        description: `  ${bearer}  `,
        criteria: [{ ...criterion("c1"), text: github }],
      });
      yield* update(id, { execution: "executed" });
      const asked = yield* request(id);
      const stored = node(id);
      expect(stored?.title).toBe("Entrega [segredo removido]");
      const { title = "", description, criteria = [] } = stored ?? {};
      const content = {
        title,
        description,
        criteria: criteria.map(({ id: name, text, required }) => ({ id: name, text, required })),
        evidenceIds: [],
      };
      const hash = deliveryContentHash(content, digest);
      expect(asked.deliveryContentHash).toBe(hash);
      expect(approval(asked.id)?.deliveryContentHash).toBe(hash);
      expect(latest(id)?.deliveryContentHash).toBe(hash);
      expect((yield* decide(asked.id)).tag).toBe("ok");

      const whole = yield* request(group);
      const children = [{ id, deliveryContentHash: hash }];
      expect(whole.deliveryContentHash).toBe(
        deliveryContentHash(
          { title: "Grupo", description: "", criteria: [], evidenceIds: [], children },
          digest,
        ),
      );
    }),
  );

  it.effect("B-04 refuses a repeated criterion, and one that evidence still names", () =>
    Effect.gen(function* () {
      const { client, add, update, rows } = yield* openProject();
      const id = yield* add("Entrega", "p1", { criteria: [criterion("c1"), criterion("c2")] });
      const proof = { node: id, type: "Commit", title: "Prova", author: "Equipe", criterion: "c1" };
      yield* client.write("evidenceCreate", { data: proof });
      const before = rows();
      const twice = [criterion("c1"), criterion("c1")];
      const outcomes = [
        yield* update(id, { criteria: twice }),
        yield* client.write("nodesCreate", { data: { title: "X", parent: "p1", criteria: twice } }),
        yield* update(id, { criteria: [criterion("c2")] }),
      ];
      expect(outcomes.map(({ tag }) => tag)).toEqual(outcomes.map(() => "HermesValidationError"));
      expect(rows()).toEqual(before);
      expect((yield* update(id, { criteria: [criterion("c1")] })).tag).toBe("ok");
    }),
  );

  it.effect("B-04 refuses every identifier that would be stored with something hidden", () =>
    Effect.gen(function* () {
      const { client, add, rows } = yield* openProject();
      const id = yield* add("Entrega", "p1", { criteria: [criterion("c1")] });
      const { github: secret } = SECRETS;
      const relations = [{ type: "relaciona", target: secret }];
      const proof = { node: id, type: "Commit", title: "X", author: "Y" };
      const ask = { node: id, kind: "Aceite de risco", title: "X", justification: "Y" };
      const before = rows();
      const attempts: ReadonlyArray<readonly [Method, Json]> = [
        ["nodesCreate", { data: { title: "X", parent: "p1", criteria: [criterion(secret)] } }],
        ["nodesUpdate", { id, patch: { criteria: [criterion("c1"), criterion(secret)] } }],
        ["nodesUpdate", { id, patch: { agent: secret } }],
        ["nodesUpdate", { id, patch: { parent: secret } }],
        ["nodesDelete", { id: secret }],
        ["dependenciesCreate", { from: secret, to: id }],
        ["dependenciesCreate", { from: id, to: secret }],
        ["milestonesCreate", { data: { title: "X", members: [id, secret] } }],
        ["evidenceCreate", { data: { ...proof, criterion: secret } }],
        ["evidenceCreate", { data: { ...proof, node: secret } }],
        ["evidenceCreate", { data: { ...proof, doc: secret } }],
        ["approvalsCreate", { data: { ...ask, decision: secret } }],
        ["approvalsCreate", { data: { ...ask, docs: [secret] } }],
        ["decisionsCreate", { data: { title: "X", node: id, replaces: secret } }],
        ["decisionsCreate", { data: { title: "X", node: id, relations } }],
        ["backupRestore", { backupId: secret }],
      ];
      for (const [method, input] of attempts) {
        expect([method, (yield* client.write(method, input)).tag]).toEqual([
          method,
          "HermesValidationError",
        ]);
      }
      expect(rows()).toEqual(before);
    }),
  );

  it.effect("B-01 rejects a pending group request after moving a child out and back", () =>
    Effect.gen(function* () {
      const { add, update, request, decide, latest, node } = yield* openProject();
      const grand = yield* add("Macro");
      const group = yield* add("Grupo", grand);
      const a = yield* add("Filha A", group);
      const b = yield* add("Filha B", group);
      yield* update(a, { execution: "executed" });
      yield* update(b, { execution: "executed" });
      const groupReq = yield* request(group);
      const grandReq = yield* request(grand);
      expect(latest(group)?.sequence).toBe(1);
      expect(latest(grand)?.sequence).toBe(1);

      yield* update(a, { parent: "p1" });
      expect((yield* decide(groupReq.id)).tag).toBe("HermesConflictError");
      expect((yield* decide(grandReq.id)).tag).toBe("HermesConflictError");
      expect(latest(group)?.sequence).toBe(2);
      expect(latest(grand)?.sequence).toBe(2);

      yield* update(a, { parent: group });
      expect(latest(group)?.sequence).toBe(3);
      expect(latest(grand)?.sequence).toBe(3);
      expect((yield* decide(groupReq.id)).tag).toBe("HermesConflictError");
      expect((yield* decide(grandReq.id)).tag).toBe("HermesConflictError");

      const freshGroup = yield* request(group);
      expect((yield* decide(freshGroup.id)).tag).toBe("ok");
      const freshGrand = yield* request(grand);
      expect((yield* decide(freshGrand.id)).tag).toBe("ok");
      expect(node(group)?.approval).toBe("approved");
      expect(node(grand)?.approval).toBe("approved");
    }),
  );

  it.effect("B-06 invalidates leaf and group when criterion.required or description changes", () =>
    Effect.gen(function* () {
      const { client, database, add, update, request, decide, node, latest } = yield* openProject();
      const group = yield* add("Grupo");
      const leaf = yield* add("Folha", group, {
        criteria: [{ id: "c1", text: "OK", met: true }],
      });
      yield* update(leaf, { execution: "executed" });
      expect((yield* decide((yield* request(leaf)).id)).tag).toBe("ok");
      expect((yield* decide((yield* request(group)).id)).tag).toBe("ok");
      expect(latest(leaf)?.sequence).toBe(1);
      expect(latest(group)?.sequence).toBe(1);

      yield* update(leaf, {
        criteria: [{ id: "c1", text: "OK", met: true, required: true }],
      });
      expect(latest(leaf)?.sequence).toBe(2);
      expect(latest(group)?.sequence).toBe(2);
      expect(node(leaf)).toMatchObject({ review: "not_requested", approval: "awaiting" });
      expect(node(group)?.approval).toBe("awaiting");
      expect((yield* client.read("nodesGet", { id: leaf })).value.progress.formalState).not.toBe(
        "complete",
      );
      expect((yield* client.read("nodesGet", { id: group })).value.progress.formalState).not.toBe(
        "complete",
      );

      database.db.exec(
        `UPDATE hermes_nodes SET data_json = json_remove(data_json, '$.description') WHERE id = '${leaf}'`,
      );
      expect((yield* decide((yield* request(leaf)).id)).tag).toBe("ok");
      expect((yield* decide((yield* request(group)).id)).tag).toBe("ok");
      yield* update(leaf, { description: "" });
      expect(node(leaf)).toMatchObject({ review: "not_requested", approval: "awaiting" });
      expect(node(group)?.approval).toBe("awaiting");
    }),
  );

  it.effect("NB-06 keeps group review with not_started execution and ignores no-op review", () =>
    Effect.gen(function* () {
      const { client, add, update, request, decide, node } = yield* openProject();
      const group = yield* add("Grupo", "p1", { requiresReview: true });
      const leaf = yield* add("Folha", group);
      yield* update(leaf, { execution: "executed" });
      expect((yield* decide((yield* request(leaf)).id)).tag).toBe("ok");

      expect((yield* update(group, { review: "approved" })).tag).toBe("ok");
      expect(node(group)?.review).toBe("approved");
      expect((yield* decide((yield* request(group)).id)).tag).toBe("ok");
      expect((yield* client.read("nodesGet", { id: group })).value.progress.formalState).toBe(
        "complete",
      );

      const plain = yield* add("Grupo simples");
      const child = yield* add("Filha", plain);
      yield* update(child, { execution: "executed" });
      expect((yield* decide((yield* request(child)).id)).tag).toBe("ok");
      expect((yield* decide((yield* request(plain)).id)).tag).toBe("ok");
      expect((yield* update(plain, { review: "not_requested" })).tag).toBe("ok");
      expect(node(plain)?.approval).toBe("approved");
      expect((yield* client.read("nodesGet", { id: plain })).value.progress.formalState).toBe(
        "complete",
      );
    }),
  );

  it.effect("clears a parallel open delivery request after criterion.met invalidates", () =>
    Effect.gen(function* () {
      const { add, update, request, decide, node } = yield* openProject();
      const id = yield* add("Entrega", "p1", { criteria: [{ id: "c1", text: "OK", met: true }] });
      yield* update(id, { execution: "executed" });
      const first = yield* request(id);
      const second = yield* request(id);
      expect((yield* decide(first.id)).tag).toBe("ok");
      yield* update(id, { criteria: [{ id: "c1", text: "OK", met: false }] });
      expect(node(id)?.approval).toBe("awaiting");
      yield* update(id, { criteria: [{ id: "c1", text: "OK", met: true }] });
      expect((yield* decide(second.id)).tag).toBe("HermesConflictError");
      const fresh = yield* request(id);
      expect((yield* decide(fresh.id)).tag).toBe("ok");
      expect(node(id)?.approval).toBe("approved");
    }),
  );

  it.effect("NB-07 keeps counting the deliveries of a step whose review was withdrawn", () =>
    Effect.gen(function* () {
      const { add, update, node, latest, rows } = yield* openProject();
      const top = yield* add("Macro");
      const group = yield* add("Grupo", top, { requiresReview: true });
      const step = yield* add("v1", group);
      const deliveries = (rows().hermes_delivery_lineage ?? []).length;
      expect(deliveries).toBe(0);

      yield* update(group, { review: "approved" });
      const first = latest(group);
      expect(first?.sequence).toBe(1);
      yield* update(step, { title: "v2" });
      expect(node(group)).toMatchObject({ review: "not_requested", approval: "not_required" });
      expect(latest(group)?.sequence).toBe(2);
      yield* update(step, { title: "v1" });
      const third = latest(group);
      expect(third?.sequence).toBe(3);
      expect(third?.deliveryContentHash).toBe(first?.deliveryContentHash);
      expect(third?.deliveryRevision).not.toBe(first?.deliveryRevision);
      yield* update(step, { priority: 1 });
      expect(latest(group)?.sequence).toBe(3);

      // Nobody ever submitted these two, so nothing about them was delivered.
      expect([latest(top), latest(step)]).toEqual([null, null]);
    }),
  );

  it.effect("NB-08 keeps the acceptance and the revision of a text that only looks different", () =>
    Effect.gen(function* () {
      const { add, update, request, decide, node, latest } = yield* openProject();
      const text = "a\nb";
      const criteria = (value: string) => [{ id: "c1", text: value, met: true }];
      const group = yield* add("Grupo");
      const leaf = yield* add("caf\u00e9", group, { description: "", criteria: criteria(text) });
      yield* update(leaf, { execution: "executed" });
      expect((yield* decide((yield* request(leaf)).id)).tag).toBe("ok");
      expect((yield* decide((yield* request(group)).id)).tag).toBe("ok");
      const open = yield* request(leaf);

      for (const patch of [
        { title: "  caf\u00e9 " },
        { description: "   " },
        { criteria: criteria(" a\r\nb ") },
      ]) {
        expect((yield* update(leaf, patch)).tag).toBe("ok");
        expect([node(leaf)?.approval, node(group)?.approval]).toEqual(["approved", "approved"]);
        expect([latest(leaf)?.sequence, latest(group)?.sequence]).toEqual([1, 1]);
      }
      expect((yield* decide(open.id)).tag).toBe("ok");

      yield* update(leaf, { title: "cafe\u0301" });
      expect([node(leaf)?.approval, node(group)?.approval]).toEqual(["awaiting", "awaiting"]);
      expect([latest(leaf)?.sequence, latest(group)?.sequence]).toEqual([2, 2]);
    }),
  );

  const PENDING: ReadonlyArray<readonly [name: string, patch: Json | null]> = [
    ["rejected", null],
    ["awaiting", { review: "awaiting", approval: "awaiting" }],
    ["in_review", { review: "in_review" }],
    ["changes_requested", { review: "changes_requested", approval: "awaiting" }],
  ];

  it.effect.each(PENDING)("NB-09 resets a step and its group that were %s", ([, patch]) =>
    Effect.gen(function* () {
      const { client, add, update, request, decide, node } = yield* openProject();
      const proof = { type: "Commit", title: "Prova", author: "Equipe" };
      const seed = Effect.fn("seed")(function* () {
        const group = yield* add("Grupo");
        const leaf = yield* add("Folha", group);
        const spare = yield* add("Sobra", group);
        const evidence = recordId(
          yield* client.write("evidenceCreate", { data: { ...proof, node: leaf } }),
        );
        yield* update(leaf, { execution: "executed" });
        for (const id of [leaf, group]) {
          if (patch) expect((yield* update(id, patch)).tag).toBe("ok");
          else expect((yield* decide((yield* request(id)).id, "Rejeitar")).tag).toBe("ok");
        }
        return { group, leaf, spare, evidence, before: [node(leaf), node(group)] };
      });
      type Names = Effect.Success<ReturnType<typeof seed>>;
      const changes: ReadonlyArray<
        readonly [method: Method, build: (names: Names) => Json, touchesLeaf: boolean]
      > = [
        ["nodesUpdate", ({ leaf }) => ({ id: leaf, patch: { title: "Revista" } }), true],
        ["evidenceCreate", ({ leaf }) => ({ data: { ...proof, node: leaf } }), true],
        ["evidenceDelete", ({ evidence }) => ({ id: evidence }), true],
        ["nodesCreate", ({ group }) => ({ data: { title: "Nova", parent: group } }), false],
        ["nodesDelete", ({ spare }) => ({ id: spare }), false],
      ];
      for (const [method, build, touchesLeaf] of changes) {
        const names = yield* seed();
        const [leaf, group] = names.before;
        yield* client.write("evidenceCreate", {
          data: { ...proof, node: names.leaf, submitted: false },
        });
        expect([node(names.leaf), node(names.group)]).toEqual([leaf, group]);

        expect([method, (yield* client.write(method, build(names))).tag]).toEqual([method, "ok"]);
        const reset = (known: typeof leaf) => ({
          review: "not_requested",
          approval: known?.approval === "not_required" ? "not_required" : "awaiting",
        });
        expect([method, node(names.group)]).toMatchObject([method, reset(group)]);
        if (touchesLeaf) expect([method, node(names.leaf)]).toMatchObject([method, reset(leaf)]);
        else expect(node(names.leaf)).toEqual(leaf);
        for (const id of [names.leaf, names.group]) {
          expect(node(id)).not.toHaveProperty("acceptanceHistory");
        }
      }
      const { value: page } = yield* client.read("eventsList", { limit: 200 });
      const titles: ReadonlyArray<string> = page.events.map(({ title }: Json) => title);
      expect(titles.filter((title) => title.startsWith("Aceite desatualizado"))).toEqual([]);
    }),
  );

  it.effect("NB-10 refuses a request from before the step was reopened and changed", () =>
    Effect.gen(function* () {
      const { add, update, request, decide, node, approval, latest } = yield* openProject();
      const criteria = (met: boolean) => [{ id: "c1", text: "OK", met }];
      const group = yield* add("Grupo");
      const id = yield* add("Entrega", group, { criteria: criteria(true) });
      yield* update(id, { execution: "executed" });
      const first = yield* request(id);
      const second = yield* request(id);
      const whole = yield* request(group);
      expect((yield* decide(first.id)).tag).toBe("ok");

      yield* update(id, { execution: "in_progress" });
      expect(approval(second.id)?.deliveryRevision).toBeNull();
      yield* update(id, { criteria: criteria(false) });
      yield* update(id, { execution: "executed", criteria: criteria(true) });
      // The content is the same as before, so only the request itself can tell the difference.
      expect(latest(id)?.sequence).toBe(1);
      for (const old of [second, whole]) {
        expect(yield* decide(old.id)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "approvals", id: old.id },
        });
      }
      expect([node(id)?.approval, node(group)?.approval]).toEqual(["awaiting", "awaiting"]);
      expect((yield* decide((yield* request(id)).id)).tag).toBe("ok");
      expect((yield* decide((yield* request(group)).id)).tag).toBe("ok");
    }),
  );

  /** Makes GitHub the origin of a step, as an import would. */
  const takeOver = (database: { readonly db: NodeSqlite.DatabaseSync }, id: string) =>
    database.db
      .prepare(
        `UPDATE hermes_nodes
           SET data_json = json_set(data_json, '$.external', json('{"connectionId":"con-1"}'))
           WHERE id = ?`,
      )
      .run(id);

  it.effect.each(["Aguardando aprovação", "Revisão solicitada"])(
    "B-01 refuses a parallel request about an imported step that was %s",
    (waiting) =>
      Effect.gen(function* () {
        const project = yield* openProject();
        const { database, add, update, request, decide, node, approval } = project;
        const criteria = (met: boolean) => [{ id: "c1", text: "OK", met }];
        const id = yield* add("Entrega", "p1", { criteria: criteria(true) });
        yield* update(id, { execution: "executed" });
        takeOver(database, id);
        const first = yield* request(id);
        const second = yield* request(id);
        if (waiting === "Revisão solicitada") {
          expect((yield* decide(second.id, "Solicitar revisão")).tag).toBe("ok");
          expect((yield* update(id, { review: "approved" })).tag).toBe("ok");
        }
        expect(approval(second.id)?.status).toBe(waiting);
        expect((yield* decide(first.id)).tag).toBe("ok");

        expect((yield* update(id, { criteria: criteria(false) })).tag).toBe("ok");
        expect(node(id)?.approval).toBe("awaiting");
        expect((yield* update(id, { criteria: criteria(true) })).tag).toBe("ok");
        expect(yield* decide(second.id)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "approvals", id: second.id },
        });
        expect(node(id)?.approval).toBe("awaiting");
        expect((yield* decide((yield* request(id)).id)).tag).toBe("ok");
        expect(node(id)?.approval).toBe("approved");
      }),
  );

  it.effect.each(["Aprovar", "Rejeitar"])(
    "B-02 resets an imported step after any change in its content, once decided: %s",
    (verdict) =>
      Effect.gen(function* () {
        const { client, database, add, update, request, decide, node } = yield* openProject();
        const proof = { type: "Commit", title: "Prova", author: "Equipe" };
        const wording = (text: string) => [{ id: "c1", text, met: true }];
        const changes: ReadonlyArray<
          readonly [method: Method, build: (id: string, evidence: string) => Json]
        > = [
          ["nodesUpdate", (id) => ({ id, patch: { criteria: wording("Outro") } })],
          ["evidenceCreate", (id) => ({ data: { ...proof, node: id } })],
          ["evidenceDelete", (_id, evidence) => ({ id: evidence })],
        ];
        for (const [method, build] of changes) {
          const id = yield* add("Entrega", "p1", { criteria: wording("OK") });
          const evidence = recordId(
            yield* client.write("evidenceCreate", { data: { ...proof, node: id } }),
          );
          yield* update(id, { execution: "executed" });
          takeOver(database, id);
          expect((yield* decide((yield* request(id)).id, verdict)).tag).toBe("ok");
          const decided = verdict === "Aprovar" ? "approved" : "rejected";
          expect(node(id)?.approval).toBe(decided);

          expect([method, (yield* client.write(method, build(id, evidence))).tag]).toEqual([
            method,
            "ok",
          ]);
          expect([method, node(id)?.review, node(id)?.approval]).toEqual([
            method,
            "not_requested",
            "awaiting",
          ]);
          expect(node(id)?.acceptanceHistory ?? []).toHaveLength(verdict === "Aprovar" ? 1 : 0);
        }
      }),
  );

  /** Turns a stored record into one that an import made before it said what was submitted. */
  const asOldImport = (
    database: { readonly db: NodeSqlite.DatabaseSync },
    id: string,
    { origin, verification }: { readonly origin: string; readonly verification: string },
  ) =>
    database.db
      .prepare(
        `UPDATE hermes_evidence
           SET data_json = json_set(json_remove(data_json, '$.submitted'),
             '$.origin', ?, '$.verification', ?)
           WHERE id = ?`,
      )
      .run(origin, verification, id);

  it.effect("R-B03 keeps imported evidence out of the delivery and of its acceptance", () =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const { client, database, add, update, request, decide, node, approval, latest } = project;
      const group = yield* add("Grupo");
      const leaf = yield* add("Folha", group);
      const prove = (extra: Json = {}) =>
        client
          .write("evidenceCreate", {
            data: { node: leaf, type: "Commit", title: "Prova", author: "Equipe", ...extra },
          })
          .pipe(Effect.map(recordId));
      const local = yield* prove();
      yield* update(leaf, { execution: "executed" });
      for (const id of [leaf, group]) {
        expect((yield* decide((yield* request(id)).id)).tag).toBe("ok");
      }
      const deliveries = () => [latest(leaf), latest(group)];
      const accepted = () => [node(leaf)?.approval, node(group)?.approval];
      const before = deliveries();

      const marked = yield* prove({ submitted: false });
      const old = yield* prove({ submitted: false });
      const oldFromGitHub = yield* prove({ submitted: false });
      asOldImport(database, old, { origin: "Importação", verification: "imported" });
      asOldImport(database, oldFromGitHub, { origin: "GitHub", verification: "declared" });
      const open = yield* request(leaf);
      expect(approval(open.id)?.evidenceIds).toEqual([local]);
      for (const id of [leaf, group]) yield* update(id, { priority: 1 });
      expect(deliveries()).toEqual(before);
      expect(accepted()).toEqual(["approved", "approved"]);

      for (const id of [marked, old]) {
        expect((yield* client.write("evidenceDelete", { id })).tag).toBe("ok");
        expect(deliveries()).toEqual(before);
        expect(accepted()).toEqual(["approved", "approved"]);
      }

      // RC-B02: verifying a legacy imported record must keep submitted: false so deletion and hash stay unchanged.
      const legacy = yield* prove({ submitted: false });
      asOldImport(database, legacy, { origin: "Importação", verification: "imported" });
      expect((yield* client.write("evidenceVerify", { id: legacy })).tag).toBe("ok");
      const afterVerify = yield* request(leaf);
      expect(approval(afterVerify.id)?.evidenceIds).toEqual([local]);
      expect(deliveries()).toEqual(before);
      expect(accepted()).toEqual(["approved", "approved"]);
      expect((yield* client.write("evidenceDelete", { id: legacy })).tag).toBe("ok");
      expect(deliveries()).toEqual(before);
      expect(accepted()).toEqual(["approved", "approved"]);
      expect((yield* decide(open.id)).tag).toBe("ok");

      expect((yield* client.write("evidenceDelete", { id: local })).tag).toBe("ok");
      expect(accepted()).toEqual(["awaiting", "awaiting"]);
      expect([latest(leaf)?.sequence, latest(group)?.sequence]).toEqual([2, 2]);
      const hashes = deliveries().map((delivery) => delivery?.deliveryContentHash);
      expect(hashes).not.toContain(before[0]?.deliveryContentHash);
      expect(hashes).not.toContain(before[1]?.deliveryContentHash);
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
        "HermesValidationError",
        "HermesValidationError",
        "HermesValidationError",
        "HermesValidationError",
        "HermesValidationError",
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
