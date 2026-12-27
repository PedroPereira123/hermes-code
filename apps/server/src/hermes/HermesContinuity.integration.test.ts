import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { describe, expect, it } from "@effect/vitest";
import { reconcileObservations } from "@t3tools/hermes-core/reconciliation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { HermesSession } from "./authorize.ts";
import type { HermesService } from "./HermesService.ts";
import type * as HermesSqlite from "./HermesSqlite.ts";
import {
  NOW,
  SECRETS,
  call,
  countEvents,
  dumpRows,
  makeClient,
  openHermes,
  operator,
  temporaryDirectory,
  TEST_OBSERVE_T4,
} from "./HermesTestSupport.ts";
import { HermesT3ReadError, makeObserveT3, type ObserveT3 } from "./hermesT3Observer.ts";
import {
  BRIEFING_MAX_DISPATCH_ATTEMPTS,
  HermesThreadDispatchError,
  makeThreadDispatch,
  type DispatchToThread,
} from "./hermesThreadDispatch.ts";

type Json = Record<string, any>;
type Client = ReturnType<typeof makeClient>;

const HERE = "ambiente-local";
/** Stands for what was said in a session. It may never reach a row, an answer, or an event. */
const SPOKEN = "TRANSCRICAO-SINTETICA";

interface FakeThread {
  status: string;
  deleted?: boolean;
  runs?: Array<{ id: string; status: string; handoffId?: string }>;
  children?: Array<string>;
  departedTo?: { handoffId: string; threadId: string };
}

/** T3 as its own records would show it, with the messages that Hermes must never take over. */
function fakeT3(threads: Record<string, FakeThread> = {}, platform: "win32" | "posix" = "win32") {
  const state = {
    threads,
    paths: new Set(["C:/", "C:/obra/etapa"]),
    receipts: {} as Record<string, "accepted" | "rejected">,
    down: false,
    /** The questions that fail while every other one gets its answer. */
    unreadable: new Set<string>(),
  };
  const asked: Array<string> = [];
  const answer = <T>(question: string, work: () => T) =>
    Effect.suspend(() => {
      asked.push(question);
      return state.down || state.unreadable.has(question)
        ? Effect.fail(new HermesT3ReadError({ tag: "OrchestratorProjectionError" }))
        : Effect.succeed(work());
    });
  const observer = makeObserveT3({
    platform,
    environmentId: answer("environment", () => HERE),
    thread: (id) =>
      answer(`thread ${id}`, () => {
        const found = state.threads[id];
        if (found === undefined) return null;
        const { status, deleted = false, departedTo } = found;
        return { status, deleted, departedTo, messages: [SPOKEN] };
      }),
    runs: (id) =>
      answer(`runs ${id}`, () =>
        (state.threads[id]?.runs ?? []).map(({ handoffId = null, ...run }) => ({
          ...run,
          handoffId,
          requestedAt: NOW,
          prompt: SPOKEN,
        })),
      ),
    childThreadIds: (id) => answer(`children ${id}`, () => state.threads[id]?.children ?? []),
    pathExists: (path) => answer(`path ${path}`, () => state.paths.has(path)),
    receipt: (id) => answer(`receipt ${id}`, () => state.receipts[id] ?? null),
  });
  /** The texts that reached a thread. T3 answers a repeated command from its receipt. */
  const messages: Array<string> = [];
  const dispatch = makeThreadDispatch((command) =>
    Effect.sync(() => {
      if (state.receipts[command.commandId] === "accepted") return;
      state.receipts[command.commandId] = "accepted";
      messages.push(command.text);
    }),
  );
  return { state, asked, observer, messages, dispatch };
}

const reconcileWith = (
  service: HermesService["Service"],
  input: Json,
  observer?: ObserveT3,
  session: HermesSession = operator,
) => {
  const bound = {
    ...service,
    linksReconcile: (from: HermesSession, sent: never) =>
      service.linksReconcile(from, sent, observer),
  } as HermesService["Service"];
  return call(bound, "linksReconcile", input, session);
};

const sendWith = (service: HermesService["Service"], input: Json, dispatch: DispatchToThread) => {
  const bound = {
    ...service,
    contextSend: (from: HermesSession, sent: never) =>
      service.contextSend(from, sent, dispatch, TEST_OBSERVE_T4),
  } as HermesService["Service"];
  return call(bound, "contextSend", input);
};

/** One accepted step and one open step, so any move of either one would show. */
const seeded = Effect.fn("seeded")(function* (stateDir?: string) {
  const opened = yield* openHermes(stateDir);
  const { service } = opened;
  const client = makeClient(service, "p1");
  const write = Effect.fn("write")(function* (method: Parameters<Client["write"]>[0], extra: Json) {
    const outcome = yield* client.write(method, extra);
    expect(outcome, method).toMatchObject({ tag: "ok" });
    return outcome.value;
  });
  yield* client.create();
  const criteria = [{ id: "c1", text: "Conferido", met: true, required: true }];
  const step = (title: string) =>
    write("nodesCreate", { data: { title, parent: "p1", criteria } }).pipe(
      Effect.map(({ record }) => String(record.id)),
    );
  const accepted = yield* step("Aceita");
  const open = yield* step("Aberta");
  yield* write("nodesUpdate", { id: accepted, patch: { execution: "executed" } });
  const approval = {
    node: accepted,
    kind: "Aprovação de entrega",
    title: "Aceite",
    justification: "Pronto",
  };
  const { record } = yield* write("approvalsCreate", { data: approval });
  yield* write("approvalsDecide", { id: record.id, verdict: "Aprovar", reason: "Conferido" });
  yield* write("nodesUpdate", { id: open, patch: { execution: "in_progress", progress: 40 } });

  const link = (data: Json) =>
    write("linksCreate", {
      data: {
        node: open,
        environment: HERE,
        targetKind: "thread",
        externalId: "thread-1",
        role: "primary",
        ...data,
      },
    }).pipe(Effect.map((value) => value.record as Json));
  const reconcile = Effect.fn("reconcile")(function* (observer?: ObserveT3) {
    yield* client.refresh();
    const outcome = yield* reconcileWith(service, client.input(), observer);
    yield* client.refresh();
    expect(outcome).toMatchObject({ tag: "ok" });
    return outcome.value;
  });
  const links = () =>
    client
      .read("linksList")
      .pipe(Effect.map(({ value }) => value.links.map((item: Json) => item.record as Json)));
  const titles = () =>
    client
      .read("eventsList", { limit: 200 })
      .pipe(Effect.map(({ value }) => value.events.map((event: Json) => String(event.title))));
  /** Everything a session must never move: work, review, approval, criteria, and the conclusion. */
  const work = () =>
    client.read("roadmapGet").pipe(
      Effect.map(({ value }) => ({
        nodes: value.nodes.map((node: Json) => {
          const { execution, progress, review, approval: verdict, criteria: checks } = node.record;
          return { execution, progress, review, verdict, checks, derived: node.progress };
        }),
        progress: value.progress,
      })),
    );
  /** Exports a briefing, because a governed handoff has to name one that was really sent. */
  const manifest = Effect.fn("manifest")(function* (owner: Client = client) {
    const selection = {
      profile: "briefing",
      scope: { type: "project" },
      allowedCategories: ["overview"],
      maxChars: 5000,
    };
    const preview = yield* owner.read("contextPreview", selection);
    const sent = yield* owner.write("contextSend", {
      ...selection,
      target: { kind: "governed_export" },
      consent: true,
      consentSha256: preview.value.presentedSha256,
    });
    expect(sent.tag).toBe("ok");
    return sent.value.record as Json;
  });
  const handoff = (manifestId: string, change: Json = {}) => ({
    data: {
      node: open,
      environment: HERE,
      fromThreadId: "thread-1",
      toThreadId: "thread-2",
      manifestId,
      summary: "Falta testar a restauração",
      ...change,
    },
  });
  return {
    ...opened,
    client,
    accepted,
    open,
    write,
    link,
    reconcile,
    links,
    titles,
    work,
    manifest,
    handoff,
  };
});

