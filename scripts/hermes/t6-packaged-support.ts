// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-console -- Standalone Windows driver with no Effect runtime; it runs on a disposable CI machine.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import { chromium, type Browser, type Page } from "playwright-core";

export type Json = Record<string, any>;

export const sleep = (ms: number) => NodeTimersPromises.setTimeout(ms);

/** Runs a PowerShell script. Values reach it through the environment, never through its text. */
export function powershell(script: string, values: Record<string, string> = {}): string {
  return NodeChildProcess.execFileSync(
    "pwsh",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; ${script}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...values },
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    },
  ).trim();
}

export const powershellJson = (script: string, values: Record<string, string> = {}): any => {
  const output = powershell(`${script} | ConvertTo-Json -Compress -Depth 4`, values);
  return output === "" ? [] : JSON.parse(output);
};
/** PowerShell writes a list of one as the entry alone. */
export const powershellList = (script: string, values: Record<string, string> = {}): Array<any> =>
  [powershellJson(script, values)].flat();

export const sha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

/** Every entry below `directories`, with contents and write time, to prove nothing changed. */
export function snapshot(directories: ReadonlyArray<string>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const directory of directories) {
    for (const name of [
      "",
      ...NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" }),
    ]) {
      const path = NodePath.join(directory, name);
      const info = NodeFS.lstatSync(path);
      entries[path] = info.isFile() ? `${sha256(path)} ${info.mtimeMs}` : `folder ${info.mtimeMs}`;
    }
  }
  return entries;
}

export async function until<A>(
  what: string,
  read: () => A | undefined | false | null | Promise<A | undefined | false | null>,
  timeoutMs = 60_000,
): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined && value !== false && value !== null) return value;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}.${last ? ` ${String(last)}` : ""}`);
}

/**
 * Windows records every read and write of the audited folders in its Security log, whatever
 * process does it, so nothing depends on what the app says about itself.
 */
export class ReadAudit {
  readonly folders: ReadonlyArray<string>;
  constructor(folders: ReadonlyArray<string>) {
    this.folders = folders;
    // The GUIDs name the "File System" subcategory in every language of Windows.
    powershell(
      `
      auditpol /set /subcategory:"{0CCE921D-69AE-11D9-BED3-505054503030}" /success:enable /failure:enable | Out-Null
      wevtutil sl Security /ms:1073741824
      foreach ($folder in ($env:AUDIT_FOLDERS -split '\\|')) {
        $acl = Get-Acl -Audit -LiteralPath $folder
        $everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
        $rights = 'ReadData, WriteData, AppendData, WriteAttributes, WriteExtendedAttributes, Delete, DeleteSubdirectoriesAndFiles, ReadAttributes'
        $rule = [System.Security.AccessControl.FileSystemAuditRule]::new($everyone, $rights, 'ContainerInherit, ObjectInherit', 'None', 'Success, Failure')
        $acl.AddAuditRule($rule)
        Set-Acl -LiteralPath $folder -AclObject $acl
      }`,
      { AUDIT_FOLDERS: folders.join("|") },
    );
  }

  /** Accesses since `from`, one line per process, object, and kind of access. */
  since(from: Date): ReadonlyArray<{ process: string; path: string; mask: number; count: number }> {
    const rows = powershellList(
      `$folders = $env:AUDIT_FOLDERS -split '\\|'
       @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4663; StartTime = [datetime]::Parse($env:AUDIT_FROM).ToLocalTime() } -ErrorAction SilentlyContinue |
        ForEach-Object {
          $data = @{}
          foreach ($item in ([xml]$_.ToXml()).Event.EventData.Data) { $data[$item.Name] = $item.'#text' }
          $object = $data.ObjectName
          if ($folders | Where-Object { $object -and $object.StartsWith($_, 'OrdinalIgnoreCase') }) {
            [pscustomobject]@{ process = $data.ProcessName; path = $object; mask = $data.AccessMask }
          }
        } | Group-Object process, path, mask | ForEach-Object {
          [pscustomobject]@{ process = $_.Group[0].process; path = $_.Group[0].path; mask = $_.Group[0].mask; count = $_.Count }
        })`,
      { AUDIT_FOLDERS: this.folders.join("|"), AUDIT_FROM: from.toISOString() },
    );
    return rows.map((row: Json) => ({
      process: String(row.process),
      path: String(row.path),
      mask: Number(row.mask),
      count: Number(row.count),
    }));
  }

  /** Reads `path` as another process and requires the log to show it. */
  async control(path: string): Promise<boolean> {
    const from = new Date(Date.now() - 1_000);
    NodeChildProcess.execFileSync("cmd.exe", ["/d", "/c", "type", path], { windowsHide: true });
    return until(
      "the audit log to show a known read",
      () =>
        this.since(from).some(
          (access) =>
            access.path.toLowerCase() === path.toLowerCase() &&
            access.process.toLowerCase().endsWith("\\cmd.exe") &&
            (access.mask & 1) === 1,
        ),
      30_000,
    );
  }
}

/** The visible title and texts of a program's top window, read as a screen reader reads them. */
export const windowTexts = (processId: number): ReadonlyArray<string> => {
  const found = powershellList(
    `$null = Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
     $handle = (Get-Process -Id $env:APP_ID).MainWindowHandle
     $texts = @()
     if ($handle -ne 0) {
       $window = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
       $texts = @($window.Current.Name)
       foreach ($item in $window.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition)) { $texts += $item.Current.Name }
     }
     @($texts | Where-Object { $_ })`,
    { APP_ID: String(processId) },
  );
  return found.map(String);
};

async function socketTicket(httpBaseUrl: string, bearerToken: string, use: "rpc" | "media") {
  const response = await fetch(new URL(`/api/auth/websocket-ticket/${use}`, httpBaseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${bearerToken}` },
  });
  if (!response.ok) throw new Error(`The ticket request answered ${response.status}.`);
  return ((await response.json()) as { ticket: string }).ticket;
}

