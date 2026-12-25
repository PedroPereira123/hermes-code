// oxlint-disable effecttsgo/node-builtin-import -- Disposable Stage 0 Strategy C SQLite prototype using node:sqlite.
// Prototype ONLY for Stage 0 (ADR-HC-003, HC3-E1..E10 Part B). Not production T2 code.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const HERMES_FILE = "hermes.sqlite";
export const LOCK_FILE = "hermes-owner.sqlite";
export const T3_FILE = "statev2.sqlite";
export const APPLICATION_ID = 0x48524d53; // "HRMS"
export const EXPECTED_T3_SHA = "b7bcf3bfe49a65ffe81bc584407fe367c1a036b2";

export interface HermesMigration {
  readonly id: number;
  readonly name: string;
  readonly sql: string;
}

export class HermesStage0Error extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}

export const HERMES_MIGRATIONS: ReadonlyArray<HermesMigration> = [
  {
    id: 1,
    name: "core",
    sql: `
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, deleted_at TEXT) STRICT;
      CREATE TABLE nodes (
        project_id TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL,
        execution TEXT NOT NULL DEFAULT 'not_started', approval TEXT NOT NULL DEFAULT 'not_requested',
        PRIMARY KEY (project_id, id), FOREIGN KEY (project_id, parent_id) REFERENCES nodes(project_id, id)
      ) STRICT;
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), type TEXT NOT NULL, payload TEXT NOT NULL) STRICT;
      CREATE TABLE idempotency (
        project_id TEXT NOT NULL, subject TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL,
        content_hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (project_id, subject, operation, key)
      ) STRICT;`,
  },
  {
    id: 2,
    name: "links_and_evidence",
    sql: `
      CREATE TABLE links (
        project_id TEXT NOT NULL, id TEXT NOT NULL, node_id TEXT NOT NULL,
        environment_id TEXT NOT NULL, external_id TEXT NOT NULL, provenance TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'orphan', 'unavailable')),
        last_known TEXT NOT NULL CHECK (last_known IN ('active', 'orphan')),
        PRIMARY KEY (project_id, id), FOREIGN KEY (project_id, node_id) REFERENCES nodes(project_id, id)
      ) STRICT;
      CREATE TABLE evidence (
        project_id TEXT NOT NULL, stream TEXT NOT NULL, sequence INTEGER NOT NULL, node_id TEXT NOT NULL,
        content_hash TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('candidate', 'submitted')),
        PRIMARY KEY (project_id, stream, sequence), FOREIGN KEY (project_id, node_id) REFERENCES nodes(project_id, id)
      ) STRICT;
      CREATE TABLE cursors (project_id TEXT NOT NULL, stream TEXT NOT NULL, last_sequence INTEGER NOT NULL, PRIMARY KEY (project_id, stream)) STRICT;`,
  },
];

export const FUTURE_MIGRATION: HermesMigration = {
  id: 3,
  name: "synthetic_next",
  sql: "CREATE TABLE synthetic_next (id TEXT PRIMARY KEY) STRICT;",
};

export const BROKEN_MIGRATION: HermesMigration = {
  ...FUTURE_MIGRATION,
  sql: `${FUTURE_MIGRATION.sql} INSERT INTO table_that_does_not_exist VALUES (1);`,
};

const CONTROL_SQL =
  "CREATE TABLE IF NOT EXISTS hermes_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT;";