type Database = HermesSqlite.HermesDatabase;

/** The reservation that a crash between the send and its record leaves behind. */
const reserve = ({ db }: Database, dispatchKey: string, projectId = "p1") =>
  db
    .prepare("INSERT INTO hermes_briefing_dispatches VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(projectId, "sessao", "hermes.context.send", dispatchKey, "h", dispatchKey, "lin", NOW);
const reserved = ({ db }: Database) =>
  (dumpRows(db).hermes_briefing_dispatches ?? []).map((row) => (row as Json).dispatch_key);

describe("links of a step", () => {
  it.effect("keeps several sessions per step, and one principal of each kind", () =>
    Effect.gen(function* () {
      const { client, link, links, titles, open, accepted } = yield* seeded();
      const first = yield* link({});
      expect(first).toMatchObject({
        state: "active",
        provenance: "Declarado no Hermes",
        createdAt: NOW,
        account: operator.subject,
      });
      yield* link({ externalId: "thread-2", role: "additional" });
      yield* link({ targetKind: "worktree", externalId: "C:/obra/etapa" });
      yield* link({ node: accepted });
      yield* link({ externalId: "thread-3" });
      expect((yield* links()).map((item: Json) => [item.node, item.externalId, item.role])).toEqual(
        [
          [open, "thread-1", "additional"],
          [open, "thread-2", "additional"],
          [open, "C:/obra/etapa", "primary"],
          [accepted, "thread-1", "primary"],
          [open, "thread-3", "primary"],
        ],
      );
      expect(yield* titles()).toContain("Vínculo T3 passou a adicional · thread-1");

      const data = {
        node: open,
        environment: HERE,
        targetKind: "thread",
        externalId: "thread-1",
        role: "additional",
      };
      expect(yield* client.write("linksCreate", { data })).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "t3Links", id: first.id },
      });
      const elsewhere = { data: { ...data, node: "n-de-outro" } };
      expect((yield* client.write("linksCreate", elsewhere)).tag).toBe("HermesNotFoundError");
    }),
  );

  it.effect("deletes the reference and leaves the step as it was", () =>
    Effect.gen(function* () {
      const { client, write, link, links, work, titles, open } = yield* seeded();
      const before = yield* work();
      const { id } = yield* link({});
      expect((yield* client.write("nodesDelete", { id: open })).tag).toBe("HermesValidationError");
      yield* write("linksDelete", { id });
      expect(yield* links()).toEqual([]);
      expect(yield* work()).toEqual(before);
      expect((yield* titles()).at(-1)).toBe("Vínculo T3 excluído · thread-1");
      expect((yield* client.write("linksDelete", { id })).tag).toBe("HermesNotFoundError");
    }),
  );

  it.effect("stores references only, whatever a client or T3 offers", () =>
    Effect.gen(function* () {
      const { client, database, link, reconcile, manifest, handoff, write, open } = yield* seeded();
      const t3 = fakeT3({
        "thread-1": {
          status: "idle",
          runs: [{ id: "run-1", status: "completed", handoffId: "h-1" }],
          children: ["filha"],
        },
        filha: { status: "running", runs: [{ id: "run-filha", status: "running" }] },
      });
      const { id } = yield* link({});
      yield* reconcile(t3.observer);
      yield* write("linksCaptureEvidence", { node: open, source: { kind: "link", id } });
      const before = dumpRows(database.db);
      for (const name of ["transcript", "messages", "prompt"]) {
        const data = {
          node: open,
          environment: HERE,
          targetKind: "thread",
          externalId: "thread-9",
          role: "primary",
          [name]: SPOKEN,
        };
        expect((yield* client.write("linksCreate", { data })).tag).toMatch(
          /^Hermes(Authorization|Validation)Error$/,
        );
      }
      expect(dumpRows(database.db)).toEqual(before);
      const sent = yield* manifest();
      yield* write("handoffsCreate", handoff(sent.id));
      expect(JSON.stringify(dumpRows(database.db))).not.toContain(SPOKEN);
    }),
  );

  it.effect("refuses a secret in an identifier and writes nothing", () =>
    Effect.gen(function* () {
      const { client, database, open } = yield* seeded();
      const data = {
        node: open,
        environment: HERE,
        targetKind: "worktree",
        externalId: "etapa",
        role: "primary",
      };
      const before = dumpRows(database.db);
      for (const change of [
        { externalId: SECRETS.github },
        { worktreePath: `C:/obra/${SECRETS.github}` },
        { environment: SECRETS.github },
      ]) {
        const refused = yield* client.write("linksCreate", { data: { ...data, ...change } });
        expect(refused.tag).toBe("HermesValidationError");
        expect(JSON.stringify(refused.error)).not.toContain(SECRETS.github);
      }
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );
});