/** Pairs a second client, as a phone or another browser does, and returns its bearer token. */
export async function pairClient(httpBaseUrl: string, ownerToken: string): Promise<string> {
  const created = await fetch(new URL("/api/auth/pairing-token", httpBaseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
    body: "{}",
  });
  if (!created.ok) throw new Error(`The pairing code request answered ${created.status}.`);
  const { credential } = (await created.json()) as { credential: string };
  const exchanged = await fetch(new URL("/oauth/token", httpBaseUrl), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: AuthTokenExchangeGrantType,
      subject_token: credential,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
    }),
  });
  if (!exchanged.ok) throw new Error(`The pairing answered ${exchanged.status}.`);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}

/** What the server answers to an upgrade that it refuses, which a WebSocket never tells. */
const upgradeAnswer = (url: URL): Promise<string> =>
  new Promise((resolve) => {
    const request = NodeHttp.get(url.href.replace(/^ws/, "http"), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
      },
    });
    request.on("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => resolve(`${response.statusCode} ${body.slice(0, 300)}`));
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve("accepted at the second time");
    });
    request.on("error", (error) => resolve(error.message));
  });

/** Watches and operates one browser tab through the server, as the panel of a person does. */
export async function connectViewer(
  httpBaseUrl: string,
  bearerToken: string,
  tab: { readonly threadId: string; readonly tabId: string },
) {
  const url = new URL("/api/preview-stream/ws", httpBaseUrl.replace(/^http/, "ws"));
  for (const [name, value] of Object.entries(tab)) url.searchParams.set(name, value);
  url.searchParams.set("wsTicket", await socketTicket(httpBaseUrl, bearerToken, "media"));
  const socket = new WebSocket(url);
  let control: Json | undefined;
  const seen: Array<string> = [];
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") return;
    const message = JSON.parse(data) as Json;
    if (message.type !== "control") return;
    control = message;
    seen.push(`${message.controller}/${message.dialog?.message ?? "no question"}`);
  });
  socket.addEventListener("close", ({ code, reason }) => seen.push(`closed ${code} ${reason}`));
  const opened = await new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => resolve(true));
    socket.addEventListener("error", () => resolve(false));
  });
  if (!opened) {
    url.searchParams.set("wsTicket", await socketTicket(httpBaseUrl, bearerToken, "media"));
    throw new Error(`The server refused the viewer: ${await upgradeAnswer(url)}`);
  }
  return {
    control: () => control,
    /** What the server told this viewer, for the report of a failed proof. */
    seen: () => seen.slice(-12).join(", "),
    send: (message: Json) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}

