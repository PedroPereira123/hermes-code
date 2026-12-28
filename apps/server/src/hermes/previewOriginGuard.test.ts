import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  assertPreviewAutomationUrlAllowed,
  controlPlaneBlockedUrlPatterns,
  installPreviewOriginGuard,
  isControlPlanePreviewTarget,
  type ControlPlaneTarget,
} from "./previewOriginGuard.ts";

const SERVER: ControlPlaneTarget = { port: 3773 };
const PDF = "/api/assets/token/report.pdf";

/** The URLs for which the guard answers `expected`, so a failure names every wrong one. */
const wrong = (
  urls: ReadonlyArray<string>,
  expected: boolean,
  target = SERVER,
  request?: Parameters<typeof isControlPlanePreviewTarget>[2],
) => urls.filter((url) => isControlPlanePreviewTarget(url, target, request) !== expected);

/** The fake page answers at once, so what the guard does next needs only microtasks. */
const settled = async () => {
  for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
};

describe("BY-11 control plane targets", () => {
  it("knows every name of this host on the port of the server", () => {
    const hosts = [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "app.localhost",
      "deep.app.localhost.",
      "127.0.0.1",
      "127.0.0.1.",
      "127.8.9.10",
      "127.1",
      "2130706433",
      "0x7f000001",
      "0x7f.1",
      "0177.0.0.1",
      "0.0.0.0",
      "0",
      "[::1]",
      "[0:0:0:0:0:0:0:1]",
      "[::]",
      "[::ffff:127.0.0.1]",
      "[::ffff:127.9.8.7]",
      "[::ffff:7f00:1]",
      "[::ffff:0.0.0.0]",
      "[::ffff:0:0]",
      "user:secret@localhost",
    ];
    const urls = ["http", "https", "ws", "wss"].flatMap((scheme) =>
      hosts.map((host) => `${scheme}://${host}:3773/`),
    );
    expect(wrong(urls, true)).toEqual([]);
  });

  it("blocks every path there, with its query and its fragment", () => {
    const paths = [
      "",
      "/",
      "/?token=1",
      "/#hash",
      "/ws",
      "/api/auth/session",
      "/api/auth/browser-session",
      "/api/hermes/projects",
      "/api/projects/mutate",
      "/mcp",
      "/oauth/token",
      "/api/assets/token/other",
      "/api/assets/token/page.html",
      "/api/assets/token/report.pdf/",
      "/other/report.pdf",
      "/ws?file=/api/assets/report.pdf",
      "/#/api/assets/report.pdf",
    ];
    expect(
      wrong(
        paths.map((path) => `http://127.0.0.1:3773${path}`),
        true,
      ),
    ).toEqual([]);
  });

  it("takes every name on the port of the server for a name of this machine", () => {
    // Anyone can publish a name that resolves to 127.0.0.1, and nothing here sees that answer.
    const urls = [
      "https://example.test:3773/",
      "http://127.0.0.1.example.test:3773/api/auth/session",
      "http://localhost.example.test:3773/",
      "http://notlocalhost:3773/",
      "ws://example.test:3773/ws",
      "http://128.0.0.1:3773/",
      "http://[::2]:3773/",
    ];
    expect(wrong(urls, true)).toEqual([]);
    expect(wrong([`http://example.test:3773${PDF}`], false)).toEqual([]);
    // A port that every site shares says nothing, so there the name decides.
    expect(wrong(["http://example.test/", "ws://example.test/ws"], false, { port: 80 })).toEqual(
      [],
    );
    expect(wrong(["https://example.test/"], false, { port: 443 })).toEqual([]);
  });

  it("leaves other ports and other schemes alone", () => {
    const urls = [
      "http://localhost:5173/",
      "http://127.0.0.1:41234/ws",
      "http://localhost/",
      "https://example.test/",
      "http://127.0.0.1.example.test/",
      "https://example.test/?next=http://localhost:3773/ws",
      "about:blank",
      "data:text/html,http://localhost:3773/",
      "file:///localhost:3773/",
      "localhost:3773",
      "http://",
      "",
    ];
    expect(wrong(urls, false)).toEqual([]);
  });

  it("follows the configured host and the web app in development", () => {
    const named = { port: 3773, host: "Box.Example.test." };
    expect(wrong(["http://box.example.test:3773/", "http://localhost:3773/"], true, named)).toEqual(
      [],
    );
    for (const host of ["fd00::5", "[fd00::5]", "[FD00:0::5]"]) {
      expect(wrong(["http://[fd00::5]:3773/"], true, { port: 3773, host })).toEqual([]);
    }
    expect(wrong(["http://10.0.0.5:3773/"], true, { port: 3773, host: "10.5" })).toEqual([]);

    const dev = { port: 3773, devUrl: new URL("http://localhost:5733/app") };
    expect(wrong(["http://127.0.0.1:5733/", "http://localhost:3773/"], true, dev)).toEqual([]);
    expect(wrong(["http://localhost:5173/"], false, dev)).toEqual([]);
    const remote = { port: 0, devUrl: new URL("https://dev.example.test/") };
    const own = ["https://dev.example.test/", "wss://dev.example.test/ws", "https://localhost/"];
    expect(wrong([...own, "http://dev.example.test:443/"], true, remote)).toEqual([]);
    expect(wrong(["http://dev.example.test/", "http://localhost/"], false, remote)).toEqual([]);
  });

  it("reads the default ports, and knows no control plane without a port", () => {
    expect(wrong(["http://localhost/", "ws://127.0.0.1/ws"], true, { port: 80 })).toEqual([]);
    expect(wrong(["https://localhost/"], false, { port: 80 })).toEqual([]);
    expect(wrong(["https://localhost/", "wss://[::1]/ws"], true, { port: 443 })).toEqual([]);
    expect(wrong(["http://localhost:0/", "http://localhost/"], false, { port: 0 })).toEqual([]);
  });

  it("lets only a read of a PDF asset through", () => {
    const pdfs = [PDF, "/api/assets/token/REPORT.PDF?signature=1#page=2", "/api/assets/a%20b.pdf"];
    const urls = pdfs.flatMap((path) => [
      `http://localhost:3773${path}`,
      `https://127.0.0.1:3773${path}`,
    ]);
    expect(wrong(urls, false)).toEqual([]);
    for (const method of ["GET", "get", "HEAD"]) {
      expect(wrong(urls, false, SERVER, { method, resourceType: "document" })).toEqual([]);
    }
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      expect(wrong(urls, true, SERVER, { method })).toEqual([]);
    }
    for (const resourceType of ["websocket", "WebSocket"]) {
      expect(wrong(urls, true, SERVER, { resourceType })).toEqual([]);
    }
    expect(wrong([`ws://localhost:3773${PDF}`, `wss://localhost:3773${PDF}`], true)).toEqual([]);
  });

  it("does not take a disguised path for a PDF asset", () => {
    const paths = [
      "/api/assets/../auth/session.pdf",
      "/api/assets/x/../report.pdf",
      "/api/assets/%2e%2e/auth/session.pdf",
      "/api/assets/%2E./report.pdf",
      "/api/assets/..%2fauth/session.pdf",
      "/api/assets/..%5Cauth%5Csession.pdf",
      "/api/assets/..\\auth\\session.pdf",
      "/api/assets/%2\tfauth.pdf",
      "/api\\assets\\report.pdf",
      "/api/auth/session?x=.pdf",
      "/api/auth/session#/api/assets/report.pdf",
    ];
    expect(
      wrong(
        paths.map((path) => `http://localhost:3773${path}`),
        true,
      ),
    ).toEqual([]);
  });

  it("names the rule when it refuses, and never the address", () => {
    const refuse = () =>
      assertPreviewAutomationUrlAllowed("http://localhost:3773/?token=abc", SERVER);
    expect(refuse).toThrow(/^BY-11: /);
    expect(refuse).not.toThrow(/token|3773/);
    for (const url of [
      "http://localhost:5173/",
      `http://localhost:3773${PDF}`,
      "about:blank",
      "%%",
    ]) {
      expect(() => assertPreviewAutomationUrlAllowed(url, SERVER)).not.toThrow();
    }
  });
});

