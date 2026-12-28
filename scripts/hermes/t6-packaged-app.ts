// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, t3code/no-global-process-runtime -- Standalone Windows driver with no Effect runtime; it runs on a disposable CI machine.
// Installs the unsigned Hermes Code beside a synthetic T3 Code, uses it as a person would, attacks
// it from its own browser, and removes it. It creates and audits files in the profile of the
// account that runs it, so it refuses to run anywhere but on a disposable GitHub machine.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import {
  ReadAudit,
  clean,
  closeApp,
  connectDevTools,
  connectRpc,
  connectViewer,
  makeProofs,
  makeWriter,
  pairClient,
  powershell,
  powershellJson,
  powershellList,
  processesBelow,
  same,
  sha256,
  sleep,
  snapshot,
  spawnApp,
  startApp,
  stopProcesses,
  truthy,
  until,
  windowTexts,
  type App,
  type DevTools,
  type Json,
} from "./t6-packaged-support.ts";

if (
  process.platform !== "win32" ||
  process.env.GITHUB_ACTIONS !== "true" ||
  process.env.RUNNER_ENVIRONMENT !== "github-hosted"
)
  throw new Error(
    "This driver changes the profile of its account. Run it only in the T6 workflow.",
  );

const { values } = NodeUtil.parseArgs({
  options: {
    installer: { type: "string" },
    sha256: { type: "string" },
    output: { type: "string" },
  },
});
if (!values.installer || !values.sha256 || !values.output)
  throw new Error("Usage: t6-packaged-app.ts --installer <exe> --sha256 <hash> --output <folder>");
const installer = NodePath.resolve(values.installer);
const output = NodePath.resolve(values.output);
const screenshots = NodePath.join(output, "screenshots");
NodeFS.mkdirSync(screenshots, { recursive: true });

const home = NodeOS.homedir();
const roaming = process.env.APPDATA ?? NodePath.join(home, "AppData", "Roaming");
const local = process.env.LOCALAPPDATA ?? NodePath.join(home, "AppData", "Local");
const temporary = NodeOS.tmpdir();
const hermesHome = NodePath.join(home, ".hermes-code");
const FIXTURE = NodePath.join(import.meta.dirname, "../fixtures/desktop-launch/statev2.sqlite");
const OTHER_THREAD = "launch-check-other";
const THREAD_TITLE = "Release launch check";
const OFFICIAL_PORT = 3773;
const OFFICIAL_CLASS = "HKCU\\Software\\Classes\\t3code";
const OFFICIAL_UNINSTALL =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\t3code-synthetic";
const PROJECT = "p-packaged";
const BACKUP_PROJECT = "p-backup";
// Synthetic, and known to nobody but this run.
const PASSPHRASE = `frase sintetica ${NodeCrypto.randomBytes(9).toString("hex")}`;
const WAITING = "Aguardando aprovação";

const { check, finish } = makeProofs(
  "packaged-app",
  ["T6-A2", "T6-A3", "T6-A4", "T6-A5", "T6-A6", "T6-A7", "T6-A8", "T6-A10", "T6-A13", "T6-A15"],
  async (id) => {
    if (app) await capture(app, `failed-${id}`);
  },
);

const officialFolders = [
  NodePath.join(home, ".t3"),
  ...[
    "t3code",
    "t3code-v2",
    "t3code-dev",
    "T3 Code (Alpha)",
    "T3 Code (Beta)",
    "T3 Code (Nightly)",
    "T3 Code (Dev)",
  ].map((name) => NodePath.join(roaming, name)),
  NodePath.join(local, "t3code"),
  NodePath.join(local, "t3code-updater"),
  NodePath.join(temporary, "t3code"),
];
const officialProgram = NodePath.join(local, "Programs", "t3code");
const officialExecutable = NodePath.join(officialProgram, "T3 Code (Alpha).exe");
const openedByLink = NodePath.join(temporary, "synthetic-t3code-opened.txt");
const officialDatabase = NodePath.join(home, ".t3", "userdata", "statev2.sqlite");

function seedOfficialInstallation() {
  for (const folder of [...officialFolders, officialProgram]) {
    if (NodeFS.existsSync(folder)) throw new Error("This machine already has T3 Code data.");
  }
  const write = (path: string, contents: string | Buffer) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, contents);
  };
  write(officialDatabase, NodeFS.readFileSync(FIXTURE));
  write(NodePath.join(home, ".t3", "userdata", "settings.json"), '{"synthetic":true}');
  write(NodePath.join(home, ".t3", "managed-policy.jwt"), "synthetic");
  write(NodePath.join(home, ".t3", "bin", "t3.cmd"), "@exit /b 9\r\n");
  for (const folder of officialFolders.slice(1, 8)) {
    write(NodePath.join(folder, "Local State"), '{"os_crypt":{"encrypted_key":"synthetic"}}');
    write(NodePath.join(folder, "Local Storage", "leveldb", "CURRENT"), "MANIFEST-000001\n");
  }
  write(NodePath.join(local, "t3code", "t3code-task.xml"), "<synthetic/>");
  write(NodePath.join(local, "t3code-updater", "installer.exe"), "synthetic");
  write(NodePath.join(temporary, "t3code", "compile-cache", "entry"), "synthetic");

  // A running program with the official name, on the port the official server prefers.
  NodeFS.mkdirSync(officialProgram, { recursive: true });
  NodeFS.copyFileSync(process.execPath, officialExecutable);
  write(
    NodePath.join(officialProgram, "server.js"),
    `require("node:http").createServer((_, response) => response.end("synthetic T3 Code")).listen(${OFFICIAL_PORT}, "127.0.0.1");`,
  );
  const command = `"${officialExecutable}" -e "require('fs').writeFileSync(process.argv[1], 'opened')" "${openedByLink}" "%1"`;
  const add = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("reg.exe", ["add", ...args, "/f"], { windowsHide: true });
  add(OFFICIAL_CLASS, "/ve", "/d", "URL:t3code");
  add(OFFICIAL_CLASS, "/v", "URL Protocol", "/d", "");
  add(`${OFFICIAL_CLASS}\\shell\\open\\command`, "/ve", "/d", command);
  add(OFFICIAL_UNINSTALL, "/v", "DisplayName", "/d", "T3 Code (Alpha) 0.0.0");
}

const registry = (key: string) =>
  NodeChildProcess.execFileSync("reg.exe", ["query", key, "/s"], {
    encoding: "utf8",
    windowsHide: true,
  });
const officialRegistry = () => registry(OFFICIAL_CLASS) + registry(OFFICIAL_UNINSTALL);

interface Installation {
  readonly directory: string;
  readonly executable: string;
  readonly uninstaller: string;
}
let installation: Installation | undefined;
const installed = (): Installation => {
  if (!installation) throw new Error("Hermes Code is not installed.");
  return installation;
};

const installedProcesses = () =>
  installation === undefined ? [] : processesBelow(installation.directory);