export const H = {
  controlRows: "SELECT id, name, checksum FROM hermes_migrations ORDER BY id",
  controlAdd: "INSERT INTO hermes_migrations (id, name, checksum) VALUES (?, ?, ?)",
  metaGet: "SELECT value FROM meta WHERE key = ?",
  metaSet:
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  projectAdd: "INSERT INTO projects (id, title) VALUES (?, ?)",
  projectGet: "SELECT id, title, revision FROM projects WHERE id = ? AND deleted_at IS NULL",
  projectSet: "UPDATE projects SET title = ?, revision = revision + 1 WHERE id = ?",
  nodeAdd: "INSERT INTO nodes (project_id, id, parent_id, title) VALUES (?, ?, ?, ?)",
  nodeStates: "SELECT id, execution, approval FROM nodes WHERE project_id = ? ORDER BY id",
  eventAdd: "INSERT INTO events (project_id, type, payload) VALUES (?, ?, ?)",
  idemGet:
    "SELECT content_hash, result FROM idempotency WHERE project_id = ? AND subject = ? AND operation = ? AND key = ?",
  idemKeys:
    "SELECT project_id, subject, operation, key FROM idempotency ORDER BY project_id, subject, operation, key",
  idemAdd:
    "INSERT INTO idempotency (project_id, subject, operation, key, content_hash, result) VALUES (?, ?, ?, ?, ?, ?)",
  linkAdd:
    "INSERT INTO links (project_id, id, node_id, environment_id, external_id, provenance, status, last_known) VALUES (?, ?, ?, ?, ?, ?, 'active', 'active')",
  linkAll:
    "SELECT project_id, id, external_id, provenance, status, last_known FROM links ORDER BY project_id, id",
  linkSet: "UPDATE links SET status = ?, last_known = ? WHERE project_id = ? AND id = ?",
  evidenceAdd:
    "INSERT INTO evidence (project_id, stream, sequence, node_id, content_hash, kind) VALUES (?, ?, ?, ?, ?, 'candidate') ON CONFLICT DO NOTHING",
  evidenceGet:
    "SELECT content_hash FROM evidence WHERE project_id = ? AND stream = ? AND sequence = ?",
  evidenceAll:
    "SELECT sequence, kind FROM evidence WHERE project_id = ? AND stream = ? ORDER BY sequence",
  cursorGet: "SELECT last_sequence FROM cursors WHERE project_id = ? AND stream = ?",
  cursorSet:
    "INSERT INTO cursors (project_id, stream, last_sequence) VALUES (?, ?, ?) ON CONFLICT (project_id, stream) DO UPDATE SET last_sequence = excluded.last_sequence",
} as const;

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const fileHash = (file: string): string => sha256(fs.readFileSync(file));

export const plain = <T extends Record<string, unknown>>(rows: ReadonlyArray<unknown>): Array<T> =>
  rows.map((row) => ({ ...(row as T) }));

export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

export const percentile = (sorted: ReadonlyArray<number>, p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))] ?? 0;

export const round = (n: number): number => Math.round(n * 1000) / 1000;

export const snapshotDir = (
  dir: string,
  filter: (name: string) => boolean = () => true,
): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter(filter)
      .sort()
      .map((name) => [name, fileHash(path.join(dir, name))]),
  );

