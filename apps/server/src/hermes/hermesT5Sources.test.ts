// oxlint-disable effecttsgo/node-builtin-import -- These tests read a synthetic vault and the Hermes files on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

import { CURRENT_SCHEMA_VERSION, readSqliteUserVersion } from "./HermesMigrations.ts";
import { SYNTHETIC_MARKER, makeSourceReader } from "./hermesSourceReader.ts";
import { restoreBackupOffline } from "./HermesSqlite.ts";
import {
  NOW,
  SECRETS,
  call,
  dumpRows,
  fingerprint,
  makeClient,
  openDatabase,
  openHermes,
  operator,
  temporaryDirectory,
} from "./HermesTestSupport.ts";

type Json = Record<string, any>;

/** The module object behind the named exports, which are read-only until they are synced. */
const nodeFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
afterEach(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
});

const LATER = "2026-01-03T00:00:00.000Z";
const AUTHORSHIP = "decidido pela sessão desktop-bootstrap, método bearer-access-token";
const NOTES = { label: "Notas sintéticas", vault: "Vault", scope: ["Notas"] };
const FULL = {
  profile: "full",
  scope: { type: "project" },
  allowedCategories: [
    "overview",
    "progress",
    "requirements",
    "decisions",
    "evidence",
    "content",
    "history",
  ],
  maxChars: 100_000,
};

/** A project over a synthetic vault with one good note and one that holds a credential. */
const withVault = Effect.fn("withVault")(function* (stateDir?: string) {
  const root = yield* temporaryDirectory;
  const notes = NodePath.join(root, "Vault", "Notas");
  NodeFS.mkdirSync(notes, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "Vault", SYNTHETIC_MARKER),
    JSON.stringify({ synthetic: true }),
  );
  NodeFS.writeFileSync(NodePath.join(notes, "a.md"), "# Conteúdo que fica na origem\n");
  NodeFS.writeFileSync(NodePath.join(notes, "segredo.md"), `chave ${SECRETS.github}\n`);
  const reads: Array<unknown> = [];
  const reader = makeSourceReader(root);
  const hermes = yield* openHermes(stateDir, {
    readSource: (source) => {
      reads.push(source);
      return reader(source);
    },
  });
  const client = makeClient(hermes.service, "p1");
  yield* client.create();
  const authorize = Effect.fn("authorize")(function* (data: Json = NOTES) {
    const outcome = yield* client.write("memorySourcesAuthorize", { data });
    expect(outcome.tag).toBe("ok");
    return String(outcome.value.record.id);
  });
  const list = client.read("memorySourcesList").pipe(
    Effect.map(({ value }) => ({
      sources: value.sources.map(({ record }: Json) => record),
      observations: value.observations.map(({ record }: Json) => record),
      items: value.observations.flatMap(({ record }: Json) => record.items),
    })),
  );
  return { ...hermes, root, notes, reads, client, authorize, list };
});