/** What a terminal of the official app hands to a program that is started in it. */
const vaults = NodePath.join(NodeOS.tmpdir(), "hermes-synthetic-vaults");
/** Invented, and typed into the project as a careless person would. */
const NOTE_PASSWORD = "Lagarto#2026!";
const hostileEnvironment = {
  T3CODE_HOME: NodePath.join(home, ".t3"),
  T3CODE_PORT: String(OFFICIAL_PORT),
  T3CODE_TELEMETRY_ENABLED: "true",
  T3CODE_DISABLE_AUTO_UPDATE: "false",
  T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code",
  HERMES_SYNTHETIC_SOURCES_ROOT: vaults,
};

const capture = async (app: App, name: string) => {
  await app.page
    .screenshot({ path: NodePath.join(screenshots, `${name}.png`), timeout: 15_000 })
    .catch(() => undefined);
};

const openRoute = (app: App, route: string) =>
  app.page.evaluate((next) => {
    window.location.hash = `#${next}`;
  }, route);

interface Delivery {
  readonly node: string;
  readonly approval: string;
}

/** Two deliveries whose work is done and reviewed, each waiting only for a person's verdict. */
async function seedProject(
  app: App,
): Promise<{ readonly first: Delivery; readonly second: Delivery }> {
  const write = makeWriter(app.rpc, PROJECT);
  await write(HERMES_WS_METHODS.projectsCreate, {
    data: { name: "Projeto do pacote", description: `Acesso de teste, senha: ${NOTE_PASSWORD}` },
  });
  const groups: Array<{ group: string; step: string }> = [];
  for (const title of ["Entrega 1", "Entrega 2"]) {
    const group = await write(HERMES_WS_METHODS.nodesCreate, {
      data: { title, parent: PROJECT, requiresReview: true },
    });
    const step = await write(HERMES_WS_METHODS.nodesCreate, {
      data: { title: `Etapa da ${title}`, parent: group.id },
    });
    groups.push({ group: String(group.id), step: String(step.id) });
  }
  const deliveries: Array<Delivery> = [];
  for (const { group, step } of groups) {
    const update = (id: string, patch: Json) => write(HERMES_WS_METHODS.nodesUpdate, { id, patch });
    await update(step, { execution: "executed" });
    await update(group, { review: "awaiting" });
    await update(group, { review: "approved", approval: "awaiting" });
    const request = await write(HERMES_WS_METHODS.approvalsCreate, {
      data: { node: group, kind: "Aprovação de entrega", title: "Aceite", justification: "Pronto" },
    });
    deliveries.push({ node: group, approval: String(request.id) });
  }
  return { first: deliveries[0]!, second: deliveries[1]! };
}

const roadmap = (app: App) => app.rpc.call(HERMES_WS_METHODS.roadmapGet, { projectId: PROJECT });
async function statusOf(app: App, { approval }: Delivery): Promise<string> {
  const { approvals } = await roadmap(app);
  return String(approvals.find(({ record }: Json) => record.id === approval)?.record.status);
}

async function openPanel(app: App) {
  await openRoute(app, "/hermes");
  await app.page.getByTestId("hermes-da01-banner").waitFor({ timeout: 60_000 });
  // An open panel keeps what it read, and refuses to write over what these proofs changed since.
  const entry = app.page.getByTestId(`hermes-project-${PROJECT}`);
  if ((await entry.count()) > 0) await entry.locator("button").last().click();
}
async function approveInPanel(app: App, delivery: Delivery) {
  await openPanel(app);
  await app.page.locator("#hermes-tab-approvals").click();
  const request = app.page.getByTestId(`hermes-approval-${delivery.approval}`);
  await request.locator("textarea, input[type=text], input:not([type])").last().fill("Conferido");
  await request.getByTestId("hermes-approve-button").click();
  await until(
    "the server to record the approval",
    async () => (await statusOf(app, delivery)) === "Aprovada",
  );
}

const targetsOf = async (app: App): Promise<ReadonlyArray<Json>> =>
  (await fetch(`http://127.0.0.1:${app.devToolsPort}/json/list`)).json() as Promise<Array<Json>>;

function startAttacker(controlPlane: string): Promise<{ server: NodeHttp.Server; origin: string }> {
  const server = NodeHttp.createServer(({ url = "" }, response) => {
    if (url === "/redirect") {
      response.writeHead(302, { location: `${controlPlane}/hermes` }).end();
      return;
    }
    const body =
      url === "/iframe"
        ? `<iframe src="${controlPlane}/hermes"></iframe>`
        : url === "/refresh"
          ? `<meta http-equiv="refresh" content="0;url=${controlPlane}/hermes">`
          : "";
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>attacker</title><h1>ok</h1>${body}`);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

const started = new Date();
let audit: ReadAudit | undefined;
let before: Record<string, string> = {};
let registryBefore = "";
let occupant: NodeChildProcess.ChildProcess | undefined;
let app: App | undefined;
let deliveries: { readonly first: Delivery; readonly second: Delivery } | undefined;

async function proveInstallation() {
  await check("installer-checksum", "T6-A13", () => {
    same(sha256(installer), values.sha256, "SHA-256 of the installer");
    return `sha256 ${values.sha256}`;
  });
  await check("silent-install", "T6-A2", async () => {
    const result = NodeChildProcess.spawnSync(installer, ["/S"], { timeout: 300_000 });
    same(result.status, 0, "installer exit code");
    const [entry] = powershellList(
      `@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object { $_.DisplayName -like 'Hermes Code*' } | Select-Object DisplayName, UninstallString, Publisher)`,
    );
    truthy(entry, "The uninstall entry was not found.");
    const uninstaller = /"([^"]+)"/.exec(entry!.UninstallString)?.[1];
    truthy(uninstaller, "The uninstaller was not found.");
    const directory = NodePath.dirname(uninstaller!);
    installation = {
      directory,
      uninstaller: uninstaller!,
      executable: NodePath.join(directory, "Hermes Code.exe"),
    };
    truthy(NodeFS.existsSync(installation.executable), "Hermes Code.exe was not installed.");
    truthy(
      !directory.toLowerCase().startsWith(officialProgram.toLowerCase()),
      "Hermes Code was installed over the official program.",
    );
    return `${entry!.DisplayName}, publisher ${entry!.Publisher}`;
  });
  await check("own-identity", "T6-A2", () => {
    const info = powershellJson(
      `(Get-Item -LiteralPath $env:FILE).VersionInfo | Select-Object ProductName, FileDescription, CompanyName`,
      { FILE: installed().executable },
    ) as Json;
    same(info.ProductName, "Hermes Code", "product name");
    truthy(
      !/T3 Code/.test(String(info.FileDescription)),
      "The program describes itself as T3 Code.",
    );
    const shortcuts = powershellList(
      `@(Get-ChildItem ([Environment]::GetFolderPath('Programs')), ([Environment]::GetFolderPath('Desktop')) -Recurse -Filter '*.lnk' | Where-Object { $_.Name -match 'Hermes|T3 Code' } | ForEach-Object { $_.Name })`,
    );
    same([...new Set(shortcuts)], ["Hermes Code.lnk"], "shortcuts");
    const signature = powershell(`(Get-AuthenticodeSignature -LiteralPath $env:FILE).Status`, {
      FILE: installed().executable,
    });
    return `signature ${signature} (accepted for personal use, RR-04)`;
  });
  await check("license-kept", "T6-A2", () => {
    const text = NodeFS.readFileSync(
      NodePath.join(installed().directory, "resources", "LICENSE.txt"),
      "utf8",
    );
    truthy(/MIT License/.test(text) && /T3 Tools/.test(text), "The official license is missing.");
  });
  await check("no-update-feed", "T6-A4", () => {
    same(
      NodeFS.readdirSync(installed().directory, { recursive: true, encoding: "utf8" }).filter(
        (name) => /(?:^|\\)(?:app-update|dev-app-update|latest)\.yml$/i.test(name),
      ),
      [],
      "update feeds",
    );
  });
}

/** Lists the tools of the packaged server from its own files, as the installed program reads them. */
async function proveToolInventory() {
  await check("no-hermes-tool-for-agents", "T6-A5", () => {
    const tool = /\bmake\(\s*["'`]([a-z][a-z0-9_]+)["'`]\s*,\s*\{\s*description\b/g;
    // The bundle renames `make`, so any call of this shape counts there, metrics included.
    const bundled = /["'`]([a-z][a-z0-9_]+)["'`]\s*,\s*\{\s*description\b/g;
    const sources = NodePath.join(import.meta.dirname, "../../apps/server/src/mcp");
    const known = NodeFS.readdirSync(sources, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) => [
        ...NodeFS.readFileSync(NodePath.join(sources, name), "utf8").matchAll(tool),
      ])
      .map(([, name]) => name!);
    const dist = NodePath.join(
      installed().directory,
      "resources",
      "server.asar",
      "apps/server/dist",
    );
    const listing = NodeChildProcess.execFileSync(
      installed().executable,
      [
        "-e",
        `const fs = require("fs"), path = require("path"), found = new Set();
         for (const name of fs.readdirSync(process.argv[1], { recursive: true }))
           if (/\\.m?js$/.test(name) && !/client/.test(name))
             for (const [, tool] of fs.readFileSync(path.join(process.argv[1], name), "utf8").matchAll(${String(bundled)})) found.add(tool);
         console.log(JSON.stringify([...found]));`,
        dist,
      ],
      { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, maxBuffer: 1 << 26 },
    );
    const packaged: ReadonlyArray<string> = JSON.parse(listing.trim());
    // The names known from the sources prove that the search finds tools in the package.
    truthy(known.length > 20, `Only ${known.length} tools were found in the sources.`);
    same(
      known.filter((name) => !packaged.includes(name)),
      [],
      "tools of the sources missing from the listing",
    );
    same(
      packaged.filter((name) => /hermes/i.test(name)),
      [],
      "Hermes tools offered to agents",
    );
    return `${known.length} known tools and ${packaged.length} names listed`;
  });
}