export function withDb<T>(
  file: string,
  use: (db: DatabaseSync) => T,
  options: { readOnly?: boolean } = {},
): T {
  const db = new DatabaseSync(file, options);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

export function transaction<T>(db: DatabaseSync, use: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = use();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export const integrity = (db: DatabaseSync): string =>
  String((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check);

export const tables = (db: DatabaseSync): Array<string> =>
  plain<{ name: string }>(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all(),
  ).map((r) => r.name);

export const count = (db: DatabaseSync, table: string): number =>
  Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

export const contentTables = (db: DatabaseSync): Array<string> =>
  tables(db).filter((name) => name !== "hermes_migrations");

export const counts = (db: DatabaseSync): Record<string, number> =>
  Object.fromEntries(contentTables(db).map((name) => [name, count(db, name)]));

export const dump = (db: DatabaseSync): Record<string, Array<string>> =>
  Object.fromEntries(
    contentTables(db).map((name) => [
      name,
      plain(db.prepare(`SELECT * FROM ${name}`).all()).map(canonical).sort(),
    ]),
  );

export function expectCode(code: string, use: () => void): void {
  try {
    use();
  } catch (error) {
    const actual = (error as { code?: string; message?: string }).code;
    assert.equal(actual, code, `esperado ${code}, veio ${actual ?? (error as Error).message}`);
    return;
  }
  assert.fail(`esperado ${code}, mas a operação foi aceita`);
}

const migrationChecksum = (migration: HermesMigration): string => sha256(migration.sql);

interface ControlRow {
  id: number;
  name: string;
  checksum: string;
}

export function checkHistory(
  rows: ReadonlyArray<ControlRow>,
  migrations: ReadonlyArray<HermesMigration>,
): void {
  const known = new Map(migrations.map((m) => [m.id, m]));
  const head = migrations.at(-1)!.id;
  if (rows.some((row) => row.id > head)) throw new HermesStage0Error("HERMES_VERSION_NEWER");
  for (const [index, row] of rows.entries()) {
    const expected = known.get(row.id);
    if (
      row.id !== index + 1 ||
      expected?.name !== row.name ||
      migrationChecksum(expected) !== row.checksum
    ) {
      throw new HermesStage0Error("HERMES_HISTORY_MISMATCH");
    }
  }
}

export function migrate(db: DatabaseSync, migrations: ReadonlyArray<HermesMigration>): void {
  const hasControl = tables(db).includes("hermes_migrations");
  const applied = hasControl ? plain<ControlRow>(db.prepare(H.controlRows).all()) : [];
  checkHistory(applied, migrations);
  if (!hasControl) {
    transaction(db, () => {
      db.exec(`${CONTROL_SQL} PRAGMA application_id = ${APPLICATION_ID};`);
    });
  }
  for (const migration of migrations.filter((m) => m.id > applied.length)) {
    transaction(db, () => {
      db.exec(migration.sql);
      db.prepare(H.controlAdd).run(migration.id, migration.name, migrationChecksum(migration));
      db.exec(`PRAGMA user_version = ${migration.id}`);
      if (migration.id === 1) db.prepare(H.metaSet).run("lineage", randomUUID());
    });
  }
}

/** Reads SQLite header bytes directly so checking version never creates -wal/-shm sidecars. */
export function headerVersion(file: string): { userVersion: number; applicationId: number } {
  const header = Buffer.alloc(100);
  const fd = fs.openSync(file, "r");
  try {
    if (fs.readSync(fd, header, 0, 100, 0) < 100 || header.toString("latin1", 0, 15) !== "SQLite format 3") {
      throw new HermesStage0Error("HERMES_NOT_A_DATABASE");
    }
  } finally {
    fs.closeSync(fd);
  }
  return { userVersion: header.readUInt32BE(60), applicationId: header.readUInt32BE(68) };
}

export function acquireWriter(dir: string): () => void {
  const lock = new DatabaseSync(path.join(dir, LOCK_FILE));
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
  } catch {
    lock.close();
    throw new HermesStage0Error("HERMES_WRITER_BUSY");
  }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try {
      lock.exec("ROLLBACK");
    } finally {
      lock.close();
    }
  };
}

export interface HermesHandle {
  readonly db: DatabaseSync;
  readonly file: string;
  readonly close: () => void;
}

export function openHermes(
  dir: string,
  migrations: ReadonlyArray<HermesMigration> = HERMES_MIGRATIONS,
): HermesHandle {
  const file = path.join(dir, HERMES_FILE);
  if (fs.existsSync(file)) {
    const { userVersion, applicationId } = headerVersion(file);
    if (applicationId !== APPLICATION_ID) throw new HermesStage0Error("HERMES_NOT_A_DATABASE");
    if (userVersion > migrations.at(-1)!.id) throw new HermesStage0Error("HERMES_VERSION_NEWER");
  }
  const release = acquireWriter(dir);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec(
      "PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
    );
    migrate(db, migrations);
  } catch (error) {
    db?.close();
    release();
    throw error;
  }
  const opened = db;
  let closed = false;
  return {
    db: opened,
    file,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        opened.close();
      } finally {
        release();
      }
    },
  };
}

export type HermesStartResult =
  | ({ readonly available: true } & HermesHandle)
  | { readonly available: false; readonly reason: string };

/** Failure-isolated startup wrapper: Hermes failure never crashes T3 host startup. */
export function startHermes(
  dir: string,
  migrations: ReadonlyArray<HermesMigration> = HERMES_MIGRATIONS,
): HermesStartResult {
  try {
    return { available: true, ...openHermes(dir, migrations) };
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { available: false, reason: code ?? "HERMES_MIGRATION_FAILED" };
  }
}

export function withHermes<T>(
  dir: string,
  use: (db: DatabaseSync, file: string) => T,
  migrations: ReadonlyArray<HermesMigration> = HERMES_MIGRATIONS,
): T {
  const hermes = openHermes(dir, migrations);
  try {
    return use(hermes.db, hermes.file);
  } finally {
    hermes.close();
  }
}

export const lineageOf = (db: DatabaseSync): string =>
  String((db.prepare(H.metaGet).get("lineage") as { value: string }).value);

export interface RenameCommand {
  readonly projectId: string;
  readonly subject: string;
  readonly key: string;
  readonly title: string;
  readonly expectedRevision: number;
  readonly lineage: string;
}