/** The matching that Chromium documents for these patterns: `*` stands for any characters. */
const matcher = (patterns: ReadonlyArray<string>) => {
  const expressions = patterns.map(
    (pattern) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`),
  );
  return (url: string) => expressions.some((expression) => expression.test(new URL(url).href));
};

describe("BY-11 patterns for the engine", () => {
  it("cover the privileged paths and never a PDF asset or another site", () => {
    const blocked = matcher(controlPlaneBlockedUrlPatterns({ port: 3773, host: "box.test" }));
    for (const host of ["localhost", "a.localhost", "127.1", "0.0.0.0", "[::1]", "box.test"]) {
      for (const path of ["/ws?v=1", "/api/auth/session", "/api/hermes/x"]) {
        expect([host, path, blocked(`http://${host}:3773${path}`)]).toEqual([host, path, true]);
      }
      expect(blocked(`http://${host}:3773${PDF}`)).toBe(false);
    }
    expect(blocked("ws://localhost:3773/ws")).toBe(true);
    // The protocol cannot pause the socket of a worker, so its pattern takes any name.
    expect(blocked("ws://alias.example.test:3773/ws?v=1")).toBe(true);
    expect(blocked("wss://example.test/ws")).toBe(false);
    expect(blocked("https://example.test/?next=http://localhost:3773/ws")).toBe(false);
    expect(blocked("http://localhost:5173/ws")).toBe(false);
  });

  it("leave a default port out, and are empty without a control plane", () => {
    const patterns = controlPlaneBlockedUrlPatterns({ port: 80 });
    expect(patterns).toContain("http://localhost/ws*");
    expect(patterns).toContain("https://localhost:80/ws*");
    expect(new Set(patterns).size).toBe(patterns.length);
    expect(controlPlaneBlockedUrlPatterns({ port: 0 })).toEqual([]);
  });
});

type Listener = (event: never) => void;

