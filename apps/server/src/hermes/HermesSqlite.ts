// oxlint-disable effecttsgo/node-builtin-import -- Hermes owns native SQLite files and swaps them whole on a restore.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { HermesBackupManifest, type HermesRestoreReport } from "@t3tools/contracts/hermesDomain";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  assertSupportedSchema,
  readSqliteUserVersion,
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
  restoreBackupInPlace(
    projectId: string,
    backupId: string,
    nowIso: string,
    reconcileLinks?: ReconcileLinks,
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
};
const SAFE_BACKUP_ID = /^[A-Za-z0-9._-]{1,200}$/;

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toType(HermesBackupManifest)),
);

export const newLineageId = (): string => `lin-${NodeCrypto.randomBytes(16).toString("hex")}`;
const sha256File = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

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

function openMigrated(paths: HermesPaths, options: HermesMigrationOptions) {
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

function projectSummary(db: NodeSqlite.DatabaseSync, projectId: string) {
  const row = db
    .prepare("SELECT lineage_id, revision FROM hermes_projects WHERE id = ?")
    .get(projectId);
  if (row === undefined) return undefined;
  const records = Object.fromEntries(
    Object.entries(COUNTED_TABLES).map(([name, table]) => [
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
  if (NodeFS.existsSync(target.database) || NodeFS.existsSync(target.manifest)) {
    throw new HermesInvalidBackupError({ problems: ["already_exists"] });
  }
  NodeFS.mkdirSync(paths.backups, { recursive: true });
  try {
    db.exec(`VACUUM INTO '${target.database.replaceAll("'", "''")}'`);
    const copy = new NodeSqlite.DatabaseSync(target.database, { readOnly: true });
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
      schemaVersion: readSqliteUserVersion(target.database) ?? 0,
      createdAt: nowIso,
      sha256: sha256File(target.database),
    };
    NodeFS.writeFileSync(target.manifest, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    return manifest;
  } catch (cause) {
    NodeFS.rmSync(target.database, { force: true });
    NodeFS.rmSync(target.manifest, { force: true });
    throw cause;
  }
}

function contentProblems(path: string, manifest: BackupManifest): Array<string> {
  const problems: Array<string> = [];
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    const userVersion = readSqliteUserVersion(path);
    if (userVersion !== manifest.schemaVersion) problems.push("schema_version_mismatch");
    assertSupportedSchema(userVersion);
    db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    if (!isIntact(db)) problems.push("integrity");
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    const names = new Set(tables.map((table) => table.name));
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

/** Reads only the backup and never the live database. */
function verifyBackup(
  paths: HermesPaths,
  projectId: string | undefined,
  backupId: string,
): BackupVerification {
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
  if (!NodeFS.existsSync(target.database)) problems.push("missing_file");
  else {
    if (sha256File(target.database) !== manifest.value.sha256) problems.push("sha256_mismatch");
    problems.push(...contentProblems(target.database, manifest.value));
  }
  return { manifest: manifest.value, valid: problems.length === 0, problems };
}

function requireValidBackup(paths: HermesPaths, projectId: string | undefined, backupId: string) {
  const { manifest, valid, problems } = verifyBackup(paths, projectId, backupId);
  if (!valid) throw new HermesInvalidBackupError({ problems });
  return manifest;
}

function projectLinkState(states: ReadonlyArray<HermesLinkState>): HermesLinkState {
  if (states.includes("unavailable")) return "unavailable";
  return states.length > 0 && states.every((state) => state === "orphan") ? "orphan" : "active";
}

/** Safe to repeat: only a changed state is written, and what was last known always stays. */
export function reconcileHermesLinks(
  db: NodeSqlite.DatabaseSync,
  reconcile: ReconcileLinks,
  nowIso: string,
): number {
  const links = db
    .prepare("SELECT * FROM hermes_links ORDER BY project_id, id")
    .all()
    .map((row) => ({
      projectId: String(row.project_id),
      id: String(row.id),
      environment: String(row.environment),
      externalId: String(row.external_id),
      provenance: String(row.provenance),
      state: String(row.state) as HermesLinkState,
      lastKnownJson: String(row.last_known_json),
      revision: Number(row.revision),
    }));
  // The callback may ask outside, so every answer is in before the write transaction starts.
  const answers = links.map((link) => ({ link, state: reconcile(link) }));
  const byProject = Map.groupBy(answers, ({ link }) => link.projectId);
  return inTransaction(db, () => {
    let changed = 0;
    for (const [projectId, group] of byProject) {
      const moved = group.filter(({ link, state }) => link.state !== state);
      if (moved.length === 0) continue;
      changed += moved.length;
      const revision = db
        .prepare(
          "UPDATE hermes_projects SET revision = revision + 1, link_state = ?, updated_at = ? WHERE id = ? RETURNING revision",
        )
        .get(projectLinkState(group.map(({ state }) => state)), nowIso, projectId)?.revision;
      for (const { link, state } of moved) {
        db.prepare(
          "UPDATE hermes_links SET state = ?, revision = ?, updated_at = ? WHERE project_id = ? AND id = ?",
        ).run(state, Number(revision), nowIso, projectId, link.id);
      }
    }
    return changed;
  });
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

const SIDE_FILES = ["-wal", "-shm"];

function copyDatabase(from: string, to: string): void {
  for (const suffix of ["", ...SIDE_FILES]) {
    if (NodeFS.existsSync(from + suffix)) NodeFS.copyFileSync(from + suffix, to + suffix);
    else NodeFS.rmSync(to + suffix, { force: true });
  }
}

/** File names cannot hold a colon on Windows. */
function savedCopyPath(paths: HermesPaths, nowIso: string): string {
  const base = `${paths.database}.before-restore-${nowIso.replaceAll(":", "-")}`;
  let path = base;
  for (let copy = 1; NodeFS.existsSync(path); copy += 1) path = `${base}-${copy}`;
  return path;
}

function copyVerified(paths: HermesPaths, manifest: BackupManifest): string {
  const staging = `${paths.database}.restoring`;
  NodeFS.copyFileSync(backupPaths(paths, manifest.backupId).database, staging);
  const file = NodeFS.openSync(staging, "r+");
  try {
    NodeFS.fsyncSync(file);
  } finally {
    NodeFS.closeSync(file);
  }
  if (sha256File(staging) !== manifest.sha256) {
    NodeFS.rmSync(staging, { force: true });
    throw new HermesInvalidBackupError({ problems: ["sha256_mismatch"] });
  }
  return staging;
}

/** The live database must already be closed. A failure after the swap puts it back. */
function swapInBackup(
  paths: HermesPaths,
  manifest: BackupManifest,
  previousLineageId: string,
  nowIso: string,
  reconcileLinks: ReconcileLinks | undefined,
): { readonly db: NodeSqlite.DatabaseSync; readonly report: RestoreReport } {
  const { backupId, projectId } = manifest;
  const staging = copyVerified(paths, manifest);
  const saved = NodeFS.existsSync(paths.database) ? savedCopyPath(paths, nowIso) : undefined;
  if (saved !== undefined) copyDatabase(paths.database, saved);
  try {
    for (const suffix of SIDE_FILES) NodeFS.rmSync(paths.database + suffix, { force: true });
    NodeFS.renameSync(staging, paths.database);
    const db = openMigrated(paths, { nowIso });
    try {
      const lineageId = rotateLineage(db, previousLineageId);
      if (reconcileLinks) reconcileHermesLinks(db, reconcileLinks, nowIso);
      const restored = projectSummary(db, projectId);
      if (!restored) throw new HermesInvalidBackupError({ problems: ["no_project"] });
      const { revision, records } = restored;
      const report = {
        backupId,
        projectId,
        lineageId,
        previousLineageId,
        revision,
        restoredAt: nowIso,
        records,
      };
      return { db, report };
    } catch (cause) {
      return closeAfterFailure(db, cause);
    }
  } catch (cause) {
    const stillOpen = isCloseError(cause);
    if (saved !== undefined && !stillOpen) copyDatabase(saved, paths.database);
    throw cause;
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
    assertSupportedSchema(readSqliteUserVersion(paths.database));
    db = openMigrated(paths, options);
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
    verifyBackup: (projectId, backupId) => verifyBackup(paths, projectId, backupId),
    restoreBackupInPlace(projectId, backupId, nowIso, reconcileLinks) {
      const manifest = requireValidBackup(paths, projectId, backupId);
      const previous = projectSummary(db, projectId)?.lineageId ?? manifest.lineageId;
      closeLive();
      try {
        const restored = swapInBackup(paths, manifest, previous, nowIso, reconcileLinks);
        db = restored.db;
        return restored.report;
      } catch (cause) {
        if (isCloseError(cause)) lock.release(false);
        else db = openMigrated(paths, { nowIso });
        throw cause;
      }
    },
  };
}

/** Folds a leftover WAL into the file and reads the lineage that clients still hold. */
function settleLiveDatabase(paths: HermesPaths, projectId: string): string | undefined {
  try {
    const userVersion = readSqliteUserVersion(paths.database);
    if (userVersion === null) return undefined;
    assertSupportedSchema(userVersion);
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
    const manifest = requireValidBackup(paths, undefined, backupId);
    const previous = settleLiveDatabase(paths, manifest.projectId) ?? manifest.lineageId;
    const { db, report } = swapInBackup(paths, manifest, previous, nowIso, options.reconcileLinks);
    closeDatabase(db);
    lock.release(true);
    return report;
  } catch (cause) {
    lock.release(!isCloseError(cause));
    throw cause;
  }
}
