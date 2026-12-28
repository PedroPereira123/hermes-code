// oxlint-disable effecttsgo/node-builtin-import -- These tests prove what happens to real SQLite files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import type { ClockPort } from "@t3tools/hermes-core/ports";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  authorizeHermesOperation,
  isRecordAuthorization,
  type HermesSession,
} from "./authorize.ts";
import { makeHermesRepository } from "./HermesRepository.ts";
import { makeLiveHermesService, type HermesService } from "./HermesService.ts";
import type { ReadMemorySource } from "./hermesSourceReader.ts";
import { EMPTY_T4_CAPTURE, type ObserveT4 } from "./hermesT4Observer.ts";
import { openHermesDatabase, type ReconcileLinks } from "./HermesSqlite.ts";

export const NOW = "2026-01-02T03:04:05.000Z";

const host = HostProcess.Environment.defaultValue();

/**
 * The built server that the integration tests start. The packaging job points these at an installed
 * Hermes Code, whose executable runs the server inside `server.asar` as Node.
 */
export const BUILT_SERVER = {
  entry:
    host.HERMES_TEST_SERVER_ENTRY ?? NodePath.resolve(import.meta.dirname, "../../dist/bin.mjs"),
  executable: host.HERMES_TEST_SERVER_EXECUTABLE ?? process.execPath,
  environment: host.HERMES_TEST_SERVER_EXECUTABLE
    ? {
        ELECTRON_RUN_AS_NODE: "1",
        HERMES_CODE_PACKAGED: "1",
        HERMES_BACKUP_PASSPHRASE: "frase sintetica do teste 47",
      }
    : {},
  // Plain Node cannot look inside the archive; the packaging job fails if the server never starts.
  exists: () =>
    host.HERMES_TEST_SERVER_EXECUTABLE !== undefined || NodeFS.existsSync(BUILT_SERVER.entry),
} as {
  readonly entry: string;
  readonly executable: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly exists: () => boolean;
};

/** Lets a briefing test send to a local thread without standing up T3. */
export const TEST_OBSERVE_T4: ObserveT4 = {
  managedCeiling: undefined,
  thread: (threadId) =>
    Effect.succeed({
      threadId,
      runtimeMode: "auto-accept-edits",
      branch: "main",
      worktreePath: null,
      provider: "local",
      available: true,
    }),
  capture: () => Effect.succeed(EMPTY_T4_CAPTURE),
};
const NOW_MS = 1_767_323_045_000;
const clock: ClockPort = { nowIso: () => NOW, nowMs: () => NOW_MS };

export const operator: HermesSession = {
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

/** Lets a test write what no method creates yet, such as a link. */
export const authorization = () => {
  const decided = authorizeHermesOperation({
    session: operator,
    collection: "projects",
    action: "create",
    projectId: "p1",
    fields: { name: "Projeto" },
  });
  if (!isRecordAuthorization(decided)) throw new Error("The test session must be able to write");
  return decided;
};

export const link = (id: string, githubRef: string, p = "p1") => ({
  id,
  p,
  node: "n1",
  githubRef,
  notionRef: "",
  doc: "",
  decision: "",
  evidence: "",
});

/** Assembled here so that no file in the repository holds anything shaped like a credential. */
export const SECRETS = {
  github: ["gh", "p_", "Ab1".repeat(12)].join(""),
  bearer: ["Bear", "er ", "Zx9".repeat(10)].join(""),
  apiKey: ["API", "_KEY=", "k7Q".repeat(6)].join(""),
  privateKey: ["-----BEGIN ", "PRIVATE KEY-----\n", "MIIx".repeat(8)].join(""),
};

const HERMES_DIR = import.meta.dirname;
export const moduleUrl = (name: string): string =>
  NodeURL.pathToFileURL(NodePath.join(HERMES_DIR, name)).href;

/** A lock that is pinned on purpose stays open, and Windows cannot delete an open file. */
function removeDirectory(directory: string): void {
  try {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  } catch {
    // The operating system frees the file when this test process exits.
  }
}

export const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-test-"))),
  (directory) => Effect.sync(() => removeDirectory(directory)),
);

export const sha256 = (path: string): string =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

/** Every file under a directory with its content, except the locked owner file. */
export const fingerprint = (directory: string): Record<string, string> =>
  Object.fromEntries(
    NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((name) => !name.startsWith("hermes-owner.sqlite"))
      .filter((name) => NodeFS.statSync(NodePath.join(directory, name)).isFile())
      .toSorted()
      .map((name) => [name, sha256(NodePath.join(directory, name))]),
  );

