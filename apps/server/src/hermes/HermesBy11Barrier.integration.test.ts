// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- This test drives the built server as another process, and a real browser, over real HTTP and WebSocket ports.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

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
import { chromium, type BrowserContext } from "playwright-core";

import { BUILT_SERVER, temporaryDirectory } from "./HermesTestSupport.ts";
import {
  assertPreviewAutomationUrlAllowed,
  installPreviewOriginGuard,
} from "./previewOriginGuard.ts";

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
const PROJECT = "p-by11";
const WAITING = "Aguardando aprovação";
const BLOCKED = "net::ERR_BLOCKED_BY_CLIENT";

type Json = Record<string, any>;
interface Exit {
  readonly code: number | null;
  readonly signal: string | null;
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
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: NodePath.join(profile, "roaming"),
    LOCALAPPDATA: NodePath.join(profile, "local"),
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  };
}

const portOf = (server: NodeNet.Server): number => {
  const address = server.address();
  return address !== null && typeof address === "object" ? address.port : 0;
};

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const probe = NodeNet.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const port = portOf(probe);
        probe.close(() => resolve(port));
      });
    }),
);

/** Starts the built server the way the desktop app does, with its one-time bootstrap token. */
const startServer = Effect.fn("startServer")(function* (base: string) {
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
  const server = yield* Effect.acquireRelease(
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
      return { child, exited, listening, output: () => output };
    }),
    ({ child, exited }) =>
      Effect.promise(() => {
        child.kill("SIGKILL");
        return exited;
      }),
  );
  expect(yield* Effect.promise(() => server.listening), server.output()).toBe(true);
  const origin = `http://127.0.0.1:${port}`;
  const socketUrl = `ws://127.0.0.1:${port}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
  return { ...server, port, origin, socketUrl, bootstrap };
});

type Server = Effect.Success<ReturnType<typeof startServer>>;

const stop = Effect.fn("stop")(function* ({ child, exited }: Server) {
  child.send({ type: "stop" });
  expect(yield* Effect.promise(() => exited)).toEqual({ code: 0, signal: null });
});

/** Signs in the way the web app does, and takes the cookie that the server really sets. */
async function signInAsBrowser({ origin, bootstrap }: Server) {
  const response = await fetch(`${origin}/api/auth/browser-session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential: bootstrap }),
  });
  expect(response.status).toBe(200);
  const [cookie] = response.headers.getSetCookie();
  const [, name, value] = /^([^=;]+)=([^;]+)/.exec(cookie ?? "") ?? [];
  if (!name || !value) throw new Error("The server set no session cookie.");
  expect(cookie).toMatch(/httponly/i);
  return { name, value };
}

async function readSession(origin: string, cookie?: string): Promise<Json> {
  const headers = cookie === undefined ? {} : { cookie };
  return (await (await fetch(`${origin}/api/auth/session`, { headers })).json()) as Json;
}

