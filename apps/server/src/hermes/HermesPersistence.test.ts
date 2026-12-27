// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- These tests prove what happens to real SQLite files on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  CURRENT_SCHEMA_VERSION,
  readSqliteUserVersion,
  readSqliteWalUserVersion,
} from "./HermesMigrations.ts";
import type { HermesStoreTransaction } from "./HermesRepository.ts";
import * as HermesRuntime from "./HermesRuntime.ts";
import { HermesService } from "./HermesService.ts";
import { restoreBackupOffline, type HermesLinkState } from "./HermesSqlite.ts";
import {
  NOW,
  authorization,
  call,
  countEvents,
  dumpRows,
  fingerprint,
  link,
  makeClient,
  openDatabase,
  openHermes,
  operator,
  sha256,
  temporaryDirectory,
  tryLockInOtherProcess,
} from "./HermesTestSupport.ts";
import { acquireHermesWriterLock } from "./HermesWriterLock.ts";

const databasePath = (stateDir: string) => NodePath.join(stateDir, "hermes.sqlite");
const LATER = "2026-01-03T00:00:00.000Z";

/** The tag of whatever `work` throws, or `ok`. */
function tagOf(work: () => unknown): string {
  try {
    work();
    return "ok";
  } catch (error) {
    if (error === null || typeof error !== "object") return "unknown";
    return "_tag" in error ? String(error._tag) : String(error);
  }
}

function propertiesOf(work: () => unknown): Record<string, unknown> {
  try {
    work();
    return {};
  } catch (error) {
    return { ...(error as object) };
  }
}

