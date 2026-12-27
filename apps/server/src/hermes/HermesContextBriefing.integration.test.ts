// oxlint-disable effecttsgo/node-builtin-import -- These tests read real SQLite rows and the sources they check.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { RESIDUAL_CHANNEL_RISK_NOTICE } from "@t3tools/hermes-core/briefing";
import { MARK, REDACTION_NOTICE } from "@t3tools/hermes-core/redact";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveSessionCookieName } from "../auth/utils.ts";
import type { HermesSession } from "./authorize.ts";
import type { HermesRepository } from "./HermesRepository.ts";
import { makeLiveHermesService, type HermesService } from "./HermesService.ts";
import {
  NOW,
  call,
  dumpRows,
  makeClient,
  openHermes,
  operator,
  temporaryDirectory,
  TEST_OBSERVE_T4,
} from "./HermesTestSupport.ts";
import {
  HermesThreadDispatchError,
  makeThreadDispatch,
  type DispatchToThread,
  type ThreadBriefing,
} from "./hermesThreadDispatch.ts";
import type { ObserveT3 } from "./hermesT3Observer.ts";

type Json = Record<string, any>;
type Client = ReturnType<typeof makeClient>;

const ALL = [
  "overview",
  "progress",
  "requirements",
  "decisions",
  "evidence",
  "content",
  "history",
] as const;
const SELECTION = {
  profile: "full",
  scope: { type: "project" },
  allowedCategories: ALL.filter((category) => category !== "history"),
  maxChars: 60_000,
};
const EXPORT = { kind: "governed_export" };
const THREAD = { kind: "t3_thread", threadId: "thread-1" };

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

/** Every pattern of the wave, split so that no scanner takes this file for a leak. */
const SYNTHETIC: Readonly<Record<string, string>> = {
  github: ["gh", "p_SYNTHETICDEMOTOKEN000000000000000000"].join(""),
  grant: ["ha", "g_SYNTHETICGRANT_0000"].join(""),
  session: ["t3_ses", "sion=SYNTHETICSESSION0"].join(""),
  basic: ["Authorization: Ba", "sic U1lOVEhFVElDOmRlbW8="].join(""),
  cookie: ["Cook", "ie: sid=SYNTHETICCOOKIE; theme=SYNTHETICTHEME"].join(""),
  password: ["pass", "word: SYNTHETICpass0000"].join(""),
  apiKey: ["api", '_key="SYNTHETICKEYVALUE"'].join(""),
  cutKey: ["-----BEGIN ", "PRIVATE KEY-----SYNTHETICKEYBODY"].join(""),
};

/** Stores a text that an earlier version kept, because every write now removes known patterns. */
function storeDescription(db: NodeSqlite.DatabaseSync, projectId: string, description: string) {
  db.prepare(
    "UPDATE hermes_projects SET data_json = json_set(data_json, '$.description', ?) WHERE id = ?",
  ).run(description, projectId);
}

function storeImportedIssue(
  db: NodeSqlite.DatabaseSync,
  projectId: string,
  nodeId: string,
  description: string,
) {
  db.prepare(
    "UPDATE hermes_nodes SET data_json = json_set(data_json, '$.description', ?, '$.external', json(?), '$.sync', json(?)) WHERE project_id = ? AND id = ?",
  ).run(
    description,
    JSON.stringify({
      connectionId: `conn-${projectId}`,
      repository: "demo/web",
      issueNumber: 1,
      state: "OPEN",
      url: "https://github.com/demo/web/issues/1",
    }),
    JSON.stringify({ state: "current" }),
    projectId,
    nodeId,
  );
}

const seeded = Effect.fn("seeded")(function* (stateDir?: string) {
  const opened = yield* openHermes(stateDir);
  const client = makeClient(opened.service, "p1");
  yield* client.create("Projeto Alfa");
  yield* client.write("projectsUpdate", { patch: { description: "Descrição inicial" } });
  const { value } = yield* client.write("nodesCreate", {
    data: {
      title: "Etapa única",
      parent: "p1",
      criteria: [{ id: "c1", text: "Conferido", met: false }],
    },
  });
  return { ...opened, client, nodeId: String(value.record.id) };
});

/** What a person would send after reading the preview of `selection`. */
const consented = Effect.fn("consented")(function* (
  client: Client,
  target: Json = EXPORT,
  selection: Json = SELECTION,
) {
  const preview = yield* client.read("contextPreview", selection);
  expect(preview.tag).toBe("ok");
  yield* client.refresh();
  const input = client.input({
    ...selection,
    target,
    consent: true,
    consentSha256: preview.value.presentedSha256,
  });
  return { preview: preview.value, input };
});

const sendWith = (
  service: HermesService["Service"],
  input: Json,
  dispatch?: DispatchToThread,
  session: HermesSession = operator,
) => {
  const bound = {
    ...service,
    contextSend: (from: HermesSession, sent: never) =>
      service.contextSend(from, sent, dispatch, TEST_OBSERVE_T4),
  } as HermesService["Service"];
  return call(bound, "contextSend", input, session);
};