describe("T5-A2 BY-09 an authorized read", () => {
  it.effect("records source, scope, digest, date, and omission, and never the content", () =>
    Effect.gen(function* () {
      const { client, authorize, list, root, reads, database } = yield* withVault();
      const before = fingerprint(root);
      const id = yield* authorize();
      expect(yield* list).toMatchObject({
        sources: [
          { id, ...NOTES, kind: "vault", state: "authorized", availability: "unchecked", at: NOW },
        ],
        observations: [],
      });
      expect(reads).toEqual([]);

      const observed = yield* client.write("memorySourcesObserve", { id });
      expect(observed).toMatchObject({
        tag: "ok",
        value: { record: { id, availability: "available", checkedAt: NOW, by: AUTHORSHIP } },
      });
      expect(reads).toEqual([{ vault: "Vault", scope: ["Notas"], known: [] }]);
      const { sources, observations } = yield* list;
      expect(observations).toEqual([
        {
          id: sources[0].observation,
          p: "p1",
          source: id,
          status: "available",
          checkedAt: NOW,
          items: [
            {
              path: "Notas/a.md",
              state: "observed",
              sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
              bytes: 31,
              observedAt: NOW,
            },
            {
              path: "Notas/segredo.md",
              state: "omitted",
              reason: "residual_secret: provider_token",
            },
          ],
          by: AUTHORSHIP,
          account: "desktop-bootstrap",
        },
      ]);
      const rows = JSON.stringify(dumpRows(database.db));
      expect(rows).not.toContain("Conteúdo que fica na origem");
      expect(rows).not.toContain(NodePath.basename(root));
      expect(fingerprint(root)).toEqual(before);
    }),
  );

  it.effect("answers a repeated request without reading again", () =>
    Effect.gen(function* () {
      const { service, client, authorize, reads, database } = yield* withVault();
      const id = yield* authorize();
      const input = client.input({ id });
      const first = yield* call(service, "memorySourcesObserve", input);
      const rows = dumpRows(database.db);
      expect(yield* call(service, "memorySourcesObserve", input)).toEqual(first);
      expect(dumpRows(database.db)).toEqual(rows);
      expect(reads).toHaveLength(1);
      expect(yield* call(service, "memorySourcesObserve", { ...input, id: "src-x" })).toMatchObject(
        { tag: "HermesConflictError" },
      );
    }),
  );

  it.effect("keeps the last digest and date of a file that is gone, declared as omitted", () =>
    Effect.gen(function* () {
      const { client, authorize, list, notes, root } = yield* withVault();
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      const { sha256 } = (yield* list).items[0];
      NodeFS.rmSync(NodePath.join(notes, "a.md"));
      yield* client.write("memorySourcesObserve", { id });
      expect((yield* list).items).toContainEqual(
        expect.objectContaining({
          path: "Notas/a.md",
          state: "omitted",
          reason: "not_found",
          sha256,
          observedAt: NOW,
        }),
      );
      NodeFS.renameSync(NodePath.join(root, "Vault"), NodePath.join(root, "Outro"));
      expect(yield* client.write("memorySourcesObserve", { id })).toMatchObject({
        tag: "ok",
        value: { record: { availability: "unavailable", reason: "not_found" } },
      });
      expect((yield* list).items).toMatchObject([
        { path: "Notas/a.md", state: "omitted", reason: "not_found", sha256 },
      ]);
    }),
  );

  it.effect("keeps every read as it was, so each digest leads to the read that saw it", () =>
    Effect.gen(function* () {
      const { client, authorize, list, notes, database } = yield* withVault();
      const id = yield* authorize();
      const stored = () =>
        new Map(
          dumpRows(database.db).hermes_source_observations?.map((row) => [
            String((row as Json).id),
            JSON.stringify(row),
          ]),
        );
      yield* client.write("memorySourcesObserve", { id });
      const first = (yield* list).observations[0];
      const kept = stored();
      NodeFS.writeFileSync(NodePath.join(notes, "a.md"), "# Outra versão\n");
      yield* client.write("memorySourcesObserve", { id });
      yield* client.write("nodesCreate", { data: { title: "Etapa", parent: "p1" } });
      const second = (yield* list).observations[0];
      expect(second).toMatchObject({ previous: first.id, items: [{ path: "Notas/a.md" }, {}] });
      expect(second.items[0].sha256).not.toBe(first.items[0].sha256);
      expect(stored().size).toBe(2);
      expect(stored().get(first.id)).toBe(kept.get(first.id));

      const earlier = yield* client.read("memorySourcesList", { observation: first.id });
      expect(earlier.value.observations).toMatchObject([{ record: first }]);
      const { value } = yield* client.read("eventsList", { limit: 200 });
      for (const { id: read } of [first, second]) {
        expect(JSON.stringify(value)).toContain(`${read}: 1 observado(s), 1 omitido(s)`);
      }

      yield* client.write("memorySourcesRevoke", { id });
      for (const observation of [first.id, second.id, "obs-nada"]) {
        expect(yield* client.read("memorySourcesList", { observation })).toMatchObject({
          tag: "HermesNotFoundError",
        });
      }
      expect(stored().size).toBe(2);
    }),
  );

  it.effect("puts the reference in a briefing, and the omission next to it", () =>
    Effect.gen(function* () {
      const { client, authorize, list } = yield* withVault();
      const id = yield* authorize();
      const pending = yield* client.read("contextPreview", FULL);
      expect(pending.value.presentedMarkdown).toContain("autorizada, ainda não observada");
      yield* client.write("memorySourcesObserve", { id });
      const { value } = yield* client.read("contextPreview", FULL);
      expect(value.presentedMarkdown).toContain((yield* list).items[0].sha256);
      expect(value.presentedMarkdown).toContain("contém padrão de credencial");
      expect(value.presentedMarkdown).not.toContain("Conteúdo que fica na origem");
      expect(value.omittedItems).toContainEqual(expect.objectContaining({ id }));
      expect(value.redactionCount).toBe(0);
    }),
  );
});

