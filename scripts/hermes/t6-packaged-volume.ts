// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-global-process-runtime -- Standalone Windows driver with no Effect runtime; it runs on a disposable CI machine.
// Rehearses T6-D3 with the installed app: its live data on a VeraCrypt volume, a crash, a closed, a
// wrong and a lost volume, and the way back from each. It installs a driver and formats container
// files, so it refuses to run anywhere but on a disposable GitHub machine. It proves the mechanism;
// the machine of the person still needs its own rehearsal.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";

import {
  makeProofs,
  makeWriter,
  powershell,
  same,
  sha256,
  sleep,
  spawnApp,
  startApp,
  stopProcesses,
  truthy,
  until,
  type App,
} from "./t6-packaged-support.ts";

if (
  process.platform !== "win32" ||
  process.env.GITHUB_ACTIONS !== "true" ||
  process.env.RUNNER_ENVIRONMENT !== "github-hosted"
)
  throw new Error("This driver installs a disk driver. Run it only in the T6 workflow.");

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    veracrypt: { type: "string" },
    sha256: { type: "string" },
    output: { type: "string" },
  },
});
if (!values.executable || !values.veracrypt || !values.sha256 || !values.output)
  throw new Error(
    "Usage: t6-packaged-volume.ts --executable <exe> --veracrypt <msi> --sha256 <hash> --output <json>",
  );
const executable = NodePath.resolve(values.executable);
const veracryptInstaller = NodePath.resolve(values.veracrypt);

const secret = () => NodeCrypto.randomBytes(9).toString("hex");
// Synthetic, and known to nobody but this run. The command line may carry them only for that reason.
const VOLUME_PASSWORD = `volume-${secret()}`;
const PASSPHRASE = `frase sintetica ${secret()}`;
const MARK = `marca-${secret()}`;
const LETTER = "V";
const DRIVE = `${LETTER}:\\`;
const HOME = `${DRIVE}Hermes`;
const PROJECT = "p-volume";
const profile = NodeOS.homedir();
const record = NodePath.join(profile, ".hermes-code-volume.json");
const commonHome = NodePath.join(profile, ".hermes-code");
const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-volume-"));
const container = NodePath.join(work, "hermes.hc");
const veracrypt = "C:\\Program Files\\VeraCrypt";
const started = Date.now();
const { check, finish } = makeProofs("packaged-volume", ["T6-A8"]);

const run = (program: string, args: ReadonlyArray<string>, timeout = 180_000) =>
  NodeChildProcess.spawnSync(program, [...args], { timeout, windowsHide: true, encoding: "utf8" });
const isOpen = () => NodeFS.existsSync(DRIVE);

function createContainer(path: string, size: string) {
  const { status } = run(NodePath.join(veracrypt, "VeraCrypt Format.exe"), [
    "/create",
    path,
    "/size",
    size,
    "/password",
    VOLUME_PASSWORD,
    "/encryption",
    "AES",
    "/hash",
    "sha-512",
    "/filesystem",
    "NTFS",
    "/silent",
    "/force",
  ]);
  same(status, 0, "exit code of the format");
  truthy(NodeFS.existsSync(path), "The container was not created.");
}
function mount(path: string, password = VOLUME_PASSWORD) {
  run(NodePath.join(veracrypt, "VeraCrypt.exe"), [
    "/volume",
    path,
    "/letter",
    LETTER,
    "/password",
    password,
    "/hash",
    "sha-512",
    "/cache",
    "n",
    "/history",
    "n",
    "/quit",
    "/silent",
  ]);
}
async function openVolume(path = container) {
  mount(path);
  await until("the volume to open", isOpen, 30_000);
}
const askToClose = (...force: ReadonlyArray<string>) =>
  run(NodePath.join(veracrypt, "VeraCrypt.exe"), [
    "/unmount",
    LETTER,
    ...force,
    "/quit",
    "/silent",
  ]);
async function closeVolume() {
  // A scanner can hold a file for a moment after the app left.
  await until("the volume to close", () => {
    if (isOpen()) askToClose();
    return !isOpen();
  });
}

/** Starts the app for its refusal, and requires that it created nothing in the common places. */
async function refusal(reason: string, environment: Record<string, string> = {}) {
  const { stderr } = spawnApp(executable, environment);
  try {
    await until("the refusal", () => stderr().includes(`HERMES_PROFILE_REFUSED ${reason}`));
    truthy(!NodeFS.existsSync(commonHome), "The refused start created the common Hermes folder.");
  } finally {
    await stopProcesses(NodePath.dirname(executable));
  }
}

