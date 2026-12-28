import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import type { CDPSession, Page } from "playwright-core";

/** Where this server, and the web app in development, answer with the authority of a person. */
export interface ControlPlaneTarget {
  readonly port: number;
  readonly host?: string | undefined;
  readonly devUrl?: URL | undefined;
}

interface PreviewRequest {
  readonly method?: string | undefined;
  readonly resourceType?: string | undefined;
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  "http:": "80",
  "ws:": "80",
  "https:": "443",
  "wss:": "443",
};
const WEB_SOCKET_PROTOCOLS: ReadonlyArray<string> = ["ws:", "wss:"];
const SAFE_METHODS: ReadonlyArray<string> = ["GET", "HEAD"];
/** The path as it was written, because `URL` already resolves `..` and turns `\` into `/`. */
const WRITTEN_PATH = /^\s*[a-z][a-z\d+.-]*:[\\/]*[^\\/?#]*([^?#]*)/i;
const DISGUISED_PATH = /%2e|%2f|%5c|\\|(?:^|\/)\.\.(?:\/|$)/i;
/** 127.0.0.0/8 and 0.0.0.0 inside IPv6, in the only form that `URL` leaves them. */
const MAPPED_LOCAL_ADDRESS = /^::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)$/;
const BLOCKED_BY_GUARD = "Blocked by BY-11 preview origin guard";

const effectivePort = (url: URL): string | undefined => url.port || DEFAULT_PORTS[url.protocol];

/** A configured host in the form that `URL` gives the same host, such as `127.1` as `127.0.0.1`. */
function canonicalHost(host: string | undefined): string {
  const name = normalizeHostname(host?.trim() ?? "");
  if (name === "") return "";
  const url = URL.parse(`http://${name.includes(":") ? `[${name}]` : name}`);
  return normalizeHostname(url?.hostname ?? name);
}

/**
 * Every port of the control plane, with the one name that is not already an alias of this host.
 * Any public name can resolve to this machine, so on the server's own port every name counts,
 * unless that port is one that all sites share.
 */
function controlPlaneOrigins({ port, host, devUrl }: ControlPlaneTarget) {
  const own = String(port);
  const anyName = !Object.values(DEFAULT_PORTS).includes(own);
  const origins = port > 0 ? [{ port: own, host: canonicalHost(host), anyName }] : [];
  const devPort = devUrl && effectivePort(devUrl);
  if (devUrl && devPort)
    origins.push({ port: devPort, host: canonicalHost(devUrl.hostname), anyName: false });
  return origins;
}

/** Chromium resolves `*.localhost` to loopback, and `0.0.0.0` and `::` reach this machine too. */
const reachesThisHost = (host: string): boolean =>
  isLocalLoopbackHost(host) ||
  host.endsWith(".localhost") ||
  host === "0.0.0.0" ||
  host === "::" ||
  MAPPED_LOCAL_ADDRESS.test(host);

/** A signed PDF is only bytes: reading one gives the page nothing that acts for a person. */
function isPdfRead(rawUrl: string, url: URL, { method = "GET", resourceType }: PreviewRequest) {
  return (
    !WEB_SOCKET_PROTOCOLS.includes(url.protocol) &&
    resourceType?.toLowerCase() !== "websocket" &&
    SAFE_METHODS.includes(method.toUpperCase()) &&
    !DISGUISED_PATH.test(WRITTEN_PATH.exec(rawUrl)?.[1] ?? "") &&
    !DISGUISED_PATH.test(url.pathname) &&
    url.pathname.startsWith("/api/assets/") &&
    /\.pdf$/i.test(url.pathname)
  );
}

/** Whether a preview would reach the control plane. Text that is not a URL reaches nothing. */
export function isControlPlanePreviewTarget(
  rawUrl: string,
  target: ControlPlaneTarget,
  request: PreviewRequest = {},
): boolean {
  const url = URL.parse(rawUrl);
  if (url === null || DEFAULT_PORTS[url.protocol] === undefined) return false;
  const host = normalizeHostname(url.hostname);
  const port = effectivePort(url);
  const matches = controlPlaneOrigins(target).some(
    (origin) =>
      origin.port === port && (origin.anyName || origin.host === host || reachesThisHost(host)),
  );
  return matches && !isPdfRead(rawUrl, url, request);
}

export function assertPreviewAutomationUrlAllowed(
  rawUrl: string,
  target: ControlPlaneTarget,
): void {
  if (!isControlPlanePreviewTarget(rawUrl, target)) return;
  // The address stays out of the message, because it may carry a token.
  throw new Error(
    "BY-11: the preview browser cannot open the T3 server itself. Open the app under development instead.",
  );
}