/** Stands for the thread, and keeps exactly what it received. */
function recorder(failures = 0) {
  const received: Array<ThreadBriefing> = [];
  let left = failures;
  const dispatch: DispatchToThread = (briefing) =>
    Effect.suspend(() => {
      if (left > 0) {
        left -= 1;
        return Effect.fail(
          new HermesThreadDispatchError({
            tag: "TestDispatchError",
            detail: `falha com o texto ${briefing.text}`,
          }),
        );
      }
      received.push(briefing);
      return Effect.void;
    });
  return { received, dispatch };
}

type Message = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

/** Answers as T3 does: a repeated command gets its receipt, and a rejection is final for its id. */
function orchestrator() {
  const accepted: Array<Message> = [];
  const receipts = new Map<string, "accepted" | "rejected">();
  const state = { refuse: false };
  const dispatch = makeThreadDispatch((command) =>
    // Another request gets its turn here, as it does while the real command is on its way.
    Effect.andThen(
      Effect.yieldNow,
      Effect.suspend(() => {
        const receipt = receipts.get(command.commandId);
        if (receipt === "accepted") return Effect.void;
        if (receipt === "rejected") {
          return Effect.fail({ _tag: "OrchestratorCommandPreviouslyRejectedError" });
        }
        receipts.set(command.commandId, state.refuse ? "rejected" : "accepted");
        if (state.refuse) return Effect.fail({ _tag: "OrchestratorDispatchError" });
        accepted.push(command);
        return Effect.void;
      }),
    ),
  );
  return { accepted, state, dispatch };
}

/** Runs `work` once the message is with the thread, and before Hermes records it. */
const afterDispatch =
  (dispatch: DispatchToThread, work: Effect.Effect<unknown>): DispatchToThread =>
  (briefing) =>
    dispatch(briefing).pipe(Effect.andThen(work), Effect.asVoid);

const pendingOf = (db: NodeSqlite.DatabaseSync) =>
  dumpRows(db).hermes_briefing_dispatches as ReadonlyArray<Json>;

const manifestsOf = (client: Client) =>
  client.read("contextManifests").pipe(Effect.map(({ value }) => value.manifests as Array<Json>));

describe("governed export", () => {
  it.effect("records the send, and the record survives a restart of the server", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const manifest = yield* Effect.scoped(
        Effect.gen(function* () {
          const { service, client } = yield* seeded(stateDir);
          const { preview, input } = yield* consented(client);
          expect(preview).toMatchObject({
            projectId: "p1",
            revision: input.expectedRevision,
            lineageId: input.lineageId,
            constructedSha256: preview.presentedSha256,
            redactionCount: 0,
          });
          expect(preview.presentedSha256).toBe(sha256(preview.presentedMarkdown));
          expect(preview.presentedMarkdown).toContain("Descrição inicial");
          expect(preview.presentedMarkdown).toContain(REDACTION_NOTICE);
          expect(preview.presentedMarkdown).toContain(RESIDUAL_CHANNEL_RISK_NOTICE);

          const sent = yield* sendWith(service, input);
          expect(sent).toMatchObject({
            tag: "ok",
            value: {
              projectId: "p1",
              revision: input.expectedRevision + 1,
              lineageId: input.lineageId,
              record: {
                p: "p1",
                account: operator.subject,
                target: EXPORT,
                constructedSha256: preview.constructedSha256,
                presentedSha256: preview.presentedSha256,
                authorizedSha256: preview.presentedSha256,
                sentSha256: preview.presentedSha256,
                receivedStatus: "unverified",
                omittedCategories: ["history"],
              },
            },
          });
          expect(sent.value.record).not.toHaveProperty("presentedMarkdown");
          return sent.value.record as Json;
        }),
      );

      const { service } = yield* openHermes(stateDir);
      const client = makeClient(service, "p1");
      const stored = yield* manifestsOf(client);
      expect(stored.map(({ record }) => record)).toEqual([manifest]);
      const { value } = yield* client.read("eventsList");
      expect(value.events.at(-1)).toMatchObject({
        title: `Briefing enviado · ${manifest.id}`,
        entity: manifest.id,
        account: operator.subject,
        after: `SHA-256 ${manifest.sentSha256}`,
      });
    }),
  );

  it.effect("answers a repeated request with the first answer and records it once", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client);
      const first = yield* sendWith(service, input);
      const settled = dumpRows(database.db);
      expect(yield* sendWith(service, input)).toEqual(first);
      expect(dumpRows(database.db)).toEqual(settled);

      const changed = yield* sendWith(service, { ...input, maxChars: 50_000 });
      expect(changed).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "idempotency" },
      });
      // The key belongs to one session, so another one gets no replay, only its stale revision.
      const other = { ...operator, subject: "outra-sessao" };
      expect(yield* sendWith(service, input, undefined, other)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "projects" },
      });
      expect(dumpRows(database.db)).toEqual(settled);
    }),
  );

  it.effect("keeps the manifests of each project apart", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const other = makeClient(service, "p2");
      yield* other.create("Projeto Beta");
      const { input } = yield* consented(client);
      yield* sendWith(service, input);
      expect(yield* manifestsOf(other)).toEqual([]);
      expect(yield* manifestsOf(client)).toHaveLength(1);

      const { input: foreign } = yield* consented(other);
      const crossed = { ...foreign, consentSha256: input.consentSha256 };
      expect((yield* sendWith(service, crossed)).tag).toBe("HermesConflictError");
      const missing = { ...SELECTION, scope: { type: "node", ids: ["n-de-outro"] } };
      expect((yield* other.read("contextPreview", missing)).tag).toBe("HermesNotFoundError");
      expect(yield* manifestsOf(other)).toEqual([]);
    }),
  );
});