function withSqlite<T>(path: string, work: (db: NodeSqlite.DatabaseSync) => T): T {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const project = (id: string) => ({
  id,
  name: "Projeto",
  type: "Projeto",
  description: "",
  color: "",
  code: "",
  team: [],
  origin: "local",
});

/** A project with one step and a backup of it, after which a second step was created. */
const withBackup = Effect.fn("withBackup")(function* (stateDir?: string) {
  const hermes = yield* openHermes(stateDir);
  const client = makeClient(hermes.service, "p1");
  yield* client.create();
  yield* client.write("nodesCreate", { data: { title: "Antes", parent: "p1" } });
  const backup = yield* client.write("backupCreate");
  yield* client.refresh();
  yield* client.write("nodesCreate", { data: { title: "Depois", parent: "p1" } });
  return { ...hermes, client, backupId: String(backup.value.backupId) };
});

/** The same state on disk with nothing open. */
const closedWithBackup = Effect.fn("closedWithBackup")(function* () {
  const stateDir = yield* temporaryDirectory;
  const { client, backupId } = yield* Effect.scoped(withBackup(stateDir));
  return { stateDir, backupId, lineageId: client.position.lineageId };
});

const backupFile = (stateDir: string, backupId: string) =>
  NodePath.join(stateDir, "hermes-backups", `${backupId}.sqlite`);
const manifestFile = (stateDir: string, backupId: string) =>
  NodePath.join(stateDir, "hermes-backups", `${backupId}.manifest.json`);

function editManifest(path: string, change: Record<string, unknown>): void {
  const manifest = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, unknown>;
  NodeFS.writeFileSync(path, JSON.stringify({ ...manifest, ...change }));
}

const WAL_HEADER = 32;
const frameSizeOf = (wal: Buffer) => 24 + wal.readUInt32BE(8);

/** Signs a changed WAL again, in either word order, the way SQLite would have written it. */
function sealWal(wal: Buffer, bigEndian = false): Buffer {
  let s1 = 0;
  let s2 = 0;
  const word = (at: number) => (bigEndian ? wal.readUInt32BE(at) : wal.readUInt32LE(at));
  const add = (from: number, to: number) => {
    for (let at = from; at < to; at += 8) {
      s1 = (s1 + word(at) + s2) >>> 0;
      s2 = (s2 + word(at + 4) + s1) >>> 0;
    }
  };
  const sign = (at: number) => {
    wal.writeUInt32BE(s1, at);
    wal.writeUInt32BE(s2, at + 4);
  };
  wal.writeUInt32BE(bigEndian ? 0x377f0683 : 0x377f0682, 0);
  add(0, 24);
  sign(24);
  const frameSize = frameSizeOf(wal);
  for (let at = WAL_HEADER; at + frameSize <= wal.length; at += frameSize) {
    add(at, at + 8);
    add(at + 24, at + frameSize);
    sign(at + 16);
  }
  return wal;
}

/** A database as the first release left it, with one project inside. */
const firstSchema = Effect.gen(function* () {
  const stateDir = yield* temporaryDirectory;
  expect(tagOf(() => openDatabase(stateDir, { failAtMigration: 2 }))).toBe("HermesMigrationError");
  withSqlite(databasePath(stateDir), (db) => {
    const data = JSON.stringify(project("p1"));
    db.exec("INSERT INTO hermes_meta VALUES ('lineage_id', 'lin-antiga'), ('created_at', 'x')");
    db.prepare(
      `INSERT INTO hermes_projects (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
       VALUES ('p1', 'lin-antiga', 4, 'active', ?, ?, ?)`,
    ).run(data, NOW, NOW);
    db.prepare("INSERT INTO hermes_nodes VALUES ('p1', 'n1', 3, '{\"id\":\"n1\"}')").run();
    db.prepare(
      "INSERT INTO hermes_events (project_id, id, data_json) VALUES ('p1', 'ev-1', '{}')",
    ).run();
  });
  return stateDir;
});

describe("migrations", () => {
  it.effect("HC3-E1 creates the schema once and leaves the T3 database alone", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const t3 = NodePath.join(stateDir, "statev2.sqlite");
      withSqlite(t3, (db) =>
        db.exec("CREATE TABLE effect_sql_migrations (id INTEGER); PRAGMA user_version = 3"),
      );
      const before = sha256(t3);

      const first = openDatabase(stateDir);
      const applied = first.db.prepare("SELECT * FROM hermes_migrations").all();
      const lineage = first.db.prepare("SELECT value FROM hermes_meta").all();
      expect(first.close()).toBe(true);
      const second = openDatabase(stateDir);
      expect(second.db.prepare("SELECT * FROM hermes_migrations").all()).toEqual(applied);
      expect(second.db.prepare("SELECT value FROM hermes_meta").all()).toEqual(lineage);
      expect(second.close()).toBe(true);

      const checksum = expect.stringMatching(/^\w{64}$/);
      expect(applied).toMatchObject([
        { version: 1, name: "initial", checksum },
        { version: 2, name: "briefing_manifests", checksum },
        { version: 3, name: "briefing_dispatches", checksum },
        { version: 4, name: "t3_links_and_handoffs", checksum },
        { version: 5, name: "t4_evidence_and_governance", checksum },
        { version: 6, name: "t5_memory_sources", checksum },
      ]);
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(CURRENT_SCHEMA_VERSION);
      expect(sha256(t3)).toBe(before);
    }),
  );

  it.effect("refuses a database whose applied migration has another checksum", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      openDatabase(stateDir).close();
      withSqlite(databasePath(stateDir), (db) =>
        db.exec("UPDATE hermes_migrations SET checksum = 'outro'"),
      );
      expect(propertiesOf(() => openDatabase(stateDir))).toMatchObject({
        _tag: "HermesMigrationError",
        reason: "checksum_mismatch",
      });
      expect(tryLockInOtherProcess(stateDir)).toBe("acquired");
    }),
  );

  it.effect("HC3-E2 rolls an injected failure back whole, and the retry succeeds", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      expect(propertiesOf(() => openDatabase(stateDir, { failAtMigration: 1 }))).toMatchObject({
        _tag: "HermesMigrationError",
        reason: "injected_failure",
      });
      const left = withSqlite(databasePath(stateDir), (db) => [
        db.prepare("SELECT count(*) AS total FROM sqlite_schema").get()?.total,
        db.prepare("PRAGMA user_version").get()?.user_version,
      ]);
      expect(left).toEqual([0, 0]);

      const retried = openDatabase(stateDir);
      expect(retried.db.prepare("SELECT version FROM hermes_migrations").all()).toHaveLength(
        CURRENT_SCHEMA_VERSION,
      );
      expect(retried.close()).toBe(true);
    }),
  );

  it.effect("adds the later schemas to a database of the first one and keeps its data", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      const read = () => withSqlite(databasePath(stateDir), dumpRows);
      const before = read();
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(1);
      expect(before.hermes_briefing_manifests).toBeUndefined();
      expect(before.hermes_migrations).toMatchObject([
        // The published first migration must never change, or this database would be refused.
        { checksum: "0e92adde1a159187c65f866fd20923ce2e69ff21ab026ab9b37beeb736d9e9d6" },
      ]);

      expect(openDatabase(stateDir).close()).toBe(true);
      const { hermes_migrations: migrations, ...after } = read();
      expect(migrations).toMatchObject([
        ...(before.hermes_migrations ?? []),
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
        { version: 6 },
      ]);
      const { hermes_migrations: _first, ...data } = before;
      expect(after).toEqual({
        ...data,
        hermes_briefing_manifests: [],
        hermes_briefing_dispatches: [],
        hermes_t3_links: [],
        hermes_handoff_checkpoints: [],
        hermes_git_evidence: [],
        hermes_ci_evidence: [],
        hermes_terminal_evidence: [],
        hermes_runtime_policies: [],
        hermes_provider_capabilities: [],
        hermes_interrupted_approvals: [],
        hermes_memory_sources: [],
        hermes_source_observations: [],
      });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(6);
    }),
  );

  it.effect("adds the third schema to a database of the second one and keeps its manifests", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      expect(tagOf(() => openDatabase(stateDir, { failAtMigration: 3 }))).toBe(
        "HermesMigrationError",
      );
      const read = () => withSqlite(databasePath(stateDir), dumpRows);
      withSqlite(databasePath(stateDir), (db) =>
        db.exec("INSERT INTO hermes_briefing_manifests VALUES ('p1', 'brf-1', 5, '{}')"),
      );
      const before = read();
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(2);
      expect(before.hermes_briefing_dispatches).toBeUndefined();
      expect(before.hermes_migrations).toMatchObject([
        // Both are published, so a database that already ran them would be refused after a change.
        { checksum: "0e92adde1a159187c65f866fd20923ce2e69ff21ab026ab9b37beeb736d9e9d6" },
        { checksum: "da41dcb652f4c1a20f3e53d4bfbd5147cabe564ced150c9f33f422f571030dfe" },
      ]);

      expect(openDatabase(stateDir).close()).toBe(true);
      const { hermes_migrations: migrations, ...after } = read();
      const { hermes_migrations: applied, ...data } = before;
      expect(migrations).toMatchObject([
        ...(applied ?? []),
        { version: 3, name: "briefing_dispatches" },
        { version: 4 },
        { version: 5 },
        { version: 6 },
      ]);
      expect(after).toEqual({
        ...data,
        hermes_briefing_dispatches: [],
        hermes_t3_links: [],
        hermes_handoff_checkpoints: [],
        hermes_git_evidence: [],
        hermes_ci_evidence: [],
        hermes_terminal_evidence: [],
        hermes_runtime_policies: [],
        hermes_provider_capabilities: [],
        hermes_interrupted_approvals: [],
        hermes_memory_sources: [],
        hermes_source_observations: [],
      });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(6);
    }),
  );

  it.effect("adds the fourth schema to a database of the third one and keeps its data", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      expect(tagOf(() => openDatabase(stateDir, { failAtMigration: 4 }))).toBe(
        "HermesMigrationError",
      );
      const read = () => withSqlite(databasePath(stateDir), dumpRows);
      withSqlite(databasePath(stateDir), (db) => {
        db.exec("INSERT INTO hermes_briefing_manifests VALUES ('p1', 'brf-1', 5, '{}')");
        db.exec(
          "INSERT INTO hermes_briefing_dispatches VALUES ('p1', 's', 'op', 'k', 'h', 'd', 'lin-1', 'agora')",
        );
      });
      const before = read();
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(3);
      expect(before.hermes_t3_links).toBeUndefined();
      const published = [
        { checksum: "0e92adde1a159187c65f866fd20923ce2e69ff21ab026ab9b37beeb736d9e9d6" },
        { checksum: "da41dcb652f4c1a20f3e53d4bfbd5147cabe564ced150c9f33f422f571030dfe" },
        { checksum: "d2701ca0359a372fb692949870435a53b3fa91530f0405bf1e944d31f5994321" },
      ];
      expect(before.hermes_migrations).toMatchObject(published);

      expect(openDatabase(stateDir).close()).toBe(true);
      const { hermes_migrations: migrations, ...after } = read();
      const { hermes_migrations: applied, ...data } = before;
      expect(migrations).toMatchObject([
        ...(applied ?? []),
        {
          version: 4,
          name: "t3_links_and_handoffs",
          checksum: "0f895d05f0d5115e9dd283c98fa9ab9da557ea84b45adc76111d2e7f394ecddc",
        },
        { version: 5, name: "t4_evidence_and_governance" },
        { version: 6 },
      ]);
      expect(after).toEqual({
        ...data,
        hermes_t3_links: [],
        hermes_handoff_checkpoints: [],
        hermes_git_evidence: [],
        hermes_ci_evidence: [],
        hermes_terminal_evidence: [],
        hermes_runtime_policies: [],
        hermes_provider_capabilities: [],
        hermes_interrupted_approvals: [],
        hermes_memory_sources: [],
        hermes_source_observations: [],
      });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(6);
    }),
  );

  it.effect("adds the fifth schema to a database of the fourth one and keeps its data", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      expect(tagOf(() => openDatabase(stateDir, { failAtMigration: 5 }))).toBe(
        "HermesMigrationError",
      );
      const read = () => withSqlite(databasePath(stateDir), dumpRows);
      withSqlite(databasePath(stateDir), (db) => {
        db.exec("INSERT INTO hermes_briefing_manifests VALUES ('p1', 'brf-1', 5, '{}')");
        db.exec(
          "INSERT INTO hermes_briefing_dispatches VALUES ('p1', 's', 'op', 'k', 'h', 'd', 'lin-1', 'agora')",
        );
        db.exec("INSERT INTO hermes_t3_links VALUES ('p1', 'lnk-1', 6, '{}')");
        db.exec("INSERT INTO hermes_handoff_checkpoints VALUES ('p1', 'hnd-1', 6, '{}')");
      });
      const before = read();
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(4);
      expect(before.hermes_git_evidence).toBeUndefined();
      expect(before.hermes_migrations).toMatchObject([
        { checksum: "0e92adde1a159187c65f866fd20923ce2e69ff21ab026ab9b37beeb736d9e9d6" },
        { checksum: "da41dcb652f4c1a20f3e53d4bfbd5147cabe564ced150c9f33f422f571030dfe" },
        { checksum: "d2701ca0359a372fb692949870435a53b3fa91530f0405bf1e944d31f5994321" },
        { checksum: "0f895d05f0d5115e9dd283c98fa9ab9da557ea84b45adc76111d2e7f394ecddc" },
      ]);

      expect(openDatabase(stateDir).close()).toBe(true);
      const { hermes_migrations: migrations, ...after } = read();
      const { hermes_migrations: applied, ...data } = before;
      expect(migrations).toMatchObject([
        ...(applied ?? []),
        {
          version: 5,
          name: "t4_evidence_and_governance",
          checksum: "159d1e16131c7ce4c31ab1d42f2ec0b5ca6e0505af742366b7964d265b8f77cf",
        },
        { version: 6, name: "t5_memory_sources" },
      ]);
      expect(after).toEqual({
        ...data,
        hermes_git_evidence: [],
        hermes_ci_evidence: [],
        hermes_terminal_evidence: [],
        hermes_runtime_policies: [],
        hermes_provider_capabilities: [],
        hermes_interrupted_approvals: [],
        hermes_memory_sources: [],
        hermes_source_observations: [],
      });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(6);
    }),
  );

  it.effect("rolls a failed fifth migration back and leaves the fourth schema usable", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      expect(tagOf(() => openDatabase(stateDir, { failAtMigration: 5 }))).toBe(
        "HermesMigrationError",
      );
      const before = withSqlite(databasePath(stateDir), dumpRows);
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(4);
      expect(before.hermes_git_evidence).toBeUndefined();
      expect(propertiesOf(() => openDatabase(stateDir, { failAtMigration: 5 }))).toMatchObject({
        _tag: "HermesMigrationError",
        reason: "injected_failure",
      });
      expect(withSqlite(databasePath(stateDir), dumpRows)).toEqual(before);
      expect(openDatabase(stateDir).close()).toBe(true);
    }),
  );

  it.effect("rolls a failed second migration back and leaves the first schema usable", () =>
    Effect.gen(function* () {
      const stateDir = yield* firstSchema;
      const before = withSqlite(databasePath(stateDir), dumpRows);
      expect(propertiesOf(() => openDatabase(stateDir, { failAtMigration: 2 }))).toMatchObject({
        _tag: "HermesMigrationError",
        reason: "injected_failure",
      });
      expect(withSqlite(databasePath(stateDir), dumpRows)).toEqual(before);
      expect(openDatabase(stateDir).close()).toBe(true);
    }),
  );

  it.effect("refuses the next schema without a byte written, in the header and in the WAL", () =>
    Effect.gen(function* () {
      const next = CURRENT_SCHEMA_VERSION + 1;
      const live = yield* temporaryDirectory;
      const crashed = yield* temporaryDirectory;
      openDatabase(live).close();
      withSqlite(databasePath(live), (db) => {
        db.exec(`PRAGMA user_version = ${next}`);
        for (const suffix of ["", "-wal"]) {
          NodeFS.copyFileSync(databasePath(live) + suffix, databasePath(crashed) + suffix);
        }
      });
      expect(readSqliteUserVersion(databasePath(live))).toBe(next);
      expect(readSqliteUserVersion(databasePath(crashed))).toBe(CURRENT_SCHEMA_VERSION);
      expect(readSqliteWalUserVersion(databasePath(crashed))).toBe(next);
      for (const directory of [live, crashed]) {
        const before = fingerprint(directory);
        expect(propertiesOf(() => openDatabase(directory))).toMatchObject({
          _tag: "HermesNewerSchemaError",
          found: next,
          supported: CURRENT_SCHEMA_VERSION,
        });
        expect(fingerprint(directory)).toEqual(before);
      }
    }),
  );

  it.effect("HC3-E3 refuses a newer schema without writing a byte", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      withSqlite(databasePath(stateDir), (db) =>
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE futuro (id); PRAGMA user_version = 99"),
      );
      const before = fingerprint(stateDir);
      expect(tagOf(() => openDatabase(stateDir))).toBe("HermesNewerSchemaError");
      expect(fingerprint(stateDir)).toEqual(before);
      expect(Object.keys(before)).toEqual(["hermes.sqlite"]);
      expect(tryLockInOtherProcess(stateDir)).toBe("acquired");
    }),
  );

  it.effect("HC3-E3 also sees a newer schema that a crash left in the WAL", () =>
    Effect.gen(function* () {
      const live = yield* temporaryDirectory;
      const crashed = yield* temporaryDirectory;
      openDatabase(live).close();
      const db = new NodeSqlite.DatabaseSync(databasePath(live));
      db.exec("PRAGMA user_version = 99");
      for (const suffix of ["", "-wal"]) {
        NodeFS.copyFileSync(databasePath(live) + suffix, databasePath(crashed) + suffix);
      }
      db.close();
      const before = fingerprint(crashed);
      expect(tagOf(() => openDatabase(crashed))).toBe("HermesNewerSchemaError");
      expect(fingerprint(crashed)).toEqual(before);
      expect(Object.keys(before)).toEqual(["hermes.sqlite", "hermes.sqlite-wal"]);
      expect(readSqliteUserVersion(databasePath(crashed))).toBe(CURRENT_SCHEMA_VERSION);

      // Without the commit mark, the crash came before the commit, so the new schema never applied.
      const wal = NodeFS.readFileSync(`${databasePath(crashed)}-wal`);
      const frameSize = frameSizeOf(wal);
      for (let at = WAL_HEADER; at < wal.length; at += frameSize) wal.writeUInt32BE(0, at + 4);
      NodeFS.writeFileSync(`${databasePath(crashed)}-wal`, sealWal(wal));
      expect(openDatabase(crashed).close()).toBe(true);
    }),
  );

  const flip = (wal: Buffer, at: number) => {
    wal.writeUInt8(wal.readUInt8(at) ^ 0xff, at);
    return wal;
  };
  const WAL_CASES: ReadonlyArray<
    readonly [name: string, change: (wal: Buffer) => Buffer, version: number | null]
  > = [
    ["as SQLite wrote it", (wal) => wal, 99],
    ["signed again", (wal) => sealWal(wal), 99],
    ["signed in the other word order", (wal) => sealWal(wal, true), 99],
    ["with a damaged header checksum", (wal) => flip(wal, 24), null],
    ["with a damaged header", (wal) => flip(wal, 12), null],
    ["with a damaged first page", (wal) => flip(wal, WAL_HEADER + 24 + 200), null],
    ["with a damaged first frame checksum", (wal) => flip(wal, WAL_HEADER + 16), null],
    ["with a damaged last page", (wal) => flip(wal, wal.length - 1), CURRENT_SCHEMA_VERSION],
    [
      "with a last frame that another checksum continues",
      (wal) => {
        const alone = sealWal(
          Buffer.concat([wal.subarray(0, 32), wal.subarray(-frameSizeOf(wal))]),
        );
        return Buffer.concat([wal.subarray(0, -frameSizeOf(wal)), alone.subarray(32)]);
      },
      CURRENT_SCHEMA_VERSION,
    ],
  ];

  it.effect.each(WAL_CASES)("NB-02 reads a WAL %s as SQLite does", ([, change, version]) =>
    Effect.gen(function* () {
      const live = yield* temporaryDirectory;
      const crashed = yield* temporaryDirectory;
      const witness = yield* temporaryDirectory;
      openDatabase(live).close();
      const main = NodeFS.readFileSync(databasePath(live));
      const wal = withSqlite(databasePath(live), (db) => {
        db.exec("CREATE TABLE extra (id)");
        db.exec("PRAGMA user_version = 99");
        return change(NodeFS.readFileSync(`${databasePath(live)}-wal`));
      });
      for (const directory of [crashed, witness]) {
        NodeFS.writeFileSync(databasePath(directory), main);
        NodeFS.writeFileSync(`${databasePath(directory)}-wal`, wal);
      }
      expect(readSqliteWalUserVersion(databasePath(crashed))).toBe(version);
      const recovered = withSqlite(databasePath(witness), (db) =>
        Number(db.prepare("PRAGMA user_version").get()?.user_version),
      );
      expect(recovered).toBe(version ?? CURRENT_SCHEMA_VERSION);

      const before = fingerprint(crashed);
      if (version === 99) {
        expect(tagOf(() => openDatabase(crashed))).toBe("HermesNewerSchemaError");
        expect(fingerprint(crashed)).toEqual(before);
      } else expect(openDatabase(crashed).close()).toBe(true);
    }),
  );

  it.effect.each([
    ["shorter than a header", "SQLite format 3\0"],
    ["not a database", "x".repeat(4096)],
  ] as const)("refuses a file that is %s and leaves it alone", ([, content]) =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      NodeFS.writeFileSync(databasePath(stateDir), content);
      const before = fingerprint(stateDir);
      expect(tagOf(() => openDatabase(stateDir))).toBe("HermesCorruptDatabaseError");
      expect(fingerprint(stateDir)).toEqual(before);
    }),
  );
});