/** Packages of the build tools on this machine, which are many and which the app never writes. */
const TOOLS = new Set(["node_modules", ".rustup", ".cargo", "pnpm", "pnpm-store", "ms-playwright"]);

/** Files of `folder` written since this driver started that hold one of the texts in any form. */
function filesHolding(folder: string, texts: ReadonlyArray<string>, since = started) {
  const needles = texts.flatMap((text) => [
    Buffer.from(text),
    Buffer.from(text, "utf16le"),
    Buffer.from(Buffer.from(text).toString("base64").replace(/=+$/, "")),
  ]);
  const found: Array<string> = [];
  let read = 0;
  const folders = [folder];
  const paths = function* () {
    for (let current = folders.pop(); current !== undefined; current = folders.pop()) {
      let entries: Array<NodeFS.Dirent>;
      try {
        entries = NodeFS.readdirSync(current, { withFileTypes: true });
      } catch {
        // Links of old versions of Windows, which only the system may follow.
        continue;
      }
      for (const entry of entries) {
        const path = NodePath.join(current, entry.name);
        if (!entry.isDirectory()) yield path;
        else if (!TOOLS.has(entry.name.toLowerCase())) folders.push(path);
      }
    }
  };
  for (const path of paths()) {
    try {
      const info = NodeFS.lstatSync(path);
      if (!info.isFile() || info.mtimeMs < since || info.size > 512 * 1024 * 1024) continue;
      const bytes = NodeFS.readFileSync(path);
      read += 1;
      if (needles.some((needle) => bytes.includes(needle))) found.push(path);
    } catch (error) {
      // Windows keeps a few files of a running account closed to every other program.
      if (
        !["EBUSY", "EPERM", "EACCES", "ENOENT"].includes(String((error as { code?: string }).code))
      )
        throw error;
    }
  }
  return { found, read };
}

const roadmap = (app: App) => app.rpc.call(HERMES_WS_METHODS.roadmapGet, { projectId: PROJECT });
const titles = async (app: App) =>
  (await roadmap(app)).nodes.map(({ record: node }: { record: { title: string } }) => node.title);
const openApp = (environment: Record<string, string> = {}) =>
  startApp(executable, { HERMES_BACKUP_PASSPHRASE: PASSPHRASE, ...environment });
/** Ends every process at once, as a power cut does to the app. */
async function crash(app: App) {
  app.rpc.close();
  await stopProcesses(NodePath.dirname(executable));
  await app.browser.close().catch(() => undefined);
}

let app: App | undefined;
let backupId = "";

async function proveVeraCrypt() {
  await check("veracrypt-origin", "T6-A8", () => {
    same(sha256(veracryptInstaller), values.sha256, "SHA-256 of the VeraCrypt package");
    const signer = (path: string) =>
      powershell(
        `$s = Get-AuthenticodeSignature -LiteralPath $env:FILE; "$($s.Status) $($s.SignerCertificate.Subject)"`,
        { FILE: path },
      );
    const signature = signer(veracryptInstaller);
    truthy(signature.startsWith("Valid "), `Signature of the package: ${signature}`);
    const { status } = run("msiexec.exe", [
      "/i",
      veracryptInstaller,
      "/qn",
      "/norestart",
      "ACCEPTLICENSE=YES",
    ]);
    truthy(status === 0 || status === 3010, `The VeraCrypt installer answered ${status}.`);
    const drivers = [
      NodePath.join(veracrypt, "veracrypt.sys"),
      "C:\\Windows\\System32\\drivers\\veracrypt.sys",
    ].filter((path) => NodeFS.existsSync(path));
    truthy(drivers.length > 0, `No driver among ${NodeFS.readdirSync(veracrypt).join(", ")}`);
    const signatures = drivers.map(signer);
    truthy(
      signatures.every((answer) => answer.startsWith("Valid ")),
      `Signatures of the driver: ${signatures.join("; ")}`,
    );
    return `package ${signature}; driver ${signatures[0]}`;
  });
  return check("volume-created-and-opened", "T6-A8", async () => {
    createContainer(container, "400M");
    mount(container, "wrong password");
    truthy(!isOpen(), "A wrong password opened the volume.");
    await openVolume();
  });
}