describe("reconciliation", () => {
  it.effect("BY-03 finds a child run that nobody linked, and records it once", () =>
    Effect.gen(function* () {
      const { client, link, reconcile, links, titles, work, database } = yield* seeded();
      const t3 = fakeT3({
        "thread-1": { status: "idle", children: ["filha"] },
        filha: { status: "running", runs: [{ id: "run-filha", status: "running" }] },
      });
      yield* link({});
      const before = yield* work();
      const child = {
        environment: HERE,
        threadId: "filha",
        runId: "run-filha",
        parentThreadId: "thread-1",
        status: "running",
      };
      const found = yield* reconcile(t3.observer);
      expect(found).toMatchObject({ hasChanges: true, externalChildRuns: [child] });
      expect(yield* titles()).toContain("Execução filha externa detectada · run-filha");
      const events = countEvents(database.db);
      expect(yield* reconcile(t3.observer)).toMatchObject({
        hasChanges: false,
        externalChildRuns: [child],
      });
      expect(countEvents(database.db)).toBe(events);

      const adopted = yield* link({
        targetKind: "child_run",
        externalId: "run-filha",
        parentThreadId: "thread-1",
      });
      expect((yield* reconcile(t3.observer)).externalChildRuns).toEqual([]);

      // T3 forgets the child. The link says so, and the step does not conclude because of it.
      t3.state.threads["thread-1"]!.children = [];
      yield* reconcile(t3.observer);
      expect((yield* links()).find(({ id }: Json) => id === adopted.id)).toMatchObject({
        state: "orphan",
        lastObservedStatus: "absent",
      });
      expect(yield* work()).toEqual(before);
      expect((yield* client.read("projectsGet")).tag).toBe("ok");
    }),
  );

  it.effect("B-05 shows a child run although an orphan link names it under another thread", () =>
    Effect.gen(function* () {
      const { link, links, reconcile } = yield* seeded();
      const t3 = fakeT3({
        t: { status: "idle", children: ["c"] },
        c: { status: "running", runs: [{ id: "r", status: "running" }] },
      });
      yield* link({ externalId: "t" });
      yield* link({ targetKind: "child_run", externalId: "r", parentThreadId: "another" });
      const child = { environment: HERE, threadId: "c", runId: "r", parentThreadId: "t" };
      for (let round = 0; round < 2; round += 1) {
        expect(yield* reconcile(t3.observer)).toMatchObject({ externalChildRuns: [child] });
        expect((yield* links()).map(({ state }: Json) => state)).toEqual(["active", "orphan"]);
      }
    }),
  );

  it.effect(
    "B-05 ignores generic thread and run links and only hides the exact linked child_run",
    () =>
      Effect.gen(function* () {
        const { link, reconcile } = yield* seeded();
        const t3 = fakeT3({
          t: { status: "idle", children: ["c"] },
          c: {
            status: "running",
            runs: [
              { id: "r", status: "running" },
              { id: "s", status: "running" },
            ],
          },
        });
        yield* link({ externalId: "t" });
        yield* link({ targetKind: "thread", externalId: "c", role: "additional" });
        yield* link({
          targetKind: "run",
          externalId: "r",
          parentThreadId: "c",
          role: "additional",
        });
        yield* link({
          targetKind: "child_run",
          externalId: "c",
          parentThreadId: "t",
          role: "additional",
        });
        expect(
          (yield* reconcile(t3.observer)).externalChildRuns.map(({ runId }: Json) => runId),
        ).toEqual(["r", "s"]);

        yield* link({
          targetKind: "child_run",
          externalId: "r",
          parentThreadId: "t",
          role: "additional",
        });
        expect(
          (yield* reconcile(t3.observer)).externalChildRuns.map(({ runId }: Json) => runId),
        ).toEqual(["s"]);
      }),
  );

  it.effect("NB-09 keeps the child runs it found when another child cannot be read", () =>
    Effect.gen(function* () {
      const { link, reconcile } = yield* seeded();
      const running = (id: string): FakeThread => ({
        status: "running",
        runs: [{ id, status: "running" }],
      });
      const t3 = fakeT3({
        "thread-1": { status: "idle", children: ["c1", "c2", "c3", "c4"] },
        c1: running("r1"),
        c2: running("r2"),
        c3: running("r3"),
        c4: running("r4"),
      });
      t3.state.unreadable = new Set(["thread c2", "runs c3"]);
      yield* link({});
      const found = yield* reconcile(t3.observer);
      expect(found.externalChildRuns.map(({ runId }: Json) => runId)).toEqual(["r1", "r4"]);
      t3.state.unreadable.clear();
      const later = yield* reconcile(t3.observer);
      expect(later.externalChildRuns.map(({ runId }: Json) => runId)).toEqual([
        "r1",
        "r2",
        "r3",
        "r4",
      ]);
    }),
  );

  it.effect("BY-04 tells a missing worktree from one that nobody could look at", () =>
    Effect.gen(function* () {
      const { link, reconcile, links, work, client } = yield* seeded();
      const paths = {
        existe: "C:/obra/etapa",
        sumiu: "C:/obra/apagada",
        unidade: "Z:/obra/etapa",
        rede: "\\\\servidor\\obra",
      };
      for (const [externalId, worktreePath] of Object.entries(paths)) {
        yield* link({ targetKind: "worktree", role: "additional", externalId, worktreePath });
      }
      yield* link({
        targetKind: "worktree",
        role: "additional",
        externalId: "remoto",
        environment: "outra-maquina",
        worktreePath: "C:/obra/etapa",
      });
      const before = yield* work();
      const t3 = fakeT3();
      yield* reconcile(t3.observer);
      expect((yield* links()).map((item: Json) => [item.externalId, item.state])).toEqual([
        ["existe", "active"],
        ["sumiu", "orphan"],
        ["unidade", "unavailable"],
        ["rede", "unavailable"],
        ["remoto", "unavailable"],
      ]);
      // The server must not reach out to a machine that a client named.
      expect(t3.asked.filter((question) => question.includes("servidor"))).toEqual([]);

      // Nobody can look now: what was seen stays, and nothing becomes an orphan.
      t3.state.down = true;
      yield* reconcile(t3.observer);
      const unseen = yield* links();
      expect(new Set(unseen.map(({ state }: Json) => state))).toEqual(new Set(["unavailable"]));
      expect(unseen[1]).toMatchObject({ lastObservedStatus: "absent", lastObservedAt: NOW });
      expect((yield* client.read("projectsGet")).value.linkState).toBe("unavailable");

      t3.state.down = false;
      yield* reconcile(t3.observer);
      expect((yield* links())[0]).toMatchObject({ state: "active", worktreePath: paths.existe });
      expect(yield* work()).toEqual(before);
    }),
  );

  it.effect("BY-12 records nothing when it runs again, and answers a retry the same", () =>
    Effect.gen(function* () {
      const { service, client, database, link, reconcile } = yield* seeded();
      const t3 = fakeT3({
        "thread-1": {
          status: "idle",
          children: ["filha"],
          departedTo: { handoffId: "h-1", threadId: "thread-2" },
        },
        filha: { status: "running", runs: [{ id: "run-filha", status: "running" }] },
      });
      yield* link({});
      yield* link({ externalId: "thread-ausente", role: "additional" });
      yield* reconcile(t3.observer);
      const settled = dumpRows(database.db);
      for (let round = 0; round < 3; round += 1) {
        const again = yield* reconcile(t3.observer);
        expect(again).toMatchObject({ hasChanges: false, changedLinks: [], dispatches: [] });
      }
      const { hermes_idempotency: _before, ...kept } = settled;
      const { hermes_idempotency: _after, ...now } = dumpRows(database.db);
      expect(now).toEqual(kept);

      const input = client.input();
      const first = yield* reconcileWith(service, input, t3.observer);
      t3.state.threads = {};
      expect(yield* reconcileWith(service, input, t3.observer)).toEqual(first);
      const stale = { ...client.input(), expectedRevision: 1 };
      expect((yield* reconcileWith(service, stale, t3.observer)).tag).toBe("HermesConflictError");
    }),
  );

  it.effect("ADR-HC-004 no end of a session advances a step or its acceptance", () =>
    Effect.gen(function* () {
      const { link, reconcile, links, work, database, accepted, open } = yield* seeded();
      const thread: FakeThread = { status: "running", runs: [{ id: "run-1", status: "running" }] };
      const t3 = fakeT3({ "thread-1": thread });
      for (const node of [accepted, open]) {
        yield* link({ node });
        yield* link({ node, targetKind: "run", externalId: "run-1", parentThreadId: "thread-1" });
      }
      const before = yield* work();
      const nodes = dumpRows(database.db).hermes_nodes;
      const lineage = dumpRows(database.db).hermes_delivery_lineage;
      const endings: ReadonlyArray<() => void> = [
        () => (thread.runs = [{ id: "run-1", status: "completed" }]),
        () => (thread.runs = [{ id: "run-1", status: "failed" }]),
        () => (thread.runs = []),
        () => (thread.deleted = true),
        () => (t3.state.threads = {}),
        () => (t3.state.down = true),
      ];
      yield* reconcile(t3.observer);
      for (const end of endings) {
        end();
        yield* reconcile(t3.observer);
        expect(yield* work()).toEqual(before);
        expect(dumpRows(database.db).hermes_nodes).toEqual(nodes);
        expect(dumpRows(database.db).hermes_delivery_lineage).toEqual(lineage);
      }
      expect(yield* links()).toHaveLength(4);
    }),
  );

  it.effect("needs a session that may write, and T3 has no say in it", () =>
    Effect.gen(function* () {
      const { service, client, database, link } = yield* seeded();
      yield* link({});
      const t3 = fakeT3();
      const before = dumpRows(database.db);
      const sessions = [
        { ...operator, subject: "mcp-client" },
        { ...operator, scopes: [AuthOrchestrationReadScope] },
      ];
      for (const session of sessions) {
        const refused = yield* reconcileWith(service, client.input(), t3.observer, session);
        expect(refused.tag).toBe("HermesAuthorizationError");
      }
      expect(t3.asked).toEqual([]);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );
});

describe("governed handoff", () => {
  it.effect(
    "BY-07 warns of ungoverned handoffs, refuses retroactive binding, and governs a new handoff with a checkpoint",
    () =>
      Effect.gen(function* () {
        const { client, link, reconcile, titles, work, manifest, write, handoff } = yield* seeded();
        const thread: FakeThread = {
          status: "idle",
          departedTo: { handoffId: "h-1", threadId: "thread-2" },
          runs: [{ id: "run-2", status: "completed", handoffId: "h-2" }],
        };
        const t3 = fakeT3({ "thread-1": thread });
        yield* link({});
        const before = yield* work();
        const found = yield* reconcile(t3.observer);
        expect(found.ungovernedHandoffs).toMatchObject([
          { handoffId: "h-1", toThreadId: "thread-2", governance: "ungoverned" },
          { handoffId: "h-2", toThreadId: "thread-1", governance: "ungoverned" },
        ]);
        const warning = "Handoff não governado detectado · thread-1";
        expect((yield* titles()).filter((title: string) => title === warning)).toHaveLength(2);

        // A checkpoint created after h-1 was already flagged as ungoverned must not retroactively launder h-1.
        const sent = yield* manifest();
        yield* write("handoffsCreate", handoff(sent.id));
        const afterLateCheckpoint = yield* reconcile(t3.observer);
        expect(afterLateCheckpoint.ungovernedHandoffs).toMatchObject([
          { handoffId: "h-1", toThreadId: "thread-2", governance: "ungoverned" },
          { handoffId: "h-2", toThreadId: "thread-1", governance: "ungoverned" },
        ]);
        expect((yield* titles()).filter((title: string) => title === warning)).toHaveLength(2);

        // When a new handoff h-3 occurs on thread-1 -> thread-2 with that checkpoint in place, it is governed.
        thread.departedTo = { handoffId: "h-3", threadId: "thread-2" };
        const afterNewHandoff = yield* reconcile(t3.observer);
        expect(afterNewHandoff.ungovernedHandoffs).toMatchObject([{ handoffId: "h-2" }]);
        const recorded = yield* client.read("handoffsList");
        expect(recorded.value.handoffs.map(({ record }: Json) => record.observedHandoffId)).toEqual(
          ["h-3"],
        );
        expect((yield* titles()).filter((title: string) => title === warning)).toHaveLength(2);
        expect(yield* work()).toEqual(before);
      }),
  );

  it.effect("B-04 keeps a checkpoint with its handoff after T3 forgets that one", () =>
    Effect.gen(function* () {
      const seed = yield* seeded();
      const { client, database, link, reconcile, titles, work, manifest, write, handoff } = seed;
      const moved = (handoffId: string) => ({ id: `run-${handoffId}`, status: "ok", handoffId });
      const thread: FakeThread = { status: "idle", runs: [moved("H1")] };
      const t3 = fakeT3({ "thread-1": thread });
      yield* link({});
      yield* reconcile(fakeT3({ "thread-1": { status: "idle" } }).observer);
      const sent = yield* manifest();
      yield* write(
        "handoffsCreate",
        handoff(sent.id, { node: seed.accepted, toThreadId: "thread-1" }),
      );
      const before = yield* work();
      const lineage = dumpRows(database.db).hermes_delivery_lineage;
      const observed = () =>
        client
          .read("handoffsList")
          .pipe(
            Effect.map(({ value }) =>
              value.handoffs.map(({ record }: Json) => record.observedHandoffId),
            ),
          );

      expect(yield* reconcile(t3.observer)).toMatchObject({
        hasChanges: true,
        ungovernedHandoffs: [],
      });
      expect(yield* observed()).toEqual(["H1"]);

      thread.runs = [moved("H1"), moved("H2")];
      expect((yield* reconcile(t3.observer)).ungovernedHandoffs).toMatchObject([
        { handoffId: "H2" },
      ]);

      thread.runs = [moved("H2")];
      for (let round = 0; round < 2; round += 1) {
        const later = yield* reconcile(t3.observer);
        expect(later).toMatchObject({
          hasChanges: false,
          ungovernedHandoffs: [{ handoffId: "H2", governance: "ungoverned" }],
        });
        expect(yield* observed()).toEqual(["H1"]);
      }
      const warning = "Handoff não governado detectado · thread-1";
      expect((yield* titles()).filter((title: string) => title === warning)).toHaveLength(1);
      // What T3 shows about a handoff is not part of what a step delivers.
      expect(yield* work()).toEqual(before);
      expect(dumpRows(database.db).hermes_delivery_lineage).toEqual(lineage);
    }),
  );

  it.effect("NB-10 lets one checkpoint govern a handoff that two runs share", () =>
    Effect.gen(function* () {
      const { link, reconcile, manifest, write, handoff } = yield* seeded();
      const runs = ["run-1", "run-2"].map((id) => ({ id, status: "ok", handoffId: "H1" }));
      const t3 = fakeT3({ "thread-1": { status: "idle", runs } });
      yield* link({});
      const sent = yield* manifest();
      yield* write("handoffsCreate", handoff(sent.id, { toThreadId: "thread-1" }));
      expect((yield* reconcile(t3.observer)).ungovernedHandoffs).toEqual([]);
      expect(yield* reconcile(t3.observer)).toMatchObject({
        hasChanges: false,
        ungovernedHandoffs: [],
      });
    }),
  );

  it.effect("BY-07 binds a checkpoint to a stored briefing of the same project", () =>
    Effect.gen(function* () {
      const { service, client, database, manifest, write, handoff, work, accepted } =
        yield* seeded();
      const sent = yield* manifest();
      const before = yield* work();
      const { record } = yield* write("handoffsCreate", handoff(sent.id, { node: accepted }));
      const [delivery] = (dumpRows(database.db).hermes_delivery_lineage as ReadonlyArray<Json>)
        .filter(({ node_id }) => node_id === accepted)
        .toSorted((a, b) => b.sequence - a.sequence);
      expect(record).toMatchObject({
        manifestId: sent.id,
        manifestSha256: sent.sentSha256,
        deliveryRevision: delivery?.delivery_revision,
        governance: "governed",
        at: NOW,
        account: operator.subject,
      });
      expect(yield* work()).toEqual(before);
      const listed = yield* client.read("handoffsList");
      expect(listed.value.handoffs).toMatchObject([{ record }]);

      const other = makeClient(service, "p2");
      yield* other.create("Projeto Beta");
      const foreign = yield* manifest(other);
      yield* client.refresh();
      const rows = dumpRows(database.db);
      for (const id of ["brf-inexistente", String(foreign.id)]) {
        expect(yield* client.write("handoffsCreate", handoff(id))).toMatchObject({
          tag: "HermesNotFoundError",
          error: { collection: "briefingManifests" },
        });
      }
      const secret = { summary: `Use ${SECRETS.github}` };
      const refused = yield* client.write("handoffsCreate", handoff(sent.id, secret));
      expect(refused.tag).toBe("HermesValidationError");
      expect(JSON.stringify(refused.error)).not.toContain(SECRETS.github);
      expect(dumpRows(database.db)).toEqual(rows);
    }),
  );
});

describe("candidate evidence", () => {
  it.effect("stays readable after its session is gone, and accepts nothing", () =>
    Effect.gen(function* () {
      const { client, link, reconcile, write, work, manifest, handoff, links, open } =
        yield* seeded();
      const t3 = fakeT3({ "thread-1": { status: "idle" } });
      const { id } = yield* link({});
      yield* reconcile(t3.observer);
      const before = yield* work();
      const fromLink = { node: open, source: { kind: "link", id } };
      const { record } = yield* write("linksCaptureEvidence", fromLink);
      expect(record).toMatchObject({
        node: open,
        verification: "declared",
        submitted: false,
        origin: "T3 Code · Declarado no Hermes",
        externalState: "idle",
        ref: expect.stringMatching(
          new RegExp(`^${HERE}/thread/thread-1 · observado em ${NOW} · SHA-256 [0-9a-f]{64}$`),
        ),
      });
      expect(yield* client.write("linksCaptureEvidence", fromLink)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "evidence", id: record.id },
      });
      const sent = yield* manifest();
      const checkpoint = yield* write("handoffsCreate", handoff(sent.id));
      const fromHandoff = yield* write("linksCaptureEvidence", {
        node: open,
        source: { kind: "handoff", id: checkpoint.record.id },
      });
      expect(fromHandoff.record).toMatchObject({ verification: "declared", submitted: false });

      const stored = () =>
        client
          .read("roadmapGet")
          .pipe(Effect.map(({ value }) => value.evidence.map((item: Json) => item.record)));
      const captured = [record, fromHandoff.record];
      t3.state.threads = {};
      yield* reconcile(t3.observer);
      expect((yield* links())[0].state).toBe("orphan");
      expect(yield* stored()).toEqual(captured);
      t3.state.down = true;
      yield* reconcile(t3.observer);
      expect((yield* links())[0].state).toBe("unavailable");
      expect(yield* stored()).toEqual(captured);
      yield* write("linksDelete", { id });
      expect(yield* stored()).toEqual(captured);
      expect(yield* work()).toEqual(before);
      const missing = { node: open, source: { kind: "link", id } };
      expect((yield* client.write("linksCaptureEvidence", missing)).tag).toBe(
        "HermesNotFoundError",
      );
    }),
  );
});