describe("send to a thread", () => {
  it.effect("hands over exactly the text that was presented and consented to", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const { preview, input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const sent = yield* sendWith(service, input, dispatch);
      expect(sent.tag).toBe("ok");
      expect(received).toMatchObject([{ threadId: "thread-1", text: preview.presentedMarkdown }]);
      const { record } = sent.value;
      expect(record.target).toEqual(THREAD);
      expect(sha256(received[0]?.text ?? "")).toBe(record.sentSha256);
      expect(record.sentSha256).toBe(record.presentedSha256);
      expect(record.receivedStatus).toBe("unverified");

      expect(yield* sendWith(service, input, dispatch)).toEqual(sent);
      expect(received).toHaveLength(1);
    }),
  );

  it.effect("sends an ordinary user message without attachments, once per request", () =>
    Effect.gen(function* () {
      const { accepted: commands, state, dispatch } = orchestrator();
      state.refuse = true;
      const { service, client } = yield* seeded();
      const { preview, input } = yield* consented(client, THREAD);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect((yield* sendWith(service, input, dispatch)).tag).toBe("HermesUnavailableError");
      }
      state.refuse = false;
      expect((yield* sendWith(service, input, dispatch)).tag).toBe("ok");
      const [command] = commands;
      expect(command).toMatchObject({
        type: "message.dispatch",
        threadId: "thread-1",
        text: preview.presentedMarkdown,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
      });

      // A send that T3 accepted but Hermes could not record reaches the same receipt again.
      const briefing = { threadId: "thread-1", dispatchKey: "chave", text: "Texto" };
      yield* dispatch(briefing);
      yield* dispatch(briefing);
      expect(commands).toHaveLength(2);
    }),
  );

  it.effect("records nothing when the dispatch fails, and the same request can be sent again", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const before = dumpRows(database.db);
      expect(yield* sendWith(service, input)).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: "thread_dispatch_missing" },
      });
      const { received, dispatch } = recorder(1);
      const failed = yield* sendWith(service, input, dispatch);
      expect(failed).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: "thread_dispatch_failed" },
      });
      expect(JSON.stringify(failed)).not.toContain("Projeto Alfa");
      expect(yield* sendWith(service, input, () => Effect.die("defeito"))).toMatchObject({
        error: { reason: "thread_dispatch_failed" },
      });
      expect(dumpRows(database.db)).toEqual(before);

      expect((yield* sendWith(service, input, dispatch)).tag).toBe("ok");
      expect(received).toHaveLength(1);
      expect(yield* manifestsOf(client)).toHaveLength(1);
    }),
  );

  it.effect("records a message that was sent while the project changed", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const { preview, input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const meanwhile: DispatchToThread = (briefing) =>
        dispatch(briefing).pipe(
          Effect.andThen(client.write("projectsUpdate", { patch: { description: "Outra" } })),
          Effect.asVoid,
        );
      const sent = yield* sendWith(service, input, meanwhile);
      expect(sent).toMatchObject({
        tag: "ok",
        value: {
          revision: input.expectedRevision + 2,
          record: { sentSha256: preview.presentedSha256 },
        },
      });
      expect(received).toHaveLength(1);
    }),
  );
});

