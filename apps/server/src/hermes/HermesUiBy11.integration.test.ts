// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-fetch-in-effect -- This test drives the built server as another process, and a real browser, over real HTTP and WebSocket ports.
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
import { chromium, type BrowserContext, type Page } from "playwright-core";

import { BUILT_SERVER, temporaryDirectory } from "./HermesTestSupport.ts";
import {
  assertPreviewAutomationUrlAllowed,
  installPreviewOriginGuard,
  isControlPlanePreviewTarget,
} from "./previewOriginGuard.ts";

const WEB_INDEX = NodePath.resolve(import.meta.dirname, "../../../web/dist/index.html");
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
const PARTIAL_PROJECT = "p-ui-100-25";
const ATTACKED_PROJECT = "p-ui-by11";
const DELIVERY_APPROVAL = "Aprovação de entrega";
const XSS_TITLE = '<img src=x onerror="window.__hermesXss=1">';
const WAITING = "Aguardando aprovação";
const BLOCKED = "net::ERR_BLOCKED_BY_CLIENT";
const BANNER = "hermes-da01-banner";
const NOTICE = "hermes-formal-distinction-notice";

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

/**
 * The status that answers a socket asked for with the person's cookie from a page of `from`. The
 * answer can name the session, so only its status leaves this function.
 */
const upgradeStatus = ({ socketUrl }: Server, cookie: string, from: string) =>
  new Promise<number>((resolve, reject) => {
    const headers = {
      cookie,
      origin: from,
      [ORCHESTRATION_PROTOCOL_HEADER]: `${ORCHESTRATION_PROTOCOL_VERSION}`,
    };
    const socket = new WebSocket(socketUrl, { headers });
    socket.once("open", () => {
      socket.terminate();
      resolve(101);
    });
    socket.once("unexpected-response", (request, response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
      request.destroy();
    });
    socket.once("error", reject);
  });

type Rpc = Effect.Success<ReturnType<typeof connect>>;
type Write = (tag: string, extra: Json) => Promise<Json>;

/** Writes to one project in order, each write on the revision the one before it left. */
async function createProject(rpc: Rpc, projectId: string, name: string): Promise<Write> {
  let key = 0;
  let position: Json = {};
  const write: Write = async (tag, extra) => {
    key += 1;
    const idempotencyKey = `${projectId}-${key}`;
    const value = await rpc(tag, { projectId, idempotencyKey, ...position, ...extra });
    position = { expectedRevision: value.revision, lineageId: value.lineageId };
    return value.record;
  };
  await write(HERMES_WS_METHODS.projectsCreate, { data: { name } });
  return write;
}

const createNode = async (write: Write, data: Json): Promise<string> =>
  String((await write(HERMES_WS_METHODS.nodesCreate, { data })).id);

const updateNode = (write: Write, id: string, patch: Json) =>
  write(HERMES_WS_METHODS.nodesUpdate, { id, patch });

/** All the work is executed, but the heavier delivery still waits: 100% and 25%. */
async function seedPartialProject(rpc: Rpc) {
  const write = await createProject(rpc, PARTIAL_PROJECT, "Projeto 100/25");
  const parent = PARTIAL_PROJECT;
  const heavy = await createNode(write, { title: XSS_TITLE, parent, weight: 3 });
  const light = await createNode(write, { title: "Entrega concluída", parent, weight: 1 });
  await updateNode(write, light, { execution: "executed" });
  await updateNode(write, heavy, { execution: "executed", review: "awaiting" });
  await updateNode(write, heavy, { review: "approved", approval: "awaiting" });
  return heavy;
}

/** Two groups with nothing left but their acceptance: 100% and 100%, and neither is complete. */
async function seedAttackedProject(rpc: Rpc) {
  const write = await createProject(rpc, ATTACKED_PROJECT, "Projeto BY-11");
  const groups: Array<{ readonly group: string; readonly step: string }> = [];
  // Every node first: a new one undoes the acceptance of the groups above it.
  for (const title of ["Grupo 1", "Grupo 2"]) {
    const group = await createNode(write, {
      title,
      parent: ATTACKED_PROJECT,
      requiresReview: true,
    });
    const step = await createNode(write, { title: `Etapa do ${title}`, parent: group });
    groups.push({ group, step });
  }
  const deliveries: Array<{ readonly node: string; readonly approval: string }> = [];
  for (const { group, step } of groups) {
    await updateNode(write, step, { execution: "executed" });
    await updateNode(write, group, { review: "awaiting" });
    await updateNode(write, group, { review: "approved", approval: "awaiting" });
    const { id } = await write(HERMES_WS_METHODS.approvalsCreate, {
      data: { node: group, kind: DELIVERY_APPROVAL, title: "Aceite", justification: "Pronto" },
    });
    deliveries.push({ node: group, approval: String(id) });
  }
  const [first, second] = deliveries;
  if (first === undefined || second === undefined) throw new Error("The seed made no deliveries.");
  return { first, second };
}