export function renameProject(
  db: DatabaseSync,
  command: RenameCommand,
): { revision: number; replayed: boolean } {
  return transaction(db, () => {
    const { projectId, subject, key, title, expectedRevision, lineage } = command;
    if (lineage !== lineageOf(db)) throw new HermesStage0Error("STALE_LINEAGE");
    const project = db.prepare(H.projectGet).get(projectId) as
      | { id: string; title: string; revision: number }
      | undefined;
    if (!project) throw new HermesStage0Error("PROJECT_NOT_FOUND");
    const hash = sha256(canonical({ title, expectedRevision }));
    const previous = db.prepare(H.idemGet).get(projectId, subject, "project.rename", key) as
      | { content_hash: string; result: string }
      | undefined;
    if (previous) {
      if (previous.content_hash !== hash) throw new HermesStage0Error("IDEMPOTENCY_CONFLICT");
      return { ...(JSON.parse(previous.result) as { revision: number }), replayed: true };
    }
    if (project.revision !== expectedRevision) throw new HermesStage0Error("REVISION_CONFLICT");
    db.prepare(H.projectSet).run(title, projectId);
    db.prepare(H.eventAdd).run(projectId, "project.renamed", canonical({ title }));
    const result = { revision: expectedRevision + 1 };
    db.prepare(H.idemAdd).run(projectId, subject, "project.rename", key, hash, JSON.stringify(result));
    return { ...result, replayed: false };
  });
}

export function seedHermes(db: DatabaseSync): void {
  transaction(db, () => {
    db.prepare(H.projectAdd).run("hp-1", "Projeto sintético");
    db.prepare(H.nodeAdd).run("hp-1", "hn-1", null, "Grupo sintético");
    db.prepare(H.nodeAdd).run("hp-1", "hn-2", "hn-1", "Atividade sintética");
  });
}

export function addLink(db: DatabaseSync, id: string, threadId: string, environmentId = "env-synthetic"): void {
  db.prepare(H.linkAdd).run("hp-1", id, "hn-2", environmentId, threadId, "t3.thread");
}

export interface LinkRow {
  project_id: string;
  id: string;
  external_id: string;
  provenance: string;
  status: "active" | "orphan" | "unavailable";
  last_known: "active" | "orphan";
}

export function reconcile(
  db: DatabaseSync,
  exists: (externalId: string) => boolean,
): { changed: number; links: Array<LinkRow> } {
  let changed = 0;
  for (const link of plain<LinkRow>(db.prepare(H.linkAll).all())) {
    let status: LinkRow["status"];
    let lastKnown: LinkRow["last_known"];
    try {
      status = lastKnown = exists(link.external_id) ? "active" : "orphan";
    } catch {
      status = "unavailable";
      lastKnown = link.last_known;
    }
    if (status === link.status && lastKnown === link.last_known) continue;
    transaction(db, () => {
      db.prepare(H.linkSet).run(status, lastKnown, link.project_id, link.id);
      db.prepare(H.eventAdd).run(
        link.project_id,
        "link.status",
        canonical({ link: link.id, from: link.status, to: status }),
      );
    });
    changed++;
  }
  return { changed, links: plain<LinkRow>(db.prepare(H.linkAll).all()) };
}

export const cursorOf = (db: DatabaseSync, stream = "synthetic-runs"): number =>
  Number(
    (db.prepare(H.cursorGet).get("hp-1", stream) as { last_sequence: number } | undefined)
      ?.last_sequence ?? 0,
  );

export function ingest(
  db: DatabaseSync,
  events: ReadonlyArray<{ readonly sequence: number; readonly payload: Record<string, unknown> }>,
  stream = "synthetic-runs",
): number {
  let inserted = 0;
  for (const event of events) {
    transaction(db, () => {
      const hash = sha256(canonical(event.payload));
      const added = Number(
        db.prepare(H.evidenceAdd).run("hp-1", stream, event.sequence, "hn-2", hash).changes,
      );
      if (added) {
        db.prepare(H.eventAdd).run("hp-1", "evidence.candidate", canonical({ stream, sequence: event.sequence }));
      } else {
        const existing = db.prepare(H.evidenceGet).get("hp-1", stream, event.sequence) as {
          content_hash: string;
        };
        if (existing.content_hash !== hash) throw new HermesStage0Error("EVENT_CONTENT_CONFLICT");
      }
      inserted += added;
      let cursor = cursorOf(db, stream);
      while (db.prepare(H.evidenceGet).get("hp-1", stream, cursor + 1)) cursor++;
      db.prepare(H.cursorSet).run("hp-1", stream, cursor);
    });
  }
  return inserted;
}

export interface BackupManifest {
  readonly sha256: string;
  readonly version: number;
  readonly counts: Record<string, number>;
}