describe("writer lock", () => {
  it.effect("lets in one writer at a time, in this process and in another", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const lock = acquireHermesWriterLock(stateDir);
      expect(propertiesOf(() => acquireHermesWriterLock(stateDir))).toMatchObject({
        _tag: "HermesWriterBusyError",
        code: "HERMES_WRITER_BUSY",
      });
      expect(tryLockInOtherProcess(stateDir)).toBe("HERMES_WRITER_BUSY");
      lock.release(true);
      expect(lock.heldAfterCloseFailure).toBe(false);
      expect(tryLockInOtherProcess(stateDir)).toBe("acquired");
    }),
  );

  it.effect("RB2-R01 keeps the lock after a failed close until the process exits", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const database = openDatabase(stateDir);
      const { db, lock } = database;
      db.close = () => {
        throw new Error("close failed");
      };
      expect(database.close()).toBe(false);
      expect(lock.heldAfterCloseFailure).toBe(true);
      expect(tagOf(() => acquireHermesWriterLock(stateDir))).toBe("HermesWriterBusyError");
      expect(tryLockInOtherProcess(stateDir)).toBe("HERMES_WRITER_BUSY");

      Reflect.deleteProperty(db, "close");
      db.close();
      lock.release(true);
      expect(tryLockInOtherProcess(stateDir)).toBe("HERMES_WRITER_BUSY");
    }),
  );

  it.effect("RB2-R01 does not swap the file when the live database fails to close", () =>
    Effect.gen(function* () {
      const { database, backupId } = yield* withBackup();
      const before = dumpRows(database.db);
      const { db } = database;
      db.close = () => {
        throw new Error("close failed");
      };
      const failure = tagOf(() => database.restoreBackupInPlace("p1", backupId, LATER));
      Reflect.deleteProperty(db, "close");
      expect(failure).toBe("HermesCloseError");
      expect(database.lock.heldAfterCloseFailure).toBe(true);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );
});