describe("sends that overlap or break off", () => {
  it.effect("accepts one of two different sends that share a key at the same time", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const narrow = { ...SELECTION, allowedCategories: ["overview"] };
      const { input: other } = yield* consented(client, THREAD, narrow);
      const divergent: Json = { ...other, idempotencyKey: input.idempotencyKey };
      expect(divergent.consentSha256).not.toBe(input.consentSha256);

      const { accepted, dispatch } = orchestrator();
      const [first, second] = yield* Effect.all(
        [sendWith(service, input, dispatch), sendWith(service, divergent, dispatch)],
        { concurrency: 2 },
      );
      expect(first?.tag).toBe("ok");
      expect(second).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "idempotency", id: input.idempotencyKey },
      });
      expect(accepted).toHaveLength(1);
      const manifests = yield* manifestsOf(client);
      expect(manifests).toHaveLength(1);
      expect(manifests[0]?.record.sentSha256).toBe(sha256(accepted[0]?.text ?? ""));
      expect(pendingOf(database.db)).toEqual([]);
    }),
  );

  it.effect("refuses a second copy of a send that is still on its way", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { accepted, dispatch } = orchestrator();
      const outcomes = yield* Effect.all(
        [sendWith(service, input, dispatch), sendWith(service, input, dispatch)],
        { concurrency: 2 },
      );
      expect(outcomes).toMatchObject([
        { tag: "ok" },
        { tag: "HermesConflictError", error: { collection: "idempotency" } },
      ]);
      expect(yield* sendWith(service, input, dispatch)).toEqual(outcomes[0]);
      expect(accepted).toHaveLength(1);
      expect(yield* manifestsOf(client)).toHaveLength(1);
    }),
  );

  it.effect("gives another request with the same key and text another dispatch key", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { dispatch } = recorder(1);
      const seen: Array<ThreadBriefing> = [];
      const watched: DispatchToThread = (briefing) => {
        seen.push(briefing);
        return dispatch(briefing);
      };
      expect((yield* sendWith(service, input, watched)).tag).toBe("HermesUnavailableError");
      const target = { ...THREAD, threadId: "thread-2" };
      expect((yield* sendWith(service, { ...input, target }, watched)).tag).toBe("ok");
      expect(seen.map(({ threadId }) => threadId)).toEqual(["thread-1", "thread-2"]);
      expect(seen[0]?.text).toBe(seen[1]?.text);
      expect(seen[0]?.dispatchKey).not.toBe(seen[1]?.dispatchKey);
    }),
  );

  it.effect("refuses to delete or restore the project of a message on its way", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { value: backup } = yield* client.write("backupCreate");
      const { preview, input } = yield* consented(client, THREAD);
      const { accepted, dispatch } = orchestrator();
      const refusals: Array<unknown> = [];
      const meanwhile = Effect.gen(function* () {
        expect(pendingOf(database.db)).toMatchObject([{ project_id: "p1" }]);
        refusals.push(yield* client.write("projectsDelete"));
        refusals.push(yield* client.write("backupRestore", { backupId: backup.backupId }));
      });
      const sent = yield* sendWith(service, input, afterDispatch(dispatch, meanwhile));
      const refused = {
        tag: "HermesConflictError",
        error: { collection: "projects", id: "p1" },
      };
      expect(refusals).toMatchObject([refused, refused]);
      expect(sent.tag).toBe("ok");
      expect(accepted).toHaveLength(1);
      const manifests = yield* manifestsOf(client);
      expect(manifests.map(({ record }) => record)).toEqual([sent.value.record]);
      expect(sent.value.record.sentSha256).toBe(preview.presentedSha256);
      expect(pendingOf(database.db)).toEqual([]);

      yield* client.refresh();
      expect((yield* client.write("backupRestore", { backupId: backup.backupId })).tag).toBe("ok");
      yield* client.refresh();
      expect((yield* client.write("projectsDelete")).tag).toBe("ok");
    }),
  );

  it.effect("records a message even if the lineage changed while it was on its way", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { accepted, dispatch } = orchestrator();
      const rotate = Effect.sync(() =>
        database.db.exec("UPDATE hermes_projects SET lineage_id = 'lin-nova' WHERE id = 'p1'"),
      );
      const sent = yield* sendWith(service, input, afterDispatch(dispatch, rotate));
      expect(sent).toMatchObject({ tag: "ok", value: { lineageId: "lin-nova" } });
      expect(accepted).toHaveLength(1);
      const manifests = yield* manifestsOf(client);
      expect(manifests.map(({ record }) => record)).toEqual([sent.value.record]);
      expect(sent.value.record.sentSha256).toBe(sha256(accepted[0]?.text ?? ""));
      expect(pendingOf(database.db)).toEqual([]);
    }),
  );

  /** Leaves the message with the thread and nothing recorded, as a crash at that moment would. */
  const brokenOff = Effect.fn("brokenOff")(function* (
    stateDir: string,
    dispatch: DispatchToThread,
  ) {
    const { service, database, client } = yield* seeded(stateDir);
    const { value: backup } = yield* client.write("backupCreate");
    const narrow = { ...SELECTION, allowedCategories: ["overview"] };
    const { input } = yield* consented(client, THREAD, narrow);
    database.db.exec(
      "CREATE TEMP TRIGGER falha BEFORE INSERT ON hermes_briefing_manifests BEGIN SELECT RAISE(ABORT, 'falha'); END",
    );
    expect(yield* sendWith(service, input, dispatch)).toMatchObject({
      tag: "HermesUnavailableError",
      error: { reason: "storage_failed" },
    });
    expect(yield* manifestsOf(client)).toEqual([]);
    return { input, backupId: String(backup.backupId) };
  });

  it.effect("finishes a send that a crash cut off, without a second message", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const { accepted, dispatch } = orchestrator();
      const { input, backupId } = yield* Effect.scoped(brokenOff(stateDir, dispatch));
      expect(accepted).toHaveLength(1);

      const { service, database } = yield* openHermes(stateDir);
      const client = makeClient(service, "p1");
      yield* client.refresh();
      const [pending] = pendingOf(database.db);
      expect(pending).toMatchObject({
        project_id: "p1",
        subject: operator.subject,
        operation: "hermes.context.send",
        idempotency_key: input.idempotencyKey,
        lineage_id: input.lineageId,
      });
      const refused = { tag: "HermesConflictError", error: { collection: "projects", id: "p1" } };
      expect(yield* client.write("projectsDelete")).toMatchObject(refused);
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject(refused);
      const divergent = { ...input, maxChars: 50_000 };
      expect(yield* sendWith(service, divergent, dispatch)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "idempotency" },
      });

      // The project moves on without changing the text, and the send can still be finished.
      expect(
        (yield* client.write("nodesCreate", { data: { title: "Outra", parent: "p1" } })).tag,
      ).toBe("ok");
      const seen: Array<string> = [];
      const sent = yield* sendWith(service, input, (briefing) => {
        seen.push(briefing.dispatchKey);
        return dispatch(briefing);
      });
      expect(sent.tag).toBe("ok");
      expect(seen).toEqual([pending?.dispatch_key]);
      expect(accepted).toHaveLength(1);
      expect(sent.value.record.sentSha256).toBe(sha256(accepted[0]?.text ?? ""));
      const manifests = yield* manifestsOf(client);
      expect(manifests.map(({ record }) => record)).toEqual([sent.value.record]);
      const { value } = yield* client.read("eventsList");
      expect(value.events.at(-1)).toMatchObject({
        title: `Briefing enviado · ${sent.value.record.id}`,
      });
      expect(pendingOf(database.db)).toEqual([]);
      expect(yield* sendWith(service, input, dispatch)).toEqual(sent);
      expect(accepted).toHaveLength(1);
    }),
  );

  it.effect("resumes with the stored dispatch key, whatever it is", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const { input } = yield* Effect.scoped(brokenOff(stateDir, recorder().dispatch));
      const { service, database } = yield* openHermes(stateDir);
      database.db.exec("UPDATE hermes_briefing_dispatches SET dispatch_key = 'chave-guardada'");
      const { received, dispatch } = recorder();
      expect((yield* sendWith(service, input, dispatch)).tag).toBe("ok");
      expect(received).toMatchObject([{ dispatchKey: "chave-guardada" }]);
      expect(pendingOf(database.db)).toEqual([]);
    }),
  );

  it.effect("keeps a broken send whose text changed reserved until reconciliation settles it", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const { input } = yield* Effect.scoped(brokenOff(stateDir, recorder().dispatch));
      const { service, database } = yield* openHermes(stateDir);
      const client = makeClient(service, "p1");
      yield* client.refresh();
      const patch = { description: "Outra" };
      const edited = yield* client.write("projectsUpdate", { idempotencyKey: "depois", patch });
      expect(edited.tag).toBe("ok");
      const { received, dispatch } = recorder();
      expect(yield* sendWith(service, input, dispatch)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "briefing" },
      });
      expect(received).toEqual([]);
      expect(yield* manifestsOf(client)).toEqual([]);
      const { value } = yield* client.read("eventsList");
      expect(value.events.at(-1)).toMatchObject({
        title: "Briefing sem confirmação de envio",
        after: `SHA-256 ${input.consentSha256}`,
      });
      expect(pendingOf(database.db)).toHaveLength(1);
      yield* client.refresh();
      expect(yield* client.write("projectsDelete")).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "projects", id: "p1" },
      });

      const observer: ObserveT3 = {
        observe: () => Effect.succeed({ links: [], childRuns: [], handoffs: [] }),
        briefingReceipt: () => Effect.succeed("accepted"),
      };
      const bound = {
        ...service,
        linksReconcile: (from: HermesSession, sent: never) =>
          service.linksReconcile(from, sent, observer),
      } as HermesService["Service"];
      expect(yield* call(bound, "linksReconcile", client.input())).toMatchObject({
        tag: "ok",
        value: { dispatches: [{ outcome: "accepted" }] },
      });
      expect(pendingOf(database.db)).toEqual([]);
      yield* client.refresh();
      expect((yield* client.write("projectsDelete")).tag).toBe("ok");
    }),
  );

  it.effect("exports nothing for a project that changed just before the record", () =>
    Effect.gen(function* () {
      const { database, repository, client } = yield* seeded();
      const { input } = yield* consented(client);
      let edits = 0;
      const raced: HermesRepository = {
        ...repository,
        withTransaction(scope, work) {
          if (edits === 0) {
            edits += 1;
            // What another writer would commit between the consent and the record.
            storeDescription(database.db, "p1", "Outra");
            database.db.exec("UPDATE hermes_projects SET revision = revision + 1 WHERE id = 'p1'");
          }
          return repository.withTransaction(scope, work);
        },
      };
      const clock = { nowIso: () => NOW, nowMs: () => Date.parse(NOW) };
      const service = makeLiveHermesService(database, raced, clock);
      const sent = yield* sendWith(service, input);
      expect(edits).toBe(1);
      expect(sent).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "projects", currentRevision: input.expectedRevision + 1 },
      });
      expect(yield* manifestsOf(client)).toEqual([]);
    }),
  );
});