describe("T5-A3 BY-09 what no session gets", () => {
  it.effect("stops serving a revoked source everywhere, and never reads it again", () =>
    Effect.gen(function* () {
      const { client, authorize, list, reads } = yield* withVault();
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      const { sha256 } = (yield* list).items[0];
      expect(yield* client.write("memorySourcesRevoke", { id })).toMatchObject({
        value: { record: { state: "revoked", revokedAt: NOW, revokedBy: AUTHORSHIP } },
      });
      expect(yield* list).toMatchObject({ sources: [{ id, state: "revoked" }], observations: [] });
      const { value } = yield* client.read("contextPreview", FULL);
      expect(JSON.stringify(value)).not.toContain(sha256);
      expect(JSON.stringify(value)).not.toContain("Notas/a.md");
      expect(value.presentedMarkdown).toContain("autorização revogada, não servida");

      expect(yield* client.write("memorySourcesObserve", { id })).toMatchObject({
        tag: "HermesValidationError",
        error: { reason: "source_revoked" },
      });
      expect(reads).toHaveLength(1);
      expect(yield* client.write("memorySourcesRevoke", { id })).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "forbidden_transition" },
      });
    }),
  );

  it.effect("refuses an MCP client and a session without the scope, before any read", () =>
    Effect.gen(function* () {
      const { service, client, authorize, reads, database } = yield* withVault();
      const id = yield* authorize();
      const rows = dumpRows(database.db);
      const mcp = { ...operator, subject: "mcp-client" };
      const reader = { ...operator, scopes: [AuthOrchestrationReadScope] };
      const writes = [
        ["memorySourcesAuthorize", { data: NOTES }],
        ["memorySourcesObserve", { id }],
        ["memorySourcesRevoke", { id }],
      ] as const;
      for (const [method, extra] of writes) {
        expect(yield* call(service, method, client.input(extra), mcp)).toMatchObject({
          tag: "HermesAuthorizationError",
          error: { reason: "mcp_client" },
        });
        expect(yield* call(service, method, client.input(extra), reader)).toMatchObject({
          tag: "HermesAuthorizationError",
          error: { reason: "missing_scope" },
        });
      }
      expect(yield* call(service, "memorySourcesList", { projectId: "p1" }, mcp)).toMatchObject({
        error: { reason: "mcp_client" },
      });
      expect(reads).toEqual([]);
      expect(dumpRows(database.db)).toEqual(rows);
    }),
  );

  it.effect("hides a source from every other project", () =>
    Effect.gen(function* () {
      const { service, authorize, reads } = yield* withVault();
      const id = yield* authorize();
      const other = makeClient(service, "p2");
      yield* other.create();
      for (const method of ["memorySourcesObserve", "memorySourcesRevoke"] as const) {
        expect(yield* other.write(method, { id })).toMatchObject({ tag: "HermesNotFoundError" });
      }
      expect((yield* other.read("memorySourcesList")).value).toEqual({
        sources: [],
        observations: [],
      });
      expect(reads).toEqual([]);
    }),
  );

  it.effect.each([
    ["a vault that climbs", { vault: ".." }],
    ["a device as the vault", { vault: "NUL" }],
    ["a scope that climbs", { scope: ["Notas/../../Fora"] }],
    ["an absolute scope", { scope: ["/etc"] }],
    ["a hidden folder", { scope: [".git"] }],
    ["a hidden vault", { vault: ".oculto" }],
    ["a label with an image", { label: "![x](https://exemplo.test/pixel)" }],
    ["a label with a link", { label: "https://exemplo.test/pixel" }],
    ["the whole vault", { scope: ["."] }],
    ["a label that forges a line", { label: "Notas\n## Decisões aprovadas" }],
  ] as const)("refuses %s and stores nothing", ([, change]) =>
    Effect.gen(function* () {
      const { client, list } = yield* withVault();
      expect(
        yield* client.write("memorySourcesAuthorize", { data: { ...NOTES, ...change } }),
      ).toMatchObject({ tag: "HermesValidationError", error: { reason: "unsafe_source" } });
      expect((yield* list).sources).toEqual([]);
    }),
  );

  it.effect.each([
    ["a path with a drive", { vault: "C:" }],
    ["a path as the vault", { vault: "a/b" }],
    ["a backslash", { scope: ["Notas\\a"] }],
    ["no scope", { scope: [] }],
    ["a field of the server", { state: "authorized" }],
    ["a digest", { sha256: "a".repeat(64) }],
  ] as const)("refuses %s in the contract", ([, change]) =>
    Effect.gen(function* () {
      const { client, list } = yield* withVault();
      const outcome = yield* client.write("memorySourcesAuthorize", {
        data: { ...NOTES, ...change },
      });
      expect(["HermesValidationError", "HermesAuthorizationError"]).toContain(outcome.tag);
      expect((yield* list).sources).toEqual([]);
    }),
  );

  it.effect("refuses a second authorization of the same scope, until the first is revoked", () =>
    Effect.gen(function* () {
      const { client, authorize, list } = yield* withVault();
      const id = yield* authorize();
      const again = { data: { ...NOTES, scope: ["Notas", "Notas/a.md"] } };
      expect(yield* client.write("memorySourcesAuthorize", again)).toMatchObject({
        tag: "HermesConflictError",
        error: { collection: "memorySources", id },
      });
      yield* client.write("memorySourcesRevoke", { id });
      expect(yield* client.write("memorySourcesAuthorize", again)).toMatchObject({ tag: "ok" });
      expect((yield* list).sources).toMatchObject([{ state: "revoked" }, { state: "authorized" }]);
    }),
  );

  it.effect("refuses an observation based on an old revision, and reads nothing", () =>
    Effect.gen(function* () {
      const { service, client, authorize, reads } = yield* withVault();
      const id = yield* authorize();
      const stale = client.input({ id });
      yield* client.write("nodesCreate", { data: { title: "Etapa", parent: "p1" } });
      expect(yield* call(service, "memorySourcesObserve", stale)).toMatchObject({
        tag: "HermesConflictError",
      });
      expect(reads).toEqual([]);
    }),
  );
});