describe("test hooks", () => {
  /** Starts Hermes as the server does, and reports what it answers and how many events it wrote. */
  const startWith = Effect.fn("startWith")(function* (extra: Record<string, string>) {
    const base = yield* temporaryDirectory;
    const config = ServerConfig.layerTest(base, base).pipe(Layer.provide(NodeServices.layer));
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(HermesRuntime.layer.pipe(Layer.provide(config)));
        return yield* call(Context.get(context, HermesService), "projectsList", {});
      }),
    ).pipe(Effect.provideService(HostProcess.Environment, extra));
    const reason: unknown = outcome.error.reason ?? outcome.tag;
    const events = () => withSqlite(databasePath(NodePath.join(base, "userdata")), countEvents);
    return { reason, events };
  });
  const ingest = { T3CODE_HERMES_TEST_INGEST_PAUSE_PATH: "no-such-file" };
  const failure = { T3CODE_HERMES_TEST_FAIL_MIGRATION: "1" };
  const isolated = { T3CODE_ISOLATED_ENVIRONMENT: "1" };
  const allowed = { T3CODE_HERMES_ALLOW_TEST_HOOKS: "1" };

  it.effect.each([
    ["without either permission", {}],
    ["in an isolated environment alone", isolated],
    ["outside an isolated environment", allowed],
  ] as const)("NB-05 ignores both hooks %s", ([, environment]) =>
    Effect.gen(function* () {
      const { reason, events } = yield* startWith({ ...ingest, ...failure, ...environment });
      expect(reason).toBe("ok");
      expect(events()).toBe(0);
    }),
  );

  it.effect("NB-05 runs each hook once both permissions are there", () =>
    Effect.gen(function* () {
      const written = yield* startWith({ ...isolated, ...allowed, ...ingest });
      expect(written.events()).toBe(20);
      expect((yield* startWith({ ...isolated, ...allowed, ...failure })).reason).toBe(
        "migration_failed",
      );
    }),
  );
});

describe("repository", () => {
  it.effect("refuses every write until the stored record was authorized", () =>
    Effect.gen(function* () {
      const { repository } = yield* openHermes();
      const scope = { projectId: "p1" };
      const create = (tx: HermesStoreTransaction) =>
        tx.projects.put({ ...scope, record: project("p1"), expectedRevision: null });
      const request = { ...authorization(), stage: "request" as const, stamps: {} };

      expect(tagOf(() => repository.withTransaction(scope, create))).toBe(
        "HermesUnauthorizedWriteError",
      );
      expect(
        tagOf(() => repository.withTransaction(scope, (tx) => tx.authorize(request as never))),
      ).toBe("HermesUnauthorizedWriteError");
      const kept = repository.withTransaction(scope, (tx) => {
        tx.authorize(authorization());
        return tx;
      });
      expect(tagOf(() => create(kept))).toBe("HermesUnauthorizedWriteError");
      expect(repository.listProjects()).toEqual([]);
    }),
  );

  it.effect("gives one revision per transaction and scopes every record to its project", () =>
    Effect.gen(function* () {
      const { repository, database } = yield* openHermes();
      const snapshot = (p: string) => ({
        id: "s1",
        p,
        label: p,
        date: NOW,
        kind: "recorded",
        metrics: { execution: 0, completion: 0, done: 0, count: 0, blocked: 0 },
        nodes: [],
      });
      for (const projectId of ["p1", "p2"]) {
        repository.withTransaction({ projectId }, (tx) => {
          tx.authorize(authorization());
          tx.projects.put({ projectId, record: project(projectId), expectedRevision: null });
        });
        const written = repository.withTransaction({ projectId }, (tx) => {
          tx.authorize(authorization());
          const record = snapshot(projectId);
          const first = tx.snapshots.put({ projectId, record, expectedRevision: null });
          const stale = tx.snapshots.put({ projectId, record, expectedRevision: null });
          return [first, stale, tx.nextRevision()];
        });
        expect(written).toEqual([
          { status: "written", revision: 2 },
          { status: "conflict", currentRevision: 2 },
          2,
        ]);
      }
      const [first, second] = ["p1", "p2"].map((projectId) =>
        repository.read({ projectId }, (tx) => [
          tx.snapshots.get({ projectId, id: "s1" })?.record.label,
          tx.snapshots.get({ projectId: "p9", id: "s1" }),
        ]),
      );
      expect([first, second]).toEqual([
        ["p1", null],
        ["p2", null],
      ]);
      expect(dumpRows(database.db).hermes_projects).toHaveLength(2);
    }),
  );

  it.effect("NB-04 reads one snapshot, even if another connection commits meanwhile", () =>
    Effect.gen(function* () {
      const { repository, service, database } = yield* openHermes();
      yield* makeClient(service, "p1").create();
      const revisionOf = (tx: HermesStoreTransaction) => tx.project()?.revision;
      const seen = repository.read({ projectId: "p1" }, (tx) => {
        const first = revisionOf(tx);
        withSqlite(database.paths.database, (db) =>
          db.exec("UPDATE hermes_projects SET revision = 11"),
        );
        return [first, revisionOf(tx), repository.listProjects()[0]?.revision];
      });
      expect(seen).toEqual([1, 1, 1]);
      expect(database.db.isTransaction).toBe(false);
      expect(repository.read({ projectId: "p1" }, revisionOf)).toBe(11);
      const failed = tagOf(() =>
        repository.read({ projectId: "p1" }, () => {
          throw new Error("late failure");
        }),
      );
      expect(failed).toBe("Error: late failure");
      expect(database.db.isTransaction).toBe(false);
    }),
  );

  it.effect("rolls the state and the event back together", () =>
    Effect.gen(function* () {
      const { repository, database } = yield* openHermes();
      const before = dumpRows(database.db);
      const failed = tagOf(() =>
        repository.withTransaction({ projectId: "p1" }, (tx) => {
          tx.authorize(authorization());
          tx.projects.put({ projectId: "p1", record: project("p1"), expectedRevision: null });
          throw new Error("late failure");
        }),
      );
      expect(failed).toBe("Error: late failure");
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );

  it.effect("never edits or deletes an event, even when its project is deleted", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const refused = "Error: hermes_events is append-only";
      expect(tagOf(() => database.db.exec("UPDATE hermes_events SET id = 'x'"))).toBe(refused);
      expect(tagOf(() => database.db.exec("DELETE FROM hermes_events"))).toBe(refused);
      expect((yield* client.write("projectsDelete")).tag).toBe("ok");
      expect(countEvents(database.db)).toBe(2);
    }),
  );

  it.effect("reconciles links repeatedly without losing one that cannot be checked", () =>
    Effect.gen(function* () {
      const { repository, database } = yield* openHermes();
      const scope = { projectId: "p1" };
      repository.withTransaction(scope, (tx) => {
        tx.authorize(authorization());
        tx.projects.put({ ...scope, record: project("p1"), expectedRevision: null });
        tx.links.put({ ...scope, record: link("l1", "dono/repo#1"), expectedRevision: null });
        tx.links.put({ ...scope, record: link("l2", "dono/repo#2"), expectedRevision: null });
      });
      const known = repository.read(scope, (tx) => tx.links.list(scope).map((row) => row.record));
      const states = () =>
        database.db.prepare("SELECT id, state FROM hermes_links ORDER BY id").all();
      const projectState = () => repository.listProjects().map((item) => item.linkState);
      const answers = new Map<string, HermesLinkState>([
        ["dono/repo#1", "unavailable"],
        ["dono/repo#2", "orphan"],
      ]);
      const reconcile = () =>
        repository.reconcileLinks(({ externalId }) => answers.get(externalId) ?? "active");

      expect(reconcile()).toBe(2);
      expect(states()).toMatchObject([
        { id: "l1", state: "unavailable" },
        { id: "l2", state: "orphan" },
      ]);
      expect(projectState()).toEqual(["unavailable"]);
      const settled = dumpRows(database.db);
      expect(reconcile()).toBe(0);
      expect(dumpRows(database.db)).toEqual(settled);
      expect(repository.read(scope, (tx) => tx.links.list(scope).map((row) => row.record))).toEqual(
        known,
      );

      answers.clear();
      expect(reconcile()).toBe(2);
      expect(projectState()).toEqual(["active"]);

      const stored = repository.read(scope, (tx) => tx.links.get({ ...scope, id: "l1" }));
      repository.withTransaction(scope, (tx) => {
        tx.authorize(authorization());
        tx.links.remove({ ...scope, id: "l1" }, stored?.revision ?? 0);
      });
      expect(states()).toMatchObject([{ id: "l2", state: "active" }]);
    }),
  );
});