/** Records what the guard asks of the browser. The real browser is in the barrier suite. */
function recordingBrowser(current: string) {
  const calls: Array<string> = [];
  const failures: Array<Error> = [];
  const hooks = { beforeSend: () => {} };
  const listeners = new Map<string, Listener>();
  const session = (name: string) => ({
    on: (event: string, listener: Listener) => listeners.set(`${name} ${event}`, listener),
    send: async (method: string, input: { readonly requestId?: string } = {}) => {
      hooks.beforeSend();
      calls.push([name, method, input.requestId].filter(Boolean).join(" "));
    },
  });
  let isRouted: (url: URL) => boolean = () => false;
  const state = { url: current };
  const page = {
    on: (event: string, listener: Listener) => listeners.set(`page ${event}`, listener),
    mainFrame: () => page,
    url: () => state.url,
    goto: async (url: string) => {
      calls.push(`goto ${url}`);
      const failure = failures.shift();
      if (failure) throw failure;
      state.url = url;
    },
    context: () => ({ newCDPSession: async () => session("guard") }),
    routeWebSocket: async (matches: typeof isRouted) => {
      isRouted = matches;
    },
  };
  return Object.assign(hooks, {
    calls,
    failures,
    state,
    install: (target: ControlPlaneTarget) =>
      installPreviewOriginGuard(
        page as unknown as Page,
        session("tab") as unknown as CDPSession,
        target,
      ),
    emit: (event: string, payload: unknown) => listeners.get(event)?.(payload as never),
    routes: (url: string) => isRouted(new URL(url)),
    page,
  });
}

describe("BY-11 installation", () => {
  it("fails only the requests that reach the control plane", async () => {
    const browser = recordingBrowser("about:blank");
    await browser.install(SERVER);
    expect(browser.calls.toSorted()).toEqual([
      "guard Fetch.enable",
      "tab Network.enable",
      "tab Network.setBlockedURLs",
    ]);
    browser.calls.length = 0;
    const pause = (requestId: string, url: string, method = "GET", resourceType = "Document") =>
      browser.emit("guard Fetch.requestPaused", {
        requestId,
        request: { url, method },
        resourceType,
      });
    pause("app", "http://localhost:3773/");
    pause("pdf", `http://localhost:3773${PDF}`);
    pause("post", `http://localhost:3773${PDF}`, "POST", "Fetch");
    pause("name", "http://example.test:3773/");
    pause("other", "https://example.test/");
    expect(browser.calls).toEqual([
      "guard Fetch.failRequest app",
      "guard Fetch.continueRequest pdf",
      "guard Fetch.failRequest post",
      "guard Fetch.failRequest name",
      "guard Fetch.continueRequest other",
    ]);
    expect(browser.routes("ws://localhost:3773/ws")).toBe(true);
    expect(browser.routes("ws://localhost:5173/")).toBe(false);
  });

  it("leaves a page of the control plane, whether it was there before or arrives later", async () => {
    const browser = recordingBrowser("http://localhost:3773/");
    await browser.install(SERVER);
    expect(browser.calls.at(-1)).toBe("goto about:blank");
    browser.calls.length = 0;
    browser.state.url = "http://localhost:3773/ws";
    browser.emit("page framenavigated", {});
    expect(browser.calls).toEqual([]);
    browser.emit("page framenavigated", browser.page);
    expect(browser.calls).toEqual(["goto about:blank"]);
    browser.state.url = "http://localhost:5173/";
    browser.emit("page framenavigated", browser.page);
    expect(browser.calls).toEqual(["goto about:blank"]);
  });

  it("still leaves when the page it found loses its own navigation to the block", async () => {
    // The page asks for itself again, the guard fails that request, and an error page remains.
    const browser = recordingBrowser("http://localhost:3773/");
    const send = browser.beforeSend;
    browser.beforeSend = () => {
      browser.state.url = "chrome-error://chromewebdata/";
    };
    await browser.install(SERVER);
    browser.beforeSend = send;
    expect(browser.calls.at(-1)).toBe("goto about:blank");
    expect(browser.state.url).toBe("about:blank");
    await settled();
    browser.calls.length = 0;
    // A page that was sent away stays an ordinary page, so its later errors are its own.
    browser.state.url = "chrome-error://chromewebdata/";
    browser.emit("page framenavigated", browser.page);
    expect(browser.calls).toEqual([]);
  });

  it("asks again when another navigation interrupts the first one", async () => {
    const browser = recordingBrowser("http://localhost:3773/");
    browser.failures.push(new Error("interrupted"), new Error("interrupted"));
    await browser.install(SERVER);
    await vi.waitFor(() => expect(browser.state.url).toBe("about:blank"));
    expect(browser.calls.filter((call) => call.startsWith("goto"))).toHaveLength(3);
  });

  it("does not ask forever", async () => {
    const browser = recordingBrowser("http://localhost:3773/");
    browser.failures.push(...Array.from({ length: 50 }, () => new Error("closed")));
    await browser.install(SERVER);
    await settled();
    const asked = browser.calls.filter((call) => call.startsWith("goto")).length;
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThan(10);
  });

  it("asks nothing of the browser without a control plane", async () => {
    const browser = recordingBrowser("http://localhost/");
    await browser.install({ port: 0 });
    expect(browser.calls).toEqual([]);
  });
});
