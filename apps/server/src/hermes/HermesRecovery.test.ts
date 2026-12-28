// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- These tests prove what happens to real SQLite files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decryptHermesBackup } from "./HermesBackupCrypto.ts";
import { CURRENT_SCHEMA_VERSION, readSqliteUserVersion } from "./HermesMigrations.ts";
import { restoreSavedCopy } from "./HermesSqlite.ts";
import {
  dumpRows,
  fingerprint,
  makeClient,
  openDatabase,
  openHermes,
  temporaryDirectory,
} from "./HermesTestSupport.ts";

const LATER = "2026-01-03T00:00:00.000Z";
const PASSPHRASE = "seis lagartos cruzam a ponte 47";
const VARIABLES = ["HERMES_BACKUP_PASSPHRASE", "HERMES_CODE_PACKAGED"];
const OLDER = Array.from({ length: CURRENT_SCHEMA_VERSION - 1 }, (_, index) => index + 1);

const kept = new Map<string, string | undefined>();
beforeEach(() => {
  for (const name of VARIABLES) {
    kept.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(() => {
  for (const [name, value] of kept) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
const protect = () => {
  process.env.HERMES_CODE_PACKAGED = "1";
  process.env.HERMES_BACKUP_PASSPHRASE = PASSPHRASE;
};

const databasePath = (stateDir: string) => NodePath.join(stateDir, "hermes.sqlite");
const read = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    return dumpRows(db);
  } finally {
    db.close();
  }
};
const failureOf = (work: () => unknown): Record<string, unknown> => {
  try {
    work();
    return {};
  } catch (error) {
    return { ...(error as object) };
  }
};
const copies = (stateDir: string, kind: "migration" | "restore") =>
  NodeFS.readdirSync(stateDir)
    .filter((name) => name.includes(`before-${kind}-`))
    .toSorted();

/** A closed database as the app of schema `version` left it, with one project in it. */
const older = Effect.fn("older")(function* (version: number) {
  const stateDir = yield* temporaryDirectory;
  expect(failureOf(() => openDatabase(stateDir, { failAtMigration: version + 1 }))).toMatchObject({
    reason: "injected_failure",
  });
  const db = new NodeSqlite.DatabaseSync(databasePath(stateDir));
  db.exec(`
    INSERT OR REPLACE INTO hermes_meta VALUES ('lineage_id', 'lin-antiga');
    INSERT INTO hermes_projects
      (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
      VALUES ('p1', 'lin-antiga', 7, 'active', '{"id":"p1","name":"Projeto antigo"}', 'x', 'x');`);
  db.close();
  expect(readSqliteUserVersion(databasePath(stateDir))).toBe(version);
  expect(copies(stateDir, "migration")).toEqual([]);
  return { stateDir, before: read(databasePath(stateDir)) };
});

describe("a migration", () => {
  it.effect.each(OLDER)("from schema %i leaves a copy that the earlier app can open", (version) =>
    Effect.gen(function* () {
      const { stateDir, before } = yield* older(version);
      expect(openDatabase(stateDir).close()).toBe(true);
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(CURRENT_SCHEMA_VERSION);
      expect(read(databasePath(stateDir)).hermes_projects).toEqual(before.hermes_projects);

      const saved = copies(stateDir, "migration");
      expect(saved).toHaveLength(1);
      expect(saved[0]).toContain(`before-migration-v${version}-`);
      const copy = NodePath.join(stateDir, saved[0] ?? "");
      expect(readSqliteUserVersion(copy)).toBe(version);
      expect(read(copy)).toEqual(before);

      // A second start has nothing to migrate, so it copies nothing.
      openDatabase(stateDir).close();
      expect(copies(stateDir, "migration")).toEqual(saved);
    }),
  );

  it.effect("copies what a crash left only in the log", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* older(5);
      const crashed = yield* temporaryDirectory;
      const db = new NodeSqlite.DatabaseSync(databasePath(stateDir));
      db.exec("PRAGMA journal_mode = WAL; UPDATE hermes_projects SET revision = 8");
      for (const suffix of ["", "-wal"]) {
        NodeFS.copyFileSync(databasePath(stateDir) + suffix, databasePath(crashed) + suffix);
      }
      db.close();
      openDatabase(crashed).close();
      const [saved = ""] = copies(crashed, "migration");
      expect(saved).toContain("migration-v5-");
      expect(read(NodePath.join(crashed, saved)).hermes_projects).toMatchObject([{ revision: 8 }]);
    }),
  );

  it.effect("that fails before it changes anything leaves no copy behind", () =>
    Effect.gen(function* () {
      const { stateDir, before } = yield* older(5);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(failureOf(() => openDatabase(stateDir, { failAtMigration: 6 }))).toMatchObject({
          reason: "injected_failure",
        });
      }
      expect(copies(stateDir, "migration")).toEqual([]);
      expect(read(databasePath(stateDir))).toEqual(before);
    }),
  );

  it.effect("that fails halfway keeps the copy of where it started", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* older(3);
      failureOf(() => openDatabase(stateDir, { failAtMigration: 6 }));
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(5);
      expect(copies(stateDir, "migration")).toEqual([expect.stringContaining("migration-v3-")]);
    }),
  );

  it.effect("in protected mode seals the copy, and does not start without a passphrase", () =>
    Effect.gen(function* () {
      const { stateDir, before } = yield* older(5);
      protect();
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      const untouched = fingerprint(stateDir);
      expect(failureOf(() => openDatabase(stateDir))).toMatchObject({
        problems: ["passphrase_missing"],
      });
      expect(fingerprint(stateDir)).toEqual(untouched);

      protect();
      openDatabase(stateDir).close();
      const saved = copies(stateDir, "migration");
      expect(saved).toEqual([expect.stringMatching(/before-migration-v5-.*\.enc$/)]);
      const opened = NodePath.join(yield* temporaryDirectory, "copy.sqlite");
      NodeFS.writeFileSync(
        opened,
        decryptHermesBackup(NodeFS.readFileSync(NodePath.join(stateDir, saved[0]!)), PASSPHRASE),
      );
      expect(read(opened)).toEqual(before);
    }),
  );
});