/** Runs `script` in another process, where `lock` is the writer lock module and `dir` the folder. */
function inOtherProcess(stateDir: string, script: string): string {
  const source = `
    import * as lock from ${JSON.stringify(moduleUrl("HermesWriterLock.ts"))};
    const dir = process.argv[1];
    ${script}`;
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", source, stateDir],
    { encoding: "utf8", windowsHide: true },
  );
  return result.status === 0 ? result.stdout.trim() : `exit ${result.status}: ${result.stderr}`;
}

export const tryLockInOtherProcess = (stateDir: string): string =>
  inOtherProcess(
    stateDir,
    `try { lock.acquireHermesWriterLock(dir).release(true); console.log("acquired"); }
     catch (error) { console.log(error.code); }`,
  );

export const openDatabase = (stateDir: string, options: { failAtMigration?: number } = {}) =>
  openHermesDatabase(stateDir, { nowIso: NOW, ...options });

export const openHermes = Effect.fn("openHermes")(function* (
  stateDir?: string,
  options: {
    readonly reconcileLinks?: ReconcileLinks;
    readonly onBeforeRestoreAudit?: () => void;
    readonly readSource?: ReadMemorySource;
  } = {},
) {
  const directory = stateDir ?? (yield* temporaryDirectory);
  const database = yield* Effect.acquireRelease(
    Effect.sync(() => openDatabase(directory)),
    (opened) => Effect.sync(() => void opened.close()),
  );
  const repository = makeHermesRepository(database, clock);
  const service = makeLiveHermesService(database, repository, clock, options);
  return { stateDir: directory, database, repository, service };
});

type Method = keyof typeof HERMES_WS_METHODS;
type Json = Record<string, any>;
type Outcome = { readonly tag: string; readonly value: Json; readonly error: Json };

/** Turns success and failure into plain data, so that a wrong result fails an assertion. */
export const call = (
  service: HermesService["Service"],
  method: Method,
  input: Json,
  session: HermesSession = operator,
): Effect.Effect<Outcome> => {
  const run = service[method] as unknown as (
    session: HermesSession,
    input: Json,
  ) => Effect.Effect<Json, { readonly _tag: string }>;
  return run(session, input).pipe(
    Effect.match({
      onSuccess: (value) => ({ tag: "ok", value, error: {} }),
      onFailure: (error) => ({ tag: error._tag, value: {}, error }),
    }),
  );
};

/** A client that keeps up with the revision and the lineage, as a real one has to. */
export const makeClient = (
  service: HermesService["Service"],
  projectId: string,
  session: HermesSession = operator,
) => {
  let key = 0;
  const position = { expectedRevision: 0, lineageId: "" };
  const follow = (outcome: Outcome) => {
    const { revision, lineageId } = outcome.value;
    if (typeof revision === "number" && typeof lineageId === "string") {
      Object.assign(position, { expectedRevision: revision, lineageId });
    }
    return outcome;
  };
  const refresh = () =>
    call(service, "projectsGet", { projectId }, session).pipe(Effect.map(follow));
  /** What the next write would send, so a test can change one part of it. */
  const input = (extra: Json = {}): Json => {
    key += 1;
    return { projectId, idempotencyKey: `key-${key}`, ...position, ...extra };
  };
  return {
    projectId,
    position,
    refresh,
    input,
    create: (name = "Projeto de teste") =>
      call(
        service,
        "projectsCreate",
        { projectId, idempotencyKey: `create-${projectId}`, data: { name } },
        session,
      ).pipe(Effect.map(follow)),
    write: (method: Method, extra: Json = {}) =>
      call(service, method, input(extra), session).pipe(Effect.map(follow)),
    read: (method: Method, extra: Json = {}) =>
      call(service, method, { projectId, ...extra }, session),
  };
};

/** Every row of the live database, which shows a change even while the file is open. */
export function dumpRows(db: NodeSqlite.DatabaseSync): Record<string, ReadonlyArray<unknown>> {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => String(name));
  return Object.fromEntries(
    tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  );
}

export const countEvents = (db: NodeSqlite.DatabaseSync): number =>
  Number(db.prepare("SELECT count(*) AS total FROM hermes_events").get()?.total);