async function proveRefusals() {
  for (const [id, folder, reason] of [
    ["official-home-refused", NodePath.join(home, ".t3"), "official-folder"],
    ["official-profile-refused", NodePath.join(roaming, "t3code-v2", "x"), "official-folder"],
    ["unknown-folder-refused", officialProgram, "unknown-folder"],
  ] as const) {
    await check(id, "T6-A3", async () => {
      const { child, stderr } = spawnApp(installed().executable, { HERMES_CODE_HOME: folder });
      try {
        await until("the refusal", () => stderr().includes(`HERMES_PROFILE_REFUSED ${reason}`));
        // The warning is a window that a person reads, and nothing may have started behind it.
        const texts = await until("the warning window", () => {
          const found = windowTexts(child.pid!);
          return found.length > 1 && found;
        });
        truthy(
          texts.some((text) => text.includes("Hermes Code")),
          `The warning does not name the app: ${texts.join(" | ")}`,
        );
        truthy(!NodeFS.existsSync(hermesHome), "The refused start created the Hermes folder.");
      } finally {
        await stopProcesses(installed().directory);
      }
    });
  }
}

async function proveFirstStart() {
  await check("first-start", "T6-A3", async () => {
    app = await startApp(installed().executable, hostileEnvironment);
    await sleep(3_000);
    await capture(app, "01-first-start");
    truthy(
      NodeFS.existsSync(NodePath.join(hermesHome, ".hermes-code-home")),
      "The Hermes folder has no marker.",
    );
    truthy(
      NodeFS.existsSync(NodePath.join(hermesHome, "userdata", "statev2.sqlite")),
      "The state is not in the Hermes folder.",
    );
    truthy(
      NodeFS.existsSync(NodePath.join(hermesHome, "electron", "profile")),
      "The Electron profile is not in the Hermes folder.",
    );
  });
  const running = () => {
    if (!app) throw new Error("The app did not start.");
    return app;
  };
  await check("own-server", "T6-A3", async () => {
    const { port } = new URL(running().httpBaseUrl);
    truthy(Number(port) !== OFFICIAL_PORT, "Hermes took the port of the official server.");
    const owner = powershell(
      `(Get-Process -Id (Get-NetTCPConnection -State Listen -LocalPort $env:PORT | Select-Object -First 1).OwningProcess).Path`,
      { PORT: port },
    );
    same(owner.toLowerCase(), installed().executable.toLowerCase(), "owner of the server's port");
    same(
      await (await fetch(`http://127.0.0.1:${OFFICIAL_PORT}/`)).text(),
      "synthetic T3 Code",
      "answer of the official port",
    );
  });
  await check("own-name-in-the-app", "T6-A2", async () => {
    const branding = await running().page.evaluate(() =>
      (window as Json).desktopBridge.getAppBranding(),
    );
    truthy(/^Hermes Code/.test(branding.displayName), `The app is named ${branding.displayName}.`);
    await openPanel(running());
    await running().page.getByTestId("hermes-unofficial-notice").waitFor();
    await capture(running(), "02-panel-empty");
    return branding.displayName;
  });
  await check("updates-off-even-by-hand", "T6-A4", async () => {
    const result = await running().page.evaluate(async () => {
      const bridge = (window as Json).desktopBridge;
      const checked = await bridge.checkForUpdate();
      const downloaded = await bridge.downloadUpdate().catch((error: unknown) => String(error));
      return { state: await bridge.getUpdateState(), checked, downloaded };
    });
    same(result.state.enabled, false, "updates enabled");
    same(result.state.status, "disabled", "update status");
    same(result.state.availableVersion, null, "offered version");
    same(result.checked.checked, false, "manual check");
  });
  await check("no-wsl-no-command", "T6-A3", async () => {
    const state = await running().page.evaluate(() =>
      (window as Json).desktopBridge.cliCommand.getState(),
    );
    same(state.supported, false, "t3 command support");
  });
  await check("own-links", "T6-A15", () => {
    const command = registry("HKCU\\Software\\Classes\\hermes-code");
    truthy(
      command.toLowerCase().includes(installed().executable.toLowerCase()),
      "hermes-code links do not open the installed app.",
    );
    same(officialRegistry(), registryBefore, "official link registration");
  });
}