const URL_HOSTS = [
  "localhost",
  "localhost.",
  "*.localhost",
  "*.localhost.",
  "127.*",
  "0.0.0.0",
  "[::1]",
  "[::]",
  "[::ffff:7f*]",
  "[::ffff:0:0]",
];
// Omit bare "/": Chromium's Network.setBlockedURLs does substring matching without wildcards,
// which would block /api/assets/*.pdf too. The Fetch.enable session blocks "/" and non-PDF paths.
const PRIVILEGED_PATHS = ["/ws*", "/api/auth/*", "/api/hermes*"];

/**
 * What the engine itself refuses for `Network.setBlockedURLs`. The scheme is spelled out, so that
 * a pattern starts with the origin and never matches an address inside the query of another site.
 */
export function controlPlaneBlockedUrlPatterns(target: ControlPlaneTarget): Array<string> {
  const patterns = controlPlaneOrigins(target).flatMap(({ port, host, anyName }) => {
    const own =
      host === "" || reachesThisHost(host) ? [] : [host.includes(":") ? `[${host}]` : host];
    return Object.entries(DEFAULT_PORTS).flatMap(([protocol, defaultPort]) =>
      // In a page's address, `*` could also run into the query. Sockets of workers need it.
      [
        ...URL_HOSTS,
        ...own,
        ...(anyName && WEB_SOCKET_PROTOCOLS.includes(protocol) ? ["*"] : []),
      ].flatMap((name) =>
        PRIVILEGED_PATHS.map(
          (path) => `${protocol}//${name}${port === defaultPort ? "" : `:${port}`}${path}`,
        ),
      ),
    );
  });
  return [...new Set(patterns)];
}

/** Broad on purpose: a paused request goes on unless `isControlPlanePreviewTarget` refuses it. */
const interceptedUrlPatterns = (target: ControlPlaneTarget): Array<string> =>
  controlPlaneOrigins(target).flatMap(({ port }) =>
    ["http:", "https:"].map((protocol) =>
      port === DEFAULT_PORTS[protocol] ? `${protocol}//*` : `${protocol}//*:${port}/*`,
    ),
  );

const MAX_EVICTIONS = 5;

/**
 * Keeps a page away from the control plane, and fails closed. Not `page.route`: redirects pass it,
 * and it turns off the cache and sign-in prompts of every site. The `Fetch` session is its own,
 * because a session has only one, and `installPdfDocumentNavigation` uses that of `cdp`.
 */
export async function installPreviewOriginGuard(
  page: Page,
  cdp: CDPSession,
  target: ControlPlaneTarget,
): Promise<void> {
  const patterns = interceptedUrlPatterns(target);
  if (patterns.length === 0) return;
  const isInside = () =>
    isControlPlanePreviewTarget(page.url(), target, { resourceType: "document" });
  // A page found inside may ask for itself again while the guard starts. The guard fails that
  // request, and Chromium shows an error page in its place, which must be left as well.
  let foundInside = isInside();
  const evict = async () => {
    for (let attempt = 0; attempt < MAX_EVICTIONS; attempt += 1) {
      const left = await page.goto("about:blank").then(
        () => true,
        // Another navigation of the page can interrupt this one, or the page may be gone.
        () => false,
      );
      if (!left) continue;
      foundInside = false;
      return;
    }
  };
  const leave = () => {
    if (isInside() || (foundInside && page.url().startsWith("chrome-error:"))) void evict();
  };
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) leave();
  });
  const guard = await page.context().newCDPSession(page);
  guard.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
    const { url, method } = request;
    const answer = isControlPlanePreviewTarget(url, target, { method, resourceType })
      ? guard.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
      : guard.send("Fetch.continueRequest", { requestId });
    // The page may be gone by now, and its requests with it.
    void answer.catch(() => undefined);
  });
  await Promise.all([
    guard.send("Fetch.enable", { patterns: patterns.map((urlPattern) => ({ urlPattern })) }),
    // The protocol cannot pause a socket. Sockets to anywhere else stay the browser's own.
    ...(typeof page.routeWebSocket === "function"
      ? [
          page.routeWebSocket(
            (url) => isControlPlanePreviewTarget(url.href, target, { resourceType: "websocket" }),
            (socket) => socket.close({ code: 1008, reason: BLOCKED_BY_GUARD }),
          ),
        ]
      : []),
    cdp
      .send("Network.enable")
      .then(() =>
        cdp.send("Network.setBlockedURLs", { urls: controlPlaneBlockedUrlPatterns(target) }),
      ),
  ]);
  // A popup or a desktop page can be there already, from before anything here was listening.
  leave();
}