describe("backup and restore", () => {
  it.effect("writes a verified copy whose manifest describes the project", () =>
    Effect.gen(function* () {
      const { service, database, backupId, stateDir } = yield* withBackup();
      const verified = yield* call(service, "backupVerify", { projectId: "p1", backupId });
      expect(verified).toMatchObject({
        tag: "ok",
        value: {
          valid: true,
          problems: [],
          manifest: {
            backupId,
            projectId: "p1",
            schemaVersion: CURRENT_SCHEMA_VERSION,
            revision: 2,
            sha256: sha256(backupFile(stateDir, backupId)),
            records: { nodes: 1, events: 2 },
          },
        },
      });
      const before = dumpRows(database.db);
      expect(tagOf(() => database.verifyBackup("p1", "../hermes"))).toBe(
        "HermesBackupNotFoundError",
      );
      expect(tagOf(() => database.createBackup("p1", backupId, NOW))).toBe(
        "HermesInvalidBackupError",
      );
      expect(
        (yield* call(service, "backupVerify", { projectId: "p1", backupId })).value.valid,
      ).toBe(true);
      expect(dumpRows(database.db)).toEqual(before);
    }),
  );

  const DAMAGE: ReadonlyArray<
    readonly [problem: string, damage: (file: string, manifest: string) => void]
  > = [
    [
      "integrity",
      (file, manifest) => {
        const bytes = NodeFS.readFileSync(file);
        bytes.fill(0xff, 4096, 12_288);
        NodeFS.writeFileSync(file, bytes);
        editManifest(manifest, { sha256: sha256(file) });
      },
    ],
    [
      "unreadable",
      (file, manifest) => {
        NodeFS.truncateSync(file, 64);
        editManifest(manifest, { sha256: sha256(file) });
      },
    ],
    [
      "sha256_mismatch",
      (file) => {
        withSqlite(file, (db) => db.exec("INSERT INTO hermes_meta VALUES ('extra', 'x')"));
      },
    ],
    [
      "newer_schema",
      (file, manifest) => {
        withSqlite(file, (db) => db.exec("PRAGMA user_version = 99"));
        editManifest(manifest, { sha256: sha256(file), schemaVersion: 99 });
      },
    ],
    [
      "manifest_mismatch",
      (_file, manifest) => {
        editManifest(manifest, { lineageId: "lin-outra" });
      },
    ],
  ];

  it.effect.each(DAMAGE)("R2-B refuses a backup with %s before touching the data", ([, damage]) =>
    Effect.gen(function* () {
      const { stateDir, backupId } = yield* closedWithBackup();
      damage(backupFile(stateDir, backupId), manifestFile(stateDir, backupId));
      const before = fingerprint(stateDir);
      expect(tagOf(() => restoreBackupOffline(stateDir, backupId, LATER))).toBe(
        "HermesInvalidBackupError",
      );
      expect(fingerprint(stateDir)).toEqual(before);

      const { service, database } = yield* openHermes(stateDir);
      const client = makeClient(service, "p1");
      yield* client.refresh();
      const rows = dumpRows(database.db);
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: expect.stringMatching(/^backup_refused/) },
      });
      expect(dumpRows(database.db)).toEqual(rows);
    }),
  );

  it.effect.each(DAMAGE)("names the problem %s", ([problem, damage]) =>
    Effect.gen(function* () {
      const { database, stateDir, backupId } = yield* withBackup();
      damage(backupFile(stateDir, backupId), manifestFile(stateDir, backupId));
      const { valid, problems } = database.verifyBackup("p1", backupId);
      expect(valid).toBe(false);
      expect(problems).toContain(problem);
    }),
  );

  /** A WAL that renames the step, which neither the checksum nor the manifest of a backup covers. */
  const foreignWal = Effect.fn("foreignWal")(function* (backup: string) {
    const copy = NodePath.join(yield* temporaryDirectory, "copy.sqlite");
    NodeFS.copyFileSync(backup, copy);
    return withSqlite(copy, (db) => {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("UPDATE hermes_nodes SET data_json = replace(data_json, 'Antes', 'Trocada')");
      return NodeFS.readFileSync(`${copy}-wal`);
    });
  });

  it.effect.each([["-wal"], ["-shm"]] as const)(
    "NB-W3-01 refuses a backup with a %s file next to it, and changes no byte",
    ([suffix]) =>
      Effect.gen(function* () {
        const { stateDir, backupId } = yield* closedWithBackup();
        const file = backupFile(stateDir, backupId);
        const content = suffix === "-wal" ? yield* foreignWal(file) : Buffer.alloc(32_768);
        NodeFS.writeFileSync(file + suffix, content);
        const before = fingerprint(stateDir);
        const refusal = {
          _tag: "HermesInvalidBackupError",
          problems: ["unexpected_side_files"],
        };
        expect(propertiesOf(() => restoreBackupOffline(stateDir, backupId, LATER))).toMatchObject(
          refusal,
        );
        expect(fingerprint(stateDir)).toEqual(before);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const { database } = yield* openHermes(stateDir);
            const rows = dumpRows(database.db);
            expect(database.verifyBackup("p1", backupId)).toMatchObject({
              valid: false,
              problems: ["unexpected_side_files"],
            });
            expect(
              propertiesOf(() => database.restoreBackupInPlace("p1", backupId, LATER)),
            ).toMatchObject(refusal);
            expect(dumpRows(database.db)).toEqual(rows);
          }),
        );
        expect(fingerprint(stateDir)).toEqual(before);

        NodeFS.rmSync(file + suffix);
        expect(restoreBackupOffline(stateDir, backupId, LATER).records.nodes).toBe(1);
      }),
  );

  it.effect("restores offline, keeps the previous copy, and rotates the lineage", () =>
    Effect.gen(function* () {
      const { stateDir, backupId, lineageId } = yield* closedWithBackup();
      const previous = sha256(databasePath(stateDir));
      const report = restoreBackupOffline(stateDir, backupId, LATER);
      expect(report).toMatchObject({
        backupId,
        projectId: "p1",
        previousLineageId: lineageId,
        restoredAt: LATER,
        records: { nodes: 1 },
      });
      expect(report.lineageId).not.toBe(lineageId);
      const saved = NodeFS.readdirSync(stateDir).filter((name) => name.includes("before-restore"));
      expect(saved).toEqual(["hermes.sqlite.before-restore-2026-01-03T00-00-00.000Z"]);
      expect(sha256(NodePath.join(stateDir, saved[0] ?? ""))).toBe(previous);

      const { service } = yield* openHermes(stateDir);
      const { value } = yield* call(service, "roadmapGet", { projectId: "p1" });
      expect(value.lineageId).toBe(report.lineageId);
      expect(value.nodes).toMatchObject([{ record: { title: "Antes" } }]);
    }),
  );

  it.effect("refuses an offline restore while a server owns the database", () =>
    Effect.gen(function* () {
      const { stateDir, database, backupId } = yield* withBackup();
      const before = dumpRows(database.db);
      expect(tagOf(() => restoreBackupOffline(stateDir, backupId, LATER))).toBe(
        "HermesWriterBusyError",
      );
      expect(dumpRows(database.db)).toEqual(before);
      expect(NodeFS.readdirSync(stateDir).some((name) => name.includes("before-restore"))).toBe(
        false,
      );
    }),
  );

  it.effect("B-01 restores one project and leaves every other one alone", () =>
    Effect.gen(function* () {
      const { service, repository, database, stateDir, client } = yield* withBackup();
      const other = makeClient(service, "p2");
      yield* other.create("Outro projeto");
      yield* other.write("nodesCreate", { data: { title: "Alheia", parent: "p2" } });
      const { value: backup } = yield* client.write("backupCreate");
      yield* client.refresh();

      yield* client.write("nodesCreate", { data: { title: "Terceira", parent: "p1" } });
      const later = yield* other.write("nodesCreate", { data: { title: "Nova", parent: "p2" } });
      const patch = { execution: "executed" };
      yield* other.write("nodesUpdate", { id: later.value.record.id, patch });
      yield* other.write("snapshotsCreate", { data: { label: "Alheio" } });
      repository.withTransaction({ projectId: "p2" }, (tx) => {
        tx.authorize(authorization());
        const record = link("l1", "dono/repo#1", "p2");
        tx.links.put({ projectId: "p2", record, expectedRevision: null });
      });
      yield* other.refresh();
      const stale = client.input({ data: { title: "Antiga", parent: "p1" } });
      const before = dumpRows(database.db);
      const rowsOf = (rows: ReturnType<typeof dumpRows>, projectId: string) =>
        Object.entries(rows).flatMap(([table, list]) =>
          (list as ReadonlyArray<Record<string, unknown>>)
            .filter((row) => (table === "hermes_projects" ? row.id : row.project_id) === projectId)
            .map((row) => [table, row]),
        );
      const tables = new Set(rowsOf(before, "p2").map(([table]) => table));
      expect(tables.size).toBeGreaterThanOrEqual(6);

      const backupId = String(backup.backupId);
      const report = database.restoreBackupInPlace("p1", backupId, LATER, () => "orphan");
      const after = dumpRows(database.db);
      expect(rowsOf(after, "p2")).toEqual(rowsOf(before, "p2"));
      expect(after.hermes_meta).toEqual(before.hermes_meta);
      expect(after.hermes_events).toEqual(before.hermes_events);
      expect(report).toMatchObject({
        previousLineageId: client.position.lineageId,
        revision: backup.revision,
        records: { nodes: 2, events: 6 },
      });
      const { value } = yield* client.read("roadmapGet");
      expect(value.nodes).toMatchObject([
        { record: { title: "Antes" } },
        { record: { title: "Depois" } },
      ]);
      expect(value.lineageId).toBe(report.lineageId);
      expect(report.lineageId).not.toBe(client.position.lineageId);

      expect((yield* call(service, "nodesCreate", stale)).tag).toBe("HermesLineageError");
      expect(countEvents(database.db)).toBe(before.hermes_events?.length);
      const write = yield* other.write("nodesCreate", { data: { title: "Segue", parent: "p2" } });
      expect(write.tag).toBe("ok");

      const saved = NodeFS.readdirSync(stateDir).filter((name) => name.includes("before-restore"));
      expect(saved).toEqual(["hermes.sqlite.before-restore-2026-01-03T00-00-00.000Z"]);
      expect(withSqlite(NodePath.join(stateDir, saved[0] ?? ""), dumpRows)).toEqual(before);
    }),
  );

  it.effect("restores the briefing manifests of one project and leaves those of another", () =>
    Effect.gen(function* () {
      const { service, database, client } = yield* withBackup();
      const other = makeClient(service, "p2");
      yield* other.create("Outro projeto");
      const send = Effect.fn("send")(function* (from: typeof client) {
        yield* from.refresh();
        const selection = {
          profile: "briefing",
          scope: { type: "project" },
          allowedCategories: ["overview"],
          maxChars: 4000,
        };
        const { value: preview } = yield* from.read("contextPreview", selection);
        const sent = yield* from.write("contextSend", {
          ...selection,
          target: { kind: "governed_export" },
          consent: true,
          consentSha256: preview.presentedSha256,
        });
        expect(sent.tag).toBe("ok");
        return sent.value.record;
      });
      const manifestsOf = (from: typeof client) =>
        from
          .read("contextManifests")
          .pipe(
            Effect.map(({ value }) =>
              value.manifests.map((entry: { record: unknown }) => entry.record),
            ),
          );
      const kept = yield* send(client);
      yield* client.refresh();
      const { value: backup } = yield* client.write("backupCreate");
      expect(backup.records.briefingManifests).toBe(1);
      const verified = yield* client.read("backupVerify", { backupId: backup.backupId });
      expect(verified.value).toMatchObject({ valid: true, problems: [] });

      yield* client.refresh();
      yield* send(client);
      const first = yield* send(other);
      const second = yield* send(other);
      const report = database.restoreBackupInPlace("p1", String(backup.backupId), LATER);
      expect(report.records.briefingManifests).toBe(1);
      expect(yield* manifestsOf(client)).toEqual([kept]);
      expect(yield* manifestsOf(other)).toEqual([second, first]);
    }),
  );

  it.effect("refuses to restore or delete a project while a briefing of it is on its way", () =>
    Effect.gen(function* () {
      const { client, service, database, backupId } = yield* withBackup();
      const other = makeClient(service, "p2");
      yield* other.create("Projeto Beta");
      database.db
        .prepare("INSERT INTO hermes_briefing_dispatches VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("p1", "sessao", "hermes.context.send", "chave", "hash", "envio", "lin-1", NOW);
      yield* client.refresh();
      const before = dumpRows(database.db);
      const { expectedRevision } = client.position;
      const refused = {
        tag: "HermesConflictError",
        error: {
          collection: "projects",
          id: "p1",
          expectedRevision,
          currentRevision: expectedRevision,
        },
      };
      expect(yield* client.write("backupRestore", { backupId })).toMatchObject(refused);
      expect(yield* client.write("projectsDelete")).toMatchObject(refused);
      expect(dumpRows(database.db)).toEqual(before);

      // Another project is not held back, and everything goes on once the send is settled.
      expect((yield* other.write("projectsDelete")).tag).toBe("ok");
      database.db.exec("DELETE FROM hermes_briefing_dispatches");
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      yield* client.refresh();
      expect((yield* client.write("projectsDelete")).tag).toBe("ok");
    }),
  );

  it.effect("accepts a backup of the first schema, which lacks the tables that came later", () =>
    Effect.gen(function* () {
      const old = yield* firstSchema;
      const backupId = "bkp-antigo";
      const stateDir = yield* temporaryDirectory;
      NodeFS.mkdirSync(NodePath.join(stateDir, "hermes-backups"));
      const file = backupFile(stateDir, backupId);
      withSqlite(databasePath(old), (db) => db.exec(`VACUUM INTO '${file}'`));
      const records = {
        nodes: 1,
        dependencies: 0,
        milestones: 0,
        approvals: 0,
        decisions: 0,
        evidence: 0,
        snapshots: 0,
        links: 0,
        events: 1,
      };
      const manifest = {
        backupId,
        projectId: "p1",
        lineageId: "lin-antiga",
        revision: 4,
        records,
        schemaVersion: 1,
        createdAt: NOW,
        sha256: sha256(file),
      };
      NodeFS.writeFileSync(manifestFile(stateDir, backupId), JSON.stringify(manifest));

      const database = openDatabase(stateDir);
      expect(database.verifyBackup("p1", backupId)).toMatchObject({ valid: true, problems: [] });
      const report = database.restoreBackupInPlace("p1", backupId, LATER);
      const absent = {
        briefingManifests: 0,
        t3Links: 0,
        handoffCheckpoints: 0,
        gitEvidence: 0,
        ciEvidence: 0,
        terminalEvidence: 0,
        runtimePolicies: 0,
        providerCapabilities: 0,
        interruptedApprovals: 0,
        memorySources: 0,
        sourceObservations: 0,
      };
      expect(report.records).toEqual({ ...records, ...absent });
      expect(database.close()).toBe(true);

      // The offline restore swaps the old file in whole and then migrates it.
      const offline = restoreBackupOffline(stateDir, backupId, LATER);
      expect(offline.records).toEqual({ ...records, ...absent });
      expect(readSqliteUserVersion(databasePath(stateDir))).toBe(CURRENT_SCHEMA_VERSION);
    }),
  );

  it.effect("B-01 brings a project and its events back into a database without them", () =>
    Effect.gen(function* () {
      const { stateDir, backupId, lineageId } = yield* closedWithBackup();
      NodeFS.rmSync(databasePath(stateDir));
      const { service, database } = yield* openHermes(stateDir);
      yield* makeClient(service, "p2").create();
      const report = database.restoreBackupInPlace("p1", backupId, LATER);
      expect(report).toMatchObject({
        previousLineageId: lineageId,
        records: { nodes: 1, events: 2 },
      });
      const { value } = yield* call(service, "eventsList", { projectId: "p1" });
      expect(value.events).toMatchObject([
        { title: "Projeto criado · Projeto de teste" },
        { title: "Etapa criada · Antes" },
      ]);
      expect((yield* call(service, "projectsGet", { projectId: "p2" })).tag).toBe("ok");
    }),
  );

  it.effect("B-01 puts everything back when the links cannot be reconciled", () =>
    Effect.gen(function* () {
      const { repository, database, client } = yield* withBackup();
      repository.withTransaction({ projectId: "p1" }, (tx) => {
        tx.authorize(authorization());
        const record = link("l1", "dono/repo#1");
        tx.links.put({ projectId: "p1", record, expectedRevision: null });
      });
      yield* client.refresh();
      const { value } = yield* client.write("backupCreate");
      yield* client.refresh();
      const before = dumpRows(database.db);
      const failure = tagOf(() =>
        database.restoreBackupInPlace("p1", String(value.backupId), LATER, () => {
          throw new Error("no answer");
        }),
      );
      expect(failure).toBe("Error: no answer");
      expect(dumpRows(database.db)).toEqual(before);
      const data = { title: "Segue", parent: "p1" };
      expect((yield* client.write("nodesCreate", { data })).tag).toBe("ok");
    }),
  );

  it.effect("B-03 undoes the whole restore when its audit fails", () =>
    Effect.gen(function* () {
      const { repository, database, client } = yield* withBackup();
      repository.withTransaction({ projectId: "p1" }, (tx) => {
        tx.authorize(authorization());
        const record = link("l1", "dono/repo#1");
        tx.links.put({ projectId: "p1", record, expectedRevision: null });
      });
      yield* client.refresh();
      const { value } = yield* client.write("backupCreate");
      yield* client.refresh();
      const before = dumpRows(database.db);
      const restore = (audit: Parameters<typeof database.restoreBackupInPlace>[4]) =>
        database.restoreBackupInPlace("p1", String(value.backupId), LATER, () => "orphan", audit);
      const seen: Array<unknown> = [];
      const stop = () => {
        const [stored] = dumpRows(database.db).hermes_projects ?? [];
        seen.push(database.db.isTransaction, stored);
        throw new Error("no audit");
      };
      const record = () => expect.unreachable("The audit must not run");
      expect(tagOf(() => restore({ onBeforeAudit: stop, record }))).toBe("Error: no audit");
      expect(tagOf(() => restore({ record: stop }))).toBe("Error: no audit");
      const [inTransaction, stored] = seen;
      expect(inTransaction).toBe(true);
      expect(stored).not.toMatchObject({ lineage_id: client.position.lineageId });
      expect(dumpRows(database.db)).toEqual(before);
      expect(tagOf(() => repository.joinTransaction({ projectId: "p1" }, () => "x"))).toBe(
        "HermesUnauthorizedWriteError",
      );
      const data = { title: "Segue", parent: "p1" };
      expect((yield* client.write("nodesCreate", { data })).tag).toBe("ok");
    }),
  );

  it.effect("NB-04 reports the links of an offline restore", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const backupId = yield* Effect.scoped(
        Effect.gen(function* () {
          const { repository, client } = yield* withBackup(stateDir);
          repository.withTransaction({ projectId: "p1" }, (tx) => {
            tx.authorize(authorization());
            for (const id of ["l1", "l2", "l3"]) {
              const record = link(id, `dono/repo#${id.slice(1)}`);
              tx.links.put({ projectId: "p1", record, expectedRevision: null });
            }
          });
          yield* client.refresh();
          return String((yield* client.write("backupCreate")).value.backupId);
        }),
      );
      const states: Record<string, HermesLinkState> = { l1: "orphan", l2: "unavailable" };
      const reconcileLinks = ({ id }: { readonly id: string }) => states[id] ?? "active";
      expect(restoreBackupOffline(stateDir, backupId, LATER, { reconcileLinks })).toMatchObject({
        linkReport: { active: 1, orphan: 1, unavailable: 1 },
      });
      expect(restoreBackupOffline(stateDir, backupId, LATER).linkReport).toEqual({
        active: 3,
        orphan: 0,
        unavailable: 0,
      });
    }),
  );

  it.effect("reconciles links after a restore and keeps what was last known", () =>
    Effect.gen(function* () {
      const { repository, database, client } = yield* withBackup();
      const scope = { projectId: "p1" };
      repository.withTransaction(scope, (tx) => {
        tx.authorize(authorization());
        tx.links.put({ ...scope, record: link("l1", "dono/repo#1"), expectedRevision: null });
      });
      yield* client.refresh();
      const backup = yield* client.write("backupCreate");
      const asked: Array<boolean> = [];
      const restore = (state: HermesLinkState) =>
        database.restoreBackupInPlace("p1", String(backup.value.backupId), LATER, () => {
          asked.push(database.db.isTransaction);
          return state;
        });
      const links = () =>
        database.db.prepare("SELECT id, state, last_known_json FROM hermes_links").all();

      restore("unavailable");
      const unavailable = links();
      expect(unavailable).toMatchObject([{ id: "l1", state: "unavailable" }]);
      restore("unavailable");
      expect(links()).toEqual(unavailable);
      const none = { active: 0, orphan: 0, unavailable: 0 };
      expect(restore("orphan").linkReport).toEqual({ ...none, orphan: 1 });
      expect(links()).toMatchObject([{ id: "l1", state: "orphan" }]);
      expect(restore("active").linkReport).toEqual({ ...none, active: 1 });
      // Asking may take long or fail, so it never happens while a write transaction is open.
      expect(asked).toEqual([false, false, false, false]);
      expect(tryLockInOtherProcess(database.paths.backups.replace(/hermes-backups$/, ""))).toBe(
        "HERMES_WRITER_BUSY",
      );
    }),
  );

  it.effect("R2-D refuses a request prepared before the restore, without an event", () =>
    Effect.gen(function* () {
      const { service, database, client, backupId } = yield* withBackup();
      const old = { ...client.position };
      const replayed = client.input({ data: { title: "Repetida", parent: "p1" } });
      expect((yield* call(service, "nodesCreate", replayed)).tag).toBe("ok");
      yield* client.refresh();
      const restored = yield* client.write("backupRestore", { backupId });
      expect(restored).toMatchObject({ tag: "ok", value: { previousLineageId: old.lineageId } });
      expect(restored.value.lineageId).not.toBe(old.lineageId);
      const events = countEvents(database.db);
      const current = yield* call(service, "projectsGet", { projectId: "p1" });

      const attempts = [
        yield* call(service, "nodesCreate", replayed),
        yield* call(service, "nodesCreate", {
          ...replayed,
          idempotencyKey: "nova",
          expectedRevision: current.value.revision,
        }),
      ];
      expect(attempts.map(({ tag }) => tag)).toEqual(["HermesLineageError", "HermesLineageError"]);
      expect(countEvents(database.db)).toBe(events);
      yield* client.refresh();
      expect(
        (yield* client.write("nodesCreate", { data: { title: "Nova", parent: "p1" } })).tag,
      ).toBe("ok");
    }),
  );

  it.effect("R2-A takes authority from the session, which no restore can bring back", () =>
    Effect.gen(function* () {
      const { service, database, client, backupId } = yield* withBackup();
      const reduced = { ...operator, scopes: [AuthOrchestrationReadScope] };
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      yield* client.refresh();
      const input = client.input({ data: { title: "Negada", parent: "p1" } });
      expect(yield* call(service, "nodesCreate", input, reduced)).toMatchObject({
        tag: "HermesAuthorizationError",
        error: { reason: "missing_scope" },
      });
      const columns = database.db
        .prepare(
          "SELECT p.name FROM sqlite_schema AS s JOIN pragma_table_info(s.name) AS p WHERE s.type = 'table'",
        )
        .all()
        .map(({ name }) => String(name));
      expect(columns.length).toBeGreaterThan(40);
      expect(columns.filter((name) => /session|token|scope|grant|credential/.test(name))).toEqual(
        [],
      );
    }),
  );

  it("R2-C keeps no token format or session store of its own", () => {
    const sources = NodeFS.readdirSync(import.meta.dirname).filter(
      (name) => name.endsWith(".ts") && !/\.test\.ts$|TestSupport/.test(name),
    );
    expect(sources).toContain("HermesService.ts");
    const parallel = /hag_|jsonwebtoken|\bjose\b|SessionStore|issueToken|signToken|verifyToken/;
    const found = sources.filter((name) =>
      parallel.test(NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8")),
    );
    expect(found).toEqual([]);
  });
});