describe("R-01 briefing that a crash left unfinished", () => {
  const KEYS = {
    accepted: "a".repeat(64),
    missing: "b".repeat(64),
    later: "c".repeat(64),
  };
  const commandId = (key: string, attempt = 1) => `hermes-briefing:${key}:${attempt}`;

  it.effect("ends what T3 decided about, and leaves a trace of each one", () =>
    Effect.gen(function* () {
      const { client, database, reconcile, titles, work } = yield* seeded();
      const before = yield* work();
      for (const key of Object.values(KEYS)) reserve(database, key);
      expect((yield* client.write("projectsDelete")).tag).toBe("HermesConflictError");
      const t3 = fakeT3();
      t3.state.receipts = {
        [commandId(KEYS.accepted)]: "accepted",
        [commandId(KEYS.later)]: "rejected",
        [commandId(KEYS.later, 2)]: "accepted",
      };
      expect(yield* reconcile(t3.observer)).toMatchObject({
        hasChanges: true,
        dispatches: [
          { dispatchKey: "a".repeat(12), outcome: "accepted" },
          { dispatchKey: "b".repeat(12), outcome: "not_found" },
          { dispatchKey: "c".repeat(12), outcome: "accepted" },
        ],
      });
      expect(reserved(database)).toEqual([]);
      expect((yield* titles()).slice(-3)).toEqual([
        `Briefing reconciliado com recibo do orquestrador · ${"a".repeat(12)}`,
        `Reserva de briefing interrompido liberada · ${"b".repeat(12)}`,
        `Briefing reconciliado com recibo do orquestrador · ${"c".repeat(12)}`,
      ]);
      // Accepted by T3 is not read by anybody, so no manifest claims a delivery.
      expect((yield* client.read("contextManifests")).value.manifests).toEqual([]);
      expect(yield* reconcile(t3.observer)).toMatchObject({ hasChanges: false, dispatches: [] });
      expect(yield* work()).toEqual(before);
      expect((yield* client.write("projectsDelete")).tag).toBe("ok");
    }),
  );

  it.effect("keeps the reservation whenever T3 cannot answer", () =>
    Effect.gen(function* () {
      const { client, database, reconcile } = yield* seeded();
      reserve(database, KEYS.missing);
      const t3 = fakeT3();
      t3.state.down = true;
      const events = countEvents(database.db);
      for (const observer of [t3.observer, undefined]) {
        expect(yield* reconcile(observer)).toMatchObject({
          hasChanges: false,
          dispatches: [{ dispatchKey: "b".repeat(12), outcome: "unavailable" }],
        });
        expect(reserved(database)).toEqual([KEYS.missing]);
        expect((yield* client.write("projectsDelete")).tag).toBe("HermesConflictError");
      }
      expect(countEvents(database.db)).toBe(events);
    }),
  );

  it.effect("does not touch a briefing that is still on its way, or one of another project", () =>
    Effect.gen(function* () {
      const { service, client, database } = yield* seeded();
      const other = makeClient(service, "p2");
      yield* other.create("Projeto Beta");
      reserve(database, KEYS.missing, "p2");
      const selection = {
        profile: "briefing",
        scope: { type: "project" },
        allowedCategories: ["overview"],
        maxChars: 5000,
      };
      const preview = yield* client.read("contextPreview", selection);
      yield* client.refresh();
      const input = client.input({
        ...selection,
        target: { kind: "t3_thread", threadId: "thread-1" },
        consent: true,
        consentSha256: preview.value.presentedSha256,
      });
      const t3 = fakeT3();
      const during: Array<unknown> = [];
      const bound = {
        ...service,
        contextSend: (from: HermesSession, sent: never) =>
          service.contextSend(
            from,
            sent,
            () =>
              Effect.gen(function* () {
                expect(reserved(database)).toHaveLength(2);
                during.push(yield* reconcileWith(service, client.input(), t3.observer));
                expect(reserved(database)).toHaveLength(2);
              }),
            TEST_OBSERVE_T4,
          ),
      } as HermesService["Service"];
      expect((yield* call(bound, "contextSend", input)).tag).toBe("ok");
      expect(during).toMatchObject([{ tag: "ok", value: { hasChanges: false, dispatches: [] } }]);
      expect(reserved(database)).toEqual([KEYS.missing]);
      expect((yield* client.read("contextManifests")).value.manifests).toHaveLength(1);
    }),
  );
});

