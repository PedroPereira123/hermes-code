// oxlint-disable effecttsgo/node-builtin-import -- The writer lock is a native SQLite handle held while Hermes is open.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

export class HermesWriterBusyError extends Schema.TaggedError<HermesWriterBusyError>()(
  "HermesWriterBusyError",
  {},
) {
  readonly code = "HERMES_WRITER_BUSY";

  override get message(): string {
    return "HERMES_WRITER_BUSY: another process already writes to this Hermes database.";
  }
}

export interface HermesWriterLock {
  /** True once a failed close left the database handle in an unknown state. */
  readonly heldAfterCloseFailure: boolean;
  release(dbClosedCleanly: boolean): void;
}

// The primary code is the low byte, so this also covers the extended busy codes.
const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && typeof cause.errcode === "number" && (cause.errcode & 0xff) === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

// Garbage collection closes a DatabaseSync, which would free a lock that must outlive its owner.
const pinned = new Set<NodeSqlite.DatabaseSync>();

/**
 * Makes this process the only Hermes writer. The operating system frees the lock when the process
 * exits. Nothing else may open the file: closing any other descriptor drops SQLite's POSIX locks.
 */
export function acquireHermesWriterLock(stateDir: string): HermesWriterLock {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "hermes-owner.sqlite"));
  try {
    database.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch (cause) {
    database.close();
    throw isSqliteBusy(cause) ? new HermesWriterBusyError() : cause;
  }
  let heldAfterCloseFailure = false;
  return {
    get heldAfterCloseFailure() {
      return heldAfterCloseFailure;
    },
    release(dbClosedCleanly) {
      if (!dbClosedCleanly) {
        // The open handle may still write, so no other process may take over before this one exits.
        heldAfterCloseFailure = true;
        pinned.add(database);
        return;
      }
      if (heldAfterCloseFailure || !database.isOpen) return;
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    },
  };
}