describe("T5-A3 the reason of a source that is not served", () => {
  it.effect("forgets why the last read failed once a person revokes the source", () =>
    Effect.gen(function* () {
      const { client, authorize, list, root } = yield* withVault();
      const id = yield* authorize();
      NodeFS.renameSync(NodePath.join(root, "Vault"), NodePath.join(root, "Longe"));
      yield* client.write("memorySourcesObserve", { id });
      expect((yield* list).sources).toMatchObject([{ reason: "not_found" }]);
      yield* client.refresh();
      yield* client.write("memorySourcesRevoke", { id });
      const [source] = (yield* list).sources;
      expect(source).toMatchObject({ id, state: "revoked" });
      expect(source).not.toHaveProperty("reason");
      const { presentedMarkdown } = (yield* client.read("contextPreview", FULL)).value;
      expect(presentedMarkdown).toContain("autorização revogada, não servida");
      expect(presentedMarkdown).not.toContain("não servida: não encontrado");
    }),
  );

  it.effect("says that a file is gone although a limit was reached after it", () =>
    Effect.gen(function* () {
      const { client, authorize, list, notes } = yield* withVault();
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      NodeFS.rmSync(NodePath.join(notes, "a.md"));
      for (let n = 0; n < 500; n += 1) NodeFS.writeFileSync(NodePath.join(notes, `n${n}.txt`), "");
      yield* client.refresh();
      yield* client.write("memorySourcesObserve", { id });
      const items = (yield* list).items as Array<Json>;
      expect(items).toContainEqual(
        expect.objectContaining({ path: "Notas", reason: "limit_files" }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({ path: "Notas/a.md", state: "omitted", reason: "not_found" }),
      );
    }),
  );
});

describe("T5-A1 a restore never brings an authorization back", () => {
  const SUSPENDED = {
    state: "revoked",
    reason: "restored_requires_authorization",
    revokedBy: "Hermes",
    revokedAccount: "server",
  };

  it.effect("R2-A suspends the source of a live restore, even one revoked after the backup", () =>
    Effect.gen(function* () {
      const { client, authorize, list, reads } = yield* withVault();
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      yield* client.write("memorySourcesRevoke", { id });
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject({
        tag: "ok",
        value: { records: { memorySources: 1, sourceObservations: 1 } },
      });
      yield* client.refresh();
      expect(yield* list).toMatchObject({ sources: [{ id, ...SUSPENDED }], observations: [] });
      expect(yield* client.write("memorySourcesObserve", { id })).toMatchObject({
        error: { reason: "source_revoked" },
      });
      expect(reads).toHaveLength(1);
      expect((yield* client.read("contextPreview", FULL)).value.presentedMarkdown).toContain(
        "restaurada de um backup, exige nova autorização",
      );
    }),
  );

  it.effect("keeps every read that an event names through a live restore", () =>
    Effect.gen(function* () {
      const { client, authorize, database } = yield* withVault();
      const id = yield* authorize();
      const observe = Effect.fn("observe")(function* () {
        const outcome = yield* client.write("memorySourcesObserve", { id });
        expect(outcome.tag).toBe("ok");
        yield* client.refresh();
        return String(outcome.value.record.observation);
      });
      const before = yield* observe();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      const after = yield* observe();
      const other = yield* authorize({ ...NOTES, scope: ["Notas/a.md"] });
      yield* client.write("memorySourcesObserve", { id: other });
      const stored = () => dumpRows(database.db).hermes_source_observations as Array<Json>;
      const reads = stored();
      expect(reads).toHaveLength(3);
      yield* client.refresh();
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject({
        tag: "ok",
        value: { records: { memorySources: 1, sourceObservations: 3 } },
      });
      expect(stored()).toEqual(reads);
      expect(dumpRows(database.db).hermes_memory_sources).toMatchObject([{ id }]);
      expect(
        JSON.parse(
          String((dumpRows(database.db).hermes_memory_sources as Array<Json>)[0]!.data_json),
        ),
      ).toMatchObject({ observation: before, state: "revoked" });
      // They stay as history. None of them is served, because no source is authorized any more.
      yield* client.refresh();
      for (const observation of [before, after]) {
        const answer = yield* client.read("memorySourcesList", { observation });
        expect(JSON.stringify(answer)).not.toContain("Notas/a.md");
      }
      // A second restore adds nothing that is already there.
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      expect(stored()).toEqual(reads);
    }),
  );

  it.effect("tells the scope of a source that a restore removed, whatever its names are", () =>
    Effect.gen(function* () {
      const { client, authorize } = yield* withVault();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      const one = yield* authorize({ ...NOTES, scope: ["A, B"] });
      const two = yield* authorize({ ...NOTES, scope: ["A", "B"] });
      const three = yield* authorize({ ...NOTES, vault: "DesignToken", scope: ["Rascunhos"] });
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      const events = (yield* client.read("eventsList")).value.events as Array<Json>;
      const scopeOf = (id: string) => events.find(({ entity }) => entity === id)?.after;
      expect([scopeOf(one), scopeOf(two), scopeOf(three)]).toEqual([
        '"A, B" (Vault)',
        '"A", "B" (Vault)',
        // The redactor reads a name like this one, with a colon after it, as the key of a secret.
        '"Rascunhos" (DesignToken)',
      ]);
    }),
  );

  it.effect("brings back the reads of a backup that the project lost", () =>
    Effect.gen(function* () {
      const { client, authorize, database } = yield* withVault();
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      const { backupId } = (yield* client.write("backupCreate")).value;
      const stored = () => dumpRows(database.db).hermes_source_observations;
      const reads = stored();
      database.db.exec("DELETE FROM hermes_source_observations");
      yield* client.refresh();
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      expect(stored()).toEqual(reads);
    }),
  );

  it.effect("keeps the sources of other projects through a live restore", () =>
    Effect.gen(function* () {
      const { service, client, authorize } = yield* withVault();
      yield* authorize();
      const { backupId } = (yield* client.write("backupCreate")).value;
      yield* client.refresh();
      const other = makeClient(service, "p2");
      yield* other.create();
      yield* other.write("memorySourcesAuthorize", { data: NOTES });
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      expect((yield* other.read("memorySourcesList")).value).toMatchObject({
        sources: [{ record: { state: "authorized" } }],
      });
    }),
  );

  it.effect(
    "never puts an old authorization at the live path, even when it stops right there",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* temporaryDirectory;
        const [backupId, lineageId] = yield* Effect.scoped(
          Effect.gen(function* () {
            const { client, authorize } = yield* withVault(stateDir);
            const id = yield* authorize();
            const backup = String((yield* client.write("backupCreate")).value.backupId);
            yield* client.refresh();
            yield* client.write("memorySourcesRevoke", { id });
            return [backup, client.position.lineageId] as const;
          }),
        );
        const path = NodePath.join(stateDir, "hermes.sqlite");
        const published: Array<Json> = [];
        const { renameSync } = NodeFS;
        vi.spyOn(nodeFs, "renameSync").mockImplementation((from, to) => {
          renameSync(from, to);
          if (to !== path) return;
          // What a server that opens now would find, as if the restore had stopped here.
          const copy = `${path}.copia`;
          NodeFS.copyFileSync(path, copy);
          const db = new NodeSqlite.DatabaseSync(copy);
          published.push(dumpRows(db));
          db.close();
        });
        NodeModule.syncBuiltinESMExports();
        const report = restoreBackupOffline(stateDir, backupId, LATER);
        expect(published).toHaveLength(1);
        const [rows] = published;
        expect(JSON.stringify(rows?.hermes_memory_sources)).toContain(SUSPENDED.reason);
        expect(JSON.stringify(rows?.hermes_memory_sources)).not.toContain("authorized");
        expect(JSON.stringify(rows?.hermes_meta)).toContain(report.lineageId);
        expect(report.lineageId).not.toBe(lineageId);
      }),
  );

  it.effect.each(["copyFileSync", "fsyncSync", "renameSync"] as const)(
    "leaves no copy in the clear, and the live database as it was, when %s fails",
    (step) =>
      Effect.gen(function* () {
        const stateDir = yield* temporaryDirectory;
        const backupId = yield* Effect.scoped(
          Effect.gen(function* () {
            const { client, authorize } = yield* withVault(stateDir);
            const { value } = yield* client.write("backupCreate");
            yield* client.refresh();
            yield* authorize();
            return String(value.backupId);
          }),
        );
        const path = NodePath.join(stateDir, "hermes.sqlite");
        const before = NodeFS.readFileSync(path);
        const work = NodeFS[step] as (...args: ReadonlyArray<unknown>) => unknown;
        let failed = 0;
        vi.spyOn(nodeFs, step).mockImplementation(((...args: ReadonlyArray<unknown>) => {
          // The copy of the live database is written first, and then the step stops halfway.
          const result = step === "renameSync" ? undefined : work(...args);
          if (step === "copyFileSync" && !String(args[1]).includes("before-restore")) return result;
          failed += 1;
          throw new Error("falha sintética");
        }) as never);
        NodeModule.syncBuiltinESMExports();
        expect(() => restoreBackupOffline(stateDir, backupId, LATER)).toThrow();
        expect(failed).toBeGreaterThan(0);
        vi.restoreAllMocks();
        NodeModule.syncBuiltinESMExports();
        expect(NodeFS.readdirSync(stateDir).filter((name) => name.includes(".restoring"))).toEqual(
          [],
        );
        expect(NodeFS.readFileSync(path).equals(before)).toBe(true);
      }),
  );

  it.effect("ignores the log that an interrupted restore left behind", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const backupId = yield* Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* withVault(stateDir);
          return String((yield* client.write("backupCreate")).value.backupId);
        }),
      );
      const staging = NodePath.join(stateDir, "hermes.sqlite.restoring");
      const backup = NodeFS.readdirSync(stateDir, { recursive: true, encoding: "utf8" }).find(
        (name) => name.includes(backupId) && name.endsWith(".sqlite"),
      );
      const other = NodePath.join(stateDir, "outro.sqlite");
      NodeFS.copyFileSync(NodePath.join(stateDir, String(backup)), other);
      const db = new NodeSqlite.DatabaseSync(other);
      db.exec("PRAGMA journal_mode = WAL; UPDATE hermes_projects SET data_json = '{}'");
      NodeFS.copyFileSync(`${other}-wal`, `${staging}-wal`);
      db.close();
      restoreBackupOffline(stateDir, backupId, LATER);
      const restored = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "hermes.sqlite"));
      expect(JSON.stringify(dumpRows(restored).hermes_projects)).toContain("p1");
      expect(dumpRows(restored).hermes_projects).not.toMatchObject([{ data_json: "{}" }]);
      restored.close();
      expect(NodeFS.readdirSync(stateDir).filter((name) => name.includes(".restoring"))).toEqual(
        [],
      );
    }),
  );

  it.effect("suspends every source of an offline restore", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const backupId = yield* Effect.scoped(
        Effect.gen(function* () {
          const { client, authorize } = yield* withVault(stateDir);
          yield* authorize();
          return String((yield* client.write("backupCreate")).value.backupId);
        }),
      );
      restoreBackupOffline(stateDir, backupId, LATER);
      const { service } = yield* openHermes(stateDir);
      const { value } = yield* call(service, "memorySourcesList", { projectId: "p1" });
      expect(value.sources).toMatchObject([{ record: { ...SUSPENDED, revokedAt: LATER } }]);
    }),
  );
});