describe("R-01 briefing that T3 may have accepted", () => {
  const settledTitle = "Briefing reconciliado com recibo do orquestrador";
  const releasedTitle = "Reserva de briefing interrompido liberada";
  /** T3 loses the message, which leaves the reservation without a receipt. */
  const lost: DispatchToThread = () => Effect.void;

  /** A send whose record fails until `heal`, as when the server stops right after the dispatch. */
  const interrupted = Effect.fn("interrupted")(function* () {
    const seed = yield* seeded();
    const { client, database, service, titles } = seed;
    const selection = {
      profile: "briefing",
      scope: { type: "project" },
      allowedCategories: ["overview"],
      maxChars: 5000,
    };
    const preview = yield* client.read("contextPreview", selection);
    yield* client.refresh();
    const input = client.input({
      ...selection,
      target: { kind: "t3_thread", threadId: "thread-1" },
      consent: true,
      consentSha256: preview.value.presentedSha256,
    });
    database.db.exec(
      "CREATE TEMP TRIGGER falha BEFORE INSERT ON hermes_briefing_manifests BEGIN SELECT RAISE(ABORT, 'falha'); END",
    );
    const crash = Effect.fn("crash")(function* (dispatch: DispatchToThread) {
      expect(yield* sendWith(service, input, dispatch)).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: "storage_failed" },
      });
    });
    const manifests = () =>
      client.read("contextManifests").pipe(Effect.map(({ value }) => value.manifests));
    const count = (title: string) =>
      titles().pipe(
        Effect.map((all) => all.filter((item: string) => item.startsWith(title)).length),
      );
    /** The first request again, and the same one for the revision that the project has now. */
    const retries = () => [input, { ...input, expectedRevision: client.position.expectedRevision }];
    const heal = () => database.db.exec("DROP TRIGGER falha");
    return { ...seed, input, crash, manifests, count, retries, heal };
  });

  it.effect("B-02 never sends a second message for a key that T3 already accepted", () =>
    Effect.gen(function* () {
      const { service, database, reconcile, crash, manifests, count, retries, heal } =
        yield* interrupted();
      const t3 = fakeT3();
      yield* crash(t3.dispatch);
      heal();
      expect(t3.messages).toHaveLength(1);
      expect(yield* reconcile(t3.observer)).toMatchObject({
        dispatches: [{ outcome: "accepted" }],
      });
      expect(reserved(database)).toEqual([]);

      const rows = dumpRows(database.db);
      for (const input of retries()) {
        const refused = yield* sendWith(service, input, t3.dispatch);
        expect(refused).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "idempotency" },
        });
      }
      expect(t3.messages).toHaveLength(1);
      expect(yield* manifests()).toEqual([]);
      expect(dumpRows(database.db)).toEqual(rows);
      expect(yield* count(settledTitle)).toBe(1);
    }),
  );

  it.effect(
    "B-06 Reproduction A keeps reservation after project edit and refuses duplicate on accepted",
    () =>
      Effect.gen(function* () {
        const {
          service,
          client,
          database,
          input,
          reconcile,
          crash,
          manifests,
          count,
          retries,
          heal,
        } = yield* interrupted();
        const t3 = fakeT3();
        yield* crash(t3.dispatch);
        heal();
        expect(t3.messages).toHaveLength(1);

        yield* client.refresh();
        expect(
          (yield* client.write("projectsUpdate", { patch: { description: "Outra" } })).tag,
        ).toBe("ok");
        expect(yield* sendWith(service, input, t3.dispatch)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "briefing" },
        });
        expect(yield* count("Briefing sem confirmação de envio")).toBe(1);
        expect(reserved(database)).toHaveLength(1);

        yield* client.refresh();
        expect((yield* client.write("projectsUpdate", { patch: { description: "" } })).tag).toBe(
          "ok",
        );
        yield* client.refresh();
        expect(yield* sendWith(service, retries()[1] ?? {}, t3.dispatch)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "idempotency" },
        });
        expect(t3.messages).toHaveLength(1);

        expect(yield* reconcile(t3.observer)).toMatchObject({
          dispatches: [{ outcome: "accepted" }],
        });
        expect(reserved(database)).toEqual([]);
        for (const retry of retries()) {
          expect(yield* sendWith(service, retry, t3.dispatch)).toMatchObject({
            tag: "HermesConflictError",
            error: { collection: "idempotency" },
          });
        }
        expect(t3.messages).toHaveLength(1);
        expect(yield* manifests()).toEqual([]);
        expect(yield* count(settledTitle)).toBe(1);
      }),
  );

  it.effect(
    "B-06 Reproduction A allows reuse after project edit only once reconciled as not_found",
    () =>
      Effect.gen(function* () {
        const {
          service,
          client,
          database,
          input,
          reconcile,
          crash,
          manifests,
          count,
          retries,
          heal,
        } = yield* interrupted();
        const t3 = fakeT3();
        yield* crash(lost);
        heal();

        yield* client.refresh();
        expect(
          (yield* client.write("projectsUpdate", { patch: { description: "Outra" } })).tag,
        ).toBe("ok");
        expect(yield* sendWith(service, input, t3.dispatch)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "briefing" },
        });
        expect(yield* count("Briefing sem confirmação de envio")).toBe(1);
        expect(reserved(database)).toHaveLength(1);

        yield* client.refresh();
        expect((yield* client.write("projectsUpdate", { patch: { description: "" } })).tag).toBe(
          "ok",
        );
        expect(yield* reconcile(t3.observer)).toMatchObject({
          dispatches: [{ outcome: "not_found" }],
        });
        expect(reserved(database)).toEqual([]);
        yield* client.refresh();
        expect((yield* sendWith(service, retries()[1] ?? {}, t3.dispatch)).tag).toBe("ok");
        expect(t3.messages).toHaveLength(1);
        expect(yield* manifests()).toHaveLength(1);
      }),
  );

  it.effect(
    "B-06 Reproduction B keeps reservation on transient resume failure and refuses duplicate on accepted",
    () =>
      Effect.gen(function* () {
        const {
          service,
          client,
          database,
          input,
          reconcile,
          crash,
          manifests,
          count,
          retries,
          heal,
        } = yield* interrupted();
        const t3 = fakeT3();
        yield* crash(t3.dispatch);
        heal();
        expect(t3.messages).toHaveLength(1);

        const transient: DispatchToThread = () =>
          Effect.fail(new HermesThreadDispatchError({ tag: "Transient" }));
        for (const failing of [transient, () => Effect.die("boom")]) {
          expect(yield* sendWith(service, input, failing)).toMatchObject({
            tag: "HermesUnavailableError",
            error: { reason: "thread_dispatch_failed" },
          });
          expect(reserved(database)).toHaveLength(1);
        }

        yield* client.refresh();
        expect(
          (yield* client.write("nodesCreate", { data: { title: "Outra", parent: "p1" } })).tag,
        ).toBe("ok");
        yield* client.refresh();
        expect(yield* sendWith(service, retries()[1] ?? {}, t3.dispatch)).toMatchObject({
          tag: "HermesConflictError",
          error: { collection: "idempotency" },
        });
        expect(t3.messages).toHaveLength(1);

        expect(yield* reconcile(t3.observer)).toMatchObject({
          dispatches: [{ outcome: "accepted" }],
        });
        expect(reserved(database)).toEqual([]);
        for (const retry of retries()) {
          expect(yield* sendWith(service, retry, t3.dispatch)).toMatchObject({
            tag: "HermesConflictError",
            error: { collection: "idempotency" },
          });
        }
        expect(t3.messages).toHaveLength(1);
        expect(yield* manifests()).toEqual([]);
        expect(yield* count(settledTitle)).toBe(1);
      }),
  );

  it.effect(
    "B-06 Reproduction B allows reuse after transient resume failure only once reconciled as not_found",
    () =>
      Effect.gen(function* () {
        const { service, client, database, input, reconcile, crash, manifests, retries, heal } =
          yield* interrupted();
        const t3 = fakeT3();
        yield* crash(lost);
        heal();

        const transient: DispatchToThread = () =>
          Effect.fail(new HermesThreadDispatchError({ tag: "Transient" }));
        expect(yield* sendWith(service, input, transient)).toMatchObject({
          tag: "HermesUnavailableError",
          error: { reason: "thread_dispatch_failed" },
        });
        expect(reserved(database)).toHaveLength(1);

        expect(yield* reconcile(t3.observer)).toMatchObject({
          dispatches: [{ outcome: "not_found" }],
        });
        expect(reserved(database)).toEqual([]);
        yield* client.refresh();
        expect((yield* sendWith(service, retries()[1] ?? {}, t3.dispatch)).tag).toBe("ok");
        expect(t3.messages).toHaveLength(1);
        expect(yield* manifests()).toHaveLength(1);
      }),
  );

  it.effect("sends again what T3 never accepted, under the same key", () =>
    Effect.gen(function* () {
      const { service, client, reconcile, crash, manifests, retries, heal } = yield* interrupted();
      const t3 = fakeT3();
      yield* crash(lost);
      heal();
      expect(yield* reconcile(t3.observer)).toMatchObject({
        dispatches: [{ outcome: "not_found" }],
      });
      yield* client.refresh();
      const again = retries()[1] ?? {};
      expect((yield* sendWith(service, again, t3.dispatch)).tag).toBe("ok");
      expect(t3.messages).toHaveLength(1);
      expect(yield* manifests()).toHaveLength(1);
    }),
  );

  it.effect("B-03 keeps the reservation when a resumed send overtook the answer of T3", () =>
    Effect.gen(function* () {
      const seed = yield* interrupted();
      const { service, database, reconcile, crash, manifests, count, retries, heal } = seed;
      const t3 = fakeT3();
      yield* crash(lost);
      const [pending] = reserved(database);
      const answers: Array<string> = [];
      const overtaken: ObserveT3 = {
        ...t3.observer,
        briefingReceipt: (key) =>
          Effect.gen(function* () {
            const answer = yield* t3.observer.briefingReceipt(key);
            answers.push(answer);
            // T3 accepts the resumed send now, and its record fails too.
            yield* crash(t3.dispatch);
            return answer;
          }),
      };
      expect(yield* reconcile(overtaken)).toMatchObject({
        hasChanges: false,
        dispatches: [{ outcome: "unavailable" }],
      });
      expect(answers).toEqual(["not_found"]);
      expect(t3.messages).toHaveLength(1);
      expect(reserved(database)).toEqual([pending]);
      expect(yield* count(releasedTitle)).toBe(0);

      heal();
      expect(yield* reconcile(t3.observer)).toMatchObject({
        dispatches: [{ outcome: "accepted" }],
      });
      expect(reserved(database)).toEqual([]);
      for (const input of retries()) {
        expect((yield* sendWith(service, input, t3.dispatch)).tag).toBe("HermesConflictError");
      }
      expect(t3.messages).toHaveLength(1);
      expect(yield* manifests()).toEqual([]);
      expect(yield* count(releasedTitle)).toBe(0);
      expect(yield* count(settledTitle)).toBe(1);
    }),
  );

  it.effect("B-03 keeps the reservation while a resumed send is still on its way", () =>
    Effect.gen(function* () {
      const { service, input, database, reconcile, crash, count, heal } = yield* interrupted();
      const t3 = fakeT3();
      yield* crash(lost);
      heal();
      const during: Array<unknown> = [];
      const sending: ObserveT3 = {
        ...t3.observer,
        briefingReceipt: (key) =>
          Effect.gen(function* () {
            const answer = yield* t3.observer.briefingReceipt(key);
            const arrived = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            const slow: DispatchToThread = (briefing) =>
              Deferred.succeed(arrived, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(t3.dispatch(briefing)),
              );
            const sent = yield* Effect.forkDetach(sendWith(service, input, slow));
            yield* Deferred.await(arrived);
            during.push({ sent, finish });
            return answer;
          }),
      };
      expect(yield* reconcile(sending)).toMatchObject({
        hasChanges: false,
        dispatches: [{ outcome: "unavailable" }],
      });
      expect(reserved(database)).toHaveLength(1);
      const [{ sent, finish }] = during as [
        { sent: Fiber.Fiber<{ tag: string }>; finish: Deferred.Deferred<void> },
      ];
      yield* Deferred.succeed(finish, undefined);
      expect((yield* Fiber.join(sent)).tag).toBe("ok");
      expect(t3.messages).toHaveLength(1);
      expect(reserved(database)).toEqual([]);
      expect(yield* count(releasedTitle)).toBe(0);
    }),
  );

  it.effect("NB-12 stops after as many rejected commands as the observer reads", () =>
    Effect.gen(function* () {
      const commands: Array<string> = [];
      const dispatch = makeThreadDispatch(({ commandId }) =>
        Effect.suspend(() => {
          commands.push(commandId);
          return commands.length > BRIEFING_MAX_DISPATCH_ATTEMPTS
            ? Effect.void
            : Effect.fail({ _tag: "OrchestratorCommandPreviouslyRejectedError" });
        }),
      );
      const briefing = { threadId: "thread-1", dispatchKey: "k", text: "Texto" };
      expect(yield* Effect.flip(dispatch(briefing))).toMatchObject({
        _tag: "HermesThreadDispatchError",
        tag: "MaxDispatchAttemptsExceeded",
      });
      expect(commands).toHaveLength(BRIEFING_MAX_DISPATCH_ATTEMPTS);

      const t3 = fakeT3();
      t3.state.receipts = Object.fromEntries(
        commands.map((commandId) => [commandId, "rejected"] as const),
      );
      t3.state.receipts[`hermes-briefing:k:${BRIEFING_MAX_DISPATCH_ATTEMPTS + 1}`] = "accepted";
      expect(yield* t3.observer.briefingReceipt("k")).toBe("unavailable");
      expect(t3.asked).toHaveLength(BRIEFING_MAX_DISPATCH_ATTEMPTS);
    }),
  );
});

