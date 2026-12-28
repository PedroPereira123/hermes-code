// oxlint-disable effecttsgo/node-builtin-import -- The version check reads the raw file header before SQLite may touch it.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

export const CURRENT_SCHEMA_VERSION = 6;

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

function userVersionOf(header: Buffer): number {
  if (header.length < HEADER_BYTES || header.toString("latin1", 0, MAGIC.length) !== MAGIC) {
    throw new HermesCorruptDatabaseError();
  }
  return header.readUInt32BE(USER_VERSION_OFFSET);
}

/**
 * Reads the version from the header of a file, because opening the file could already write to it,
 * or of a database that is in memory.
 */
export function readSqliteUserVersion(database: string | Buffer): number | null {
  if (typeof database !== "string") return userVersionOf(database);
  const dbPath = database;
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
  return userVersionOf(header);
}

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_MAGIC_LITTLE_ENDIAN = 0x377f0682;
const WAL_MAGIC_BIG_ENDIAN = 0x377f0683;

type WalChecksum = readonly [first: number, second: number];

/** The checksum of SQLite, which continues from the one before. The magic names the word order. */
function walChecksum(bytes: Buffer, bigEndian: boolean, [first, second]: WalChecksum): WalChecksum {
  let s1 = first;
  let s2 = second;
  for (let at = 0; at < bytes.length; at += 8) {
    s1 = (s1 + (bigEndian ? bytes.readUInt32BE(at) : bytes.readUInt32LE(at)) + s2) >>> 0;
    s2 = (s2 + (bigEndian ? bytes.readUInt32BE(at + 4) : bytes.readUInt32LE(at + 4)) + s1) >>> 0;
  }
  return [s1, s2];
}

/** Whatever the word order of the sum, the sum itself is stored in big-endian. */
const holdsChecksum = (bytes: Buffer, at: number, [first, second]: WalChecksum): boolean =>
  bytes.readUInt32BE(at) === first && bytes.readUInt32BE(at + 4) === second;

/**
 * Reads the version that the newest committed header in the WAL holds, or `null` without one. It
 * reads plain bytes, because opening the database would create side files and recover the WAL. Like
 * that recovery, it stops at the first frame whose checksum does not hold.
 */
export function readSqliteWalUserVersion(dbPath: string): number | null {
  const walPath = `${dbPath}-wal`;
  if (!NodeFS.existsSync(walPath)) return null;
  const file = NodeFS.openSync(walPath, "r");
  try {
    const header = Buffer.alloc(WAL_HEADER_BYTES);
    if (NodeFS.readSync(file, header, 0, WAL_HEADER_BYTES, 0) < WAL_HEADER_BYTES) return null;
    const pageSize = header.readUInt32BE(8);
    const validPageSize =
      pageSize >= 512 && pageSize <= 65_536 && (pageSize & (pageSize - 1)) === 0;
    const magic = header.readUInt32BE(0);
    const bigEndian = magic === WAL_MAGIC_BIG_ENDIAN;
    if ((!bigEndian && magic !== WAL_MAGIC_LITTLE_ENDIAN) || !validPageSize) return null;
    let checksum = walChecksum(header.subarray(0, 24), bigEndian, [0, 0]);
    if (!holdsChecksum(header, 24, checksum)) return null;

    const salts = header.subarray(16, 24);
    const { size } = NodeFS.fstatSync(file);
    const frameSize = WAL_FRAME_HEADER_BYTES + pageSize;
    const frame = Buffer.alloc(frameSize);
    let written: number | null = null;
    let committed: number | null = null;
    for (let at = WAL_HEADER_BYTES; at + frameSize <= size; at += frameSize) {
      if (NodeFS.readSync(file, frame, 0, frame.length, at) < frame.length) break;
      // Frames of an earlier WAL generation keep their old salts, and SQLite stops there as well.
      if (!frame.subarray(8, 16).equals(salts)) break;
      const page = frame.subarray(WAL_FRAME_HEADER_BYTES);
      checksum = walChecksum(frame.subarray(0, 8), bigEndian, checksum);
      checksum = walChecksum(page, bigEndian, checksum);
      if (!holdsChecksum(frame, 16, checksum)) break;
      if (frame.readUInt32BE(0) === 1 && page.toString("latin1", 0, MAGIC.length) === MAGIC) {
        written = page.readUInt32BE(USER_VERSION_OFFSET);
      }
      // Only the last frame of a transaction holds a database size. SQLite drops what follows it.
      if (frame.readUInt32BE(4) !== 0) committed = written;
    }
    return committed;
  } finally {
    NodeFS.closeSync(file);
  }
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
// A published migration never changes: its checksum is stored in every database it ran on.
const V2 = recordTable("hermes_briefing_manifests");

// No foreign key: a row says that a message may be on its way, and only its own send may remove it.
const V3 = `
CREATE TABLE hermes_briefing_dispatches (
  project_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  dispatch_key TEXT NOT NULL,
  lineage_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, subject, operation, idempotency_key)
);`;

const V4 = `${recordTable("hermes_t3_links")}${recordTable("hermes_handoff_checkpoints")}`;

// Evidence, runtime policy, provider capabilities, and interrupted approvals. V1–V4 stay literal.
const V5 = `${recordTable("hermes_git_evidence")}${recordTable("hermes_ci_evidence")}${recordTable("hermes_terminal_evidence")}${recordTable("hermes_runtime_policies")}${recordTable("hermes_provider_capabilities")}${recordTable("hermes_interrupted_approvals")}`;

// Authorized outside sources and what was seen of them, never their content. V1–V5 stay literal.
const V6 = `${recordTable("hermes_memory_sources")}${recordTable("hermes_source_observations")}`;

const MIGRATIONS = [
  { version: 1, name: "initial", sql: V1 },
  { version: 2, name: "briefing_manifests", sql: V2 },
  { version: 3, name: "briefing_dispatches", sql: V3 },
  { version: 4, name: "t3_links_and_handoffs", sql: V4 },
  { version: 5, name: "t4_evidence_and_governance", sql: V5 },
  { version: 6, name: "t5_memory_sources", sql: V6 },
].map((migration) => ({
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
  // The files were checked before they were opened. This asks SQLite itself, as a second defense.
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
