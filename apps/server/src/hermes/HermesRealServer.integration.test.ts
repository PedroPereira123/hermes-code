// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- These tests drive the built server as another process, over its real HTTP and WebSocket ports.
// oxlint-disable t3code/no-wall-clock-in-tests -- The load test reports write latencies and never asserts on them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeSqlite from "node:sqlite";

import { WebSocket } from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  BUILT_SERVER,
  makeClient,
  openHermes,
  sha256,
  temporaryDirectory,
  tryLockInOtherProcess,
} from "./HermesTestSupport.ts";

const INGEST_MARKER = "HERMES_INGEST_IN_TX";
const SYSTEM_VARIABLES = [
  "PATH",
  "Path",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "ProgramData",
  "ProgramFiles",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
];

type Json = Record<string, any>;
interface Exit {
  readonly code: number | null;
  readonly signal: string | null;
}

const stateDirOf = (base: string) => NodePath.join(base, "userdata");
const hermesPath = (base: string) => NodePath.join(stateDirOf(base), "hermes.sqlite");
const t3Path = (base: string) => NodePath.join(stateDirOf(base), "statev2.sqlite");

function readDatabase<T>(path: string, work: (db: NodeSqlite.DatabaseSync) => T): T {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const integrityOf = (path: string) =>
  readDatabase(path, (db) => db.prepare("PRAGMA integrity_check").all()).map(
    (row) => row.integrity_check,
  );

/** Built from nothing, so no credential or setting of the host reaches the server. */
function isolatedEnvironment(
  host: NodeJS.ProcessEnv,
  base: string,
  extra: Record<string, string>,
): Record<string, string> {
  const system = SYSTEM_VARIABLES.flatMap((name) => {
    const value = host[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  const profile = NodePath.join(base, "profile");
  const temporary = NodePath.join(base, "tmp");
  for (const directory of [profile, temporary]) NodeFS.mkdirSync(directory, { recursive: true });
  return {
    ...Object.fromEntries(system),
    ...BUILT_SERVER.environment,
    T3CODE_HOME: base,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    T3CODE_ISOLATED_ENVIRONMENT: "1",
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: NodePath.join(profile, "roaming"),
    LOCALAPPDATA: NodePath.join(profile, "local"),
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
    ...extra,
  };
}

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const probe = NodeNet.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        const port = address !== null && typeof address === "object" ? address.port : 0;
        probe.close(() => resolve(port));
      });
    }),
);

/** Starts the built server the way the desktop app does, with its one-time bootstrap token. */
const spawnServer = Effect.fn("spawnServer")(function* (
  base: string,
  extra: Record<string, string> = {},
) {
  const port = yield* freePort;
  const environment = isolatedEnvironment(yield* HostProcess.Environment, base, extra);
  const bootstrap = NodeCrypto.randomBytes(32).toString("hex");
  const version = yield* Effect.sync(() =>
    NodeChildProcess.execFileSync(BUILT_SERVER.executable, [BUILT_SERVER.entry, "--version"], {
      encoding: "utf8",
      env: environment,
      windowsHide: true,
    })
      .trim()
      .replace(/^.*?v/, ""),
  );
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        BUILT_SERVER.executable,
        [BUILT_SERVER.entry, "start", "--bootstrap-fd", "3"],
        {
          cwd: base,
          // A supervised server also stops over IPC, the one clean stop that Windows offers.
          env: {
            ...environment,
            T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({ protocol: 4, childVersion: version }),
          },
          stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"],
          windowsHide: true,
        },
      );
      let output = "";
      const exited = new Promise<Exit>((resolve) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      const watchers = new Set<() => void>();
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (chunk) => {
          output += String(chunk);
          for (const watcher of watchers) watcher();
        });
      }
      const envelope = child.stdio[3] as NodeStream.Writable;
      envelope.on("error", () => undefined);
      envelope.end(
        `${JSON.stringify({
          mode: "desktop",
          noBrowser: true,
          port,
          t3Home: base,
          host: "127.0.0.1",
          desktopBootstrapToken: bootstrap,
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        })}\n`,
      );
      /** Settles on the output or on the exit, whichever comes first. */
      const printed = (text: string) =>
        new Promise<boolean>((resolve) => {
          const watcher = () => {
            if (output.includes(text)) resolve(true);
          };
          watchers.add(watcher);
          watcher();
          void exited.then(() => resolve(output.includes(text)));
        });
      return {
        child,
        exited,
        printed,
        bootstrap,
        origin: `http://127.0.0.1:${port}`,
        output: () => output,
      };
    }),
    ({ child, exited }) =>
      Effect.promise(() => {
        child.kill("SIGKILL");
        return exited;
      }),
  );
});

