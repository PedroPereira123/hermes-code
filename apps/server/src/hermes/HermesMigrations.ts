// oxlint-disable effecttsgo/node-builtin-import -- The version check reads the raw file header before SQLite may touch it.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

export const CURRENT_SCHEMA_VERSION = 1;

export class HermesCorruptDatabaseError extends Schema.TaggedError<HermesCorruptDatabaseError>()(
  "HermesCorruptDatabaseError",
  {},
) {
  override get message(): string {
    return "The Hermes file is not a readable SQLite database. It was left unchanged.";
  }
}

export class HermesNewerSchemaError extends Schema.TaggedError<HermesNewerSchemaError>()(
  "HermesNewerSchemaError",
  { found: Schema.Number, supported: Schema.Number },
) {
  override get message(): string {
    return `The Hermes database uses schema ${this.found}, but this server supports up to ${this.supported}. It was left unchanged.`;
  }
}

export class HermesMigrationError extends Schema.TaggedError<HermesMigrationError>()(
  "HermesMigrationError",
  {
    version: Schema.Number,
    reason: Schema.Literals(["failed", "injected_failure", "checksum_mismatch", "unknown_history"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Hermes migration ${this.version} was refused: ${this.reason}.`;
  }
}

const isMigrationError = Schema.is(HermesMigrationError);

const HEADER_BYTES = 100;
const USER_VERSION_OFFSET = 60;
const MAGIC = "SQLite format 3\0";

/** Reads the version from the file header, because opening the file could already write to it. */
export function readSqliteUserVersion(dbPath: string): number | null {
  if (!NodeFS.existsSync(dbPath)) return null;
  const header = Buffer.alloc(HEADER_BYTES);
  const file = NodeFS.openSync(dbPath, "r");
  try {
    if (NodeFS.readSync(file, header, 0, HEADER_BYTES, 0) < HEADER_BYTES) {
      throw new HermesCorruptDatabaseError();
    }
  } finally {
    NodeFS.closeSync(file);
  }
  if (header.toString("latin1", 0, MAGIC.length) !== MAGIC) throw new HermesCorruptDatabaseError();
  return header.readUInt32BE(USER_VERSION_OFFSET);
}

export function assertSupportedSchema(userVersion: number | null): void {
  if (userVersion !== null && userVersion > CURRENT_SCHEMA_VERSION) {
    throw new HermesNewerSchemaError({ found: userVersion, supported: CURRENT_SCHEMA_VERSION });
  }
}

const recordTable = (name: string) => `
CREATE TABLE ${name} (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id) REFERENCES hermes_projects(id) ON DELETE CASCADE
);`;

const V1 = `
CREATE TABLE hermes_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE hermes_projects (
  id TEXT PRIMARY KEY,
  lineage_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  link_state TEXT NOT NULL CHECK (link_state IN ('active', 'orphan', 'unavailable')),
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
${[
  "hermes_nodes",
  "hermes_milestones",
  "hermes_approvals",
  "hermes_decisions",
  "hermes_evidence",
  "hermes_snapshots",
]
  .map(recordTable)
  .join("")}
CREATE TABLE hermes_dependencies (
  project_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  source TEXT NOT NULL,
  revision INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (project_id, from_id, to_id, source),
  FOREIGN KEY (project_id) REFERENCES hermes_projects(id) ON DELETE CASCADE
);
CREATE TABLE hermes_links (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  environment TEXT NOT NULL,
  external_id TEXT NOT NULL,
  provenance TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'orphan', 'unavailable')),
  last_known_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id) REFERENCES hermes_projects(id) ON DELETE CASCADE
);
CREATE TABLE hermes_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  UNIQUE (project_id, id)
);
CREATE TRIGGER hermes_events_no_update BEFORE UPDATE ON hermes_events
BEGIN SELECT RAISE(ABORT, 'hermes_events is append-only'); END;
CREATE TRIGGER hermes_events_no_delete BEFORE DELETE ON hermes_events
BEGIN SELECT RAISE(ABORT, 'hermes_events is append-only'); END;
CREATE TABLE hermes_idempotency (
  project_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  lineage_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (project_id, subject, operation, idempotency_key)
);
CREATE TABLE hermes_delivery_lineage (
  project_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  delivery_content_hash TEXT NOT NULL,
  delivery_revision TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (project_id, node_id, sequence)
);
CREATE TABLE hermes_ingestion_checkpoints (
  stream_id TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);`;

const CONTROL_TABLE = `
CREATE TABLE IF NOT EXISTS hermes_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);`;

// A published migration never changes: its checksum is stored in every database that ran it.
const MIGRATIONS = [{ version: 1, name: "initial", sql: V1 }].map((migration) => ({
  ...migration,
  checksum: NodeCrypto.createHash("sha256")
    .update(`${migration.version}\n${migration.name}\n${migration.sql}`)
    .digest("hex"),
}));

export interface HermesMigrationOptions {
  readonly nowIso: string;
  /** Fails this migration right before its commit, to prove that it leaves nothing behind. */
  readonly failAtMigration?: number | undefined;
}

function appliedVersions(db: NodeSqlite.DatabaseSync): number {
  const control = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hermes_migrations'")
    .get();
  const rows = control
    ? db.prepare("SELECT version, checksum FROM hermes_migrations ORDER BY version").all()
    : [];
  for (const [index, row] of rows.entries()) {
    const known = MIGRATIONS[index];
    const version = Number(row.version);
    if (known?.version !== version) {
      throw new HermesMigrationError({ version, reason: "unknown_history" });
    }
    if (known.checksum !== row.checksum) {
      throw new HermesMigrationError({ version, reason: "checksum_mismatch" });
    }
  }
  return rows.length;
}

/** Each migration commits whole or not at all, together with its version and its checksum. */
export function runHermesMigrations(
  db: NodeSqlite.DatabaseSync,
  { nowIso, failAtMigration }: HermesMigrationOptions,
): void {
  // After a crash, the newest header may still be in the WAL, where the first check cannot see it.
  const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  assertSupportedSchema(userVersion);
  const applied = appliedVersions(db);
  if (applied !== userVersion) {
    throw new HermesMigrationError({ version: userVersion, reason: "unknown_history" });
  }
  for (const { version, name, sql, checksum } of MIGRATIONS.slice(applied)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(CONTROL_TABLE);
      db.exec(sql);
      db.prepare(
        "INSERT INTO hermes_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(version, name, checksum, nowIso);
      db.exec(`PRAGMA user_version = ${version}`);
      if (failAtMigration === version) {
        throw new HermesMigrationError({ version, reason: "injected_failure" });
      }
      db.exec("COMMIT");
    } catch (cause) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw isMigrationError(cause)
        ? cause
        : new HermesMigrationError({ version, reason: "failed", cause });
    }
  }
}
