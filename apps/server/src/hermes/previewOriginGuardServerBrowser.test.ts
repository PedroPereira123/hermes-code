import * as NodeEvents from "node:events";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { BrowserContext } from "playwright-core";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "../preview/DesktopBrowserChannel.ts";
import * as Manager from "../preview/Manager.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";

const PORT = 3773;
const CONTROL_PLANE = `http://127.0.0.1:${PORT}/`;
const environmentId = EnvironmentId.make("by11-test-environment");
const threadId = ThreadId.make("by11-test-thread");
const scope = {
  environmentId,
  thread: {
    threadId,
    providerSessionId: "agent-a",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  requestNamespace: "by11-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

/** As much of a page as a tab needs to open and navigate, with a log of what reached it. */
function makePage(calls: Array<string>, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const state = { url: initialUrl, closed: false };
  const newCDPSession = async () => {
    const session = new NodeEvents.EventEmitter();
    return Object.assign(session, {
      detach: async () => {},
      send: async (method: string) => {
        if (method === "Fetch.enable" || method === "Network.setBlockedURLs") calls.push(method);
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { pageX: 0, pageY: 0 } };
        }
        return { result: { value: "evaluated" } };
      },
    });
  };
  const context = { newCDPSession, newPage: async () => page, close: async () => {} };
  const page = Object.assign(events, {
    state,
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => state.url,
    title: async () => "Teste",
    isClosed: () => state.closed,
    viewportSize: () => ({ width: 1280, height: 800 }),
    setViewportSize: async () => {},
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    emulateMedia: async () => {},
    waitForLoadState: async () => {},
    routeWebSocket: async () => void calls.push("routeWebSocket"),
    goto: async (url: string) => {
      calls.push(`goto ${url}`);
      state.url = url;
      events.emit("load");
    },
    close: async () => {
      state.closed = true;
      events.emit("close");
    },
  });
  return page;
}

const calls: Array<string> = [];
const pages: Array<ReturnType<typeof makePage>> = [];

const contextsLayer = Layer.succeed(ServerBrowser.ServerBrowserContextsProvider, {
  grantPreviewPermissions: async () => {},
  presentAsChrome: async () => {},
  create: () => ({
    async contextFor() {
      const page = makePage(calls);
      pages.push(page);
      return page.context() as unknown as BrowserContext;
    },
    async scratchPage(): Promise<never> {
      throw new Error("These tests record nothing.");
    },
    async connectDesktopPage(): Promise<never> {
      throw new Error("These tests have no desktop.");
    },
    async clearProfile() {},
    async close() {},
  }),
});

/** The test configuration has port 0, for which there is no control plane to protect. */
const configLayer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) =>
    ServerConfig.make({ ...config, port: PORT, host: "127.0.0.1" }),
  ),
).pipe(Layer.provide(ServerConfig.layerTest(import.meta.dirname, { prefix: "hermes-by11-" })));

const layer = ServerBrowser.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Broker.layer,
      Manager.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused descriptor"),
      }),
      PreviewBrowser.layer.pipe(Layer.provide(FetchHttpClient.layer)),
      DesktopChannel.layer,
      PreviewAgentActivity.layer,
      contextsLayer,
    ),
  ),
  Layer.provideMerge(configLayer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const REFUSED = {
  _tag: "PreviewAutomationExecutionError",
  message: expect.stringMatching(/BY-11/),
};

/** The agent's side of the browser, with the errors as plain values. */
const agent = Effect.gen(function* () {
  calls.length = 0;
  pages.length = 0;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const invoke = (
    operation: "open" | "navigate" | "evaluate" | "snapshot" | "press",
    input: object,
    tabId?: string,
  ) =>
    broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation,
        input,
        ...(tabId === undefined ? {} : { tabId }),
      })
      .pipe(Effect.match({ onSuccess: (status) => status, onFailure: (error) => error }));
  const open = Effect.gen(function* () {
    const status = yield* invoke("open", { reuseExistingTab: false, show: false });
    if (!("tabId" in status) || !status.tabId) throw new Error("The test needs an open tab.");
    return status.tabId;
  });
  return { invoke, open };
});