type Server = Effect.Success<ReturnType<typeof spawnServer>>;

const post = (server: Server, path: string, body: Json, headers: Record<string, string> = {}) =>
  Effect.promise(async () => {
    const form = headers["content-type"] === "application/x-www-form-urlencoded";
    const response = await fetch(`${server.origin}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", ...headers },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text === "" ? {} : JSON.parse(text)) as Json };
  });

const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** Exchanges the bootstrap token over HTTP for a real bearer session. */
const signIn = Effect.fn("signIn")(function* (server: Server) {
  const { status, body } = yield* post(
    server,
    "/oauth/token",
    {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: server.bootstrap,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    },
    FORM,
  );
  expect(status).toBe(200);
  return {
    authorization: `Bearer ${body.access_token}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  };
});

const start = Effect.fn("start")(function* (base: string, extra?: Record<string, string>) {
  const server = yield* spawnServer(base, extra);
  const listening = yield* Effect.promise(() => server.printed("Listening on "));
  expect(listening, server.output()).toBe(true);
  return { ...server, headers: yield* signIn(server) };
});

const stop = Effect.fn("stop")(function* ({ child, exited }: Server) {
  child.send({ type: "stop" });
  expect(yield* Effect.promise(() => exited)).toEqual({ code: 0, signal: null });
});

const socketUrl = (server: Server) =>
  `${server.origin.replace(/^http/, "ws")}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;

/** A WebSocket client that speaks the RPC wire format itself, so nothing on the way is assumed. */
const connect = Effect.fn("connect")(function* (server: Server, headers: Record<string, string>) {
  const waiting = new Map<string, (exit: Json) => void>();
  const socket = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
          const opened = new WebSocket(socketUrl(server), { headers });
          opened.once("open", () => resolve(opened));
          opened.once("error", reject);
          opened.on("message", (data) => {
            for (const message of [JSON.parse(String(data))].flat() as ReadonlyArray<Json>) {
              if (message._tag !== "Exit") continue;
              waiting.get(String(message.requestId))?.(message.exit);
              waiting.delete(String(message.requestId));
            }
          });
        }),
    ),
    (opened) => Effect.sync(() => opened.terminate()),
  );
  let last = 0;
  /** The value of a success, or the error that the server declared. */
  return (tag: string, payload: Json = {}): Promise<Json> =>
    new Promise((resolve) => {
      last += 1;
      const id = String(last);
      waiting.set(id, (exit) =>
        resolve(
          exit._tag === "Success"
            ? { ok: true, value: exit.value }
            : { ok: false, error: exit.cause[0]?.error ?? exit.cause[0] },
        ),
      );
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
});

type Rpc = Effect.Success<ReturnType<typeof connect>>;

/** Creates a project, and then sends each write with the revision that the last one returned. */
async function openProject(rpc: Rpc, projectId: string) {
  const { value } = await rpc(HERMES_WS_METHODS.projectsCreate, {
    projectId,
    idempotencyKey: "create",
    data: { name: projectId },
  });
  let { revision, lineageId } = value as Json;
  let key = 0;
  return async (tag: string, extra: Json) => {
    key += 1;
    const input = {
      projectId,
      idempotencyKey: `key-${key}`,
      expectedRevision: revision,
      lineageId,
      ...extra,
    };
    const answer = await rpc(tag, input);
    if (answer.ok) ({ revision, lineageId } = answer.value);
    return answer;
  };
}

const createT3Project = (server: Server, headers: Record<string, string>, base: string) => {
  const projectId = NodeCrypto.randomBytes(16).toString("hex");
  const workspaceRoot = NodePath.join(base, "workspaces", projectId);
  NodeFS.mkdirSync(workspaceRoot, { recursive: true });
  const commandId = NodeCrypto.randomBytes(16).toString("hex");
  const mutation = { type: "project.create", commandId, projectId, title: "T3", workspaceRoot };
  return post(server, "/api/projects/mutate", mutation, headers);
};

const upgradeStatus = (server: Server, headers: Record<string, string>) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(socketUrl(server), { headers });
        socket.once("open", () => {
          socket.terminate();
          resolve(101);
        });
        socket.once("unexpected-response", (request, response) => {
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        socket.once("error", reject);
      }),
  );

/** The server's own OAuth flow for agents, from registration to the token of an `mcp-client`. */
const signInAsMcpClient = Effect.fn("signInAsMcpClient")(function* (
  server: Server,
  owner: Record<string, string>,
) {
  const redirectUri = "http://127.0.0.1:9/callback";
  const resource = `${server.origin}/mcp`;
  const verifier = NodeCrypto.randomBytes(48).toString("base64url");
  const access = "full-access";
  const pairing = yield* post(server, "/api/auth/pairing-token", { access }, owner);
  expect(pairing.status).toBe(200);
  const client = yield* post(server, "/oauth/mcp/register", {
    client_name: "Hermes test agent",
    redirect_uris: [redirectUri],
  });
  expect(client.status).toBe(201);
  const decision = yield* post(server, "/oauth/mcp/decision", {
    authorization: {
      response_type: "code",
      client_id: client.body.client_id,
      redirect_uri: redirectUri,
      code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "state",
      resource,
    },
    decision: { _tag: "pairing-code", access, code: pairing.body.credential },
  });
  expect(decision.status).toBe(200);
  const token = yield* post(
    server,
    "/oauth/mcp/token",
    {
      grant_type: "authorization_code",
      code: new URL(decision.body.redirectTo).searchParams.get("code"),
      redirect_uri: redirectUri,
      client_id: client.body.client_id,
      code_verifier: verifier,
      resource,
    },
    FORM,
  );
  expect(token.status).toBe(200);
  return `Bearer ${token.body.access_token}`;
});

/** Read from the system, since the server's own diagnostics list only its child processes. */
const residentMb = Effect.fn("residentMb")(function* (pid: number | undefined) {
  const windows = (yield* HostProcess.Platform) === "win32";
  const [command, args, unit] = windows
    ? ([
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`],
        1,
      ] as const)
    : (["ps", ["-o", "rss=", "-p", String(pid)], 1024] as const);
  const printed = NodeChildProcess.execFileSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
  });
  return Math.round((Number(printed.trim()) * unit) / 1024 / 1024);
});