/** Calls the server the way the app's own window does: its bearer token buys a socket ticket. */
export async function connectRpc(httpBaseUrl: string, bearerToken: string) {
  const url = new URL("/ws", httpBaseUrl.replace(/^http/, "ws"));
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, `${ORCHESTRATION_PROTOCOL_VERSION}`);
  url.searchParams.set("wsTicket", await socketTicket(httpBaseUrl, bearerToken, "rpc"));
  const socket = new WebSocket(url);
  const waiting = new Map<string, (exit: Json) => void>();
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("The server refused the socket.")));
  });
  socket.addEventListener("message", ({ data }) => {
    for (const message of [JSON.parse(String(data))].flat() as ReadonlyArray<Json>) {
      if (message._tag !== "Exit") continue;
      waiting.get(String(message.requestId))?.(message.exit);
      waiting.delete(String(message.requestId));
    }
  });
  let last = 0;
  const call = (tag: string, payload: Json): Promise<Json> =>
    new Promise((resolve, reject) => {
      const id = String((last += 1));
      const timer = setTimeout(() => reject(new Error(`${tag} did not answer.`)), 30_000);
      waiting.set(id, (exit) => {
        clearTimeout(timer);
        if (exit._tag === "Success") resolve(exit.value ?? {});
        else reject(new Error(`${tag} failed: ${JSON.stringify(exit.cause).slice(0, 400)}`));
      });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return { call, close: () => socket.close() };
}

/** One DevTools session of a page, such as a web page inside the app's browser panel. */
export async function connectDevTools(webSocketDebuggerUrl: string) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const waiting = new Map<number, (message: Json) => void>();
  const events: Array<Json> = [];
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("DevTools refused the session.")));
  });
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as Json;
    if (typeof message.id === "number") {
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    } else events.push(message);
  });
  let last = 0;
  const send = (method: string, params: Json = {}): Promise<Json> =>
    new Promise((resolve, reject) => {
      const id = (last += 1);
      const timer = setTimeout(() => reject(new Error(`${method} did not answer.`)), 20_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  /** Runs page script with a user gesture, as after a click, so popups are not simply blocked. */
  const evaluate = async (expression: string): Promise<any> => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails)
      throw new Error(`The page threw: ${result.exceptionDetails.exception?.description ?? ""}`);
    return result.result.value;
  };
  return { send, evaluate, events, close: () => socket.close() };
}

export type DevTools = Awaited<ReturnType<typeof connectDevTools>>;

interface Check {
  readonly id: string;
  readonly criterion: string;
  readonly ok: boolean;
  readonly detail: string;
}