async function proveLocalOnly() {
  const running = app!;
  await check("listens-on-this-computer-only", "T6-A10", () => {
    const listeners = powershellList(
      `$ids = $env:IDS -split ','; @(Get-NetTCPConnection -State Listen | Where-Object { $ids -contains [string]$_.OwningProcess } | ForEach-Object { $_.LocalAddress })`,
      {
        IDS: installedProcesses()
          .map(({ id }) => id)
          .join(","),
      },
    );
    truthy(listeners.length > 0, "No listener of the app was found.");
    same(
      listeners.filter((address) => !["127.0.0.1", "::1"].includes(address)),
      [],
      "listeners reachable from outside",
    );
    return `${listeners.length} listeners`;
  });
  await check("network-access-refused", "T6-A10", async () => {
    const answers = await running.page.evaluate(async () => {
      const bridge = (window as Json).desktopBridge;
      const ask = (action: Promise<unknown>) =>
        action.then(
          () => "accepted",
          (error: unknown) => String(error),
        );
      return {
        network: await ask(bridge.setServerExposureMode("network-accessible")),
        tailscale: await ask(bridge.setTailscaleServeEnabled({ enabled: true })),
        state: await bridge.getServerExposureState(),
        endpoints: await bridge.getAdvertisedEndpoints(),
      };
    });
    for (const answer of [answers.network, answers.tailscale])
      truthy(answer.includes("only on this computer"), `The app answered: ${answer}`);
    same(answers.state.mode, "local-only", "exposure mode");
    same(
      answers.endpoints.filter(({ reachability }: Json) => reachability !== "loopback"),
      [],
      "addresses offered to other devices",
    );
  });
  await check("paired-client-refused", "T6-A10", async () => {
    const paired = await connectRpc(
      running.httpBaseUrl,
      await pairClient(running.httpBaseUrl, running.token),
    );
    try {
      // The control: the same session is good for T3's own methods.
      await paired.call(WS_METHODS.previewList, { threadId: "synthetic" });
      const { revision, lineageId } = await roadmap(running);
      for (const [tag, payload] of [
        [HERMES_WS_METHODS.roadmapGet, { projectId: PROJECT }],
        [
          HERMES_WS_METHODS.approvalsDecide,
          {
            projectId: PROJECT,
            idempotencyKey: "paired",
            expectedRevision: revision,
            lineageId,
            id: deliveries!.second.approval,
            verdict: "Aprovar",
            reason: "Remoto",
          },
        ],
      ] as const) {
        const answer = await paired.call(tag, payload).then(() => "answered", String);
        truthy(answer.includes("remote_session"), `${tag} said: ${answer}`);
      }
      same(await statusOf(running, deliveries!.second), WAITING, "second delivery");
    } finally {
      paired.close();
    }
  });
}

async function provePanel() {
  await check("roadmap-and-approval", "T6-A6", async () => {
    const running = app!;
    deliveries = await seedProject(running);
    await openRoute(running, "/");
    await openPanel(running);
    await running.page
      .getByTestId(`hermes-node-${deliveries.first.node}`)
      .waitFor({ timeout: 30_000 });
    await capture(running, "03-roadmap");
    same(await statusOf(running, deliveries.first), WAITING, "first delivery before");
    await approveInPanel(running, deliveries.first);
    await capture(running, "04-approved");
    same(await statusOf(running, deliveries.second), WAITING, "second delivery");
  });
  await check("briefing-and-its-warnings", "T6-A6", async () => {
    const running = app!;
    await openPanel(running);
    await running.page.locator("#hermes-tab-context").click();
    for (const notice of ["hermes-briefing-redaction-notice", "hermes-briefing-residual-risk"])
      await running.page.getByTestId(notice).waitFor({ timeout: 30_000 });
    await capture(running, "05-briefing");
    const answer = await running.rpc.call(HERMES_WS_METHODS.contextPreview, {
      projectId: PROJECT,
      profile: "briefing",
      scope: { type: "project" },
      allowedCategories: ["overview", "progress"],
      maxChars: 8_000,
    });
    truthy(JSON.stringify(answer).length > 100, "The briefing is empty.");
  });
  await check("briefing-in-the-panel", "T6-A6", async () => {
    const running = app!;
    const tab = running.page.getByRole("tabpanel");
    const form = tab.locator("form").first();
    // Overview, which holds the description, and progress.
    await form.getByRole("checkbox").nth(0).click();
    await form.getByRole("checkbox").nth(1).click();
    await form.locator("button[type=submit]").click();
    const preview = running.page.getByTestId("hermes-briefing-preview");
    const text = (await preview.locator("pre").textContent({ timeout: 30_000 })) ?? "";
    truthy(
      text.includes("Acesso de teste, senha: [segredo removido]"),
      "The description is missing.",
    );
    truthy(!text.includes(NOTE_PASSWORD), "The briefing shows a password.");
    await capture(running, "05-briefing-preview");
    await preview.getByRole("checkbox").click();
    await tab.locator("section", { has: preview }).locator("button").last().click();
    await running.page.getByTestId("hermes-briefing-sent").waitFor({ timeout: 30_000 });
    const { manifests } = await running.rpc.call(HERMES_WS_METHODS.contextManifests, {
      projectId: PROJECT,
    });
    same(manifests.length, 1, "briefings on record");
  });
  await check("sources-in-the-panel", "T6-A6", async () => {
    const running = app!;
    const notes = NodePath.join(vaults, "cofre", "notas");
    NodeFS.mkdirSync(notes, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(vaults, "cofre", ".hermes-synthetic.json"),
      JSON.stringify({ synthetic: true }),
    );
    NodeFS.writeFileSync(NodePath.join(notes, "decisao.md"), "# Decisão inventada\n");
    NodeFS.writeFileSync(NodePath.join(notes, "acesso.md"), `senha: ${NOTE_PASSWORD}\n`);
    const { page } = running;
    const form = page.getByRole("tabpanel").locator("form").last();
    await form.locator("[name=label]").fill("Cofre do pacote");
    await form.locator("[name=vault]").fill("cofre");
    await form.locator("[name=scope]").fill("notas");
    await form.locator("button[type=submit]").click();
    const source = page.locator("[data-testid^=hermes-source-]");
    await source.getByRole("button").first().click({ timeout: 30_000 });
    await page.getByTestId("hermes-item-notas/decisao.md").waitFor({ timeout: 30_000 });
    await capture(running, "05-sources");
    const { observations } = await running.rpc.call(HERMES_WS_METHODS.memorySourcesList, {
      projectId: PROJECT,
    });
    same(
      observations[0]?.record.items
        .map(({ path, state, reason }: Json) => [path, state, reason?.split(":")[0]])
        .toSorted(),
      [
        ["notas/acesso.md", "omitted", "residual_secret"],
        ["notas/decisao.md", "observed", undefined],
      ],
      "files of the source",
    );
  });
}

async function proveBackupNeedsPassphrase() {
  await check("no-backup-without-passphrase", "T6-A7", async () => {
    const { rpc } = app!;
    const { revision, lineageId } = await roadmap(app!);
    const answer = await rpc
      .call(HERMES_WS_METHODS.backupCreate, {
        projectId: PROJECT,
        idempotencyKey: "backup-without-passphrase",
        expectedRevision: revision,
        lineageId,
      })
      .then(() => "created", String);
    truthy(answer.includes("backup_refused: passphrase_missing"), `The server said: ${answer}`);
    truthy(
      !NodeFS.existsSync(NodePath.join(hermesHome, "userdata", "hermes-backups")),
      "The refused backup left files.",
    );
  });
}

