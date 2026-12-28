// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- This test drives the built server as another process, over its real HTTP and WebSocket ports.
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
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  BUILT_SERVER,
  SECRETS,
  dumpRows,
  fingerprint,
  temporaryDirectory,
} from "./HermesTestSupport.ts";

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
const PROJECT = "p-e2e";
const TEMPORARY = "p-temp";
const MARK = "[segredo removido]";
const AUTHORSHIP = expect.stringMatching(/^decidido pela sessão .+, método .+$/);

type Json = Record<string, any>;
type Method = keyof typeof HERMES_WS_METHODS;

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

/** Every Hermes file of a stopped server, with its backups and the copies a restore saved. */
const hermesFiles = (base: string) =>
  NodeFS.readdirSync(stateDirOf(base), { recursive: true, encoding: "utf8" })
    .filter((name) => name.startsWith("hermes"))
    .map((name) => NodePath.join(stateDirOf(base), name))
    .filter((path) => NodeFS.statSync(path).isFile());

/** A synthetic vault outside the state of the server, which must stay exactly as it is. */
const vaultRootOf = (base: string) => NodePath.join(base, "vaults");
function writeVault(base: string): void {
  const notes = NodePath.join(vaultRootOf(base), "Vault Sintético", "Notas");
  NodeFS.mkdirSync(notes, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(notes, "..", ".hermes-synthetic.json"),
    JSON.stringify({ synthetic: true }),
  );
  NodeFS.writeFileSync(NodePath.join(notes, "decisao.md"), "# Decisão sintética\n");
  NodeFS.writeFileSync(NodePath.join(notes, "credencial.md"), `chave ${SECRETS.github}\n`);
}

/** Built from nothing, so no credential or setting of the host reaches the server. */
function isolatedEnvironment(host: NodeJS.ProcessEnv, base: string): Record<string, string> {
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
    HERMES_SYNTHETIC_SOURCES_ROOT: vaultRootOf(base),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: NodePath.join(profile, "roaming"),
    LOCALAPPDATA: NodePath.join(profile, "local"),
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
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
const spawnServer = Effect.fn("spawnServer")(function* (base: string) {
  const port = yield* freePort;
  const environment = isolatedEnvironment(yield* HostProcess.Environment, base);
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
      const exited = new Promise<{ readonly code: number | null; readonly signal: string | null }>(
        (resolve) => {
          child.once("close", (code, signal) => resolve({ code, signal }));
        },
      );
      /** Settles on the output or on the exit, whichever comes first. */
      const listening = new Promise<boolean>((resolve) => {
        for (const stream of [child.stdout, child.stderr]) {
          stream?.on("data", (chunk) => {
            output += String(chunk);
            if (output.includes("Listening on ")) resolve(true);
          });
        }
        void exited.then(() => resolve(false));
      });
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
      const origin = `http://127.0.0.1:${port}`;
      return { child, exited, listening, bootstrap, origin, output: () => output };
    }),
    ({ child, exited }) =>
      Effect.promise(() => {
        child.kill("SIGKILL");
        return exited;
      }),
  );
});

type Server = Effect.Success<ReturnType<typeof spawnServer>>;