describe("T5-A1 the sixth schema", () => {
  const fifthSchema = Effect.gen(function* () {
    const stateDir = yield* temporaryDirectory;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { service } = yield* openHermes(stateDir);
        yield* makeClient(service, "p1").create();
      }),
    );
    const path = NodePath.join(stateDir, "hermes.sqlite");
    const db = new NodeSqlite.DatabaseSync(path);
    db.exec("DROP TABLE hermes_memory_sources; DROP TABLE hermes_source_observations;");
    db.exec("DELETE FROM hermes_migrations WHERE version = 6; PRAGMA user_version = 5;");
    db.close();
    const read = () => {
      const opened = new NodeSqlite.DatabaseSync(path);
      try {
        return dumpRows(opened);
      } finally {
        opened.close();
      }
    };
    return { stateDir, path, read };
  });

  it.effect("only adds two tables to a database of T4, and keeps V1 to V5 literal", () =>
    Effect.gen(function* () {
      const { stateDir, path, read } = yield* fifthSchema;
      const { hermes_migrations: applied, ...data } = read();
      expect(openDatabase(stateDir).close()).toBe(true);
      const { hermes_migrations: migrations, ...after } = read();
      expect(after).toEqual({ ...data, hermes_memory_sources: [], hermes_source_observations: [] });
      expect(migrations?.slice(0, 5)).toEqual(applied);
      expect(migrations).toMatchObject([
        { checksum: "0e92adde1a159187c65f866fd20923ce2e69ff21ab026ab9b37beeb736d9e9d6" },
        { checksum: "da41dcb652f4c1a20f3e53d4bfbd5147cabe564ced150c9f33f422f571030dfe" },
        { checksum: "d2701ca0359a372fb692949870435a53b3fa91530f0405bf1e944d31f5994321" },
        { checksum: "0f895d05f0d5115e9dd283c98fa9ab9da557ea84b45adc76111d2e7f394ecddc" },
        { checksum: "159d1e16131c7ce4c31ab1d42f2ec0b5ca6e0505af742366b7964d265b8f77cf" },
        {
          version: 6,
          name: "t5_memory_sources",
          checksum: "166e766cd52e87b8bdfea4115c67c79cf7bd210cb573b78c70c84b4e3695ec29",
        },
      ]);
      expect(CURRENT_SCHEMA_VERSION).toBe(6);
      expect(readSqliteUserVersion(path)).toBe(6);
    }),
  );

  it.effect("rolls a failed sixth migration back, and leaves the database of T4 as it was", () =>
    Effect.gen(function* () {
      const { stateDir, path, read } = yield* fifthSchema;
      const before = read();
      expect(() => openDatabase(stateDir, { failAtMigration: 6 })).toThrow();
      expect(read()).toEqual(before);
      expect(readSqliteUserVersion(path)).toBe(5);
      expect(openDatabase(stateDir).close()).toBe(true);
    }),
  );
});