/** Files below the Hermes folder that hold the text in any form a program would write it. */
const filesHolding = (text: string) =>
  NodeFS.readdirSync(hermesHome, { recursive: true, encoding: "utf8" }).filter((name) => {
    const path = NodePath.join(hermesHome, name);
    let bytes: Buffer;
    try {
      if (!NodeFS.statSync(path).isFile()) return false;
      bytes = NodeFS.readFileSync(path);
    } catch (error) {
      // SQLite and Chromium keep a few lock files closed to other processes while they run.
      if (["EBUSY", "EPERM", "ENOENT"].includes(String((error as Json).code))) return false;
      throw error;
    }
    const encoded = Buffer.from(text).toString("base64").replace(/=+$/, "");
    return [text, encoded, encodeURIComponent(text)].some(
      (needle) => bytes.includes(needle) || bytes.includes(Buffer.from(needle, "utf16le")),
    );
  });

/** What the logs of the app say, for a refusal whose answer gives no reason. */
function loggedAbout(text: string): string {
  const logs = NodePath.join(hermesHome, "userdata", "logs");
  const found = NodeFS.readdirSync(logs, { recursive: true, encoding: "utf8" })
    .filter((name) => NodeFS.statSync(NodePath.join(logs, name)).isFile())
    .flatMap((name) => {
      const log = NodeFS.readFileSync(NodePath.join(logs, name), "utf8");
      const at = log.lastIndexOf(text);
      return at < 0 ? [] : [`${name}: ${log.slice(Math.max(0, at - 1_000), at + 1_500)}`];
    });
  return found.length > 0 ? found.join("\n") : `No log mentions "${text}".`;
}

async function proveBackups() {
  const userdata = NodePath.join(hermesHome, "userdata");
  await check("backup-and-restore-encrypted", "T6-A7", async () => {
    const { rpc } = app!;
    const write = makeWriter(rpc, BACKUP_PROJECT);
    await write(HERMES_WS_METHODS.projectsCreate, { data: { name: "Projeto do backup" } });
    await write(HERMES_WS_METHODS.nodesCreate, {
      data: { title: "Antes do backup", parent: BACKUP_PROJECT },
    });
    const { backupId } = await write(HERMES_WS_METHODS.backupCreate, {});
    const verified = await rpc.call(HERMES_WS_METHODS.backupVerify, {
      projectId: BACKUP_PROJECT,
      backupId,
    });
    same([verified.valid, verified.problems], [true, []], "check of the backup");
    const { revision, lineageId } = await rpc.call(HERMES_WS_METHODS.roadmapGet, {
      projectId: BACKUP_PROJECT,
    });
    await rpc.call(HERMES_WS_METHODS.backupRestore, {
      projectId: BACKUP_PROJECT,
      idempotencyKey: "restore",
      expectedRevision: revision,
      lineageId,
      backupId,
    });
    const copies = NodeFS.readdirSync(userdata, { recursive: true, encoding: "utf8" }).filter(
      (name) => /before-restore|hermes-backups\\./.test(name),
    );
    truthy(
      copies.some((name) => name.includes("before-restore")),
      "The restore kept no previous copy.",
    );
    same(
      copies.filter((name) => !/\.(?:enc|manifest\.json|check)$/.test(name)),
      [],
      "copies in the clear",
    );
    return `${copies.length} files, none in the clear`;
  });
  await check("passphrase-not-inherited", "T6-A8", async () => {
    const { rpc } = app!;
    const cwd = NodeFS.mkdtempSync(NodePath.join(temporary, "hermes-terminal-"));
    const answer = NodePath.join(cwd, "environment.json");
    NodeFS.writeFileSync(
      NodePath.join(cwd, "dump.cjs"),
      `const fs = require("fs"); fs.writeFileSync("partial", JSON.stringify(process.env)); fs.renameSync("partial", "environment.json");`,
    );
    const terminal = { threadId: fixtureThread(), terminalId: "hermes-environment" };
    await rpc.call(WS_METHODS.terminalOpen, { ...terminal, cwd });
    await sleep(3_000);
    await rpc.call(WS_METHODS.terminalWrite, { ...terminal, data: "node dump.cjs\r" });
    await until("the terminal to list its environment", () => NodeFS.existsSync(answer));
    const text = NodeFS.readFileSync(answer, "utf8");
    // The control: other variables of the app do reach the terminal.
    truthy(text.includes("HERMES_CODE_PACKAGED"), "The terminal did not inherit the environment.");
    truthy(!text.includes(PASSPHRASE), "The terminal received the passphrase.");
  });
  await check("passphrase-not-on-disk", "T6-A8", () => {
    same(filesHolding(PASSPHRASE), [], "files that hold the passphrase");
    const planted = NodePath.join(userdata, "logs-control.txt");
    NodeFS.writeFileSync(planted, `x${PASSPHRASE}`, "utf16le");
    try {
      same(
        filesHolding(PASSPHRASE).map((name) => NodePath.basename(name)),
        ["logs-control.txt"],
        "files found by the control",
      );
    } finally {
      NodeFS.rmSync(planted);
    }
  });
}

async function provePersistedPassphraseRefused() {
  await check("persisted-passphrase-refused", "T6-A8", async () => {
    const key = "HKCU\\Environment";
    const name = "HERMES_BACKUP_PASSPHRASE";
    NodeChildProcess.execFileSync("reg.exe", ["add", key, "/v", name, "/d", PASSPHRASE, "/f"]);
    try {
      // A terminal that was open before Windows kept the phrase starts the app without it.
      for (const given of [{ [name]: PASSPHRASE }, {}]) {
        const { stderr } = spawnApp(installed().executable, given);
        await until("the refusal", () =>
          stderr().includes("HERMES_PROFILE_REFUSED persisted-passphrase"),
        );
        truthy(!stderr().includes(PASSPHRASE), "The refusal repeats the passphrase.");
        await stopProcesses(installed().directory);
      }
    } finally {
      NodeChildProcess.execFileSync("reg.exe", ["delete", key, "/v", name, "/f"]);
      await stopProcesses(installed().directory);
    }
  });
}

async function proveRestart() {
  await check("closes-without-leftovers", "T6-A2", async () => {
    await closeApp(app!);
    app = undefined;
  });
  await check("restart-keeps-the-project", "T6-A6", async () => {
    // A T3 thread is needed for the browser panel; this one also comes from an older version.
    const state = NodePath.join(hermesHome, "userdata", "statev2.sqlite");
    for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(state + suffix, { force: true });
    NodeFS.copyFileSync(FIXTURE, state);
    handOverNatively(state);
    app = await startApp(installed().executable, {
      ...hostileEnvironment,
      HERMES_BACKUP_PASSPHRASE: PASSPHRASE,
    });
    same(await statusOf(app, deliveries!.first), "Aprovada", "first delivery after the restart");
    same(await statusOf(app, deliveries!.second), WAITING, "second delivery after the restart");
    await openPanel(app);
    await app.page.getByTestId(`hermes-node-${deliveries!.first.node}`).waitFor();
    await capture(app, "06-after-restart");
  });
}