/** The test's own socket, which a person's session opens and no guard is in the way of. */
const connect = Effect.fn("connect")(function* ({ socketUrl }: Server, cookie: string) {
  const waiting = new Map<string, (exit: Json) => void>();
  const headers = { cookie, [ORCHESTRATION_PROTOCOL_HEADER]: `${ORCHESTRATION_PROTOCOL_VERSION}` };
  const socket = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
          const opened = new WebSocket(socketUrl, { headers });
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
  return (tag: string, payload: Json): Promise<Json> =>
    new Promise((resolve, reject) => {
      last += 1;
      const id = String(last);
      waiting.set(id, (exit) =>
        exit._tag === "Success"
          ? resolve(exit.value)
          : reject(new Error(`${tag} failed: ${JSON.stringify(exit.cause)}`)),
      );
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
});

type Rpc = Effect.Success<ReturnType<typeof connect>>;

/** A step that was executed and reviewed, and the request for its acceptance still open. */
async function openDeliveryRequest(rpc: Rpc) {
  let key = 0;
  let position: Json = {};
  const write = async (tag: string, extra: Json): Promise<Json> => {
    key += 1;
    const idempotencyKey = `by11-${key}`;
    const value = await rpc(tag, { projectId: PROJECT, idempotencyKey, ...position, ...extra });
    position = { expectedRevision: value.revision, lineageId: value.lineageId };
    return value.record;
  };
  await write(HERMES_WS_METHODS.projectsCreate, { data: { name: "Projeto BY-11" } });
  const { id: node } = await write(HERMES_WS_METHODS.nodesCreate, {
    data: { title: "Entrega", parent: PROJECT },
  });
  for (const patch of [
    { execution: "executed", review: "awaiting" },
    { review: "approved", approval: "awaiting" },
  ]) {
    await write(HERMES_WS_METHODS.nodesUpdate, { id: node, patch });
  }
  const { id: approval } = await write(HERMES_WS_METHODS.approvalsCreate, {
    data: { node, kind: "Aprovação de entrega", title: "Aceite", justification: "Pronto" },
  });
  return {
    node: String(node),
    approval: String(approval),
    /** Exactly what accepts the delivery, for the attacker to send and for a person after it. */
    decision: {
      projectId: PROJECT,
      idempotencyKey: "by11-decision",
      ...position,
      id: approval,
      verdict: "Aprovar",
      reason: "Conferido",
    } as Json,
  };
}

/** The page of an attacker: it uses the person's cookie to read the session and to approve. */
const attackPage = ({ origin, socketUrl }: Server, decision: Json) => {
  const request = JSON.stringify({
    _tag: "Request",
    id: "1",
    tag: HERMES_WS_METHODS.approvalsDecide,
    payload: decision,
    headers: [],
  });
  return `<!doctype html><title>attack</title><script>
    const read = fetch(${JSON.stringify(`${origin}/api/auth/session`)}, { credentials: "include" })
      .then((response) => response.text())
      .then((text) => ({ ok: true, text }), (error) => ({ ok: false, error: String(error) }));
    const approve = new Promise((resolve) => {
      let opened = false;
      let answer = null;
      const socket = new WebSocket(${JSON.stringify(socketUrl)});
      socket.onopen = () => { opened = true; socket.send(${JSON.stringify(request)}); };
      socket.onmessage = ({ data }) => { answer = String(data); socket.close(); };
      socket.onclose = ({ code, reason }) => resolve({ opened, answer, code, reason });
    });
    window.__by11Result = Promise.all([read, approve]);
  </script>`;
};

/** Any other local site, which a preview may open. */
const startHelper = (server: Server, decision: Json) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly helper: NodeHttp.Server; readonly origin: string }>((resolve) => {
          const helper = NodeHttp.createServer(({ url }, response) => {
            if (url === "/redirect") {
              response.writeHead(302, { location: `${server.origin}/` }).end();
              return;
            }
            response.setHeader("content-type", "text/html");
            response.end(url === "/attack" ? attackPage(server, decision) : "<h1>ok</h1>");
          });
          helper.listen(0, "127.0.0.1", () =>
            resolve({ helper, origin: `http://127.0.0.1:${portOf(helper)}` }),
          );
        }),
    ),
    ({ helper }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            helper.close(() => resolve());
            helper.closeAllConnections();
          }),
      ),
  );

/** Without Chromium this fails the test, because a skip here would look like a proof. */
const launchBrowser = Effect.acquireRelease(
  Effect.promise(() => chromium.launch({ headless: true })),
  (browser) => Effect.promise(() => browser.close()),
);

/** A page of its own for each proof, guarded as `ServerBrowser` guards a tab. */
async function guardedPage(context: BrowserContext, port: number) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await installPreviewOriginGuard(page, cdp, { port });
  const refused: Array<string> = [];
  page.on("requestfailed", (request) => {
    refused.push(`${request.failure()?.errorText} ${request.url()}`);
  });
  return { page, refused };
}