const percentile = (sorted: ReadonlyArray<number>, share: number) =>
  Number((sorted[Math.ceil(sorted.length * share) - 1] ?? 0).toFixed(2));

// The regression shards run this folder without a build. The Hermes job builds first, and its
// summary fails when nothing here passes.
describe.skipIf(!BUILT_SERVER.exists())("built server", () => {
  it.effect("NB-01 serves Hermes and T3 over one authenticated socket, and stops cleanly", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory;
      const server = yield* start(base);
      const rpc = yield* connect(server, server.headers);
      yield* Effect.promise(async () => {
        const write = await openProject(rpc, "p1");
        expect(
          await write(HERMES_WS_METHODS.nodesCreate, { data: { title: "Etapa", parent: "p1" } }),
        ).toMatchObject({ ok: true, value: { revision: 2, record: { title: "Etapa" } } });
        expect(await rpc(HERMES_WS_METHODS.roadmapGet, { projectId: "p1" })).toMatchObject({
          ok: true,
          value: { revision: 2, linkState: "active", nodes: [{ record: { title: "Etapa" } }] },
        });
        expect((await rpc(WS_METHODS.serverGetSettings)).ok).toBe(true);
      });
      expect((yield* createT3Project(server, server.headers, base)).status).toBe(200);

      // The MCP token comes from the real OAuth flow of the server: a pairing code created by the
      // owner's session, client registration, PKCE, and the token endpoint. Nothing was seeded.
      const authorization = yield* signInAsMcpClient(server, server.headers);
      expect(yield* upgradeStatus(server, server.headers)).toBe(101);
      expect([401, 403]).toContain(
        yield* upgradeStatus(server, { ...server.headers, authorization }),
      );
      const { authorization: _none, ...anonymous } = server.headers;
      expect(yield* upgradeStatus(server, anonymous)).toBe(401);

      yield* stop(server);
      // Listed first, because even a read-only open creates side files next to a WAL database.
      const written = NodeFS.readdirSync(stateDirOf(base)).filter((name) => /^hermes/.test(name));
      expect(written.toSorted()).toEqual(["hermes-owner.sqlite", "hermes.sqlite"]);
      expect(integrityOf(hermesPath(base))).toEqual(["ok"]);
      const [tables, migrations] = readDatabase(t3Path(base), (db) => [
        db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE '%hermes%'").all(),
        db.prepare("SELECT name FROM effect_sql_migrations").all(),
      ]);
      expect(tables).toEqual([]);
      expect(migrations?.length).toBeGreaterThan(100);
      expect(migrations?.filter(({ name }) => /hermes/i.test(String(name)))).toEqual([]);
    }),
  );

  it.effect.each([
    ["disabled", { HERMES_DISABLED: "1" }],
    ["newer_schema", {}],
    [
      "migration_failed",
      { T3CODE_HERMES_ALLOW_TEST_HOOKS: "1", T3CODE_HERMES_TEST_FAIL_MIGRATION: "1" },
    ],
  ] as const)("NB-01 keeps T3 working while Hermes is unavailable: %s", ([reason, extra]) =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory;
      const newer = reason === "newer_schema";
      if (newer) {
        NodeFS.mkdirSync(stateDirOf(base), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(hermesPath(base));
        db.exec("CREATE TABLE futuro (id); PRAGMA user_version = 99");
        db.close();
      }
      const before = newer ? sha256(hermesPath(base)) : "";
      const server = yield* start(base, extra);
      const rpc = yield* connect(server, server.headers);
      yield* Effect.promise(async () => {
        expect(await rpc(HERMES_WS_METHODS.projectsList)).toMatchObject({
          ok: false,
          error: { _tag: "HermesUnavailableError", reason },
        });
        expect((await rpc(WS_METHODS.serverGetSettings)).ok).toBe(true);
      });
      expect((yield* createT3Project(server, server.headers, base)).status).toBe(200);
      yield* stop(server);

      const written = NodeFS.readdirSync(stateDirOf(base)).filter((name) => /^hermes/.test(name));
      expect(written.toSorted()).toEqual(
        reason === "disabled" ? [] : ["hermes-owner.sqlite", "hermes.sqlite"],
      );
      if (newer) expect(sha256(hermesPath(base))).toBe(before);
      expect(integrityOf(t3Path(base))).toEqual(["ok"]);
    }),
  );

  it.effect("NB-02 and NB-04 survive a kill inside a transaction, and resume without repeats", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory;
      const projectId = "hermes-ingest";
      const nodeId = yield* Effect.scoped(
        Effect.gen(function* () {
          const { service } = yield* openHermes(stateDirOf(base));
          const client = makeClient(service, projectId);
          yield* client.create();
          const data = { title: "Etapa", parent: projectId };
          const { value } = yield* client.write("nodesCreate", { data });
          const patch = { execution: "executed", review: "awaiting", approval: "awaiting" };
          yield* client.write("nodesUpdate", { id: value.record.id, patch });
          return String(value.record.id);
        }),
      );
      const pausePath = NodePath.join(base, "pause");
      NodeFS.writeFileSync(pausePath, "");
      const extra = {
        T3CODE_HERMES_ALLOW_TEST_HOOKS: "1",
        T3CODE_HERMES_TEST_INGEST_PAUSE_PATH: pausePath,
      };

      const killed = yield* spawnServer(base, extra);
      expect(yield* Effect.promise(() => killed.printed(INGEST_MARKER)), killed.output()).toBe(
        true,
      );
      killed.child.kill("SIGKILL");
      const { code, signal } = yield* Effect.promise(() => killed.exited);
      const isWindows = (yield* HostProcess.Platform) === "win32";
      expect(code).not.toBe(0);
      expect(signal === "SIGKILL" || (isWindows && code !== null && code !== 0)).toBe(true);

      // The files as the crash left them, recovered in a copy so the server still finds the crash.
      const copy = yield* temporaryDirectory;
      for (const suffix of ["", "-wal"]) {
        NodeFS.copyFileSync(hermesPath(base) + suffix, NodePath.join(copy, `copy.sqlite${suffix}`));
      }
      const recovered = new NodeSqlite.DatabaseSync(NodePath.join(copy, "copy.sqlite"));
      const synthetic = recovered
        .prepare("SELECT id FROM hermes_events WHERE id LIKE 'ev-synthetic-%' ORDER BY seq")
        .all();
      const cursor = recovered.prepare("SELECT last_sequence FROM hermes_ingestion_checkpoints");
      expect(synthetic.map(({ id }) => id)).toEqual([1, 2, 3, 4].map((n) => `ev-synthetic-${n}`));
      expect(cursor.get()?.last_sequence).toBe(4);
      recovered.close();

      NodeFS.rmSync(pausePath);
      const resumed = yield* start(base, extra);
      expect(resumed.output()).not.toContain(INGEST_MARKER);
      const rpc = yield* connect(resumed, resumed.headers);
      yield* Effect.promise(async () => {
        const events = await rpc(HERMES_WS_METHODS.eventsList, { projectId, limit: 200 });
        const ids: ReadonlyArray<string> = events.value.events.map((event: Json) => event.id);
        const ingested = ids.filter((id) => id.startsWith("ev-synthetic-"));
        expect(ingested).toEqual(Array.from({ length: 20 }, (_, n) => `ev-synthetic-${n + 1}`));
        expect(await rpc(HERMES_WS_METHODS.nodesGet, { projectId, id: nodeId })).toMatchObject({
          value: {
            record: { execution: "executed", review: "awaiting", approval: "awaiting" },
            progress: { formalState: "open", done: 0 },
          },
        });
      });
      yield* stop(resumed);
      const last = readDatabase(hermesPath(base), (db) =>
        db.prepare("SELECT last_sequence FROM hermes_ingestion_checkpoints").get(),
      );
      expect(last?.last_sequence).toBe(20);
      expect(integrityOf(hermesPath(base))).toEqual(["ok"]);
      expect(integrityOf(t3Path(base))).toEqual(["ok"]);
    }),
  );

  it.effect("NB-03 and NB-07 write to both databases at once behind one writer lock", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory;
      const server = yield* start(base);
      const rpc = yield* connect(server, server.headers);
      const PROJECTS = 4;
      const WRITES = 50;
      const latencies: Array<number> = [];
      const hermes = Effect.forEach(
        Array.from({ length: PROJECTS }, (_, index) => `carga-${index}`),
        (projectId) =>
          Effect.promise(async () => {
            const write = await openProject(rpc, projectId);
            for (let index = 0; index < WRITES; index += 1) {
              const began = performance.now();
              const answer = await write(HERMES_WS_METHODS.nodesCreate, {
                data: { title: `Etapa ${index}`, parent: projectId },
              });
              latencies.push(performance.now() - began);
              expect(answer.ok, JSON.stringify(answer)).toBe(true);
            }
          }),
        { concurrency: "unbounded" },
      );
      const t3 = Effect.forEach(Array.from({ length: 40 }), () =>
        createT3Project(server, server.headers, base).pipe(Effect.map(({ status }) => status)),
      );
      const [, statuses] = yield* Effect.all([hermes, t3], { concurrency: "unbounded" });
      expect(new Set(statuses)).toEqual(new Set([200]));
      expect(tryLockInOtherProcess(stateDirOf(base))).toBe("HERMES_WRITER_BUSY");

      const rssMb = yield* residentMb(server.child.pid);
      yield* stop(server);
      const rows = readDatabase(hermesPath(base), (db) =>
        db.prepare("SELECT project_id, count(*) AS total FROM hermes_nodes GROUP BY 1").all(),
      );
      expect(rows.map(({ total }) => total)).toEqual(Array(PROJECTS).fill(WRITES));
      expect(integrityOf(hermesPath(base))).toEqual(["ok"]);
      expect(integrityOf(t3Path(base))).toEqual(["ok"]);

      const sorted = latencies.toSorted((a, b) => a - b);
      const p95Ms = percentile(sorted, 0.95);
      const metrics = {
        writes: sorted.length,
        p50Ms: percentile(sorted, 0.5),
        p95Ms,
        maxMs: percentile(sorted, 1),
        rssMb,
        // An alert to read, not a limit: shared runners are too noisy to fail on.
        p95AlertOver50ms: p95Ms > 50,
      };
      expect(metrics.writes).toBeGreaterThanOrEqual(200);
      expect(rssMb).toBeGreaterThan(0);
      NodeFS.writeSync(1, `HERMES_LOAD_METRICS ${JSON.stringify(metrics)}\n`);
      // CI keeps these numbers as evidence. They name no path, host, or account.
      const { HERMES_LOAD_METRICS_PATH: metricsPath } = yield* HostProcess.Environment;
      if (metricsPath) {
        NodeFS.writeFileSync(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`);
      }
    }),
  );
});