describe("T4 interrupted approvals and backup hygiene", () => {
  it.effect("records a pending approval that a restart interrupted", () =>
    Effect.gen(function* () {
      const first = yield* openHermes();
      const { stateDir } = first;
      const client = makeClient(first.service, "p1");
      yield* client.create();
      const node = String(
        (yield* client.write("nodesCreate", { data: { title: "Etapa", parent: "p1" } })).value
          .record.id,
      );
      yield* client.write("approvalsCreate", {
        data: { node, kind: "Aceite de risco", title: "Aceite", justification: "Motivo" },
      });
      const listed = yield* client.read("interruptedApprovalsList");
      expect(listed.value.approvals).toEqual([]);
      expect(first.database.close()).toBe(true);
      const again = yield* openHermes(stateDir);
      const interrupted = yield* makeClient(again.service, "p1").read("interruptedApprovalsList");
      expect(interrupted.value.approvals).toMatchObject([
        { record: { state: "interrupted", node } },
      ]);
    }),
  );

  it.effect("removes a leftover .restoring file when the database opens", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      openDatabase(stateDir).close();
      NodeFS.writeFileSync(`${databasePath(stateDir)}.restoring`, "resto-sintetico");
      expect(openDatabase(stateDir).close()).toBe(true);
      expect(NodeFS.existsSync(`${databasePath(stateDir)}.restoring`)).toBe(false);
    }),
  );

  it.effect("encrypts a synthetic VACUUM INTO copy and leaves no vacuum leftover", () =>
    Effect.gen(function* () {
      const previous = process.env.HERMES_BACKUP_PASSPHRASE;
      process.env.HERMES_BACKUP_PASSPHRASE = "frase-sintetica-t4";
      try {
        const { stateDir, backupId } = yield* closedWithBackup();
        const backups = NodePath.join(stateDir, "hermes-backups");
        expect(NodeFS.existsSync(NodePath.join(backups, `${backupId}.sqlite`))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(backups, `${backupId}.sqlite.enc`))).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(backups, `${backupId}.sqlite.vacuum`))).toBe(false);
        const encrypted = NodePath.join(backups, `${backupId}.sqlite.enc`);
        const bytes = NodeFS.readFileSync(encrypted);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
        NodeFS.writeFileSync(encrypted, bytes);
        const opened = openDatabase(stateDir);
        try {
          expect(opened.verifyBackup("p1", backupId)).toMatchObject({ valid: false });
          expect(NodeFS.existsSync(NodePath.join(backups, `${backupId}.sqlite.decrypting`))).toBe(
            false,
          );
        } finally {
          opened.close();
        }
      } finally {
        if (previous === undefined) delete process.env.HERMES_BACKUP_PASSPHRASE;
        else process.env.HERMES_BACKUP_PASSPHRASE = previous;
      }
    }),
  );

  it.effect("removes the decrypting staging file when inspection throws after decrypt", () =>
    Effect.gen(function* () {
      const previous = process.env.HERMES_BACKUP_PASSPHRASE;
      process.env.HERMES_BACKUP_PASSPHRASE = "frase-sintetica-t4";
      const nodeFs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
      const originalRead = nodeFs.readFileSync;
      let spy: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const { stateDir, backupId } = yield* closedWithBackup();
        const backups = NodePath.join(stateDir, "hermes-backups");
        const decrypting = NodePath.join(backups, `${backupId}.sqlite.decrypting`);
        const opened = openDatabase(stateDir);
        try {
          expect(opened.verifyBackup("p1", backupId)).toMatchObject({ valid: true, problems: [] });
          expect(NodeFS.existsSync(decrypting)).toBe(false);
          spy = vi.spyOn(nodeFs, "readFileSync").mockImplementation(((
            path: Parameters<typeof originalRead>[0],
            ...args: Array<unknown>
          ) => {
            if (String(path).endsWith(".decrypting")) throw new Error("leitura-sintetica");
            return originalRead(path, ...(args as [never]));
          }) as typeof originalRead);
          NodeModule.syncBuiltinESMExports();
          expect(() => opened.verifyBackup("p1", backupId)).toThrow(/leitura-sintetica/);
          expect(NodeFS.existsSync(decrypting)).toBe(false);
        } finally {
          spy?.mockRestore();
          NodeModule.syncBuiltinESMExports();
          opened.close();
        }
      } finally {
        spy?.mockRestore();
        NodeModule.syncBuiltinESMExports();
        if (previous === undefined) delete process.env.HERMES_BACKUP_PASSPHRASE;
        else process.env.HERMES_BACKUP_PASSPHRASE = previous;
      }
    }),
  );
});