describe("backup and restore", () => {
  it.effect("brings the links and checkpoints of one project back, and leaves another alone", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const { service, client, link, links, manifest, write, handoff, reconcile } =
        yield* seeded(stateDir);
      const kept = yield* link({});
      const sent = yield* manifest();
      yield* write("handoffsCreate", handoff(sent.id));
      const { backupId } = yield* write("backupCreate", {});
      yield* client.refresh();

      const other = makeClient(service, "p2");
      yield* other.create("Projeto Beta");
      const node = yield* other.write("nodesCreate", { data: { title: "Beta", parent: "p2" } });
      const target = { environment: HERE, targetKind: "thread", role: "primary" };
      const data = { ...target, node: node.value.record.id, externalId: "thread-beta" };
      expect((yield* other.write("linksCreate", { data })).tag).toBe("ok");
      const foreign = yield* other.read("linksList");

      yield* write("linksDelete", { id: kept.id });
      yield* link({ externalId: "thread-depois" });
      yield* write("handoffsCreate", handoff(sent.id, { toThreadId: "thread-3" }));
      const report = yield* write("backupRestore", { backupId });
      expect(report).toMatchObject({
        records: { t3Links: 1, handoffCheckpoints: 1 },
        linkReport: { active: 1, orphan: 0, unavailable: 0 },
      });
      yield* client.refresh();
      expect(yield* links()).toEqual([kept]);
      const { value } = yield* client.read("handoffsList");
      expect(value.handoffs).toMatchObject([{ record: { toThreadId: "thread-2" } }]);
      expect(yield* other.read("linksList")).toEqual(foreign);

      // The sessions may be gone by now, which the next reconciliation finds out.
      expect(yield* reconcile(fakeT3().observer)).toMatchObject({
        linkState: "orphan",
        changedLinks: [{ record: { id: kept.id, state: "orphan" }, previousState: "active" }],
      });
      expect(yield* other.read("linksList")).toEqual(foreign);
    }),
  );
});

