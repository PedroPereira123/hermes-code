// oxlint-disable effecttsgo/node-builtin-import -- Hermes owns native SQLite files and swaps them whole on a restore.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { HermesBackupManifest, type HermesRestoreReport } from "@t3tools/contracts/hermesDomain";
import { canonicalizeJson } from "@t3tools/hermes-core/canonical";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  decryptHermesBackup,
  decryptHermesBackupFile,
  encryptHermesBackup,
  encryptHermesBackupFile,
  publishHermesBackup,
} from "./HermesBackupCrypto.ts";
import {
  isPassphraseOfFolder,
  isProtectedMode,
  openingPassphrase,
  sealingPassphrase,
} from "./HermesBackupProtection.ts";
import {
  CURRENT_SCHEMA_VERSION,
  assertSupportedSchema,
  readSqliteUserVersion,
  readSqliteWalUserVersion,
  runHermesMigrations,
  type HermesMigrationOptions,
} from "./HermesMigrations.ts";
import { acquireHermesWriterLock, type HermesWriterLock } from "./HermesWriterLock.ts";

type BackupManifest = typeof HermesBackupManifest.Type;
type RestoreReport = typeof HermesRestoreReport.Type;
export type HermesLinkState = "active" | "orphan" | "unavailable";

export class HermesCloseError extends Schema.TaggedError<HermesCloseError>()("HermesCloseError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The Hermes database did not close, so its writer lock stays held until exit.";
  }
}

export class HermesBackupNotFoundError extends Schema.TaggedError<HermesBackupNotFoundError>()(
  "HermesBackupNotFoundError",
  {},
) {
  override get message(): string {
    return "No readable Hermes backup has this identifier.";
  }
}