async function proveOnlyTheVolume() {
  await check("common-folder-refused", "T6-A8", () =>
    refusal("unprotected-folder", {
      HERMES_CODE_PROTECTED: "1",
      HERMES_CODE_HOME: NodePath.join(work, "common"),
    }),
  );
  const ok = await check("live-data-on-the-volume", "T6-A8", async () => {
    app = await openApp({ HERMES_CODE_PROTECTED: "1", HERMES_CODE_HOME: HOME });
    const write = makeWriter(app.rpc, PROJECT);
    await write(HERMES_WS_METHODS.projectsCreate, {
      data: { name: MARK, description: `Descrição de ${MARK}` },
    });
    ({ backupId } = await write(HERMES_WS_METHODS.backupCreate, {}));
    await write(HERMES_WS_METHODS.nodesCreate, {
      data: { title: `${MARK} depois do backup`, parent: PROJECT },
    });
    const { found } = filesHolding(HOME, [MARK]);
    const names = found.map((path) => NodePath.basename(path));
    // The control: the search does find the text where the live data is.
    truthy(names.includes("hermes.sqlite-wal"), `The text is only in ${names.join(", ")}`);
    truthy(NodeFS.existsSync(record), "The app did not remember the volume.");
    return names.join(", ");
  });
  if (!ok || !app) return false;
  await check("open-files-hold-the-volume", "T6-A8", async () => {
    askToClose();
    await sleep(2_000);
    truthy(isOpen(), "VeraCrypt closed the volume below the running app.");
  });
  await check("nothing-outside-the-volume", "T6-A8", async () => {
    // As in a power cut, the WAL and the temporary files stay where they were.
    await crash(app!);
    app = undefined;
    truthy(
      NodeFS.existsSync(NodePath.join(HOME, "userdata", "hermes.sqlite-wal")),
      "The crash left no WAL, so it proves nothing.",
    );
    const planted = "hermes-volume-control.txt";
    NodeFS.writeFileSync(NodePath.join(work, planted), MARK, "utf16le");
    const outside = [profile, "C:\\Windows\\Temp", "C:\\ProgramData"].map((folder) =>
      filesHolding(folder, [MARK, PASSPHRASE]),
    );
    NodeFS.rmSync(NodePath.join(work, planted));
    same(
      outside.flatMap(({ found }) => found).map((path) => NodePath.basename(path)),
      [planted],
      "files outside the volume, with the control",
    );
    truthy(!NodeFS.existsSync(commonHome), "The app also used the common folder.");
    return `${outside.reduce((sum, { read }) => sum + read, 0)} recent files read`;
  });
  await check("closed-volume-is-unreadable", "T6-A8", async () => {
    await closeVolume();
    const bytes = NodeFS.readFileSync(container);
    for (const text of [MARK, PASSPHRASE, "SQLite format 3"]) {
      for (const encoding of ["utf8", "utf16le"] as const)
        truthy(!bytes.includes(Buffer.from(text, encoding)), "The container shows its contents.");
    }
    return `${bytes.length} bytes read`;
  });
  return true;
}