describe("T5-A5 to T5-A7 the controls that T5 must not weaken", () => {
  it("BY-05 has no way to sync, import, push, or write outside", () => {
    const names = Object.values(HERMES_WS_METHODS);
    expect(
      names.filter((name) => /sync|import|push|publish|notion|github|mcp/i.test(name)),
    ).toEqual([]);
  });

  it("T5-A4 no server module of Hermes knows a Notion client, a fetch, or the import of a sync", () => {
    const files = NodeFS.readdirSync(import.meta.dirname).filter(
      (name) => name.endsWith(".ts") && !/\.test\.ts$|TestSupport/.test(name),
    );
    expect(files.length).toBeGreaterThan(15);
    const found = files.flatMap((name) => {
      const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8");
      return /notion-?client|@notionhq|api\.notion|\bfetch\(|HttpClient|hermes-core\/(?:auto)?sync|applyImport/i.test(
        text,
      )
        ? [name]
        : [];
    });
    expect(found).toEqual([]);
  });

  it.effect("BY-07 an observed source moves no execution, review, approval, or evidence", () =>
    Effect.gen(function* () {
      const { client, authorize } = yield* withVault();
      const node = (yield* client.write("nodesCreate", { data: { title: "Etapa", parent: "p1" } }))
        .value.record.id;
      const before = (yield* client.read("roadmapGet")).value;
      const id = yield* authorize();
      yield* client.write("memorySourcesObserve", { id });
      const { revision: _before, ...content } = before;
      const { revision: _after, ...after } = (yield* client.read("roadmapGet")).value;
      expect(after).toEqual(content);
      // A reference is no manifest, so it governs no handoff either.
      const handoff = { node, environment: "local", summary: "Falta testar", manifestId: id };
      expect(
        yield* client.write("handoffsCreate", {
          data: { ...handoff, fromThreadId: "thread-1", toThreadId: "thread-2" },
        }),
      ).toMatchObject({ tag: "HermesNotFoundError" });
      expect((yield* client.read("handoffsList")).value).toEqual({ handoffs: [] });
    }),
  );

  it.effect("BY-10 keeps a synthetic secret out of every answer, record, file, and error", () =>
    Effect.gen(function* () {
      const { service, client, authorize, notes, stateDir } = yield* withVault();
      const answers: Array<unknown> = [];
      NodeFS.writeFileSync(NodePath.join(notes, `${SECRETS.github}.md`), "limpo");
      NodeFS.writeFileSync(NodePath.join(notes, `ata_${SECRETS.github}_copia.md`), "limpo");
      NodeFS.writeFileSync(NodePath.join(notes, "chave.md"), SECRETS.privateKey);
      const id = yield* authorize();
      answers.push(yield* client.write("memorySourcesObserve", { id }));
      answers.push(yield* client.read("memorySourcesList"));
      answers.push(yield* client.read("contextPreview", FULL));
      answers.push(yield* client.read("eventsList", { limit: 200 }));
      for (const change of [
        { vault: SECRETS.github },
        { vault: `ata_${SECRETS.github}` },
        { scope: [`Notas/ata_${SECRETS.github}.md`] },
        { [`campo_${SECRETS.github}`]: "x" },
        { scope: [`Notas/${SECRETS.github}`] },
        { scope: ["Notas", SECRETS.apiKey] },
      ]) {
        const refused = yield* client.write("memorySourcesAuthorize", {
          data: { ...NOTES, ...change },
        });
        expect(["HermesValidationError", "HermesAuthorizationError"]).toContain(refused.tag);
        answers.push(refused);
      }
      // A label is ordinary text, so what looks like a secret in it is hidden.
      const labeled = yield* client.write("memorySourcesAuthorize", {
        data: { ...NOTES, scope: ["Outra"], label: `Notas ${SECRETS.github}` },
      });
      expect(labeled.value.record.label).toBe("Notas [segredo removido]");
      answers.push(labeled);
      const joined = yield* client.write("memorySourcesAuthorize", {
        data: { ...NOTES, scope: ["Mais"], label: `ata_${SECRETS.github}` },
      });
      expect(joined.value.record.label).toBe("ata_[segredo removido]");
      answers.push(joined);
      answers.push(yield* call(service, "backupCreate", client.input()));
      const text = JSON.stringify(answers);
      for (const secret of [SECRETS.github, "MIIx".repeat(8)]) {
        expect(text).not.toContain(secret);
        const leaking = NodeFS.readdirSync(stateDir, { recursive: true, encoding: "utf8" })
          .map((name) => NodePath.join(stateDir, name))
          .filter((path) => NodeFS.statSync(path).isFile() && !path.includes("hermes-owner"))
          .filter((path) => NodeFS.readFileSync(path).includes(secret));
        expect(leaking).toEqual([]);
      }
    }),
  );
});