export const clean = (text: string) =>
  text
    .replaceAll(/[A-Za-z]:\\+Users\\+[^\\\s"']+/gi, "<home>")
    .replaceAll(/[A-Za-z]:\\+a\\+[^\\\s"']+\\+[^\\\s"']+/gi, "<workspace>")
    .replaceAll(/(wsTicket=|Bearer )[^\s"'&]+/g, "$1<removed>");

/** Collects the proofs of one driver and writes its summary. */
export function makeProofs(
  name: string,
  required: ReadonlyArray<string>,
  onFailure: (id: string) => Promise<void> = async () => undefined,
) {
  const checks: Array<Check> = [];
  return {
    /** Records one proof. A failure never hides the proofs that come after it. */
    check: async (
      id: string,
      criterion: string,
      prove: () => string | void | Promise<string | void>,
    ): Promise<boolean> => {
      let ok = true;
      let detail = "";
      try {
        detail = (await prove()) ?? "";
      } catch (error) {
        ok = false;
        detail = error instanceof Error ? error.message : String(error);
        await onFailure(id);
      }
      detail = clean(detail).slice(0, 1_500);
      checks.push({ id, criterion, ok, detail });
      console.log(`${ok ? "PASS" : "FAIL"} ${criterion} ${id}${detail ? `: ${detail}` : ""}`);
      return ok;
    },
    finish: (path: string): boolean => {
      const failed = checks.filter(({ ok }) => !ok).length;
      const missing = required.filter(
        (criterion) => !checks.some((entry) => entry.criterion === criterion),
      );
      const status = failed === 0 && missing.length === 0 ? "PASS" : "FAIL";
      const passed = checks.length - failed;
      const summary = {
        name,
        status,
        total: checks.length,
        passed,
        failed,
        skipped: 0,
        missing,
        checks,
      };
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`);
      console.log(`${status}: ${passed} of ${checks.length} proofs.`);
      return status === "PASS";
    },
  };
}
export const same = (actual: unknown, expected: unknown, what: string) => {
  if (!NodeUtil.isDeepStrictEqual(actual, expected))
    throw new Error(
      `${what}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)?.slice(0, 900)}`,
    );
};
export const truthy = (value: unknown, what: string) => {
  if (!value) throw new Error(what);
};

/** Every process whose program is below the folder of the installed app. */
export const processesBelow = (directory: string): ReadonlyArray<{ id: number; name: string }> =>
  powershellList(
    `@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:FOLDER, 'OrdinalIgnoreCase') } | ForEach-Object { @{ id = $_.ProcessId; name = $_.Name } })`,
    { FOLDER: `${directory}\\` },
  );
export async function stopProcesses(directory: string) {
  for (const { id } of processesBelow(directory))
    NodeChildProcess.spawnSync("taskkill.exe", ["/F", "/PID", String(id)], { windowsHide: true });
  await until("every Hermes process to leave", () => processesBelow(directory).length === 0);
}

export interface App {
  readonly child: NodeChildProcess.ChildProcess;
  readonly browser: Browser;
  readonly page: Page;
  readonly devToolsPort: number;
  readonly httpBaseUrl: string;
  readonly token: string;
  readonly rpc: Awaited<ReturnType<typeof connectRpc>>;
}

export function spawnApp(
  executable: string,
  environment: Record<string, string>,
  args: ReadonlyArray<string> = [],
) {
  const child = NodeChildProcess.spawn(executable, [...args], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...environment },
  });
  let text = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  return { child, stderr: () => text };
}

export async function startApp(
  executable: string,
  environment: Record<string, string> = {},
): Promise<App> {
  const { child, stderr } = spawnApp(executable, environment, ["--remote-debugging-port=0"]);
  const endpoint = await until("the app's DevTools", () => {
    if (child.exitCode !== null) throw new Error(`The app exited with ${child.exitCode}.`);
    return /DevTools listening on (ws:\/\/\S+)/.exec(stderr())?.[1];
  });
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 60_000 });
  // Playwright answers a question that nobody listens to, also in the pages of the browser panel.
  for (const context of browser.contexts()) context.on("dialog", () => undefined);
  const page = await until("the main window", () =>
    browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("hermes-code://")),
  );
  const httpBaseUrl = await until("the local server", () =>
    page.evaluate(
      () => (window as Json).desktopBridge?.getLocalEnvironmentBootstraps()[0]?.httpBaseUrl,
    ),
  );
  const token = await until("the window's credential", () =>
    page.evaluate(() => (window as Json).desktopBridge.getLocalEnvironmentBearerToken()),
  );
  const rpc = await until("the authenticated socket", () => connectRpc(httpBaseUrl, token));
  const devToolsPort = Number(new URL(endpoint).port);
  return { child, browser, page, devToolsPort, httpBaseUrl, token, rpc };
}

/** Closes the main window as a person does, and requires every process to leave. */
export async function closeApp(app: App) {
  const directory = NodePath.dirname(app.child.spawnfile);
  app.rpc.close();
  // Without /F this asks the window to close.
  NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(app.child.pid)], {
    windowsHide: true,
  });
  try {
    await until(
      "every Hermes process to leave",
      () => processesBelow(directory).length === 0,
      45_000,
    );
  } finally {
    await app.browser.close().catch(() => undefined);
    await stopProcesses(directory);
  }
}

/** Writes to one project, each time from the revision that the last answer left. */
export function makeWriter(rpc: App["rpc"], projectId: string) {
  let key = 0;
  let position: Json = {};
  return async (tag: string, extra: Json): Promise<Json> => {
    key += 1;
    const value = await rpc.call(tag, {
      projectId,
      idempotencyKey: `${projectId}-${key}`,
      ...position,
      ...extra,
    });
    // A backup answers with the revision that it holds, and its own event comes after it.
    const { revision, lineageId } =
      tag === HERMES_WS_METHODS.backupCreate
        ? await rpc.call(HERMES_WS_METHODS.roadmapGet, { projectId })
        : value;
    position = { expectedRevision: revision, lineageId };
    return value.record ?? value;
  };
}