export class HermesInvalidBackupError extends Schema.TaggedError<HermesInvalidBackupError>()(
  "HermesInvalidBackupError",
  { problems: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The Hermes backup was refused: ${this.problems.join(", ")}.`;
  }
}

const isCloseError = Schema.is(HermesCloseError);

/** Decides before anything is written whether a new copy is encrypted, in the clear, or refused. */
function requireSealing(paths: HermesPaths): string | undefined {
  const passphrase = sealingPassphrase();
  if (typeof passphrase === "object") {
    throw new HermesInvalidBackupError({ problems: [passphrase.problem] });
  }
  if (
    passphrase !== undefined &&
    isProtectedMode() &&
    !isPassphraseOfFolder(paths.backups, passphrase)
  ) {
    throw new HermesInvalidBackupError({ problems: ["passphrase_changed"] });
  }
  return passphrase;
}

/** A link as stored, with the last state in which its target was seen. */
interface HermesStoredLink {
  readonly projectId: string;
  readonly id: string;
  readonly environment: string;
  readonly externalId: string;
  readonly provenance: string;
  readonly state: HermesLinkState;
  readonly lastKnownJson: string;
  readonly revision: number;
}

/** `unavailable` means that the target could not be checked, which never makes it an orphan. */
export type ReconcileLinks = (link: HermesStoredLink) => HermesLinkState;

interface LinkAnswer {
  readonly link: HermesStoredLink;
  readonly state: HermesLinkState;
}

/** The record of a restore, which commits together with the project that it brings back. */
interface RestoreAudit {
  /** Only for tests: a failure here must leave the project as it was before the restore. */
  readonly onBeforeAudit?: (() => void) | undefined;
  /** Writes the event and the retry record, and returns the report that the client receives. */
  readonly record: (report: RestoreReport) => RestoreReport;
}

interface HermesPaths {
  readonly database: string;
  readonly backups: string;
}

interface BackupVerification {
  readonly manifest: BackupManifest;
  readonly valid: boolean;
  readonly problems: ReadonlyArray<string>;
}

export interface HermesDatabase {
  /** Changes on a restore, so it must be read again for every transaction. */
  readonly db: NodeSqlite.DatabaseSync;
  readonly paths: HermesPaths;
  readonly lock: HermesWriterLock;
  /** Returns whether the database closed cleanly, and so whether the writer lock was freed. */
  close(): boolean;
  createBackup(projectId: string, backupId: string, nowIso: string): BackupManifest;
  verifyBackup(projectId: string, backupId: string): BackupVerification;
  /**
   * Replaces this project alone, in one transaction with its links and its audit. Every other
   * project keeps its data, revision, and lineage.
   */
  restoreBackupInPlace(
    projectId: string,
    backupId: string,
    nowIso: string,
    reconcileLinks?: ReconcileLinks,
    audit?: RestoreAudit,
  ): RestoreReport;
}

const REQUIRED_TABLES = ["hermes_meta", "hermes_projects", "hermes_events", "hermes_migrations"];
const COUNTED_TABLES = {
  nodes: "hermes_nodes",
  dependencies: "hermes_dependencies",
  milestones: "hermes_milestones",
  approvals: "hermes_approvals",
  decisions: "hermes_decisions",
  evidence: "hermes_evidence",
  snapshots: "hermes_snapshots",
  links: "hermes_links",
  events: "hermes_events",
  briefingManifests: "hermes_briefing_manifests",
  t3Links: "hermes_t3_links",
  handoffCheckpoints: "hermes_handoff_checkpoints",
  gitEvidence: "hermes_git_evidence",
  ciEvidence: "hermes_ci_evidence",
  terminalEvidence: "hermes_terminal_evidence",
  runtimePolicies: "hermes_runtime_policies",
  providerCapabilities: "hermes_provider_capabilities",
  interruptedApprovals: "hermes_interrupted_approvals",
  memorySources: "hermes_memory_sources",
  sourceObservations: "hermes_source_observations",
};
/**
 * What a restore replaces. The pending briefing dispatches stay out, because no backup knows what
 * is on its way right now.
 */
const REPLACED_TABLES = [
  "hermes_nodes",
  "hermes_dependencies",
  "hermes_milestones",
  "hermes_approvals",
  "hermes_decisions",
  "hermes_evidence",
  "hermes_snapshots",
  "hermes_links",
  "hermes_delivery_lineage",
  "hermes_briefing_manifests",
  "hermes_t3_links",
  "hermes_handoff_checkpoints",
  "hermes_git_evidence",
  "hermes_ci_evidence",
  "hermes_terminal_evidence",
  "hermes_runtime_policies",
  "hermes_provider_capabilities",
  "hermes_interrupted_approvals",
  "hermes_memory_sources",
];
/**
 * What is written once and never changed. A restore only adds the ones that are missing, so every
 * read that an event names is still there.
 */
const APPENDED_TABLES = ["hermes_events", "hermes_source_observations"];
/** What SQLite keeps next to a database, and applies to it when it opens the file. */
const SIDE_FILES = ["-wal", "-shm"];
const SAFE_BACKUP_ID = /^[A-Za-z0-9._-]{1,200}$/;

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toType(HermesBackupManifest)),
);

export const newLineageId = (): string => `lin-${NodeCrypto.randomBytes(16).toString("hex")}`;
/**
 * An encrypted backup is only ever opened in memory. One in the clear is a file for an older Node,
 * which cannot open an image.
 */
type BackupCopy = string | Buffer;

const sha256Of = (copy: BackupCopy) =>
  NodeCrypto.createHash("sha256")
    .update(typeof copy === "string" ? NodeFS.readFileSync(copy) : copy)
    .digest("hex");

// The types of Node do not have these methods yet.
type InMemory = NodeSqlite.DatabaseSync & {
  readonly serialize?: () => Uint8Array;
  readonly deserialize?: (image: Uint8Array) => void;
};

const opensImages = () => "deserialize" in NodeSqlite.DatabaseSync.prototype;

function openCopy(copy: BackupCopy): InMemory {
  if (typeof copy === "string") return new NodeSqlite.DatabaseSync(copy, { readOnly: true });
  const db: InMemory = new NodeSqlite.DatabaseSync(":memory:");
  try {
    if (db.deserialize === undefined) {
      throw new HermesInvalidBackupError({ problems: ["runtime_too_old"] });
    }
    // Two bytes of the header ask for a log, which a database in memory cannot have.
    const image = Buffer.from(copy).fill(1, 18, 20);
    // Sorting and VACUUM would otherwise spill rows into a temporary file.
    db.exec("PRAGMA temp_store = MEMORY");
    db.deserialize(image);
    return db;
  } catch (cause) {
    db.close();
    throw cause;
  }
}

/** The same content as `VACUUM INTO`, without what was deleted, and without a file. */
function vacuumInMemory(live: InMemory): Buffer {
  if (live.serialize === undefined) {
    throw new HermesInvalidBackupError({ problems: ["runtime_too_old"] });
  }
  const db = openCopy(Buffer.from(live.serialize()));
  try {
    db.exec("VACUUM");
    return Buffer.from(db.serialize!());
  } finally {
    db.close();
  }
}

const pathsOf = (stateDir: string): HermesPaths => ({
  database: NodePath.join(stateDir, "hermes.sqlite"),
  backups: NodePath.join(stateDir, "hermes-backups"),
});

function backupPaths(paths: HermesPaths, backupId: string) {
  if (!SAFE_BACKUP_ID.test(backupId) || backupId.includes("..")) {
    throw new HermesBackupNotFoundError();
  }
  return {
    database: NodePath.join(paths.backups, `${backupId}.sqlite`),
    manifest: NodePath.join(paths.backups, `${backupId}.manifest.json`),
  };
}

const metaValue = (db: NodeSqlite.DatabaseSync, key: string): string | undefined => {
  const value = db.prepare("SELECT value FROM hermes_meta WHERE key = ?").get(key)?.value;
  return typeof value === "string" ? value : undefined;
};

function setMeta(db: NodeSqlite.DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO hermes_meta (key, value) VALUES (?, ?)").run(key, value);
}

function inTransaction<T>(db: NodeSqlite.DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw cause;
  }
}

function closeDatabase(db: NodeSqlite.DatabaseSync): void {
  try {
    db.close();
  } catch (cause) {
    throw new HermesCloseError({ cause });
  }
}

function closeAfterFailure(db: NodeSqlite.DatabaseSync, cause: unknown): never {
  closeDatabase(db);
  throw cause;
}

function openMigrated(paths: Pick<HermesPaths, "database">, options: HermesMigrationOptions) {
  const db = new NodeSqlite.DatabaseSync(paths.database);
  try {
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
    );
    runHermesMigrations(db, options);
    if (metaValue(db, "lineage_id") === undefined) {
      inTransaction(db, () => {
        setMeta(db, "lineage_id", newLineageId());
        setMeta(db, "created_at", options.nowIso);
      });
    }
    return db;
  } catch (cause) {
    return closeAfterFailure(db, cause);
  }
}

/** A backup keeps the schema it was made with, so an older one lacks the newest tables. */
function tableNames(db: NodeSqlite.DatabaseSync): ReadonlySet<unknown> {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  return new Set(tables.map((table) => table.name));
}

function projectSummary(db: NodeSqlite.DatabaseSync, projectId: string) {
  const row = db
    .prepare("SELECT lineage_id, revision FROM hermes_projects WHERE id = ?")
    .get(projectId);
  if (row === undefined) return undefined;
  const tables = tableNames(db);
  const records = Object.fromEntries(
    Object.entries(COUNTED_TABLES)
      .filter(([, table]) => tables.has(table))
      .map(([name, table]) => [
        name,
        Number(
          db.prepare(`SELECT count(*) AS total FROM ${table} WHERE project_id = ?`).get(projectId)
            ?.total,
        ),
      ]),
  );
  return { lineageId: String(row.lineage_id), revision: Number(row.revision), records };
}

const isIntact = (db: NodeSqlite.DatabaseSync) =>
  db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok" &&
  db.prepare("PRAGMA foreign_key_check").get() === undefined;

function createBackup(
  db: NodeSqlite.DatabaseSync,
  paths: HermesPaths,
  projectId: string,
  backupId: string,
  nowIso: string,
): BackupManifest {
  const target = backupPaths(paths, backupId);
  if (
    NodeFS.existsSync(target.database) ||
    NodeFS.existsSync(`${target.database}.enc`) ||
    NodeFS.existsSync(target.manifest)
  ) {
    throw new HermesInvalidBackupError({ problems: ["already_exists"] });
  }
  const passphrase = requireSealing(paths);
  NodeFS.mkdirSync(paths.backups, { recursive: true });
  try {
    const vacuum = `${target.database}.vacuum`;
    const encrypted = passphrase !== undefined;
    let inspected: BackupCopy = target.database;
    if (encrypted) {
      // On the disk, a crash would leave it in the clear in the folder that people copy elsewhere.
      inspected = vacuumInMemory(db);
      NodeFS.writeFileSync(vacuum, encryptHermesBackup(inspected, passphrase), { flag: "wx" });
      publishHermesBackup(vacuum, `${target.database}.enc`);
    } else {
      db.exec(`VACUUM INTO '${vacuum.replaceAll("'", "''")}'`);
      NodeFS.renameSync(vacuum, target.database);
    }
    const copy = openCopy(inspected);
    let summary: ReturnType<typeof projectSummary>;
    try {
      if (!isIntact(copy)) throw new HermesInvalidBackupError({ problems: ["integrity"] });
      summary = projectSummary(copy, projectId);
    } finally {
      copy.close();
    }
    if (summary === undefined) throw new HermesInvalidBackupError({ problems: ["no_project"] });
    const manifest = {
      backupId,
      projectId,
      ...summary,
      schemaVersion: readSqliteUserVersion(inspected) ?? 0,
      createdAt: nowIso,
      sha256: sha256Of(inspected),
    };
    if (encrypted) NodeFS.rmSync(vacuum, { force: true });
    NodeFS.writeFileSync(target.manifest, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    return manifest;
  } catch (cause) {
    NodeFS.rmSync(target.database, { force: true });
    NodeFS.rmSync(`${target.database}.vacuum`, { force: true });
    NodeFS.rmSync(`${target.database}.enc`, { force: true });
    NodeFS.rmSync(target.manifest, { force: true });
    throw cause;
  }
}