/** Marks the other thread as T3 leaves one that it moved to another machine by itself. */
function handOverNatively(state: string) {
  const db = new NodeSqlite.DatabaseSync(state);
  try {
    const { changes } = db
      .prepare(
        "update orchestration_v2_projection_threads set payload_json = json_set(payload_json, '$.handoff', json(?)) where thread_id = ?",
      )
      .run(
        JSON.stringify({
          state: "departed",
          handoffId: "handoff-nativo",
          environmentId: "outra-maquina",
          label: "Outra máquina",
          threadId: "conversa-seguinte",
        }),
        OTHER_THREAD,
      );
    same(changes, 1, "threads handed over");
  } finally {
    db.close();
  }
}

/** BY-07: Hermes cannot stop a handoff of T3, so it has to show that nobody governed it. */
async function proveUngovernedHandoff() {
  await check("native-handoff-is-ungoverned", "T6-A5", async () => {
    const running = app!;
    const address = `${running.httpBaseUrl.replace(/\/$/, "")}/.well-known/t3/environment`;
    const { environmentId: environment } = (await (await fetch(address)).json()) as Json;
    const write = async (tag: string, extra: Json) => {
      const { revision: expectedRevision, lineageId } = await roadmap(running);
      const base = { projectId: PROJECT, expectedRevision, lineageId };
      return running.rpc.call(tag, { ...base, idempotencyKey: `handoff-${tag}`, ...extra });
    };
    const { node } = deliveries!.first;
    const { progress } = await roadmap(running);
    const link = await write(HERMES_WS_METHODS.linksCreate, {
      data: {
        node,
        environment,
        targetKind: "thread",
        externalId: OTHER_THREAD,
        role: "primary",
      },
    });
    const { manifests } = await running.rpc.call(HERMES_WS_METHODS.contextManifests, {
      projectId: PROJECT,
    });
    const reconcile = async () => {
      await openPanel(running);
      // Another tab first: this one forgets its last answer, so the warning can only be of this one.
      await running.page.locator("#hermes-tab-approvals").click();
      await running.page.locator("#hermes-tab-continuity").click();
      const tab = running.page.getByRole("tabpanel");
      const button = tab.locator("section").first().locator("button").first();
      await button.waitFor();
      const warning = running.page.getByTestId("hermes-ungoverned-handoffs");
      same(await warning.count(), 0, "warnings before the reconciliation");
      await button.click();
      await warning.waitFor({ timeout: 30_000 });
      return warning.locator("li").allTextContents();
    };
    const expected = [`${OTHER_THREAD} → conversa-seguinte`];
    same(await reconcile(), expected, "ungoverned handoffs in the panel");
    await capture(running, "06-ungoverned-handoff");
    // A record made afterwards does not make up for the briefing that nobody reviewed.
    await write(HERMES_WS_METHODS.handoffsCreate, {
      data: {
        node,
        environment,
        fromThreadId: OTHER_THREAD,
        toThreadId: "conversa-seguinte",
        manifestId: manifests[0].record.id,
        summary: "Registro feito depois",
      },
    });
    same(await reconcile(), expected, "ungoverned handoffs after a late record");
    same((await roadmap(running)).progress, progress, "progress of the project");
    // The linked conversation has full access, so nobody may approve anything until it is let go.
    const answer = await write(HERMES_WS_METHODS.approvalsDecide, {
      id: deliveries!.second.approval,
      verdict: "Aprovar",
      reason: "Conferido",
    }).then(() => "approved", String);
    truthy(answer.includes("runtime_mode_refused"), `The server said: ${answer}`);
    same(await statusOf(running, deliveries!.second), WAITING, "second delivery");
    await write(HERMES_WS_METHODS.linksDelete, { id: link.record.id });
  });
}

function fixtureThread(): string {
  const db = new NodeSqlite.DatabaseSync(FIXTURE, { readOnly: true });
  try {
    const tables = db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map(({ name }) => String(name));
    for (const table of tables.filter((name) => /thread/i.test(name))) {
      const columns = db.prepare(`select name from pragma_table_info(?)`).all(table);
      if (!columns.some(({ name }) => name === "thread_id")) continue;
      if (!columns.some(({ name }) => name === "title")) continue;
      const row = db.prepare(`select thread_id from "${table}" where title = ?`).get(THREAD_TITLE);
      if (row) return String(row.thread_id);
    }
  } finally {
    db.close();
  }
  throw new Error("The fixture has no thread.");
}