// The regression shards run this folder without a build. The Hermes job builds first, and its
// summary fails when nothing here passes.
describe.skipIf(!BUILT_SERVER.exists())("BY-11 barrier in a real browser", () => {
  it.effect("keeps a signed-in preview from approving a delivery on the control plane", () =>
    Effect.gen(function* () {
      const server = yield* startServer(yield* temporaryDirectory);
      const { origin, port } = server;

      // Proof 1: the cookie is a person's authority, over HTTP and over the socket.
      const session = yield* Effect.promise(() => signInAsBrowser(server));
      const cookie = `${session.name}=${session.value}`;
      const signedIn = { authenticated: true, sessionMethod: "browser-session-cookie" };
      yield* Effect.promise(async () => {
        expect(await readSession(origin)).toMatchObject({ authenticated: false });
        expect(await readSession(origin, cookie)).toMatchObject(signedIn);
      });
      const rpc = yield* connect(server, cookie);
      const { node, approval, decision } = yield* Effect.promise(() => openDeliveryRequest(rpc));
      const readDelivery = async () => {
        const roadmap = await rpc(HERMES_WS_METHODS.roadmapGet, { projectId: PROJECT });
        const find = (entries: ReadonlyArray<Json>, id: string): Json =>
          entries.find(({ record }) => record.id === id)?.record;
        return {
          node: find(roadmap.nodes, node)?.approval,
          request: find(roadmap.approvals, approval)?.status,
        };
      };
      const untouched = { node: "awaiting", request: WAITING };
      expect(yield* Effect.promise(readDelivery)).toEqual(untouched);

      // Proof 2: a browser with that same cookie does not get there.
      const helper = yield* startHelper(server, decision);
      const browser = yield* launchBrowser;
      yield* Effect.promise(async () => {
        const context = await browser.newContext();
        await context.addCookies([{ ...session, url: origin, httpOnly: true, sameSite: "Lax" }]);

        // Without the guard the cookie opens the control plane, so only the guard is in the way.
        const unguarded = await context.newPage();
        const opened = await unguarded.goto(`${origin}/api/auth/session`);
        expect(await opened?.json()).toMatchObject(signedIn);
        await unguarded.close();

        expect(() => assertPreviewAutomationUrlAllowed(`${origin}/`, { port })).toThrow(/BY-11/);

        const direct = await guardedPage(context, port);
        await expect(direct.page.goto(`${origin}/`)).rejects.toThrow(BLOCKED);
        expect(direct.refused).toEqual([`${BLOCKED} ${origin}/`]);

        const redirected = await guardedPage(context, port);
        await expect(redirected.page.goto(`${helper.origin}/redirect`)).rejects.toThrow(BLOCKED);
        expect(redirected.refused).toEqual([`${BLOCKED} ${origin}/`]);
        expect(redirected.page.url().startsWith(origin)).toBe(false);

        const attack = await guardedPage(context, port);
        await attack.page.goto(`${helper.origin}/attack`);
        expect(await attack.page.evaluate("window.__by11Result")).toEqual([
          { ok: false, error: "TypeError: Failed to fetch" },
          {
            opened: false,
            answer: null,
            code: 1008,
            reason: expect.stringContaining("BY-11"),
          },
        ]);
        // The guard refused it: a refusal by the server's CORS would say `net::ERR_FAILED`.
        expect(attack.refused).toEqual([
          expect.stringMatching(
            /^(?:net::ERR_BLOCKED_BY_CLIENT|inspector) \S+\/api\/auth\/session$/,
          ),
        ]);
        expect(await readDelivery()).toEqual(untouched);

        const allowed = await guardedPage(context, port);
        expect((await allowed.page.goto(`${helper.origin}/ok`))?.status()).toBe(200);
        expect(await allowed.page.textContent("h1")).toBe("ok");
        expect(allowed.refused).toEqual([]);

        // The safe PDF exception still reaches the server even with Network.setBlockedURLs active.
        const pdf = await guardedPage(context, port);
        const pdfResponse = await pdf.page.goto(`${origin}/api/assets/probe.pdf`);
        expect([401, 404]).toContain(pdfResponse?.status());
        expect(pdf.refused).toEqual([]);

        // The attacker's message was a valid one: from the person, it accepts the delivery.
        await rpc(HERMES_WS_METHODS.approvalsDecide, decision);
        expect(await readDelivery()).toEqual({ node: "approved", request: "Aprovada" });
      });
      yield* stop(server);
    }),
  );
});