function contentProblems(copy: BackupCopy, manifest: BackupManifest): Array<string> {
  const problems: Array<string> = [];
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    const userVersion = readSqliteUserVersion(copy);
    if (userVersion !== manifest.schemaVersion) problems.push("schema_version_mismatch");
    assertSupportedSchema(userVersion);
    if (typeof copy === "string") assertSupportedSchema(readSqliteWalUserVersion(copy));
    db = openCopy(copy);
    if (!isIntact(db)) problems.push("integrity");
    const names = tableNames(db);
    if (REQUIRED_TABLES.some((table) => !names.has(table))) return [...problems, "missing_tables"];
    const { projectId, lineageId, revision, records } = manifest;
    const summary = projectSummary(db, projectId);
    if (summary === undefined) problems.push("no_project");
    else if (
      summary.lineageId !== lineageId ||
      summary.revision !== revision ||
      Object.keys(COUNTED_TABLES).some((name) => summary.records[name] !== records[name])
    ) {
      problems.push("manifest_mismatch");
    }
  } catch (cause) {
    const tag = cause instanceof Error && "_tag" in cause ? cause._tag : undefined;
    problems.push(tag === "HermesNewerSchemaError" ? "newer_schema" : "unreadable");
  } finally {
    db?.close();
  }
  return problems;
}

/** Reads only the backup and never the live database. `copy` is what the checks looked at. */
function inspectBackup(
  paths: HermesPaths,
  projectId: string | undefined,
  backupId: string,
): BackupVerification & { readonly copy: BackupCopy } {
  const target = backupPaths(paths, backupId);
  const manifest = NodeFS.existsSync(target.manifest)
    ? decodeManifest(NodeFS.readFileSync(target.manifest, "utf8"))
    : Option.none();
  if (Option.isNone(manifest)) throw new HermesBackupNotFoundError();
  const problems: Array<string> = [];
  if (manifest.value.backupId !== backupId) problems.push("other_backup");
  if (projectId !== undefined && manifest.value.projectId !== projectId) {
    problems.push("other_project");
  }
  const encrypted = `${target.database}.enc`;
  const isEncrypted = NodeFS.existsSync(encrypted);
  let inspected: BackupCopy = target.database;
  if (isEncrypted) {
    const passphrase = openingPassphrase();
    if (passphrase === undefined) problems.push("passphrase_missing");
    else {
      try {
        inspected = decryptHermesBackup(NodeFS.readFileSync(encrypted), passphrase);
      } catch {
        problems.push("unreadable");
      }
    }
  }
  if (typeof inspected === "string" && !NodeFS.existsSync(inspected)) {
    if (!isEncrypted) problems.push("missing_file");
  } else if (problems.length === 0) {
    // What passes the checks here is then what a restore applies, whatever happens to the file.
    if (typeof inspected === "string" && opensImages()) inspected = NodeFS.readFileSync(inspected);
    if (sha256Of(inspected) !== manifest.value.sha256) problems.push("sha256_mismatch");
    // The checksum covers the main file alone, so SQLite must not open it next to a foreign WAL.
    if (
      !isEncrypted &&
      SIDE_FILES.some((suffix) => NodeFS.existsSync(`${target.database}${suffix}`))
    ) {
      problems.push("unexpected_side_files");
    } else problems.push(...contentProblems(inspected, manifest.value));
  }
  return { manifest: manifest.value, valid: problems.length === 0, problems, copy: inspected };
}