/** Exchanges the bootstrap token over HTTP for a real bearer session. */
const signIn = Effect.fn("signIn")(function* (server: Server) {
  const answer = yield* Effect.promise(async () => {
    const response = await fetch(`${server.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: server.bootstrap,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }).toString(),
    });
    return { status: response.status, body: (await response.json()) as Json };
  });
  expect(answer.status).toBe(200);
  return {
    authorization: `Bearer ${answer.body.access_token}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  };
});

/** The identity of this server, which a link has to name to be observed at all. */
const environmentOf = Effect.fn("environmentOf")(function* ({ origin }: Server) {
  const answer = yield* Effect.promise(async () => {
    const response = await fetch(`${origin}/.well-known/t3/environment`);
    return { status: response.status, body: (await response.json()) as Json };
  });
  expect(answer.status).toBe(200);
  return String(answer.body.environmentId);
});

const start = Effect.fn("start")(function* (base: string) {
  const server = yield* spawnServer(base);
  expect(yield* Effect.promise(() => server.listening), server.output()).toBe(true);
  return { ...server, headers: yield* signIn(server) };
});

const stop = Effect.fn("stop")(function* ({ child, exited }: Server) {
  child.send({ type: "stop" });
  expect(yield* Effect.promise(() => exited)).toEqual({ code: 0, signal: null });
});

/** A WebSocket client that speaks the RPC wire format itself, so nothing on the way is assumed. */
const connect = Effect.fn("connect")(function* ({ origin, headers }: Server & { headers: Json }) {
  const waiting = new Map<string, (exit: Json) => void>();
  const url = `${origin.replace(/^http/, "ws")}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
  const socket = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
          const opened = new WebSocket(url, { headers });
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
  return (tag: string, payload: Json): Promise<Json> =>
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

/** Which methods ran in both servers, and everything they answered. */
interface Journal {
  readonly tags: Set<string>;
  readonly answers: Array<string>;
}

/** Follows the revision and the lineage of one project, as a real client has to. */
function makeClient(rpc: Rpc, journal: Journal, projectId: string, run: string) {
  let key = 0;
  const position = { expectedRevision: 0, lineageId: "" };
  const send = async (method: Method, payload: Json): Promise<Json> => {
    const tag = HERMES_WS_METHODS[method];
    const answer = await rpc(tag, payload);
    journal.tags.add(tag);
    journal.answers.push(JSON.stringify(answer));
    return answer;
  };
  const succeed = async (method: Method, payload: Json): Promise<Json> => {
    const answer = await send(method, payload);
    expect(answer.ok, `${method}: ${JSON.stringify(answer)}`).toBe(true);
    return answer.value;
  };
  const follow = ({ revision, lineageId }: Json) =>
    Object.assign(position, { expectedRevision: revision, lineageId });
  const read = (method: Method, extra: Json = {}) => succeed(method, { projectId, ...extra });
  const refresh = async () => follow(await read("projectsGet"));
  const write = async (method: Method, extra: Json = {}) => {
    key += 1;
    const value = await succeed(method, {
      projectId,
      idempotencyKey: `${run}-${key}`,
      ...(method === "projectsCreate" ? {} : position),
      ...extra,
    });
    // A backup answers with the revision that it holds, and recording it made a newer one.
    if (method === "backupCreate") await refresh();
    else follow(value);
    return value;
  };
  const create = async (method: Method, data: Json): Promise<string> =>
    (await write(method, { data })).record.id;
  const approve = async (node: string) => {
    const id = await create("approvalsCreate", {
      node,
      kind: "Aprovação de entrega",
      title: "Aceite",
      justification: "Pronto",
    });
    const { record } = await write("approvalsDecide", {
      id,
      verdict: "Aprovar",
      reason: "Conferido",
    });
    expect(record).toMatchObject({ status: "Aprovada", history: [{ by: AUTHORSHIP }] });
  };
  return { position, send, succeed, read, refresh, write, create, approve };
}

type Client = ReturnType<typeof makeClient>;

const progressIn = (roadmap: Json, id: string): Json =>
  roadmap.nodes.find(({ record }: Json) => record.id === id)?.progress;

/** T3-3: links, a governed handoff, and candidate evidence, observed by the running server. */
async function followSessions(
  { read, write, create }: Client,
  {
    base,
    environment,
    node,
    manifest,
  }: Record<"base" | "environment" | "node", string> & {
    readonly manifest: Json;
  },
) {
  const link = (targetKind: string, externalId: string, at = environment) =>
    create("linksCreate", { node, environment: at, targetKind, externalId, role: "primary" });
  const earlier = await link("thread", "thread-de-outra-maquina", "outra-maquina");
  const gone = await link("thread", "thread-ausente");
  const worktree = await link("worktree", base);
  const spare = await link("run", "run-extra");
  await write("linksDelete", { id: spare });

  const handoff = await write("handoffsCreate", {
    data: {
      node,
      environment,
      fromThreadId: "thread-ausente",
      toThreadId: "thread-seguinte",
      manifestId: manifest.id,
      summary: "Falta conferir a entrega",
    },
  });
  expect(handoff.record).toMatchObject({
    manifestSha256: manifest.sentSha256,
    governance: "governed",
    by: AUTHORSHIP,
  });

  const before = await read("roadmapGet");
  const report = await write("linksReconcile");
  expect(report).toMatchObject({ hasChanges: true, externalChildRuns: [], dispatches: [] });
  const { links } = await read("linksList");
  expect(links.map(({ record }: Json) => [record.id, record.role, record.state])).toEqual([
    [earlier, "additional", "unavailable"],
    [gone, "primary", "orphan"],
    [worktree, "primary", "active"],
  ]);
  const again = await write("linksReconcile");
  expect(again).toMatchObject({ hasChanges: false, revision: report.revision });

  const { record: evidence } = await write("linksCaptureEvidence", {
    node,
    source: { kind: "link", id: gone },
  });
  expect(evidence).toMatchObject({ verification: "declared", submitted: false });
  const after = await read("roadmapGet");
  expect(after.progress).toEqual(before.progress);
  expect(progressIn(after, node)).toEqual(progressIn(before, node));
  return String(evidence.id);
}

/** BY-09: only an authorized source is read, and what it cannot serve is declared. */
async function observeSources({ read, write, create }: Client) {
  const authorize = (label: string, vault: string) =>
    create("memorySourcesAuthorize", { label, vault, scope: ["Notas"] });
  const source = await authorize("Notas sintéticas", "Vault Sintético");
  const { record } = await write("memorySourcesObserve", { id: source });
  expect(record).toMatchObject({ state: "authorized", availability: "available" });
  const missing = await authorize("Fonte ausente", "Vault Ausente");
  expect((await write("memorySourcesObserve", { id: missing })).record).toMatchObject({
    availability: "unavailable",
    reason: "not_found",
  });
  await write("memorySourcesRevoke", { id: missing });
  const { sources, observations } = await read("memorySourcesList");
  expect(sources.map(({ record: item }: Json) => item.state)).toEqual(["authorized", "revoked"]);
  expect(observations.map(({ record: item }: Json) => item)).toMatchObject([
    {
      source,
      status: "available",
      items: [
        {
          path: "Notas/decisao.md",
          state: "observed",
          sha256: NodeCrypto.createHash("sha256").update("# Decisão sintética\n").digest("hex"),
        },
        {
          path: "Notas/credencial.md",
          state: "omitted",
          reason: "residual_secret: provider_token",
        },
      ],
    },
  ]);
}

/** A8: one person takes a whole project from its creation to its formal conclusion. */
async function completeProject(
  client: Client,
  temporary: Client,
  place: Record<"base" | "environment", string>,
) {
  const { read, write, create, approve } = client;
  await write("projectsCreate", { data: { name: "Projeto sintético" } });
  await temporary.write("projectsCreate", { data: { name: "Projeto temporário" } });
  const renamed = await write("projectsUpdate", { patch: { name: "Projeto E2E", team: [1] } });
  expect(renamed.record).toMatchObject({ id: PROJECT, name: "Projeto E2E", team: [1] });

  const criteria = (id: string, met: boolean) => [{ id, text: "Conferido", met, required: true }];
  const group = await create("nodesCreate", {
    title: "Grupo",
    parent: PROJECT,
    requiresReview: true,
  });
  const leaf = (title: string, weight: number) =>
    create("nodesCreate", { title, parent: group, weight, criteria: criteria(title, false) });
  const w3 = await leaf("w3", 3);
  const w1 = await leaf("w1", 1);
  const spare = await create("nodesCreate", { title: "Sobra", parent: group });

  await write("dependenciesCreate", { from: w1, to: w3 });
  await write("dependenciesCreate", { from: w3, to: spare });
  await write("dependenciesDelete", { from: w3, to: spare });
  // Deleted before any acceptance, because losing a step takes the approval of its group back.
  await write("nodesDelete", { id: spare });

  const milestone = await create("milestonesCreate", { title: "Marco", node: group });
  const spareMilestone = await create("milestonesCreate", { title: "Marco extra" });
  await write("milestonesUpdate", {
    id: milestone,
    patch: { members: [w1, w3], approval: "approved" },
  });
  await write("milestonesDelete", { id: spareMilestone });

  const proof = { node: w3, type: "Commit", author: "Equipe" };
  const evidence = await create("evidenceCreate", {
    ...proof,
    title: `Entrega ${SECRETS.github}`,
    ref: `credencial ${SECRETS.github}`,
    criterion: "w3",
  });
  const spareEvidence = await create("evidenceCreate", { ...proof, title: "Prova extra" });
  await write("evidenceVerify", { id: evidence });
  await write("evidenceDelete", { id: spareEvidence });

  const review = async (id: string, patch: Json) => {
    await write("nodesUpdate", {
      id,
      patch: { execution: "executed", review: "awaiting", ...patch },
    });
    await write("nodesUpdate", { id, patch: { review: "approved", approval: "awaiting" } });
  };
  await review(w3, { criteria: criteria("w3", true) });
  await review(w1, { criteria: criteria("w1", true) });
  await review(group, {});

  // A3: everything was executed, yet only the accepted quarter of the weight is complete.
  await approve(w1);
  const quarter = await read("roadmapGet");
  const accepted = { execution: 100, completion: 25, formalState: "open", complete: false };
  expect(progressIn(quarter, group)).toMatchObject({ ...accepted, count: 2, done: 1 });
  expect(quarter.progress).toMatchObject(accepted);
  expect(progressIn(quarter, w1)).toMatchObject({ formalState: "complete", complete: true });
  expect(progressIn(quarter, w3)).toMatchObject({ formalState: "awaiting_approval" });

  await approve(w3);
  const waiting = await read("roadmapGet");
  expect(progressIn(waiting, group)).toMatchObject({
    execution: 100,
    completion: 100,
    formalState: "awaiting_approval",
    complete: false,
  });
  expect(waiting.progress).toMatchObject({ completion: 100, complete: false });

  const decision = await create("decisionsCreate", { title: "Banco separado", node: w3 });
  await write("decisionsUpdate", { id: decision, patch: { status: "Em análise" } });
  const decided = await write("decisionsUpdate", {
    id: decision,
    patch: { status: "Aprovada", reason: "Testado" },
  });
  expect(decided.record).toMatchObject({ status: "Aprovada", approver: AUTHORSHIP });

  await approve(group);
  expect(progressIn(await read("roadmapGet"), group)).toMatchObject({
    completion: 100,
    formalState: "complete",
    complete: true,
  });

  const selection = {
    profile: "full",
    scope: { type: "project" },
    allowedCategories: ["overview", "progress"],
    maxChars: 20_000,
  };
  const preview = await read("contextPreview", selection);
  expect(preview.presentedMarkdown).not.toContain(SECRETS.github);
  expect(preview.omittedCategories).toContain("evidence");
  const { record: briefing } = await write("contextSend", {
    ...selection,
    target: { kind: "governed_export" },
    consent: true,
    consentSha256: preview.presentedSha256,
  });
  expect(briefing).toMatchObject({
    constructedSha256: preview.constructedSha256,
    presentedSha256: preview.presentedSha256,
    authorizedSha256: preview.presentedSha256,
    sentSha256: preview.presentedSha256,
    receivedStatus: "unverified",
  });

  const candidate = await followSessions(client, { ...place, node: w3, manifest: briefing });

  await observeSources(client);
  await write("snapshotsCreate", { data: { label: "Entrega" } });
  const { backupId } = await write("backupCreate");
  expect(await read("backupVerify", { backupId })).toMatchObject({ valid: true, problems: [] });
  await temporary.write("projectsDelete");

  return {
    ids: { group, w3, w1, milestone, evidence, decision, candidate },
    backupId: String(backupId),
    roadmap: await read("roadmapGet"),
    snapshots: await read("snapshotsList"),
    manifests: await read("contextManifests"),
    links: await read("linksList"),
    handoffs: await read("handoffsList"),
    fatigue: await read("fatigueGet"),
    gitEvidence: await read("gitEvidenceList"),
    ciEvidence: await read("ciEvidenceList"),
    terminalEvidence: await read("terminalEvidenceList"),
    runtimePolicy: await read("runtimePolicyGet"),
    capabilities: await read("capabilitiesList"),
    interruptedApprovals: await read("interruptedApprovalsList"),
    memorySources: await read("memorySourcesList"),
    events: (await read("eventsList", { limit: 200 })).events as ReadonlyArray<Json>,
  };
}

type Completed = Awaited<ReturnType<typeof completeProject>>;

/** A9: another process reads the same project back through every read method. */
async function readProjectBack({ succeed, read, refresh }: Client, before: Completed) {
  const { ids, backupId } = before;
  const { projects } = await succeed("projectsList", {});
  expect(projects.map(({ record }: Json) => record.id)).toEqual([PROJECT]);
  await refresh();
  expect(await read("projectsGet")).toMatchObject({
    record: { id: PROJECT, name: "Projeto E2E" },
    lineageId: before.roadmap.lineageId,
    revision: before.roadmap.revision,
  });

  const roadmap = await read("roadmapGet");
  expect(roadmap).toEqual(before.roadmap);
  expect(roadmap.nodes.map(({ record }: Json) => record.id)).toEqual([ids.group, ids.w3, ids.w1]);
  const complete = { execution: 100, completion: 100, formalState: "complete", complete: true };
  for (const id of [ids.group, ids.w3, ids.w1]) {
    expect(progressIn(roadmap, id)).toMatchObject(complete);
  }
  expect(roadmap).toMatchObject({
    dependencies: [{ record: { from: ids.w1, to: ids.w3 } }],
    milestones: [{ record: { id: ids.milestone, approval: "approved" } }],
    evidence: [
      {
        record: {
          id: ids.evidence,
          title: `Entrega ${MARK}`,
          ref: `credencial ${MARK}`,
          verification: "verified",
          verifiedBy: AUTHORSHIP,
        },
      },
      { record: { id: ids.candidate, verification: "declared", submitted: false } },
    ],
    decisions: [
      {
        record: {
          id: ids.decision,
          status: "Aprovada",
          proposer: AUTHORSHIP,
          approver: AUTHORSHIP,
        },
      },
    ],
  });
  expect(await read("nodesGet", { id: ids.group })).toMatchObject({
    record: { title: "Grupo", review: "approved", approval: "approved" },
    progress: complete,
  });

  const page = await read("eventsList", { limit: 5 });
  expect(page.events).toHaveLength(5);
  const rest = await read("eventsList", { limit: 200, cursor: page.nextCursor });
  expect(rest.nextCursor).toBeNull();
  expect([...page.events, ...rest.events]).toEqual(before.events);
  expect(page.events[0].title).toBe("Projeto criado · Projeto sintético");
  expect(before.events.every(({ by }) => /^decidido pela sessão /.test(by))).toBe(true);

  const snapshots = await read("snapshotsList");
  expect(snapshots).toEqual(before.snapshots);
  expect(snapshots).toMatchObject({
    snapshots: [{ record: { label: "Entrega", metrics: { completion: 100, done: 2, count: 2 } } }],
  });
  expect(await read("contextManifests")).toEqual(before.manifests);
  expect(await read("linksList")).toEqual(before.links);
  expect(await read("handoffsList")).toEqual(before.handoffs);
  expect(await read("fatigueGet")).toEqual(before.fatigue);
  expect(await read("gitEvidenceList")).toEqual(before.gitEvidence);
  expect(await read("ciEvidenceList")).toEqual(before.ciEvidence);
  expect(await read("terminalEvidenceList")).toEqual(before.terminalEvidence);
  expect(await read("runtimePolicyGet")).toEqual(before.runtimePolicy);
  expect(await read("capabilitiesList")).toEqual(before.capabilities);
  expect(await read("interruptedApprovalsList")).toEqual(before.interruptedApprovals);
  expect(await read("memorySourcesList")).toEqual(before.memorySources);
  expect(await read("backupVerify", { backupId })).toMatchObject({ valid: true, problems: [] });
}

/** A9: the backup of the first process undoes what the second one wrote. */
async function restoreLive({ position, send, read, write }: Client, before: Completed) {
  const { lineageId: _lineage, revision: _revision, ...content } = before.roadmap;
  // The same server came back, so it sees the same sessions and records nothing.
  expect(await write("linksReconcile")).toMatchObject({
    hasChanges: false,
    revision: before.roadmap.revision,
  });
  const stale = {
    projectId: PROJECT,
    idempotencyKey: "a9-extra",
    ...position,
    data: { title: "Depois do backup", parent: PROJECT },
  };
  const { idempotencyKey, data } = stale;
  const extra = await write("nodesCreate", { idempotencyKey, data });
  const changed = await read("roadmapGet");
  expect(changed.nodes).toHaveLength(4);
  expect(changed.progress.complete).toBe(false);

  const report = await write("backupRestore", { backupId: before.backupId });
  expect(report.previousLineageId).toBe(stale.lineageId);
  expect(report.lineageId).not.toBe(stale.lineageId);
  const restored = await read("roadmapGet");
  expect(restored).toMatchObject(content);
  expect(restored.nodes).toHaveLength(3);
  expect(restored.lineageId).toBe(report.lineageId);
  // An authorization does not come back from a backup.
  expect(await read("memorySourcesList")).toMatchObject({
    sources: [
      { record: { state: "revoked", reason: "restored_requires_authorization" } },
      { record: { state: "revoked" } },
    ],
    observations: [],
  });
  expect(await send("nodesGet", { projectId: PROJECT, id: extra.record.id })).toMatchObject({
    ok: false,
    error: { _tag: "HermesNotFoundError" },
  });
  expect(await send("nodesCreate", stale)).toMatchObject({
    ok: false,
    error: { _tag: "HermesLineageError", currentLineageId: report.lineageId },
  });

  const { events } = await read("eventsList", { limit: 200 });
  expect(events.slice(0, before.events.length)).toEqual(before.events);
  expect(events.slice(before.events.length).map(({ title }: Json) => title)).toEqual([
    "Etapa criada · Depois do backup",
    `Backup restaurado · ${before.backupId}`,
  ]);
}

/** What Hermes must never touch in the database of T3. */
function checkT3Database(base: string) {
  expect(integrityOf(t3Path(base))).toEqual(["ok"]);
  const [tables, migrations] = readDatabase(t3Path(base), (db) => [
    db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE '%hermes%'").all(),
    db.prepare("SELECT * FROM effect_sql_migrations").all(),
  ]);
  expect(tables).toEqual([]);
  expect(migrations?.length).toBeGreaterThan(100);
  expect(migrations?.filter(({ name }) => /hermes/i.test(String(name)))).toEqual([]);
  return migrations;
}

// The regression shards run this folder without a build. The Hermes job builds first, and its
// summary fails when nothing here passes.
describe.skipIf(!BUILT_SERVER.exists())("built server, two runs", () => {
  it.effect("A8 and A9 complete a project, restart, read it back, and restore it live", () =>
    Effect.gen(function* () {
      const base = yield* temporaryDirectory;
      const journal: Journal = { tags: new Set(), answers: [] };
      writeVault(base);
      const vault = fingerprint(vaultRootOf(base));

      const completed = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* start(base);
          const rpc = yield* connect(server);
          const client = makeClient(rpc, journal, PROJECT, "a8");
          const temporary = makeClient(rpc, journal, TEMPORARY, "a8");
          const environment = yield* environmentOf(server);
          const result = yield* Effect.promise(() =>
            completeProject(client, temporary, { base, environment }),
          );
          yield* stop(server);
          return result;
        }),
      );
      expect(integrityOf(hermesPath(base))).toEqual(["ok"]);
      const migrations = checkT3Database(base);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* start(base);
          const client = makeClient(yield* connect(server), journal, PROJECT, "a9");
          yield* Effect.promise(async () => {
            await readProjectBack(client, completed);
            await restoreLive(client, completed);
          });
          yield* stop(server);
        }),
      );
      expect(integrityOf(hermesPath(base))).toEqual(["ok"]);
      expect(checkT3Database(base)).toEqual(migrations);

      const rows = JSON.stringify(readDatabase(hermesPath(base), dumpRows));
      expect(rows).toContain(MARK);
      expect(rows).not.toContain(SECRETS.github);
      expect(journal.answers.filter((answer) => answer.includes(SECRETS.github))).toEqual([]);
      const files = hermesFiles(base);
      expect(files.length).toBeGreaterThanOrEqual(4);
      const leaking = files.filter((path) => NodeFS.readFileSync(path).includes(SECRETS.github));
      expect(leaking.map((path) => NodePath.basename(path))).toEqual([]);

      expect([...journal.tags].toSorted()).toEqual(Object.values(HERMES_WS_METHODS).toSorted());
      expect(journal.tags.size).toBe(49);
      expect(fingerprint(vaultRootOf(base))).toEqual(vault);
    }),
  );
});