describe("what a send refuses", () => {
  it.effect("BY-05 refuses an MCP client in all three methods", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const mcp = { ...operator, subject: "mcp-client" };
      const before = dumpRows(database.db);
      const refused = {
        tag: "HermesAuthorizationError",
        error: { reason: "mcp_client" },
      };
      const preview = { projectId: "p1", ...SELECTION };
      expect(yield* call(service, "contextPreview", preview, mcp)).toMatchObject(refused);
      expect(yield* call(service, "contextManifests", { projectId: "p1" }, mcp)).toMatchObject(
        refused,
      );
      expect(yield* sendWith(service, input, dispatch, mcp)).toMatchObject(refused);
      const reader = { ...operator, scopes: [AuthOrchestrationReadScope] };
      expect(yield* sendWith(service, input, dispatch, reader)).toMatchObject({
        error: { reason: "missing_scope" },
      });
      expect(received).toEqual([]);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );

  it.effect("BY-06 sends nothing without consent to exactly the current text", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const send = (change: Json) => sendWith(service, { ...input, ...change }, dispatch);
      const before = dumpRows(database.db);
      const { consent: _consent, ...silent } = input;
      expect((yield* sendWith(service, silent, dispatch)).tag).toBe("HermesValidationError");
      expect((yield* send({ consent: false })).tag).toBe("HermesValidationError");

      const stale = { tag: "HermesConflictError", error: { collection: "briefing" } };
      expect(yield* send({ consentSha256: "0".repeat(64) })).toMatchObject(stale);
      // The consent covers one text, so other parameters need another consent.
      expect(yield* send({ allowedCategories: ["overview"] })).toMatchObject(stale);
      expect(yield* send({ profile: "briefing" })).toMatchObject(stale);
      expect((yield* send({ expectedRevision: input.expectedRevision - 1 })).tag).toBe(
        "HermesConflictError",
      );
      expect((yield* send({ lineageId: "lin-outra" })).tag).toBe("HermesLineageError");
      expect(dumpRows(database.db)).toEqual(before);

      const edited = yield* client.write("projectsUpdate", { patch: { description: "Editada" } });
      const renewed = { expectedRevision: edited.value.revision };
      expect(yield* send(renewed)).toMatchObject(stale);
      expect(received).toEqual([]);
      expect(yield* manifestsOf(client)).toEqual([]);
    }),
  );

  it.effect("BY-08 fails closed on a secret that redaction cannot remove", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const end = ["-----END ", "PRIVATE KEY-----"].join("");
      storeDescription(database.db, "p1", `SYNTHETICKEYBODY0000\n${end}`);
      const before = dumpRows(database.db);
      const refused = {
        tag: "HermesValidationError",
        error: { reason: "residual_secret: pem_private_key_fragment" },
      };
      const preview = yield* client.read("contextPreview", SELECTION);
      const sent = yield* sendWith(service, input, dispatch);
      expect(preview).toMatchObject(refused);
      expect(sent).toMatchObject(refused);
      for (const { error } of [preview, sent]) {
        expect(`${JSON.stringify(error)}${String(error.message)}`).not.toContain("SYNTHETIC");
      }
      expect(received).toEqual([]);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );

  it("BY-08 compiles a briefing without network, provider, or Node imports", () => {
    const read = (path: string): string => NodeFS.readFileSync(path, "utf8");
    const entry = NodeURL.fileURLToPath(import.meta.resolve("@t3tools/hermes-core/briefing"));
    const seen = new Set<string>();
    const pending = [entry];
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const specifiers = [...read(path).matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]);
      for (const specifier of specifiers) {
        expect(specifier).toMatch(/^\.\/[A-Za-z]+\.ts$/);
        pending.push(NodeURL.fileURLToPath(new URL(specifier ?? "", NodeURL.pathToFileURL(path))));
      }
      expect(read(path)).not.toMatch(/\b(?:fetch|WebSocket|XMLHttpRequest|import)\s*\(/);
    }
    expect(seen.size).toBeGreaterThan(3);
  });

  it.effect.each(Object.keys(SYNTHETIC))("BY-10 never lets out a stored secret: %s", (name) =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      storeDescription(database.db, "p1", `Antes ${SYNTHETIC[name]}`);
      const { preview, input } = yield* consented(client, THREAD);
      expect(preview.presentedMarkdown).toContain(MARK);
      expect(preview.redactionCount).toBe(1);
      expect(preview.constructedSha256).not.toBe(preview.presentedSha256);
      const { received, dispatch } = recorder();
      const sent = yield* sendWith(service, input, dispatch);
      expect(sent.tag).toBe("ok");
      const { hermes_projects: _stored, ...rows } = dumpRows(database.db);
      const everything = JSON.stringify([preview, sent, received, rows]);
      expect(everything).not.toMatch(/SYNTHETIC|U1lOVEhFVElD/);
    }),
  );

  const server = {
    mode: "web",
    port: 3773,
    host: "127.0.0.1",
    instanceKey: "instancia",
    environmentId: "ambiente",
    development: false,
  } as const;
  it.effect.each([
    ["older servers", "t3_session"],
    ["the desktop", resolveSessionCookieName({ ...server, mode: "desktop" })],
    ["a local server", resolveSessionCookieName(server)],
    ["a remote server", resolveSessionCookieName({ ...server, host: "0.0.0.0" })],
  ] as const)("BY-10 hides the session cookie of %s everywhere", ([, cookie]) =>
    Effect.gen(function* () {
      expect(cookie).toMatch(/^t3_session(?:_3773)?(?:_[0-9a-f]{12})?$/);
      const { service, database, client } = yield* seeded();
      const description = `Antes ${cookie}=SYNTHETICSESSION0 depois`;
      const updated = yield* client.write("projectsUpdate", { patch: { description } });
      expect(updated.tag).toBe("ok");
      expect(JSON.stringify([updated, dumpRows(database.db)])).not.toContain("SYNTHETIC");
      expect(updated.value.record.description).toBe(`Antes ${cookie}=${MARK} depois`);

      storeDescription(database.db, "p1", description);
      const { preview, input } = yield* consented(client, THREAD);
      expect(preview.redactionCount).toBeGreaterThanOrEqual(1);
      const { received, dispatch } = recorder();
      const sent = yield* sendWith(service, input, dispatch);
      expect(sent.value.record.redactionCount).toBeGreaterThanOrEqual(1);
      const { hermes_projects: _stored, ...rows } = dumpRows(database.db);
      expect(JSON.stringify([preview, sent, received, rows])).not.toContain("SYNTHETIC");
    }),
  );

  it.effect("BY-10 refuses an identifier that hides a grant behind an invisible character", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const before = dumpRows(database.db);
      const split = ["ha", "g_SYNTH\u200BETICGRANT_0000"].join("");
      const refused = {
        tag: "HermesValidationError",
        error: { reason: "residual_secret: hermes_grant" },
      };
      const outcomes = [
        yield* sendWith(service, { ...input, target: { ...THREAD, threadId: split } }, dispatch),
        yield* sendWith(service, { ...input, idempotencyKey: split }, dispatch),
        yield* sendWith(service, { ...input, lineageId: split }, dispatch),
        yield* client.write("nodesUpdate", { id: split, patch: { title: "X" } }),
        yield* client.read("nodesGet", { id: split }),
      ];
      for (const outcome of outcomes) expect(outcome).toMatchObject(refused);
      expect(received).toEqual([]);
      expect(dumpRows(database.db)).toEqual(before);
      expect(JSON.stringify(outcomes)).not.toContain("GRANT");
    }),
  );

  it.effect("BY-10 keeps an excluded category out of every answer", () =>
    Effect.gen(function* () {
      const { service, database, client, nodeId } = yield* seeded();
      yield* client.refresh();
      yield* client.write("decisionsCreate", {
        data: { node: nodeId, title: "MARCADOR-EXCLUIDO", why: "Motivo" },
      });
      const allowed = { ...SELECTION, allowedCategories: ALL };
      const shown = yield* client.read("contextPreview", allowed);
      expect(shown.value.presentedMarkdown).toContain("MARCADOR-EXCLUIDO");

      const { preview, input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      const sent = yield* sendWith(service, input, dispatch);
      expect(sent.tag).toBe("ok");
      const manifests = dumpRows(database.db).hermes_briefing_manifests;
      expect(JSON.stringify([preview, sent, received, manifests])).not.toContain(
        "MARCADOR-EXCLUIDO",
      );
    }),
  );

  it.effect("R11 refuses more characters than a turn can carry", () =>
    Effect.gen(function* () {
      const { service, client } = yield* seeded();
      const { input } = yield* consented(client, THREAD);
      const { received, dispatch } = recorder();
      for (const maxChars of [120_001, 0, -1, 1.5]) {
        const preview = yield* client.read("contextPreview", { ...SELECTION, maxChars });
        expect(preview.tag).toBe("HermesValidationError");
        const sent = yield* sendWith(service, { ...input, maxChars }, dispatch);
        expect(sent.tag).toBe("HermesValidationError");
      }
      const most = yield* client.read("contextPreview", { ...SELECTION, maxChars: 120_000 });
      expect(most.tag).toBe("ok");
      expect(yield* client.read("contextPreview", { ...SELECTION, maxChars: 10 })).toMatchObject({
        tag: "HermesValidationError",
        error: { reason: "limit_too_small" },
      });
      expect(received).toEqual([]);
    }),
  );

  it.effect("DA-02 includes nothing that was not allowed by name", () =>
    Effect.gen(function* () {
      const { client } = yield* seeded();
      const { value } = yield* client.read("contextPreview", {
        ...SELECTION,
        allowedCategories: [],
      });
      expect(value.includedSections).toEqual([]);
      expect(value.omittedCategories).toEqual(ALL);
      expect(value.omittedItems).toHaveLength(20);
      expect(value.presentedMarkdown).not.toMatch(/^## /m);
      expect(value.presentedMarkdown).not.toContain("Projeto Alfa");
      expect(value.presentedMarkdown).not.toContain("Etapa única");
      expect(value.presentedMarkdown).not.toContain("Descrição inicial");
    }),
  );

  it.effect("BY-12 changes no execution, review, approval, criterion, or formal state", () =>
    Effect.gen(function* () {
      const { service, database, client, nodeId } = yield* seeded();
      yield* client.refresh();
      yield* client.write("nodesUpdate", {
        id: nodeId,
        patch: { execution: "executed", review: "awaiting", approval: "awaiting" },
      });
      yield* client.write("approvalsCreate", {
        data: { node: nodeId, kind: "Decisão", title: "Pedido", justification: "Motivo" },
      });
      const governed = () => {
        const { hermes_nodes, hermes_approvals, hermes_decisions, hermes_evidence, ...rest } =
          dumpRows(database.db);
        const { hermes_milestones, hermes_dependencies, hermes_delivery_lineage } = rest;
        return [
          hermes_nodes,
          hermes_approvals,
          hermes_decisions,
          hermes_evidence,
          hermes_milestones,
          hermes_dependencies,
          hermes_delivery_lineage,
        ];
      };
      const before = governed();
      const progress = (yield* client.read("roadmapGet")).value.progress;
      const { input } = yield* consented(client, THREAD);
      const { dispatch } = recorder();
      expect((yield* sendWith(service, input, dispatch)).tag).toBe("ok");
      expect(governed()).toEqual(before);
      expect((yield* client.read("roadmapGet")).value.progress).toEqual(progress);
    }),
  );

  it.effect("B-03 hides decision-linked approval titles before and after restore", () =>
    Effect.gen(function* () {
      const { service, client, nodeId } = yield* seeded();
      const backup = yield* client.write("backupCreate");
      expect(backup.tag).toBe("ok");
      const backupId = String(backup.value.backupId);
      yield* client.refresh();
      const decision = yield* client.write("decisionsCreate", {
        data: { node: nodeId, title: "TEST_DECISION", why: "Motivo" },
      });
      expect(decision.tag).toBe("ok");
      const decisionId = String(decision.value.record.id);
      for (const gate of [true, false]) {
        const approval = yield* client.write("approvalsCreate", {
          data: {
            node: nodeId,
            kind: "Decisão arquitetural",
            title: "TEST_DECISION",
            justification: "Motivo",
            decision: decisionId,
            gate,
          },
        });
        expect(approval.tag).toBe("ok");
      }
      const selection = {
        profile: "full",
        scope: { type: "project" },
        allowedCategories: ["history", "progress", "requirements"],
        maxChars: 60_000,
      };
      const beforeRestore = yield* consented(client, THREAD, selection);
      expect(beforeRestore.preview.presentedMarkdown).not.toContain("TEST_DECISION");
      const beforeRecorder = recorder();
      expect((yield* sendWith(service, beforeRestore.input, beforeRecorder.dispatch)).tag).toBe(
        "ok",
      );
      expect(beforeRecorder.received[0]?.text).not.toContain("TEST_DECISION");

      yield* client.refresh();
      const restored = yield* client.write("backupRestore", { backupId });
      expect(restored.tag).toBe("ok");

      const afterRestore = yield* consented(client, THREAD, selection);
      expect(afterRestore.preview.presentedMarkdown).not.toContain("TEST_DECISION");
      const afterRecorder = recorder();
      expect((yield* sendWith(service, afterRestore.input, afterRecorder.dispatch)).tag).toBe("ok");
      expect(afterRecorder.received[0]?.text).not.toContain("TEST_DECISION");
    }),
  );

  it.effect("B-07 hides node titles in overview when progress is denied", () =>
    Effect.gen(function* () {
      const { service, client, nodeId } = yield* seeded();
      const selection = {
        profile: "full",
        scope: { type: "node", ids: [nodeId] },
        allowedCategories: ["overview"],
        maxChars: 60_000,
      };
      const { preview, input } = yield* consented(client, THREAD, selection);
      expect(preview.omittedCategories).toContain("progress");
      expect(preview.presentedMarkdown).toContain("Escopo do pacote: Etapa selecionada");
      expect(preview.presentedMarkdown).not.toContain("Etapa única");
      const { received, dispatch } = recorder();
      expect((yield* sendWith(service, input, dispatch)).tag).toBe("ok");
      expect(received[0]?.text).not.toContain("Etapa única");
    }),
  );

  it.effect(
    "B-07 hides imported issue node titles in issues section and omitted footer when progress is denied",
    () =>
      Effect.gen(function* () {
        const { service, database, client, nodeId } = yield* seeded();
        storeImportedIssue(database.db, "p1", nodeId, "Corpo sintético da issue");
        const fullSelection = {
          profile: "full",
          scope: { type: "node", ids: [nodeId] },
          allowedCategories: ["content"],
          maxChars: 60_000,
        };
        const full = yield* consented(client, THREAD, fullSelection);
        expect(full.preview.omittedCategories).toContain("progress");
        expect(full.preview.presentedMarkdown).toContain("### Etapa");
        expect(full.preview.presentedMarkdown).toContain("Corpo sintético da issue");
        expect(full.preview.presentedMarkdown).not.toContain("Etapa única");
        const fullRecorder = recorder();
        expect((yield* sendWith(service, full.input, fullRecorder.dispatch)).tag).toBe("ok");
        expect(fullRecorder.received[0]?.text).toBe(full.preview.presentedMarkdown);
        expect(fullRecorder.received[0]?.text).not.toContain("Etapa única");

        storeImportedIssue(database.db, "p1", nodeId, `Corpo longo ${"x".repeat(4_000)}`);
        const tightSelection = {
          profile: "full",
          scope: { type: "node", ids: [nodeId] },
          allowedCategories: ["content"],
          maxChars: 1_800,
        };
        const tight = yield* consented(client, THREAD, tightSelection);
        expect(tight.preview.presentedMarkdown).toContain("## Conteúdo omitido");
        expect(tight.preview.presentedMarkdown).toContain(
          `- Etapa (\`${nodeId}\`): limite de tamanho`,
        );
        expect(tight.preview.presentedMarkdown).not.toContain("Etapa única");
        expect(JSON.stringify(tight.preview.omittedItems)).not.toContain("Etapa única");
        const tightRecorder = recorder();
        expect((yield* sendWith(service, tight.input, tightRecorder.dispatch)).tag).toBe("ok");
        expect(tightRecorder.received[0]?.text).toBe(tight.preview.presentedMarkdown);
        expect(tightRecorder.received[0]?.text).not.toContain("Etapa única");
      }),
  );

  it.effect("records the manifest, the event, and the retry answer together or not at all", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* seeded();
      const { input } = yield* consented(client);
      const before = dumpRows(database.db);
      database.db.exec(
        "CREATE TEMP TRIGGER falha BEFORE INSERT ON hermes_idempotency BEGIN SELECT RAISE(ABORT, 'falha'); END",
      );
      expect(yield* sendWith(service, input)).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: "storage_failed" },
      });
      expect(dumpRows(database.db)).toEqual(before);
      database.db.exec("DROP TRIGGER falha");
      expect((yield* sendWith(service, input)).tag).toBe("ok");
    }),
  );
});