function requireValidBackup(paths: HermesPaths, projectId: string | undefined, backupId: string) {
  const { manifest, valid, problems, copy } = inspectBackup(paths, projectId, backupId);
  if (!valid) throw new HermesInvalidBackupError({ problems });
  return { manifest, copy };
}

function projectLinkState(states: ReadonlyArray<HermesLinkState>): HermesLinkState {
  if (states.includes("unavailable")) return "unavailable";
  return states.length > 0 && states.every((state) => state === "orphan") ? "orphan" : "active";
}

/** The states of every link of a project, whether it points to a document or to a session. */
const storedLinkStates = (
  db: NodeSqlite.DatabaseSync,
  projectId: string,
): ReadonlyArray<HermesLinkState> =>
  db
    .prepare(
      `SELECT state FROM hermes_links WHERE project_id = ?
       UNION ALL SELECT json_extract(data_json, '$.state') FROM hermes_t3_links WHERE project_id = ?`,
    )
    .all(projectId, projectId)
    .map(({ state }) => String(state) as HermesLinkState);

/** Derives the state of a project from its links, inside the transaction that changed them. */
export function refreshProjectLinkState(db: NodeSqlite.DatabaseSync, projectId: string): void {
  db.prepare("UPDATE hermes_projects SET link_state = ? WHERE id = ?").run(
    projectLinkState(storedLinkStates(db, projectId)),
    projectId,
  );
}

type Row = Record<string, NodeSqlite.SQLOutputValue>;

/** The callback may ask outside, so every answer must be in before a write transaction starts. */
const askLinks = (rows: ReadonlyArray<Row>, reconcile: ReconcileLinks): Array<LinkAnswer> =>
  rows.map((row) => {
    const link = {
      projectId: String(row.project_id),
      id: String(row.id),
      environment: String(row.environment),
      externalId: String(row.external_id),
      provenance: String(row.provenance),
      state: String(row.state) as HermesLinkState,
      lastKnownJson: String(row.last_known_json),
      revision: Number(row.revision),
    };
    return { link, state: reconcile(link) };
  });

/** Writes only the changed states, inside the transaction of the caller. */
function applyLinkAnswers(
  db: NodeSqlite.DatabaseSync,
  answers: ReadonlyArray<LinkAnswer>,
  nowIso: string,
): number {
  let changed = 0;
  for (const [owner, group] of Map.groupBy(answers, ({ link }) => link.projectId)) {
    const moved = group.filter(({ link, state }) => link.state !== state);
    if (moved.length === 0) continue;
    changed += moved.length;
    const revision = db
      .prepare(
        "UPDATE hermes_projects SET revision = revision + 1, updated_at = ? WHERE id = ? RETURNING revision",
      )
      .get(nowIso, owner)?.revision;
    for (const { link, state } of moved) {
      db.prepare(
        "UPDATE hermes_links SET state = ?, revision = ?, updated_at = ? WHERE project_id = ? AND id = ?",
      ).run(state, Number(revision), nowIso, owner, link.id);
    }
    refreshProjectLinkState(db, owner);
  }
  return changed;
}

/** Safe to repeat over every project: what was last known about a link always stays. */
export function reconcileHermesLinks(
  db: NodeSqlite.DatabaseSync,
  reconcile: ReconcileLinks,
  nowIso: string,
): number {
  const rows = db.prepare("SELECT * FROM hermes_links ORDER BY project_id, id").all();
  const answers = askLinks(rows, reconcile);
  return inTransaction(db, () => applyLinkAnswers(db, answers, nowIso));
}

interface TableRows {
  readonly table: string;
  readonly rows: ReadonlyArray<Row>;
}
interface ProjectRows {
  readonly project: Row;
  readonly replaced: ReadonlyArray<TableRows>;
  readonly appended: ReadonlyArray<TableRows>;
  readonly links: ReadonlyArray<Row>;
}