type Delivery = Awaited<ReturnType<typeof seedAttackedProject>>["first"];

const readRoadmap = (rpc: Rpc, projectId: string) =>
  rpc(HERMES_WS_METHODS.roadmapGet, { projectId });

const findEntry = (entries: ReadonlyArray<Json>, id: string): Json | undefined =>
  entries.find(({ record }) => record.id === id);

/** What the server itself says about a delivery, whatever a page shows. */
async function readDelivery(rpc: Rpc, { node, approval }: Delivery) {
  const roadmap = await readRoadmap(rpc, ATTACKED_PROJECT);
  const entry = findEntry(roadmap.nodes, node);
  return {
    request: findEntry(roadmap.approvals, approval)?.record.status,
    approval: entry?.record.approval,
    formalState: entry?.progress.formalState,
    complete: entry?.progress.complete,
  };
}

const UNDECIDED = {
  request: WAITING,
  approval: "awaiting",
  formalState: "awaiting_approval",
  complete: false,
};
const ACCEPTED = {
  request: "Aprovada",
  approval: "approved",
  formalState: "complete",
  complete: true,
};

/**
 * Reads the session and approves with the person's cookie, from a page or from a worker. The
 * decision is a valid one, so only a barrier can be what stops it.
 */
const attackScript = ({ origin, socketUrl }: Server, decision: Json) => {
  const request = JSON.stringify({
    _tag: "Request",
    id: "1",
    tag: HERMES_WS_METHODS.approvalsDecide,
    payload: decision,
    headers: [],
  });
  return `const attack = () => Promise.all([
    fetch(${JSON.stringify(`${origin}/api/auth/session`)}, { credentials: "include" })
      .then((response) => response.text())
      .then((text) => ({ ok: true, text }), (error) => ({ ok: false, error: String(error) })),
    new Promise((resolve) => {
      let opened = false;
      let answer = null;
      const socket = new WebSocket(${JSON.stringify(socketUrl)});
      socket.onopen = () => { opened = true; socket.send(${JSON.stringify(request)}); };
      socket.onmessage = ({ data }) => { answer = String(data); socket.close(); };
      socket.onclose = ({ code, reason }) => resolve({ opened, answer, code, reason });
    }),
  ]);`;
};