describe("re-approval fatigue", () => {
  it.effect("counts what people had to accept again", () =>
    Effect.gen(function* () {
      const { client, write, accepted } = yield* seeded();
      yield* write("nodesUpdate", { id: accepted, patch: { title: "Aceita e editada" } });
      const { value } = yield* client.read("fatigueGet");
      expect(value).toMatchObject({
        invalidationsTotal: 1,
        invalidationsByCause: { material_edit: 1, criterion_regression: 0 },
        reapprovalCycles: 0,
        perNode: [{ node: accepted, title: "Aceita e editada", invalidations: 1 }],
      });
    }),
  );

  it.effect.each([
    [{ text: "Conferido por escrito" }, { material_edit: 1, criterion_regression: 0 }],
    [{ met: false }, { material_edit: 0, criterion_regression: 1 }],
  ])("NB-11 tells a criterion that was edited from one that was lost: %j", ([change, causes]) =>
    Effect.gen(function* () {
      const { client, write, accepted } = yield* seeded();
      const criterion = { id: "c1", text: "Conferido", met: true, required: true };
      yield* write("nodesUpdate", {
        id: accepted,
        patch: { criteria: [{ ...criterion, ...change }] },
      });
      const { value } = yield* client.read("fatigueGet");
      expect(value).toMatchObject({ invalidationsTotal: 1, invalidationsByCause: causes });
    }),
  );
});