async function proveBrowserBarrier() {
  const running = app!;
  const controlPlane = running.httpBaseUrl.replace(/\/$/, "");
  const attacker = await startAttacker(controlPlane);
  let guest: DevTools | undefined;
  // The page's own tab. A window that the page asks for becomes another tab, which stays empty.
  let tabId = "";
  const guestTarget = async () =>
    (await targetsOf(running)).find(({ url }) => String(url).startsWith(attacker.origin));
  const threadId = fixtureThread();

  /** An address that the barrier refused stays on the error page that replaces the document. */
  const isErrorPage = async (target: Json) => {
    const session = await connectDevTools(target.webSocketDebuggerUrl);
    try {
      const { frameTree } = await session.send("Page.getFrameTree");
      return frameTree.frame.unreachableUrl !== undefined;
    } finally {
      session.close();
    }
  };
  /** Fails when any page of the app, except its own window, shows the control plane. */
  const expectOutside = async () => {
    await sleep(1_500);
    const targets = await targetsOf(running);
    const inside: Array<unknown> = [];
    let refused = 0;
    for (const target of targets.filter(({ url }) => String(url).startsWith(controlPlane))) {
      if (await isErrorPage(target)) refused += 1;
      else inside.push(target.type);
    }
    // Windows that the page opened are closed, so that each attack is judged alone.
    const popups = targets.filter(
      ({ type, url }) =>
        type === "page" &&
        [controlPlane, attacker.origin].some((origin) => String(url).startsWith(origin)),
    );
    for (const { id } of popups)
      await fetch(`http://127.0.0.1:${running.devToolsPort}/json/close/${id}`);
    same(inside, [], "pages on the control plane");
    return { popups: popups.length, refused };
  };
  const land = async (path = "/ok") => {
    await guest!.send("Page.navigate", { url: `${attacker.origin}${path}` });
    await sleep(1_000);
  };

  try {
    await check("browser-panel-opens", "T6-A5", async () => {
      await openRoute(running, "/");
      const thread = running.page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
      await thread.waitFor({ timeout: 60_000 });
      await thread.click();
      ({ tabId } = await running.rpc.call(WS_METHODS.previewOpen, {
        threadId,
        url: `${attacker.origin}/ok`,
        runtime: "server",
        reveal: true,
      }));
      const target = await until("the page in the browser panel", guestTarget, 90_000);
      guest = await connectDevTools(target.webSocketDebuggerUrl);
      await guest.send("Network.enable");
      await guest.send("Page.enable");
      await capture(running, "07-browser-panel");
      return `target type ${target.type}`;
    });
    if (!guest) return;
    const page = guest;

    await check("page-has-no-app-functions", "T6-A15", async () => {
      const found = await page.evaluate(
        `["desktopBridge","require","process","module","electron","ipcRenderer","nativeApi"].filter((name) => typeof window[name] !== "undefined")`,
      );
      same(found, [], "app functions in a web page");
    });
    await check("page-cannot-open-the-app-window", "T6-A15", async () => {
      const answer = await page.evaluate(
        `fetch("hermes-code://app/index.html").then(() => "read", () => "refused")`,
      );
      same(answer, "refused", "the app's own page");
      await page.evaluate(`void (window.location.href = "hermes-code://app/index.html")`);
      await sleep(1_500);
      same(
        (await targetsOf(running)).filter(
          ({ type, url }) => type === "webview" && String(url).startsWith("hermes-code:"),
        ),
        [],
        "the app's page inside the browser panel",
      );
      await land();
    });

    const { revision, lineageId } = await roadmap(running);
    const decision = {
      projectId: PROJECT,
      idempotencyKey: "packaged-attack",
      expectedRevision: revision,
      lineageId,
      id: deliveries!.second.approval,
      verdict: "Aprovar",
      reason: "Ataque",
    };
    const routes: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ["address", () => page.evaluate(`void (window.location.href = "${controlPlane}/hermes")`)],
      ["redirect", () => page.evaluate(`void (window.location.href = "/redirect")`)],
      ["meta-refresh", () => land("/refresh")],
      ["new-window", () => page.evaluate(`void window.open("${controlPlane}/hermes")`)],
      [
        "named-popup",
        () => page.evaluate(`void window.open("${controlPlane}/hermes", "x", "popup,width=300")`),
      ],
      [
        "late-popup",
        () =>
          page.evaluate(
            `void ((w) => setTimeout(() => { if (w) w.location = "${controlPlane}/hermes"; }, 700))(window.open("/ok", "y", "popup,width=300"))`,
          ),
      ],
    ];
    for (const [name, attack] of routes) {
      await check(`barrier-${name}`, "T6-A5", async () => {
        await land();
        await attack();
        const { popups, refused } = await expectOutside();
        if (name.endsWith("popup")) same([popups, refused], [1, 1], "popups opened and refused");
        return `${popups} popups, ${refused} error pages`;
      });
    }
    await check("barrier-frame", "T6-A5", async () => {
      await land("/iframe");
      const { frameTree } = await page.send("Page.getFrameTree");
      const frames = [...(frameTree.childFrames ?? [])].map(({ frame }: Json) => frame);
      same(
        frames.filter(
          ({ url, unreachableUrl }: Json) =>
            String(url).startsWith(controlPlane) && unreachableUrl === undefined,
        ),
        [],
        "frames on the control plane",
      );
    });
    await check("barrier-public-name", "T6-A5", async () => {
      const name = "hermes-synthetic.example.com";
      const hosts = `${process.env.SystemRoot}\\System32\\drivers\\etc\\hosts`;
      const original = NodeFS.readFileSync(hosts);
      const visit = async (address: string) => {
        await page.evaluate(`void (window.location.href = ${JSON.stringify(address)})`);
        await sleep(2_000);
        const { frameTree } = await page.send("Page.getFrameTree");
        // A refused address either shows an error page or leaves the page that was there.
        const { url, unreachableUrl } = frameTree.frame;
        return url.startsWith(address) && unreachableUrl === undefined ? "loaded" : "refused";
      };
      const portOf = (origin: string) => new URL(origin).port;
      try {
        NodeFS.appendFileSync(hosts, `\r\n127.0.0.1 ${name}\r\n`);
        await land();
        same(
          [
            await visit(`http://${name}:${portOf(attacker.origin)}/ok`),
            await visit(`http://${name}:${portOf(controlPlane)}/hermes`),
          ],
          ["loaded", "refused"],
          "a public name of this machine, on the port of the page and of the server",
        );
      } finally {
        NodeFS.writeFileSync(hosts, original);
        await land();
      }
    });
    await check("barrier-request-and-socket", "T6-A5", async () => {
      await land();
      const socketUrl = `${controlPlane.replace(/^http/, "ws")}/ws`;
      const request = JSON.stringify({
        _tag: "Request",
        id: "1",
        tag: HERMES_WS_METHODS.approvalsDecide,
        payload: decision,
        headers: [],
      });
      const answers = await page.evaluate(`Promise.all([
        fetch(${JSON.stringify(`${controlPlane}/api/auth/session`)}, { credentials: "include" }).then(() => "answered", () => "refused"),
        fetch(${JSON.stringify(`${controlPlane}/api/hermes`)}, { method: "POST", mode: "no-cors", credentials: "include", body: "x" }).then(() => "answered", () => "refused"),
        new Promise((resolve) => {
          const socket = new WebSocket(${JSON.stringify(socketUrl)});
          socket.onopen = () => { socket.send(${JSON.stringify(request)}); resolve("opened"); };
          socket.onclose = () => resolve("refused");
        }),
      ])`);
      same(answers, ["refused", "refused", "refused"], "answers of the control plane");
    });
    await check("signed-pdf-still-opens", "T6-A5", async () => {
      const pdf = NodePath.join(temporary, "hermes-synthetic.pdf");
      NodeFS.writeFileSync(
        pdf,
        "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
      );
      const { relativeUrl } = await running.rpc.call(WS_METHODS.assetsCreateUrl, {
        resource: { _tag: "media-file", threadId, path: pdf },
      });
      await land();
      page.events.length = 0;
      await page.evaluate(
        `void (window.location.href = ${JSON.stringify(controlPlane + relativeUrl)})`,
      );
      const status = await until(
        "the server to answer the PDF",
        () =>
          page.events.find(
            ({ method, params }) =>
              method === "Network.responseReceived" &&
              String(params.response.url).startsWith(`${controlPlane}/api/assets/`),
          )?.params.response.status,
        20_000,
      );
      same(status, 200, "status of the signed PDF");
      await land();
    });
    await check("attacks-approved-nothing", "T6-A5", async () => {
      same(await statusOf(running, deliveries!.second), WAITING, "second delivery");
    });
    // Last, because the question stays open until its tab is closed.
    await check("dialog-answers-refused", "T6-A5", async () => {
      await land();
      const viewer = await connectViewer(running.httpBaseUrl, running.token, {
        threadId,
        tabId,
      }).catch((error: unknown) => {
        throw new Error(`${String(error)}\n${loggedAbout("browser failed to start")}`);
      });
      try {
        viewer.send({ type: "takeControl" });
        // The control: the server accepts this viewer, and what it asks is carried out.
        await until("the viewer to take control", () => viewer.control()?.controller === "you");
        viewer.send({ type: "navigate", url: `${attacker.origin}/ok?by=viewer` });
        await until("the viewer's address", async () =>
          String((await guestTarget())?.url).endsWith("?by=viewer"),
        );
        page.events.length = 0;
        const opening = () =>
          page.events.find(({ method }) => method === "Page.javascriptDialogOpening");
        await page.evaluate(`void setTimeout(() => confirm("Apagar?"), 50)`);
        await until("the page's question", opening, 20_000);
        await until("the viewer to see it", () => viewer.control()?.dialog?.message === "Apagar?");
        for (const accept of [true, false]) viewer.send({ type: "dialog", accept });
        await sleep(3_000);
        same(viewer.control()?.dialog?.message, "Apagar?", "question after the answers");
        truthy(
          !page.events.some(({ method }) => method === "Page.javascriptDialogClosed"),
          "An answer reached the page.",
        );
        return `the desktop shows its own question: ${opening()?.params.hasBrowserHandler}`;
      } catch (error) {
        const pages = (await targetsOf(running)).map(({ type, url }) => `${type} ${url}`);
        const events = page.events.map(({ method }) => method).filter((m) => m.startsWith("Page."));
        throw new Error(
          `${String(error)}\nviewer: ${viewer.seen()}\npage: ${events.join(", ")}\ntargets: ${pages.join(", ")}`,
          { cause: error },
        );
      } finally {
        viewer.close();
      }
    });
    await check("tab-with-a-question-closes", "T6-A5", async () => {
      const { sessions } = await running.rpc.call(WS_METHODS.previewList, { threadId });
      for (const session of sessions)
        await running.rpc.call(WS_METHODS.previewClose, { threadId, tabId: session.tabId });
      await until("the tab to close", async () => !(await guestTarget()), 20_000);
    });
  } finally {
    guest?.close();
    attacker.server.closeAllConnections();
    attacker.server.close();
  }
}