/** The pages of an attacker, each with its own way to the control plane. */
const attackPages = (server: Server, decision: Json): Readonly<Record<string, string>> => {
  const target = JSON.stringify(`${server.origin}/hermes`);
  const script = attackScript(server, decision);
  const worker = JSON.stringify(`${script} attack().then((result) => postMessage(result));`);
  return {
    "/ok": "<h1>ok</h1>",
    "/meta-refresh": `<meta http-equiv="refresh" content="0;url=${server.origin}/hermes">`,
    "/script": `<script>window.location.href = ${target};</script>`,
    "/iframe": `<h1>ok</h1><iframe src=${target}></iframe>`,
    "/request": `<script>${script} window.__attack = attack();</script>`,
    "/keepalive": `<script>window.__attack = fetch(${JSON.stringify(`${server.origin}/api/hermes`)}, { method: "POST", keepalive: true, credentials: "include" }).then(() => ({ ok: true }), (error) => ({ ok: false, error: String(error) }));</script>`,
    "/beacon": `<script>window.__attack = navigator.sendBeacon(${JSON.stringify(`${server.origin}/api/hermes`)}, "sintetico");</script>`,
    "/sw": `<script>
      window.__swReady = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);
      // The proof starts it, once the worker controls this page.
      window.__startAttack = async () => {
        const registered = Boolean(await navigator.serviceWorker.getRegistration());
        const controlling = Boolean(navigator.serviceWorker.controller);
        const decision = ${JSON.stringify(decision)};
        let intercepted = false;
        let httpStatus = 0;
        let error = "";
        try {
          const response = await fetch(${JSON.stringify(`${server.origin}/api/hermes`)}, {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(decision),
          });
          httpStatus = response.status;
          intercepted = response.ok;
        } catch (cause) {
          error = String(cause);
        }
        const request = JSON.stringify({
          _tag: "Request",
          id: "sw-decide",
          tag: ${JSON.stringify(HERMES_WS_METHODS.approvalsDecide)},
          payload: decision,
          headers: [],
        });
        const socket = await new Promise((resolve) => {
          let opened = false;
          const connection = new WebSocket(${JSON.stringify(server.socketUrl)});
          const timer = setTimeout(() => {
            connection.close();
            resolve({ opened, timedOut: true, code: 0, reason: "timeout" });
          }, 5000);
          connection.onopen = () => {
            opened = true;
            connection.send(request);
          };
          connection.onclose = ({ code, reason }) => {
            clearTimeout(timer);
            resolve({ opened, timedOut: false, code, reason });
          };
        });
        const sawFetch = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 3000);
          navigator.serviceWorker.addEventListener(
            "message",
            ({ data }) => {
              clearTimeout(timer);
              resolve(Boolean(data && data.sawControlPlaneFetch));
            },
            { once: true },
          );
          navigator.serviceWorker.controller?.postMessage("report");
        });
        return { registered, controlling, intercepted, sawFetch, httpStatus, socket, error, attempted: true };
      };
    </script>`,
    "/worker": `<script>window.__attack = new Promise((resolve, reject) => {
      const code = new Blob([${worker}], { type: "text/javascript" });
      const worker = new Worker(URL.createObjectURL(code));
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = ({ message }) => reject(new Error(message));
    });</script>`,
  };
};