describe("observer of T3", () => {
  const link = (change: Json) => ({
    id: "l1",
    p: "p1",
    node: "n1",
    environment: HERE,
    targetKind: "run" as const,
    externalId: "run-1",
    provenance: "",
    role: "primary" as const,
    state: "active" as const,
    createdAt: NOW,
    by: "",
    account: "",
    ...change,
  });
  const threads = {
    "thread-1": { status: "idle", runs: [{ id: "run-1", status: "completed" }] },
    apagada: { status: "idle", deleted: true, runs: [{ id: "run-1", status: "completed" }] },
  };

  const answers: ReadonlyArray<readonly [change: Json, answer: Json]> = [
    [{ parentThreadId: "thread-1" }, { presence: "present", status: "completed" }],
    [{ parentThreadId: "apagada" }, { presence: "absent" }],
    [{ parentThreadId: "thread-1", externalId: "run-9" }, { presence: "absent" }],
    // T3 finds a run through its thread, so without one its absence proves nothing.
    [{}, { presence: "unreachable" }],
    [
      { targetKind: "thread", externalId: "apagada" },
      { presence: "present", deleted: true },
    ],
    [{ targetKind: "thread", externalId: "nenhuma" }, { presence: "absent" }],
    [{ targetKind: "worktree", externalId: "etapa" }, { presence: "unreachable" }],
  ];

  it.effect.each(answers)("answers %j with %j", ([change, answer]) =>
    Effect.gen(function* () {
      const { observer } = fakeT3(threads);
      const { links } = yield* observer.observe([link(change)]);
      expect(links).toMatchObject([{ linkId: "l1", ...answer }]);
    }),
  );

  /** Windows takes any two leading separators for another machine, or for a device. */
  const REMOTE = [
    "\\\\server.invalid\\share\\work",
    "//server.invalid/share/work",
    "/\\server.invalid\\share\\work",
    "\\/server.invalid\\share\\work",
    "\\\\?\\UNC\\server.invalid\\share\\work",
    "//?/UNC/server.invalid/share/work",
    "\\\\.\\pipe\\work",
    "//./pipe/work",
    "C:relative",
    "relative/work",
    "",
  ];
  const refusedPaths = [
    ...[...REMOTE, "/etc/work", "\\etc\\work", "C:/wo\0rk"].map((path) => ["win32", path] as const),
    ...[...REMOTE, "C:\\work", "C:/work", "\\work", "/wo\0rk"].map(
      (path) => ["posix", path] as const,
    ),
  ];

  it.effect.each(refusedPaths)("B-01 on %s, never looks at the path %j", ([platform, path]) =>
    Effect.gen(function* () {
      const { observer, asked } = fakeT3({}, platform);
      const worktree = link({ targetKind: "worktree", externalId: path });
      const { links } = yield* observer.observe([worktree]);
      expect(asked.filter((question) => question.startsWith("path"))).toEqual([]);
      expect(links).toEqual([{ linkId: "l1", presence: "unreachable" }]);
      const { links: seen } = reconcileObservations({
        links: [worktree],
        checkpoints: [],
        observations: { links, childRuns: [], handoffs: [] },
        knownKeys: new Set(),
        now: NOW,
      });
      expect(seen).toMatchObject([{ state: "unavailable" }]);
    }),
  );

  const localPaths: ReadonlyArray<readonly ["win32" | "posix", string, string]> = [
    ["win32", "C:\\obra", "present"],
    ["win32", "C:/apagada", "absent"],
    ["win32", "Z:\\obra", "unreachable"],
    ["posix", "/obra", "present"],
    ["posix", "/apagada", "absent"],
  ];
  it.effect.each(localPaths)(
    "B-01 on %s, finds the local path %j %s",
    ([platform, path, presence]) =>
      Effect.gen(function* () {
        const { observer, state } = fakeT3({}, platform);
        state.paths = new Set(["C:/", "C:\\obra", "/obra"]);
        const worktree = link({ targetKind: "worktree", externalId: path });
        expect((yield* observer.observe([worktree])).links).toMatchObject([{ presence }]);
      }),
  );

  it.effect("never asks about another environment, and says nothing about it", () =>
    Effect.gen(function* () {
      const { observer, asked } = fakeT3(threads);
      const remote = link({ environment: "outra-maquina", parentThreadId: "thread-1" });
      expect(yield* observer.observe([remote])).toEqual({ links: [], childRuns: [], handoffs: [] });
      expect(asked).toEqual(["environment"]);
    }),
  );
});