async function proveRefusals() {
  await check("closed-volume-refused", "T6-A8", () => refusal("volume-closed"));
  await check("disguised-folder-refused", "T6-A8", async () => {
    const disguise = NodePath.join(work, "disguise");
    NodeFS.mkdirSync(NodePath.join(disguise, "Hermes"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(disguise, "Hermes", ".hermes-code-home"), "");
    same(run("subst.exe", [`${LETTER}:`, disguise]).status, 0, "exit code of subst");
    try {
      await refusal("unprotected-folder");
    } finally {
      run("subst.exe", [`${LETTER}:`, "/D"]);
    }
  });
  await check("other-volume-refused", "T6-A8", async () => {
    const other = NodePath.join(work, "other.hc");
    createContainer(other, "20M");
    await openVolume(other);
    try {
      NodeFS.mkdirSync(HOME);
      NodeFS.writeFileSync(NodePath.join(HOME, ".hermes-code-home"), "");
      await refusal("other-volume");
      same(NodeFS.readdirSync(HOME), [".hermes-code-home"], "files on the other volume");
    } finally {
      await closeVolume();
    }
  });
}

async function proveRecovery() {
  const expected = [`${MARK} depois do backup`];
  await check("reopened-after-the-crash", "T6-A8", async () => {
    await openVolume();
    // No setting at all: the app remembers the volume.
    app = await openApp();
    same((await titles(app)).toSorted(), expected, "steps after the crash");
    truthy(!NodeFS.existsSync(commonHome), "The app used the common folder.");
  });
  await check("volume-lost-while-open", "T6-A8", async () => {
    if (!app) throw new Error("The app is not open.");
    askToClose("/force");
    await until("the volume to go", () => !isOpen(), 30_000);
    await sleep(8_000);
    truthy(!isOpen(), "Something opened the drive again.");
    truthy(!NodeFS.existsSync(commonHome), "The app moved to the common folder.");
    await crash(app);
    app = undefined;
    await openVolume();
    app = await openApp();
    same((await titles(app)).toSorted(), expected, "steps after the volume came back");
    await crash(app);
    app = undefined;
  });
  const escrow = NodePath.join(work, "escrow");
  await check("container-copy-recovers-everything", "T6-A8", async () => {
    // What a person keeps on another disk: the closed container, and the sealed backups.
    NodeFS.cpSync(NodePath.join(HOME, "userdata", "hermes-backups"), escrow, { recursive: true });
    same(
      NodeFS.readdirSync(escrow).filter((name) => !/\.(?:enc|manifest\.json|check)$/.test(name)),
      [],
      "backup files other than the sealed ones and their manifests",
    );
    // A manifest is readable: it names and counts, and it repeats nothing that a person wrote. The
    // name and the description of the project were there before the first backup.
    const manifests = NodeFS.readdirSync(escrow).filter((name) => name.endsWith(".manifest.json"));
    truthy(manifests.length > 0, "The copy has no manifest.");
    same(
      manifests.filter((name) =>
        NodeFS.readFileSync(NodePath.join(escrow, name), "utf8").includes(MARK),
      ),
      [],
      "manifests that repeat the text of a person",
    );
    await closeVolume();
    const copy = NodePath.join(work, "copy.hc");
    NodeFS.copyFileSync(container, copy);
    NodeFS.rmSync(container);
    await openVolume(copy);
    app = await openApp();
    same((await titles(app)).toSorted(), expected, "steps in the copy");
    await crash(app);
    app = undefined;
    await closeVolume();
    NodeFS.rmSync(copy);
  });
  await check("sealed-backup-recovers-on-a-new-volume", "T6-A8", async () => {
    const fresh = NodePath.join(work, "new.hc");
    createContainer(fresh, "400M");
    await openVolume(fresh);
    await refusal("other-volume");
    // Only a person takes the record of the lost volume away.
    NodeFS.rmSync(record);
    NodeFS.mkdirSync(NodePath.join(HOME, "userdata"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(HOME, ".hermes-code-home"), "");
    NodeFS.cpSync(escrow, NodePath.join(HOME, "userdata", "hermes-backups"), { recursive: true });
    const recover = (passphrase: string) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "t6-recover.ts"),
          "restore",
          "--home",
          HOME,
          "--backup",
          backupId,
        ],
        { env: { ...process.env, HERMES_BACKUP_PASSPHRASE: passphrase }, encoding: "utf8" },
      );
    // Without the phrase there is no way back, which is what its loss means.
    truthy(recover(`${PASSPHRASE} errada`).status !== 0, "A wrong passphrase restored the backup.");
    const { status, stderr } = recover(PASSPHRASE);
    same([status, stderr], [0, ""], "answer of the recovery command");
    app = await openApp({ HERMES_CODE_PROTECTED: "1", HERMES_CODE_HOME: HOME });
    // The state is the one of the backup, before the later step.
    same(await titles(app), [], "steps of the backup");
    const project = await app.rpc.call(HERMES_WS_METHODS.projectsGet, { projectId: PROJECT });
    truthy(JSON.stringify(project).includes(MARK), "The project lost its name.");
    await crash(app);
    app = undefined;
    await closeVolume();
  });
}

try {
  truthy(!isOpen() && !NodeFS.existsSync(record), "This machine was already used.");
  // The driver of the app may have left its own home on this disposable machine.
  if (NodeFS.existsSync(commonHome))
    NodeFS.renameSync(commonHome, `${commonHome}-of-the-other-driver`);
  if ((await proveVeraCrypt()) && (await proveOnlyTheVolume())) {
    await proveRefusals();
    await proveRecovery();
  }
} catch (error) {
  await check("driver", "T6-A8", () => {
    throw error;
  });
} finally {
  await stopProcesses(NodePath.dirname(executable));
  if (isOpen()) askToClose("/force");
}

process.exit(finish(NodePath.resolve(values.output)) ? 0 : 1);