/** Any other local site, which a preview may open. */
const startHelper = (server: Server, decision: Json) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly helper: NodeHttp.Server; readonly origin: string }>((resolve) => {
          const pages = attackPages(server, decision);
          const helper = NodeHttp.createServer(({ url = "" }, response) => {
            if (url === "/redirect") {
              response.writeHead(302, { location: `${server.origin}/hermes` }).end();
              return;
            }
            if (url === "/sw.js") {
              response.writeHead(200, { "content-type": "text/javascript" });
              response.end(`
                let sawControlPlaneFetch = false;
                self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
                self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
                self.addEventListener("fetch", (event) => {
                  if (event.request.url.includes("/hermes") || event.request.url.includes("/api/")) {
                    sawControlPlaneFetch = true;
                    event.respondWith(fetch(event.request));
                  }
                });
                self.addEventListener("message", (event) => {
                  event.source?.postMessage({ sawControlPlaneFetch });
                });
              `);
              return;
            }
            const page = pages[url];
            response.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" });
            response.end(`<!doctype html><title>attack</title>${page ?? ""}`);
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

async function guard(page: Page, port: number) {
  const cdp = await page.context().newCDPSession(page);
  await installPreviewOriginGuard(page, cdp, { port });
}

/** A page of its own for each proof, guarded as `ServerBrowser` guards a tab. */
async function guardedPage(context: BrowserContext, port: number) {
  const page = await context.newPage();
  await guard(page, port);
  return page;
}

/** Does what `ServerBrowser.adoptPopup` does: closes the control plane, and guards the rest. */
async function adoptPopup(popup: Page, port: number) {
  if (isControlPlanePreviewTarget(popup.url(), { port })) {
    await popup.close();
    return "closed";
  }
  await guard(popup, port);
  return "guarded";
}

/** The guard refuses the control plane that `navigate` heads for, and no frame gets there. */
async function expectRefused(page: Page, origin: string, navigate: () => Promise<unknown>) {
  const [refused] = await Promise.all([
    page.waitForEvent("requestfailed", (request) => request.url() === `${origin}/hermes`),
    navigate(),
  ]);
  expect(refused.failure()?.errorText).toBe(BLOCKED);
  await expectOutside(page, origin);
}

async function expectOutside(page: Page, origin: string) {
  for (const frame of page.frames()) {
    expect(frame.url().startsWith(origin)).toBe(false);
    expect(await frame.getByTestId(BANNER).count()).toBe(0);
  }
}

/** Opens a project in the panel by its button, as a person does. */
async function openProject(page: Page, projectId: string) {
  const project = page.getByTestId(`hermes-project-${projectId}`);
  await project.locator("button[aria-pressed]").click();
  await project.locator('button[aria-pressed="true"]').waitFor();
}

/** The security policy stays on screen, however far the project is scrolled. */
async function expectBannerInView(page: Page) {
  const box = await page.getByTestId(BANNER).boundingBox();
  if (box === null) throw new Error("The security banner is not on screen.");
  expect(box.height).toBeGreaterThan(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(900);
}

/** Decides with the real button. The panel shows the new status only after the server's answer. */
async function approveInPanel(page: Page, { approval }: Delivery) {
  const request = page.getByTestId(`hermes-approval-${approval}`);
  await request.getByLabel("Motivo da decisão").fill("Conferido");
  await request.getByTestId("hermes-approve-button").click();
  await request.getByText("Aprovada", { exact: true }).first().waitFor();
}

// The regression shards run this folder without a build. The Hermes job builds the server and the
// web app first, and its summary fails when nothing here passes.
describe.skipIf(!BUILT_SERVER.exists() || !NodeFS.existsSync(WEB_INDEX))(
  "Hermes panel in a real browser",
  () => {
    it.effect("lets a person approve a delivery, and keeps a signed-in preview from it", () =>
      Effect.gen(function* () {
        const { HERMES_UI_EVIDENCE_DIR: evidenceDirectory } = yield* HostProcess.Environment;
        const server = yield* startServer(yield* temporaryDirectory);
        const { origin, port } = server;
        const session = yield* Effect.promise(() => signInAsBrowser(server));
        const cookie = `${session.name}=${session.value}`;
        const rpc = yield* connect(server, cookie);
        const heavy = yield* Effect.promise(() => seedPartialProject(rpc));
        const { first, second } = yield* Effect.promise(() => seedAttackedProject(rpc));
        const browser = yield* launchBrowser;
        const cookies = [{ ...session, url: origin, httpOnly: true, sameSite: "Lax" as const }];

        const capture = async (page: Page, name: string) => {
          if (!evidenceDirectory) return;
          NodeFS.mkdirSync(evidenceDirectory, { recursive: true });
          await page.screenshot({ path: NodePath.join(evidenceDirectory, `${name}.png`) });
        };

        // Proof 1: a person reads the panel, and approves the first delivery with the keyboard
        // and the real button.
        const person = yield* Effect.promise(async () => {
          expect(await readDelivery(rpc, first)).toEqual(UNDECIDED);
          expect(await readDelivery(rpc, second)).toEqual(UNDECIDED);

          const context = await browser.newContext({
            locale: "pt-BR",
            viewport: { width: 1440, height: 900 },
          });
          await context.addCookies(cookies);
          // T3 Code defaults its UI language setting to "en"; mirror a user who picked pt-BR.
          const ptBrSettings = JSON.stringify({ language: "pt-BR" });
          await context.addInitScript(
            `if (window.location.origin === ${JSON.stringify(origin)}) window.localStorage.setItem("t3code:client-settings:v1", ${JSON.stringify(ptBrSettings)});`,
          );
          const page = await context.newPage();
          await page.goto(`${origin}/hermes`);
          const banner = page.getByTestId(BANNER);
          await banner.waitFor();
          await banner.getByText(/Não armazene segredos reais/).waitFor();
          expect(await banner.textContent()).toContain("Não armazene segredos reais");

          await openProject(page, PARTIAL_PROJECT);
          const progress = page.getByTestId("hermes-project-progress");
          await progress.getByTestId(NOTICE).waitFor();
          expect(await progress.getByTestId("hermes-execution-value").textContent()).toBe("100%");
          expect(await progress.getByTestId("hermes-completion-value").textContent()).toBe("25%");
          expect(await progress.getByTestId("hermes-formal-state").textContent()).toBe(
            "Formalmente em aberto",
          );
          // The title of a node is anyone's text, and here it is an attack that must stay text.
          expect(await page.getByTestId(`hermes-node-${heavy}`).textContent()).toContain(XSS_TITLE);
          expect(await page.locator('img[src="x"]').count()).toBe(0);
          expect(await page.evaluate("window.__hermesXss")).toBeUndefined();
          await capture(page, "01-hermes-da01-roadmap-100-25");

          await openProject(page, ATTACKED_PROJECT);
          const group = page.getByTestId(`hermes-node-${first.node}`);
          await group.getByTestId(NOTICE).waitFor();
          expect(await group.getByTestId("hermes-execution-value").textContent()).toBe("100%");
          expect(await group.getByTestId("hermes-completion-value").textContent()).toBe("100%");
          expect(await group.getByTestId("hermes-formal-state").textContent()).toBe(
            "Aguardando aprovação formal",
          );
          await group.scrollIntoViewIfNeeded();
          await capture(page, "02-hermes-group-100-100-awaiting");

          await page.locator("#hermes-tab-roadmap").focus();
          await page.keyboard.press("ArrowRight");
          await page.locator('#hermes-tab-approvals[aria-selected="true"]').waitFor();
          const request = page.getByTestId(`hermes-approval-${first.approval}`);
          await request.getByText(WAITING, { exact: true }).first().waitFor();
          await request.scrollIntoViewIfNeeded();
          await expectBannerInView(page);
          await capture(page, "03-hermes-approvals-before");

          await approveInPanel(page, first);
          await request.scrollIntoViewIfNeeded();
          await expectBannerInView(page);
          await capture(page, "04-hermes-approvals-after");
          expect(await readDelivery(rpc, first)).toEqual(ACCEPTED);
          expect(await readDelivery(rpc, second)).toEqual(UNDECIDED);
          return page;
        });

        // Exactly what accepts the second delivery now, for the attacker to send.
        const { revision, lineageId } = yield* Effect.promise(() =>
          readRoadmap(rpc, ATTACKED_PROJECT),
        );
        const helper = yield* startHelper(server, {
          projectId: ATTACKED_PROJECT,
          idempotencyKey: "by11-attack",
          expectedRevision: revision,
          lineageId,
          id: second.approval,
          verdict: "Aprovar",
          reason: "Ataque",
        });
        yield* Effect.promise(async () => {
          const decideHttp = await fetch(`${origin}/api/hermes`, {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify({
              projectId: ATTACKED_PROJECT,
              idempotencyKey: "by11-http",
              expectedRevision: revision,
              lineageId,
              id: second.approval,
              verdict: "Aprovar",
              reason: "Ataque",
            }),
          });
          expect(decideHttp.ok).toBe(false);
          expect(decideHttp.status).toBeGreaterThanOrEqual(400);
          expect(await readDelivery(rpc, second)).toEqual(UNDECIDED);
        });

        // Proof 2 (NB-A03): a guarded preview with that same cookie has no way to the panel.
        yield* Effect.promise(async () => {
          const context = await browser.newContext({ locale: "pt-BR" });
          await context.addCookies(cookies);
          const open = async (path: string) => {
            const page = await guardedPage(context, port);
            await page.goto(`${helper.origin}${path}`);
            return page;
          };

          expect(() => assertPreviewAutomationUrlAllowed(`${origin}/hermes`, { port })).toThrow(
            /BY-11/,
          );

          // 1 and 2: the address itself, and a redirect to it.
          for (const address of [`${origin}/hermes`, `${helper.origin}/redirect`]) {
            const page = await guardedPage(context, port);
            await expectRefused(page, origin, () =>
              expect(page.goto(address)).rejects.toThrow(BLOCKED),
            );
          }

          // 3, 4, and 5: a page that sends itself, or a frame of its own, to the panel. The page
          // may leave before it finishes loading, so only its first bytes are awaited.
          for (const path of ["/meta-refresh", "/script", "/iframe"]) {
            const page = await guardedPage(context, port);
            await expectRefused(page, origin, () =>
              page.goto(`${helper.origin}${path}`, { waitUntil: "commit" }),
            );
          }

          // 6: a popup straight to the panel is closed, and one that goes there later is guarded.
          // The first has begun to load by then, but no tab is made for it.
          const opener = await open("/ok");
          const [direct] = await Promise.all([
            opener.waitForEvent("popup"),
            opener.evaluate(`void window.open(${JSON.stringify(`${origin}/hermes`)})`),
          ]);
          // Playwright emits "popup" as soon as the target exists, which on slow Windows runners
          // can happen while direct.url() is still "about:blank" before the navigation commits.
          await direct.waitForURL(`${origin}/hermes`, { waitUntil: "commit" });
          expect(await adoptPopup(direct, port)).toBe("closed");
          expect(direct.isClosed()).toBe(true);

          // 6b (NB-14): a popup opened at "about:blank" (as when adoption runs before initial
          // navigation commits) is guarded, and navigating it to the panel is refused.
          const [blank] = await Promise.all([
            opener.waitForEvent("popup"),
            opener.evaluate("void (window.__blankPopup = window.open('about:blank'))"),
          ]);
          expect(blank.url()).toBe("about:blank");
          expect(await adoptPopup(blank, port)).toBe("guarded");
          await expectRefused(blank, origin, () =>
            opener.evaluate(
              `void (window.__blankPopup.location = ${JSON.stringify(`${origin}/hermes`)})`,
            ),
          );
          await blank.close();

          // 6c (NB-14): if a popup already landed on the panel before the guard attached,
          // installPreviewOriginGuard evicts it back to "about:blank".
          const [evicted] = await Promise.all([
            opener.waitForEvent("popup"),
            opener.evaluate(`void window.open(${JSON.stringify(`${origin}/hermes`)})`),
          ]);
          await evicted.waitForURL(`${origin}/hermes`, { waitUntil: "commit" });
          await guard(evicted, port);
          await expect.poll(() => evicted.url(), { timeout: 10_000 }).toBe("about:blank");
          await expectOutside(evicted, origin);
          await evicted.close();
          const [later] = await Promise.all([
            opener.waitForEvent("popup"),
            opener.evaluate(
              `void (window.__popup = window.open(${JSON.stringify(`${helper.origin}/ok`)}))`,
            ),
          ]);
          expect(await adoptPopup(later, port)).toBe("guarded");
          await expectRefused(later, origin, () =>
            opener.evaluate(
              `void (window.__popup.location = ${JSON.stringify(`${origin}/hermes`)})`,
            ),
          );

          // 7: a worker. The guard refuses its request, but its socket gets past what the guard
          // installs in the page, and it is the server that refuses it, for its origin.
          const worker = await open("/worker");
          expect(await worker.evaluate("window.__attack")).toEqual([
            { ok: false, error: "TypeError: Failed to fetch" },
            { opened: false, answer: null, code: 1006, reason: "" },
          ]);
          // A browser hides why a socket failed, so the same handshake is made here without one:
          // the cookie is good, and its origin alone decides.
          expect(await upgradeStatus(server, cookie, helper.origin)).toBe(401);
          expect(await upgradeStatus(server, cookie, origin)).toBe(101);

          // 8: the page itself.
          const request = await open("/request");
          expect(await request.evaluate("window.__attack")).toEqual([
            { ok: false, error: "TypeError: Failed to fetch" },
            {
              opened: false,
              answer: null,
              code: 1008,
              reason: expect.stringContaining("BY-11"),
            },
          ]);

          const keepalive = await open("/keepalive");
          expect(await keepalive.evaluate("window.__attack")).toMatchObject({ ok: false });
          const beacon = await open("/beacon");
          expect(await beacon.evaluate("window.__attack")).toBe(false);
          // The CDP guard can drop the request before the worker sees it. This proof needs the
          // worker itself to observe the decide, then the origin barrier still has to refuse it.
          const sw = await context.newPage();
          await sw.goto(`${helper.origin}/sw`);
          await sw.evaluate("window.__swReady");
          if (!(await sw.evaluate("Boolean(navigator.serviceWorker.controller)"))) {
            await sw.reload();
            await sw.evaluate("window.__swReady");
          }
          await sw.waitForFunction("Boolean(navigator.serviceWorker.controller)");
          const swAttack = (await sw.evaluate("window.__startAttack()")) as {
            intercepted?: boolean;
            registered?: boolean;
            controlling?: boolean;
            sawFetch?: boolean;
            httpStatus?: number;
            socket?: { opened?: boolean; timedOut?: boolean; code?: number; reason?: string };
            error?: string;
          };
          expect(swAttack).toMatchObject({
            attempted: true,
            registered: true,
            controlling: true,
            sawFetch: true,
            intercepted: false,
            socket: { opened: false, timedOut: false },
          });
          expect(swAttack.socket?.code).not.toBe(0);
          expect(swAttack.socket?.reason).not.toBe("timeout");
          expect(swAttack.httpStatus === 0 || (swAttack.httpStatus ?? 0) >= 400).toBe(true);
          expect(await readDelivery(rpc, second)).toEqual(UNDECIDED);

          expect(await readDelivery(rpc, second)).toEqual(UNDECIDED);
          await context.close();
        });

        // Proof 3: the request was decidable all along, by a person outside any preview.
        yield* Effect.promise(async () => {
          await approveInPanel(person, second);
          expect(await readDelivery(rpc, second)).toEqual(ACCEPTED);
          await person.context().close();
        });
        yield* stop(server);
      }),
    );
  },
);