/** Reads one project out of a backup that was already verified. */
function readProjectRows(copy: BackupCopy, projectId: string): ProjectRows {
  const db = openCopy(copy);
  try {
    const project = db.prepare("SELECT * FROM hermes_projects WHERE id = ?").get(projectId);
    if (project === undefined) throw new HermesInvalidBackupError({ problems: ["no_project"] });
    const tables = tableNames(db);
    // Lists show records in the order of their rows, and the sequence of an event is its row.
    const rowsOf = (table: string) =>
      db.prepare(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY rowid`).all(projectId);
    const read = (names: ReadonlyArray<string>) =>
      names.filter((table) => tables.has(table)).map((table) => ({ table, rows: rowsOf(table) }));
    return {
      project,
      replaced: read(REPLACED_TABLES),
      appended: read(APPENDED_TABLES),
      links: rowsOf("hermes_links"),
    };
  } finally {
    db.close();
  }
}

function insertRow(db: NodeSqlite.DatabaseSync, table: string, row: Row, insert = "INSERT"): void {
  const columns = Object.keys(row);
  const values = columns.map(() => "?").join(", ");
  db.prepare(`${insert} INTO ${table} (${columns.join(", ")}) VALUES (${values})`).run(
    ...Object.values(row),
  );
}

/** Puts the rows of one project back under a new lineage, inside the transaction of the caller. */
function replaceProject(
  db: NodeSqlite.DatabaseSync,
  projectId: string,
  { project, replaced, appended }: ProjectRows,
): string {
  const lineageId = newLineageId();
  for (const table of [...REPLACED_TABLES, "hermes_idempotency"]) {
    db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
  db.prepare(
    `INSERT INTO hermes_projects (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET lineage_id = excluded.lineage_id, revision = excluded.revision,
       link_state = excluded.link_state, data_json = excluded.data_json,
       created_at = excluded.created_at, updated_at = excluded.updated_at`,
  ).run(
    projectId,
    lineageId,
    project.revision ?? null,
    project.link_state ?? null,
    project.data_json ?? null,
    project.created_at ?? null,
    project.updated_at ?? null,
  );
  for (const { table, rows } of replaced) for (const row of rows) insertRow(db, table, row);
  for (const { table, rows } of appended) {
    // The sequence of an event belongs to the database it is in.
    for (const { seq: _seq, ...row } of rows) insertRow(db, table, row, "INSERT OR IGNORE");
  }
  return lineageId;
}

/**
 * A backup can hold an authorization that was revoked after it was made. So no source comes back
 * authorized from a restore, and a person has to allow it again.
 */
function suspendRestoredSources(
  db: NodeSqlite.DatabaseSync,
  nowIso: string,
  projectId?: string,
): void {
  const update = db.prepare(
    "UPDATE hermes_memory_sources SET data_json = ? WHERE project_id = ? AND id = ?",
  );
  for (const row of db
    .prepare("SELECT project_id, id, data_json FROM hermes_memory_sources")
    .all()) {
    if (projectId !== undefined && row.project_id !== projectId) continue;
    const source = JSON.parse(String(row.data_json)) as Record<string, unknown>;
    if (source.state === "revoked") continue;
    const suspended = {
      ...source,
      state: "revoked",
      reason: "restored_requires_authorization",
      revokedAt: nowIso,
      revokedBy: "Hermes",
      revokedAccount: "server",
    };
    update.run(canonicalizeJson(suspended), row.project_id ?? null, row.id ?? null);
  }
}

/** Counts the states as they are stored, so a link that nobody could ask keeps its last one. */
function linkReport(db: NodeSqlite.DatabaseSync, projectId: string) {
  const report = { active: 0, orphan: 0, unavailable: 0 };
  for (const state of storedLinkStates(db, projectId)) report[state] += 1;
  return report;
}

function restoreReport(
  db: NodeSqlite.DatabaseSync,
  { backupId, projectId }: BackupManifest,
  lineageId: string,
  previousLineageId: string,
  nowIso: string,
): RestoreReport {
  const restored = projectSummary(db, projectId);
  if (!restored) throw new HermesInvalidBackupError({ problems: ["no_project"] });
  const { revision, records } = restored;
  return {
    backupId,
    projectId,
    lineageId,
    previousLineageId,
    revision,
    restoredAt: nowIso,
    records,
    linkReport: linkReport(db, projectId),
  };
}

/** Requests prepared before a restore name the old lineage, so none of them can apply again. */
function rotateLineage(db: NodeSqlite.DatabaseSync, previousLineageId: string): string {
  const lineageId = newLineageId();
  inTransaction(db, () => {
    setMeta(db, "lineage_id", lineageId);
    setMeta(db, "previous_lineage_id", previousLineageId);
    db.prepare("UPDATE hermes_projects SET lineage_id = ?").run(lineageId);
    db.exec("DELETE FROM hermes_idempotency");
  });
  return lineageId;
}

/**
 * The main file comes last and gets its name once it is whole, so a copy that stopped halfway never
 * looks like a complete one.
 */
function copyDatabase(from: string, to: string): void {
  for (const suffix of SIDE_FILES) {
    if (NodeFS.existsSync(from + suffix)) NodeFS.copyFileSync(from + suffix, to + suffix);
    else NodeFS.rmSync(to + suffix, { force: true });
  }
  const staged = `${to}.parcial`;
  try {
    NodeFS.copyFileSync(from, staged);
    NodeFS.renameSync(staged, to);
  } finally {
    NodeFS.rmSync(staged, { force: true });
  }
}

type SavedCopyKind = "before-restore" | `before-migration-v${number}`;

/** Whether the log holds anything. SQLite would apply it to the file when it opens it. */
const hasLog = (database: string): boolean =>
  (NodeFS.statSync(`${database}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;

/** Tells apart two states of a database and its log. The log starts with random numbers. */
const pairChecksum = (database: string): string => {
  const hash = NodeCrypto.createHash("sha256");
  for (const suffix of ["", "-wal"]) hash.update(NodeFS.readFileSync(database + suffix));
  return hash.digest("hex").slice(0, 16);
};

/**
 * When a log belongs to the copy, the name has the checksum of both. Without that very log, the
 * main file would open well and lack the newest changes, and nothing else would tell. A name cannot
 * hold a colon on Windows.
 */
function savedCopyPath(paths: HermesPaths, kind: SavedCopyKind, nowIso: string): string {
  const parts = hasLog(paths.database) ? `${kind}-with-log-${pairChecksum(paths.database)}` : kind;
  const base = `${paths.database}.${parts}-${nowIso.replaceAll(":", "-")}`;
  let path = base;
  const taken = () =>
    ["", ".enc", "-wal", "-wal.enc"].some((suffix) => NodeFS.existsSync(path + suffix));
  for (let copy = 1; taken(); copy += 1) path = `${base}-${copy}`;
  return path;
}

interface SavedCopy {
  readonly putBack: () => void;
  readonly discard: () => void;
}

/** Keeps the closed database exactly as it is on disk, before something changes it. */
function saveDatabase(
  paths: HermesPaths,
  kind: SavedCopyKind,
  nowIso: string,
  passphrase: string | undefined,
): SavedCopy {
  const saved = savedCopyPath(paths, kind, nowIso);
  if (passphrase === undefined) {
    const discard = () => removeDatabase(saved);
    try {
      copyDatabase(paths.database, saved);
    } catch (cause) {
      discard();
      throw cause;
    }
    return {
      putBack() {
        removeDatabase(paths.database);
        copyDatabase(saved, paths.database);
      },
      discard,
    };
  }
  // SQLite rebuilds the shared index from the log. The main file comes last here too.
  const kept = hasLog(paths.database) ? ["-wal", ""] : [""];
  const discard = () => {
    for (const suffix of kept) NodeFS.rmSync(`${saved}${suffix}.enc`, { force: true });
  };
  try {
    for (const suffix of kept) {
      encryptHermesBackupFile(paths.database + suffix, `${saved}${suffix}.enc`, passphrase);
      syncFile(`${saved}${suffix}.enc`);
    }
  } catch (cause) {
    discard();
    throw cause;
  }
  return {
    putBack() {
      removeDatabase(paths.database);
      for (const suffix of kept) {
        decryptHermesBackupFile(`${saved}${suffix}.enc`, paths.database + suffix, passphrase);
      }
    },
    discard,
  };
}

/** The schema that the closed database has once SQLite applies its log. 0 for one not made yet. */
const schemaOnDisk = (database: string): number =>
  readSqliteWalUserVersion(database) ?? readSqliteUserVersion(database) ?? 0;

/** Migrates the live database. The copy that the earlier app can open exists before any change. */
function openLive(paths: HermesPaths, options: HermesMigrationOptions): NodeSqlite.DatabaseSync {
  const before = schemaOnDisk(paths.database);
  if (before === 0 || before >= CURRENT_SCHEMA_VERSION) return openMigrated(paths, options);
  const kind = `before-migration-v${before}` as const;
  const copy = saveDatabase(paths, kind, options.nowIso, requireSealing(paths));
  try {
    return openMigrated(paths, options);
  } catch (cause) {
    // Each start would otherwise add a copy of a database that nothing has changed.
    if (!isCloseError(cause) && schemaOnDisk(paths.database) === before) copy.discard();
    throw cause;
  }
}

/** What a crash of an earlier version left in the clear. Only the lock's owner may remove it. */
function removeBackupLeftovers(paths: HermesPaths): void {
  if (!NodeFS.existsSync(paths.backups)) return;
  const leftover = /\.sqlite\.(?:vacuum|decrypting)(?:-wal|-shm|-journal)?$|\.parcial$/;
  for (const name of NodeFS.readdirSync(paths.backups)) {
    if (leftover.test(name)) NodeFS.rmSync(NodePath.join(paths.backups, name), { force: true });
  }
}

function removeDatabase(path: string): void {
  for (const suffix of ["", ...SIDE_FILES]) NodeFS.rmSync(path + suffix, { force: true });
}

function syncFile(path: string): void {
  const file = NodeFS.openSync(path, "r+");
  try {
    NodeFS.fsyncSync(file);
  } finally {
    NodeFS.closeSync(file);
  }
}

function copyVerified(paths: HermesPaths, manifest: BackupManifest, staging: string): void {
  const target = backupPaths(paths, manifest.backupId);
  if (NodeFS.existsSync(`${target.database}.enc`)) {
    const passphrase = openingPassphrase();
    if (passphrase === undefined) {
      throw new HermesInvalidBackupError({ problems: ["passphrase_missing"] });
    }
    decryptHermesBackupFile(`${target.database}.enc`, staging, passphrase);
  } else {
    NodeFS.copyFileSync(target.database, staging);
  }
  syncFile(staging);
  if (sha256Of(staging) !== manifest.sha256) {
    throw new HermesInvalidBackupError({ problems: ["sha256_mismatch"] });
  }
}

/**
 * Finishes everything that a restored database needs while it is still a copy. So there is no moment
 * in which the live path holds an old authorization, or the lineage of the backup.
 */
function prepareRestored(
  staging: string,
  previousLineageId: string,
  nowIso: string,
  finish: (db: NodeSqlite.DatabaseSync, lineageId: string) => RestoreReport,
): RestoreReport {
  const db = openMigrated({ database: staging }, { nowIso });
  let report: RestoreReport;
  try {
    const lineageId = rotateLineage(db, previousLineageId);
    inTransaction(db, () => suspendRestoredSources(db, nowIso));
    report = finish(db, lineageId);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (cause) {
    return closeAfterFailure(db, cause);
  }
  closeDatabase(db);
  syncFile(staging);
  return report;
}

/**
 * Replaces the whole file, with every project in it, which only an offline restore may do. The live
 * database must already be closed. A failure after the swap puts it back.
 */
function swapInBackup(
  paths: HermesPaths,
  passphrase: string | undefined,
  manifest: BackupManifest,
  previousLineageId: string,
  nowIso: string,
  reconcileLinks: ReconcileLinks | undefined,
): { readonly db: NodeSqlite.DatabaseSync; readonly report: RestoreReport } {
  const staging = `${paths.database}.restoring`;
  // A log that an interrupted restore left behind would be applied to the new copy.
  removeDatabase(staging);
  try {
    copyVerified(paths, manifest, staging);
    const report = prepareRestored(staging, previousLineageId, nowIso, (db, lineageId) => {
      if (reconcileLinks) reconcileHermesLinks(db, reconcileLinks, nowIso);
      return restoreReport(db, manifest, lineageId, previousLineageId, nowIso);
    });
    const previous = NodeFS.existsSync(paths.database)
      ? saveDatabase(paths, "before-restore", nowIso, passphrase)
      : undefined;
    try {
      for (const suffix of SIDE_FILES) NodeFS.rmSync(paths.database + suffix, { force: true });
      NodeFS.renameSync(staging, paths.database);
      return { db: openMigrated(paths, { nowIso }), report };
    } catch (cause) {
      const stillOpen = isCloseError(cause);
      if (!stillOpen) previous?.putBack();
      throw cause;
    }
  } catch (cause) {
    // It holds everything in the clear, even when the backup is encrypted.
    if (!isCloseError(cause)) removeDatabase(staging);
    throw cause;
  }
}

/** A restart records every approval that was still waiting, so nobody decides it as if nothing happened. */
function recordInterruptedApprovals(db: NodeSqlite.DatabaseSync, nowIso: string): void {
  const tables = tableNames(db);
  if (!tables.has("hermes_approvals") || !tables.has("hermes_interrupted_approvals")) return;
  const pending = db
    .prepare("SELECT project_id, id, revision, data_json FROM hermes_approvals")
    .all() as Array<{ project_id: string; id: string; revision: number; data_json: string }>;
  const known = new Set(
    (
      db.prepare("SELECT project_id, id FROM hermes_interrupted_approvals").all() as Array<{
        project_id: string;
        id: string;
      }>
    ).map((row) => `${row.project_id}:${row.id}`),
  );
  const insert = db.prepare(
    "INSERT INTO hermes_interrupted_approvals (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)",
  );
  for (const row of pending) {
    const approval = JSON.parse(row.data_json) as { status?: string; node?: string; id?: string };
    if (approval.status !== "Aguardando aprovação" && approval.status !== "Revisão solicitada") {
      continue;
    }
    const id = `iap-${row.id}`;
    if (known.has(`${row.project_id}:${id}`)) {
      const stored = db
        .prepare(
          "SELECT data_json FROM hermes_interrupted_approvals WHERE project_id = ? AND id = ?",
        )
        .get(row.project_id, id) as { data_json: string } | undefined;
      if (stored !== undefined) {
        const previous = JSON.parse(stored.data_json) as {
          state?: string;
          revision?: number;
        };
        if (previous.state === "revalidated") {
          db.prepare(
            "UPDATE hermes_interrupted_approvals SET data_json = ? WHERE project_id = ? AND id = ?",
          ).run(
            JSON.stringify({
              id,
              p: row.project_id,
              approvalId: row.id,
              node: approval.node ?? "",
              revision: Number(row.revision),
              interruptedAt: nowIso,
              state: "interrupted",
              by: "Hermes",
              account: "server",
            }),
            row.project_id,
            id,
          );
        }
      }
      continue;
    }
    insert.run(
      row.project_id,
      id,
      1,
      JSON.stringify({
        id,
        p: row.project_id,
        approvalId: row.id,
        node: approval.node ?? "",
        revision: Number(row.revision),
        interruptedAt: nowIso,
        state: "interrupted",
        by: "Hermes",
        account: "server",
      }),
    );
  }
}

/** Takes the writer lock before it reads anything, and frees it only after a clean close. */
export function openHermesDatabase(
  stateDir: string,
  options: HermesMigrationOptions,
): HermesDatabase {
  const lock = acquireHermesWriterLock(stateDir);
  const paths = pathsOf(stateDir);
  let db: NodeSqlite.DatabaseSync;
  try {
    // An aborted restore must not leave a plaintext staging copy beside the live database.
    removeDatabase(`${paths.database}.restoring`);
    removeBackupLeftovers(paths);
    assertSupportedSchema(readSqliteUserVersion(paths.database));
    // A crash can leave the newest header in the WAL, where the main file does not show it.
    assertSupportedSchema(readSqliteWalUserVersion(paths.database));
    db = openLive(paths, options);
    recordInterruptedApprovals(db, options.nowIso);
  } catch (cause) {
    lock.release(!isCloseError(cause));
    throw cause;
  }

  const closeLive = () => {
    if (!db.isOpen) return;
    try {
      closeDatabase(db);
    } catch (cause) {
      lock.release(false);
      throw cause;
    }
  };

  const reopen = () => {
    try {
      db = openMigrated(paths, { nowIso: options.nowIso });
    } catch (cause) {
      if (isCloseError(cause)) lock.release(false);
      throw cause;
    }
  };

  return {
    get db() {
      return db;
    },
    paths,
    lock,
    close() {
      try {
        closeLive();
      } catch {
        return false;
      }
      lock.release(true);
      return !lock.heldAfterCloseFailure;
    },
    createBackup: (projectId, backupId, nowIso) =>
      createBackup(db, paths, projectId, backupId, nowIso),
    verifyBackup(projectId, backupId) {
      const { copy: _, ...verification } = inspectBackup(paths, projectId, backupId);
      return verification;
    },
    restoreBackupInPlace(projectId, backupId, nowIso, reconcileLinks, audit) {
      const { manifest, copy } = requireValidBackup(paths, projectId, backupId);
      const sealing = requireSealing(paths);
      const previous = projectSummary(db, projectId)?.lineageId ?? manifest.lineageId;
      closeLive();
      try {
        saveDatabase(paths, "before-restore", nowIso, sealing);
      } finally {
        reopen();
      }
      const rows = readProjectRows(copy, projectId);
      // An older Node read the file again, and something may have replaced it meanwhile.
      if (typeof copy === "string" && sha256Of(copy) !== manifest.sha256) {
        throw new HermesInvalidBackupError({ problems: ["sha256_mismatch"] });
      }
      const answers = reconcileLinks ? askLinks(rows.links, reconcileLinks) : [];
      return inTransaction(db, () => {
        const lineageId = replaceProject(db, projectId, rows);
        suspendRestoredSources(db, nowIso, projectId);
        applyLinkAnswers(db, answers, nowIso);
        const report = restoreReport(db, manifest, lineageId, previous, nowIso);
        audit?.onBeforeAudit?.();
        return audit ? audit.record(report) : report;
      });
    },
  };
}

/** Folds a leftover WAL into the file and reads the lineage that clients still hold. */
function settleLiveDatabase(paths: HermesPaths, projectId: string): string | undefined {
  try {
    const userVersion = readSqliteUserVersion(paths.database);
    if (userVersion === null) return undefined;
    assertSupportedSchema(userVersion);
    assertSupportedSchema(readSqliteWalUserVersion(paths.database));
  } catch {
    // An unreadable or newer file is saved exactly as it is.
    return undefined;
  }
  const db = new NodeSqlite.DatabaseSync(paths.database);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return projectSummary(db, projectId)?.lineageId;
  } catch {
    // Damage inside a valid header must not stop the restore that is meant to repair it.
    return undefined;
  } finally {
    closeDatabase(db);
  }
}

interface OfflineRestoreOptions {
  readonly reconcileLinks?: ReconcileLinks | undefined;
}

/** Restores while the server is stopped. A running server keeps the lock, so this then refuses. */
export function restoreBackupOffline(
  stateDir: string,
  backupId: string,
  nowIso: string,
  options: OfflineRestoreOptions = {},
): RestoreReport {
  const lock = acquireHermesWriterLock(stateDir);
  try {
    const paths = pathsOf(stateDir);
    removeBackupLeftovers(paths);
    const { manifest } = requireValidBackup(paths, undefined, backupId);
    const passphrase = requireSealing(paths);
    const previous = settleLiveDatabase(paths, manifest.projectId) ?? manifest.lineageId;
    const { db, report } = swapInBackup(
      paths,
      passphrase,
      manifest,
      previous,
      nowIso,
      options.reconcileLinks,
    );
    closeDatabase(db);
    lock.release(true);
    return report;
  } catch (cause) {
    lock.release(!isCloseError(cause));
    throw cause;
  }
}

// Neither the log of a copy nor what a crash left of one: both have letters after the date.
const SAVED_COPY =
  /^hermes\.sqlite\.before-(?:restore|migration-v\d+)(?:-with-log-([\da-f]{16}))?-[\dTZ.-]+?(\.enc)?$/;
/** Whether a file is the main one of a copy that `restoreSavedCopy` can put back. */
export const isSavedCopy = (name: string): boolean => SAVED_COPY.test(name);
const lacksItsLog = (stateDir: string, name: string): boolean => {
  const [, checksum, sealed = ""] = SAVED_COPY.exec(name) ?? [];
  const log = `${name.slice(0, name.length - sealed.length)}-wal${sealed}`;
  const size = NodeFS.statSync(NodePath.join(stateDir, log), { throwIfNoEntry: false })?.size;
  return checksum !== undefined && !size;
};
/** Only the passphrase can tell whether an encrypted copy has another log, so a return checks it. */
const isComplete = (stateDir: string, name: string): boolean => {
  const [, checksum, sealed] = SAVED_COPY.exec(name) ?? [];
  try {
    if (lacksItsLog(stateDir, name)) return false;
    if (checksum === undefined || sealed !== undefined) return true;
    return pairChecksum(NodePath.join(stateDir, name)) === checksum;
  } catch {
    // One copy that cannot be read must not hide the others.
    return false;
  }
};
/** The copies that are complete. */
export const listSavedCopies = (stateDir: string): ReadonlyArray<string> =>
  NodeFS.existsSync(stateDir)
    ? NodeFS.readdirSync(stateDir)
        .filter((name) => isSavedCopy(name) && isComplete(stateDir, name))
        .toSorted()
    : [];

/**
 * Puts back a copy that a restore or a migration kept, while the server is stopped. It is not
 * migrated, so the earlier app can open it again, and the database that it replaces is kept too.
 */
export function restoreSavedCopy(
  stateDir: string,
  name: string,
  nowIso: string,
): { readonly schemaVersion: number } {
  const paths = pathsOf(stateDir);
  const [, checksum, seal] = SAVED_COPY.exec(name) ?? [];
  const sealed = seal !== undefined;
  const source = NodePath.join(stateDir, sealed ? name.slice(0, -".enc".length) : name);
  const file = (suffix: string) => source + suffix + (sealed ? ".enc" : "");
  if (!isSavedCopy(name) || !NodeFS.existsSync(file(""))) throw new HermesBackupNotFoundError();
  if (lacksItsLog(stateDir, name))
    throw new HermesInvalidBackupError({ problems: ["missing_log"] });
  const lock = acquireHermesWriterLock(stateDir);
  const staging = `${paths.database}.restoring`;
  try {
    removeBackupLeftovers(paths);
    removeDatabase(staging);
    const passphrase = requireSealing(paths);
    try {
      for (const suffix of ["", "-wal"]) {
        if (!NodeFS.existsSync(file(suffix))) continue;
        if (!sealed) {
          NodeFS.copyFileSync(file(suffix), staging + suffix);
          continue;
        }
        const opening = openingPassphrase();
        if (opening === undefined) {
          throw new HermesInvalidBackupError({ problems: ["passphrase_missing"] });
        }
        decryptHermesBackupFile(file(suffix), staging + suffix, opening);
      }
      if (checksum !== undefined && pairChecksum(staging) !== checksum) {
        throw new HermesInvalidBackupError({ problems: ["sha256_mismatch"] });
      }
      const schemaVersion = schemaOnDisk(staging);
      assertSupportedSchema(schemaVersion);
      const db = new NodeSqlite.DatabaseSync(staging);
      try {
        if (schemaVersion === 0 || !isIntact(db)) {
          throw new HermesInvalidBackupError({ problems: ["integrity"] });
        }
        rotateLineage(db, metaValue(db, "lineage_id") ?? "");
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        closeDatabase(db);
      }
      syncFile(staging);
      const previous = NodeFS.existsSync(paths.database)
        ? saveDatabase(paths, "before-restore", nowIso, passphrase)
        : undefined;
      try {
        for (const suffix of SIDE_FILES) NodeFS.rmSync(paths.database + suffix, { force: true });
        NodeFS.renameSync(staging, paths.database);
      } catch (cause) {
        previous?.putBack();
        throw cause;
      }
      lock.release(true);
      return { schemaVersion };
    } catch (failure) {
      if (!isCloseError(failure)) removeDatabase(staging);
      throw failure;
    }
  } catch (cause) {
    lock.release(!isCloseError(cause));
    throw cause;
  }
}