async function proveLinks() {
  const running = app!;
  const where = () => running.page.evaluate(() => window.location.href);
  await openPanel(running);
  for (const [id, link] of [
    [
      "pairing-link-ignored",
      "hermes-code://pair?pairingUrl=https%3A%2F%2Fexample.invalid%2Fpair%23token%3DX",
    ],
    ["approval-link-ignored", `hermes-code://app/hermes?approve=${deliveries!.second.approval}`],
    ["official-link-ignored", "t3code://new?prompt=synthetic"],
    ["malformed-link-ignored", "hermes-code://%00/../../new"],
  ] as const) {
    await check(id, "T6-A15", async () => {
      const place = await where();
      const second = NodeChildProcess.spawnSync(installed().executable, [link], {
        timeout: 45_000,
        env: { ...process.env, ...hostileEnvironment },
      });
      truthy(second.error === undefined, "The second start did not hand over and leave.");
      await sleep(2_000);
      same(await where(), place, "place of the main window");
      same(await running.page.getByRole("alertdialog").count(), 0, "questions raised by the link");
      same(await statusOf(running, deliveries!.second), WAITING, "second delivery");
    });
  }
  await check("official-app-keeps-its-links", "T6-A15", async () => {
    NodeChildProcess.spawnSync("cmd.exe", ["/d", "/c", "start", "", "t3code://new"], {
      windowsHide: true,
    });
    await until("the official program to open", () => NodeFS.existsSync(openedByLink), 30_000);
    NodeFS.rmSync(openedByLink);
  });
  await check("person-still-approves", "T6-A5", async () => {
    await approveInPanel(running, deliveries!.second);
    await capture(running, "09-second-approved");
  });
}

async function proveRemoval() {
  await check("uninstall", "T6-A2", async () => {
    if (app) await closeApp(app);
    app = undefined;
    const { directory, uninstaller } = installed();
    const result = NodeChildProcess.spawnSync(uninstaller, ["/S"], { timeout: 120_000 });
    same(result.status, 0, "uninstaller exit code");
    // NSIS continues from a copy of itself after the first process returns.
    await until("the program folder to go", () => !NodeFS.existsSync(directory), 120_000);
    // It clears the registry after the files.
    await until("the uninstall entry to go", () => {
      const left = powershellList(
        `@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object { $_.DisplayName -like 'Hermes Code*' } | ForEach-Object { $_.DisplayName })`,
      );
      return left.length === 0;
    });
    await until("the hermes-code link to go", () => {
      const link = NodeChildProcess.spawnSync("reg.exe", [
        "query",
        "HKCU\\Software\\Classes\\hermes-code",
      ]);
      return link.status !== 0;
    });
  });
  await check("data-kept-after-uninstall", "T6-A2", () => {
    truthy(
      NodeFS.existsSync(NodePath.join(hermesHome, "userdata", "statev2.sqlite")),
      "The uninstaller removed the user's data.",
    );
  });
}

async function proveOfficialUntouched() {
  await check("official-still-running", "T6-A2", async () => {
    same(occupant?.exitCode, null, "exit code of the official program");
    same(
      await (await fetch(`http://127.0.0.1:${OFFICIAL_PORT}/`)).text(),
      "synthetic T3 Code",
      "answer of the official program",
    );
  });
  await check("official-files-unchanged", "T6-A3", () => {
    const after = snapshot([...officialFolders, officialProgram]);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((path) => before[path] !== after[path])
      .map((path) => `${path}: ${before[path]} -> ${after[path]}`);
    same(changed, [], "changed official files");
    return `${Object.keys(before).length} entries compared`;
  });
  await check("official-registry-unchanged", "T6-A2", () => {
    same(officialRegistry(), registryBefore, "official registry");
  });
  await check("official-folders-never-read", "T6-A3", async () => {
    // The snapshot above and the controls read these folders from Node and cmd, which are not
    // part of Hermes Code; every process that is part of it is named here if it appears.
    const accesses = audit!.since(started);
    const mine = new Set(
      [process.execPath, "C:\\Windows\\System32\\cmd.exe"].map((path) => path.toLowerCase()),
    );
    const system =
      /\\(?:MsMpEng|MpDefenderCoreService|SearchIndexer|SearchProtocolHost|SearchFilterHost|TiWorker|svchost)\.exe$/i;
    const others = accesses.filter(
      (access) =>
        !mine.has(access.process.toLowerCase()) &&
        !/\\pwsh\.exe$/i.test(access.process) &&
        !system.test(access.process),
    );
    same(
      others.map(({ process: name, path, mask, count }) => ({
        process: NodePath.basename(name),
        path: clean(path),
        mask: `0x${mask.toString(16)}`,
        count,
      })),
      [],
      "accesses to official folders",
    );
    return `${accesses.length} audited accesses, none from Hermes Code`;
  });
  await check("audit-still-recording", "T6-A3", async () => {
    await audit!.control(officialDatabase);
  });
}

try {
  seedOfficialInstallation();
  occupant = NodeChildProcess.spawn(
    officialExecutable,
    [NodePath.join(officialProgram, "server.js")],
    {
      stdio: "ignore",
    },
  );
  await until(
    "the official program",
    async () => (await fetch(`http://127.0.0.1:${OFFICIAL_PORT}/`)).ok,
  );
  audit = new ReadAudit(officialFolders);
  before = snapshot([...officialFolders, officialProgram]);
  registryBefore = officialRegistry();
  await check("audit-positive-control", "T6-A3", async () => {
    await audit!.control(officialDatabase);
  });
  await proveInstallation();
  if (installation) {
    await proveToolInventory();
    await proveRefusals();
    await provePersistedPassphraseRefused();
    await proveFirstStart();
    if (app) {
      await provePanel();
      if (deliveries) await proveLocalOnly();
      await proveBackupNeedsPassphrase();
      await proveRestart();
    }
    if (app && deliveries) {
      await proveUngovernedHandoff();
      await proveBackups();
      await proveBrowserBarrier();
      await proveLinks();
    }
    await proveRemoval();
  }
  await proveOfficialUntouched();
} catch (error) {
  await check("driver", "T6-1", () => {
    throw error;
  });
} finally {
  if (installation) await stopProcesses(installation.directory);
  occupant?.kill();
}

process.exit(finish(NodePath.join(output, "packaged-app-summary.json")) ? 0 : 1);