export function backupHermes(db: DatabaseSync, target: string): BackupManifest {
  db.prepare("VACUUM INTO ?").run(target);
  return withDb(
    target,
    (copy) => ({
      sha256: fileHash(target),
      version: Number((copy.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
      counts: counts(copy),
    }),
    { readOnly: true },
  );
}

export function verifyBackup(
  file: string,
  manifest: BackupManifest,
  migrations: ReadonlyArray<HermesMigration> = HERMES_MIGRATIONS,
): void {
  if (fileHash(file) !== manifest.sha256) throw new HermesStage0Error("BACKUP_HASH_MISMATCH");
  const { userVersion, applicationId } = headerVersion(file);
  if (applicationId !== APPLICATION_ID) throw new HermesStage0Error("HERMES_NOT_A_DATABASE");
  if (userVersion > migrations.at(-1)!.id) throw new HermesStage0Error("HERMES_VERSION_NEWER");
  withDb(
    file,
    (db) => {
      if (integrity(db) !== "ok") throw new HermesStage0Error("BACKUP_CORRUPT");
      checkHistory(plain<ControlRow>(db.prepare(H.controlRows).all()), migrations);
      assert.deepEqual(counts(db), manifest.counts, "contagens do backup");
    },
    { readOnly: true },
  );
}

export function restoreHermes(dir: string, backup: string, manifest: BackupManifest): string {
  const file = path.join(dir, HERMES_FILE);
  const release = acquireWriter(dir);
  try {
    verifyBackup(backup, manifest);
    const wal = `${file}-wal`;
    if (fs.existsSync(wal) && fs.statSync(wal).size > 0) {
      throw new HermesStage0Error("HERMES_NOT_STOPPED");
    }
    const previous = `${file}.before-restore`;
    const incoming = `${file}.incoming`;
    fs.copyFileSync(file, previous, fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(backup, incoming, fs.constants.COPYFILE_EXCL);
    withDb(incoming, (db) => {
      db.prepare(H.metaSet).run("lineage", randomUUID());
    });
    fs.renameSync(incoming, file);
    return previous;
  } finally {
    release();
  }
}

export function exportLogicalJson(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  return Object.fromEntries(
    ["meta", "projects", "nodes", "links", "events"].map((name) => [
      name,
      plain<Record<string, unknown>>(db.prepare(`SELECT * FROM ${name}`).all()),
    ]),
  );
}

export function importLogicalJson(
  db: DatabaseSync,
  exported: Record<string, Array<Record<string, unknown>>>,
): void {
  transaction(db, () => {
    db.exec("PRAGMA defer_foreign_keys = ON; DELETE FROM meta;");
    for (const [table, rows] of Object.entries(exported)) {
      for (const row of rows) {
        const columns = Object.keys(row);
        db.prepare(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ).run(...(Object.values(row) as Array<string | number | null>));
      }
    }
  });
}

export const realT3ThreadLookup = (t3DbPath: string) => (threadId: string): boolean => {
  if (!fs.existsSync(t3DbPath)) throw new Error("fonte T3 indisponível");
  return withDb(
    t3DbPath,
    (db) =>
      Boolean(
        db
          .prepare(
            "SELECT 1 AS found FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL",
          )
          .get(threadId),
      ),
    { readOnly: true },
  );
};

export function createSanitizer(paths: Record<string, string> = {}): (text: string) => string {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {
    // no named user
  }
  const rules: Array<[RegExp, string]> = Object.entries({ ...paths, "<HOME>": os.homedir() })
    .filter(([, value]) => Boolean(value))
    .flatMap(([label, value]) =>
      [...new Set([value, value.replaceAll("\\", "/"), value.replaceAll("\\", "\\\\")])].map(
        (text) => [text, label] as const,
      ),
    )
    .sort((a, b) => b[0].length - a[0].length)
    .map(([text, label]) => [new RegExp(escape(text), "gi"), label]);
  for (const [label, text] of [
    ["<LOCAL_HOST>", os.hostname()],
    ["<USER>", user],
  ] as const) {
    if (text && text.length >= 3) {
      rules.push([new RegExp(`(?<![\\w-])${escape(text)}(?![\\w-])`, "gi"), label]);
    }
  }
  rules.push([/[\w.+-]+@(?!(?:local\.invalid)\b)[\w-]+\.[\w.-]+/gi, "<EMAIL>"]);
  rules.push([/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "<TOKEN>"]);
  return (text: string) => rules.reduce((out, [pattern, label]) => out.replace(pattern, label), String(text));
}

export function rmDirSafe(dir: string): void {
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}

export function writeReportFiles(
  outDir: string,
  jsonName: string,
  logName: string,
  report: unknown,
  lines: ReadonlyArray<string>,
  sanitize: (text: string) => string,
): void {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonText = `${sanitize(JSON.stringify(report, null, 2))}\n`;
  const logText = `${lines.map(sanitize).join("\n")}\n`;
  fs.writeFileSync(path.join(outDir, jsonName), jsonText, "utf8");
  fs.writeFileSync(path.join(outDir, logName), logText, "utf8");
}