describe("going back to a saved copy", () => {
  it.effect.each([
    ["in the clear", false],
    ["sealed", true],
  ] as const)("returns the earlier app to its own data, from a copy %s", ([, sealed]) =>
    Effect.gen(function* () {
      if (sealed) protect();
      const { stateDir, before } = yield* older(5);
      openDatabase(stateDir).close();
      const migrated = read(databasePath(stateDir));
      const [saved = ""] = copies(stateDir, "migration");
      expect(saved).toContain("before-migration-");

      expect(restoreSavedCopy(stateDir, saved, LATER)).toEqual({ schemaVersion: 5 });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(5);
      const {
        hermes_meta: _meta,
        hermes_projects: projects,
        ...data
      } = read(databasePath(stateDir));
      const { hermes_meta: _before, hermes_projects: previous, ...expected } = before;
      expect(data).toEqual(expected);
      // The data is the same, but a request prepared before the return can no longer apply.
      const [project] = projects as ReadonlyArray<Record<string, unknown>>;
      expect(project?.lineage_id).not.toBe("lin-antiga");
      expect({ ...project, lineage_id: "lin-antiga" }).toEqual({ ...(previous?.[0] as object) });

      const replaced = copies(stateDir, "restore");
      expect(replaced).toHaveLength(1);
      expect(replaced[0]?.endsWith(".enc")).toBe(sealed);
      if (!sealed) expect(read(NodePath.join(stateDir, replaced[0]!))).toEqual(migrated);
      // The later app can come back too, and it copies again before it migrates again.
      openDatabase(stateDir).close();
      expect(copies(stateDir, "migration")).toHaveLength(2);
    }),
  );

  it.effect("rejects a request that still names the lineage of before", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const input = yield* Effect.scoped(
        Effect.gen(function* () {
          const { service, database } = yield* openHermes(stateDir);
          const client = makeClient(service, "p1");
          yield* client.create();
          const backup = yield* client.write("backupCreate");
          yield* client.refresh();
          database.restoreBackupInPlace("p1", String(backup.value.backupId), LATER);
          yield* client.refresh();
          return client.input({ data: { title: "Pedido antigo", parent: "p1" } });
        }),
      );
      const [saved = ""] = copies(stateDir, "restore");
      restoreSavedCopy(stateDir, saved, LATER);
      const { service } = yield* openHermes(stateDir);
      const client = makeClient(service, "p1");
      yield* client.refresh();
      const request: Record<string, unknown> = {
        ...input,
        expectedRevision: client.position.expectedRevision,
      };
      const { lineageId: _lineage, ...nameless } = request;
      for (const stale of [request, nameless]) {
        const outcome = yield* client.read("nodesCreate", stale);
        expect(["HermesLineageError", "HermesValidationError"]).toContain(outcome.tag);
      }
      const { value } = yield* client.read("roadmapGet");
      expect(value.nodes).toEqual([]);
    }),
  );

  it.effect.each([
    ["a name with a folder", "../hermes.sqlite"],
    ["the live database", "hermes.sqlite"],
    ["another file", "hermes-owner.sqlite"],
    ["a copy that does not exist", "hermes.sqlite.before-restore-2020-01-01T00-00-00.000Z"],
  ])("refuses %s and changes nothing", ([, name = ""]) =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      openDatabase(stateDir).close();
      const before = fingerprint(stateDir);
      expect(failureOf(() => restoreSavedCopy(stateDir, name, LATER))).toMatchObject({
        _tag: "HermesBackupNotFoundError",
      });
      expect(fingerprint(stateDir)).toEqual(before);
    }),
  );

  it.effect("refuses a damaged copy, a newer one, and a running server", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* older(5);
      const database = openDatabase(stateDir);
      const [saved = ""] = copies(stateDir, "migration");
      expect(saved).toContain("before-migration-");
      const path = NodePath.join(stateDir, saved);
      expect(failureOf(() => restoreSavedCopy(stateDir, saved, LATER))).toMatchObject({
        _tag: "HermesWriterBusyError",
      });
      database.close();
      const good = NodeFS.readFileSync(path);
      for (const damage of [
        good.subarray(0, 5_000),
        Buffer.from("nada"),
        Buffer.concat([good.subarray(0, 60), Buffer.from([0, 0, 0, 99]), good.subarray(64)]),
      ]) {
        NodeFS.writeFileSync(path, damage);
        const before = fingerprint(stateDir);
        expect(failureOf(() => restoreSavedCopy(stateDir, saved, LATER))).not.toEqual({});
        expect(fingerprint(stateDir)).toEqual(before);
      }
    }),
  );
});