describe("BY-11 in the server browser", () => {
  it.effect("refuses to open the control plane, and opens no tab for it", () =>
    Effect.gen(function* () {
      const { invoke } = yield* agent;
      for (const url of [
        CONTROL_PLANE,
        `localhost:${PORT}`,
        `http://[::1]:${PORT}/api/auth/session`,
        `http://2130706433:${PORT}/ws`,
      ]) {
        const input = { url, reuseExistingTab: false, show: false };
        expect([url, yield* invoke("open", input)]).toMatchObject([url, REFUSED]);
      }
      expect(pages).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses to navigate there, by address or by port, and goes anywhere else", () =>
    Effect.gen(function* () {
      const { invoke, open } = yield* agent;
      const tabId = yield* open;
      calls.length = 0;
      for (const input of [
        { url: CONTROL_PLANE },
        { target: { kind: "url", url: `http://app.localhost:${PORT}/ws` } },
        { target: { kind: "environment-port", port: PORT } },
        { target: { kind: "environment-port", port: PORT, path: "/api/hermes" } },
      ]) {
        expect([input, yield* invoke("navigate", input, tabId)]).toMatchObject([input, REFUSED]);
      }
      expect(calls).toEqual([]);

      const allowed = [
        "http://localhost:5173/",
        "http://127.0.0.1:41234/",
        "https://example.test/",
        `http://127.0.0.1:${PORT}/api/assets/token/report.pdf`,
      ];
      for (const url of allowed) {
        expect(yield* invoke("navigate", { url }, tabId)).toMatchObject({ url });
      }
      expect(calls).toEqual(allowed.map((url) => `goto ${url}`));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("guards a tab before its first navigation", () =>
    Effect.gen(function* () {
      const { invoke } = yield* agent;
      const url = "http://localhost:5173/";
      yield* invoke("open", { url, reuseExistingTab: false, show: false });
      const first = calls.indexOf(`goto ${url}`);
      expect(calls.slice(0, first)).toEqual(
        expect.arrayContaining(["Fetch.enable", "Network.setBlockedURLs", "routeWebSocket"]),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("touches nothing on a tab that got there, except to leave", () =>
    Effect.gen(function* () {
      const { invoke, open } = yield* agent;
      const tabId = yield* open;
      const [page] = pages;
      if (!page) throw new Error("The test needs an open page.");
      page.state.url = CONTROL_PLANE;
      for (const [operation, input] of [
        ["evaluate", { expression: "document.cookie" }],
        ["press", { key: "Enter" }],
        ["snapshot", {}],
      ] as const) {
        const answer = yield* invoke(operation, input, tabId);
        expect([operation, answer]).toMatchObject([operation, REFUSED]);
      }
      const url = "http://localhost:5173/";
      expect(yield* invoke("navigate", { url }, tabId)).toMatchObject({ url });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("closes a popup of the control plane instead of adopting it", () =>
    Effect.gen(function* () {
      const { open } = yield* agent;
      const manager = yield* Manager.PreviewManager;
      yield* open;
      const popup = makePage(calls, CONTROL_PLANE);
      const closed = new Promise<void>((resolve) => popup.once("close", resolve));
      pages[0]?.emit("popup", popup);
      yield* Effect.promise(() => closed);
      expect((yield* manager.list({ threadId })).sessions).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not take a person's tab there either", () =>
    Effect.gen(function* () {
      const { open } = yield* agent;
      const browser = yield* ServerBrowser.ServerBrowser;
      const tabId = yield* open;
      const viewer = yield* browser.attachViewer({
        threadId,
        tabId,
        canOperate: true,
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      yield* viewer.input({ type: "takeControl" });
      calls.length = 0;
      yield* viewer.input({ type: "navigate", url: CONTROL_PLANE });
      yield* viewer.input({ type: "navigate", url: "http://localhost:5173/" });
      expect(calls).toEqual(["goto http://localhost:5173/"]);
    }).pipe(Effect.provide(layer)),
  );
});
