// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime, effecttsgo/extends-native-error -- Runs synchronously before Electron, the compile cache, or any Effect runtime touches the disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  leavesVolume,
  readVolumeRecord,
  systemVolumes,
  volumeProblem,
  writeVolumeRecord,
  type VolumeReader,
  type VolumeRecord,
} from "./HermesVolume.ts";

/**
 * The one folder of a Hermes Code installation. Everything the packaged app keeps lives below it:
 * the server state, the Electron profile and, on Windows, temporary files. Hermes Code is a fork
 * of T3 Code and may run beside it, so it never opens, lists or inherits an official folder.
 */
export const HERMES_HOME_DIRECTORY = ".hermes-code";
export const HERMES_HOME_MARKER = ".hermes-code-home";
export const ELECTRON_DIRECTORY = "electron";
const MANAGED_DIRECTORIES = [ELECTRON_DIRECTORY, "userdata", "tmp"];
// The other folders hold checkouts of projects, each with as many folders as it likes.
const CHECKOUT_LEVELS = 2;
// Every profile name the official desktop app has used.
const OFFICIAL_PROFILES = [
  "t3code",
  "t3code-v2",
  "t3code-dev",
  "T3 Code (Alpha)",
  "T3 Code (Beta)",
  "T3 Code (Nightly)",
  "T3 Code (Dev)",
];

const OTHER_FOLDER = "Choose another folder in HERMES_CODE_HOME.";
const REASONS = {
  "official-folder": ["The configured data folder belongs to T3 Code.", OTHER_FOLDER],
  "unknown-folder": [
    "The configured data folder is in use and was not created by Hermes Code.",
    OTHER_FOLDER,
  ],
  "relative-folder": ["HERMES_CODE_HOME must be an absolute folder.", OTHER_FOLDER],
  "redirected-folder": ["A Hermes Code data folder leads to another place.", OTHER_FOLDER],
  "unavailable-folder": ["The Hermes Code data folder cannot be used.", OTHER_FOLDER],
  "volume-closed": [
    "The encrypted volume of Hermes Code is not open.",
    "Open it in VeraCrypt with its usual drive letter, then start again.",
  ],
  "unprotected-folder": [
    "The data folder of the protected mode is not on an open VeraCrypt volume.",
    "Open the volume and choose a folder on it in HERMES_CODE_HOME.",
  ],
  "other-volume": [
    "This is not the encrypted volume that holds the Hermes Code data.",
    "Open the usual volume with its usual drive letter, then start again.",
  ],
  "persisted-passphrase": [
    "Windows keeps the backup passphrase in its settings, in the clear.",
    "Remove HERMES_BACKUP_PASSPHRASE from the environment variables of Windows and choose a new passphrase.",
  ],
} as const;

export class HermesProfileRefusedError extends Error {
  readonly reason: keyof typeof REASONS;
  constructor(reason: keyof typeof REASONS, cause?: unknown) {
    // No path here: the message may be copied into a report.
    const [problem, remedy] = REASONS[reason];
    super(`${problem} Hermes Code did not start and changed nothing. ${remedy}`, { cause });
    this.name = "HermesProfileRefusedError";
    this.reason = reason;
  }
}

interface HermesProfileInput {
  /** Changed in place: the server and every other child process inherit it. */
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  /** The development runner chooses its own home and port through T3CODE_ settings. */
  readonly development: boolean;
  readonly volumes?: VolumeReader;
}

export interface HermesProfile {
  readonly home: string;
  readonly userData: string;
}

const trimmed = (value: string | undefined) => value?.trim() || undefined;

const isEntry = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** `path` with the links of its existing part followed. */
function canonical(path: string): string {
  const resolved = NodePath.resolve(path);
  const missing: string[] = [];
  for (let current = resolved; ; current = NodePath.dirname(current)) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...missing);
    } catch (error) {
      // A dangling link has an entry but no target, so it cannot be trusted.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" || isEntry(current) || current === NodePath.dirname(current))
        throw new HermesProfileRefusedError("unavailable-folder", error);
      missing.unshift(NodePath.basename(current));
    }
  }
}

const comparable = (path: string, platform: NodeJS.Platform) =>
  platform === "linux" ? NodePath.resolve(path) : NodePath.resolve(path).toLowerCase();

function contains(parent: string, child: string, platform: NodeJS.Platform) {
  const relative = NodePath.relative(comparable(parent, platform), comparable(child, platform));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

/** Official folders by name. Their parents are resolved, never the folders themselves. */
function officialFolders(input: HermesProfileInput): ReadonlyArray<string> {
  const { env, homeDirectory, platform } = input;
  const appData =
    platform === "win32"
      ? (trimmed(env.APPDATA) ?? NodePath.join(homeDirectory, "AppData", "Roaming"))
      : platform === "darwin"
        ? NodePath.join(homeDirectory, "Library", "Application Support")
        : (trimmed(env.XDG_CONFIG_HOME) ?? NodePath.join(homeDirectory, ".config"));
  return [homeDirectory, canonical(homeDirectory)]
    .map((parent) => NodePath.join(parent, ".t3"))
    .concat(
      [appData, canonical(appData)].flatMap((parent) =>
        OFFICIAL_PROFILES.map((name) => NodePath.join(parent, name)),
      ),
    );
}

function configuredHome(input: HermesProfileInput): string {
  const configured =
    trimmed(input.env.HERMES_CODE_HOME) ??
    (input.development ? trimmed(input.env.T3CODE_HOME) : undefined);
  if (configured === undefined) return NodePath.join(input.homeDirectory, HERMES_HOME_DIRECTORY);
  if (!NodePath.isAbsolute(configured)) throw new HermesProfileRefusedError("relative-folder");
  return NodePath.resolve(configured);
}

/** Throws unless `home` is new, empty, or marked by an earlier start. */
function claimHome(home: string) {
  const marker = NodePath.join(home, HERMES_HOME_MARKER);
  try {
    if (NodeFS.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return;
    if (NodeFS.existsSync(home)) {
      const directory = NodeFS.opendirSync(home);
      try {
        if (directory.readSync() !== null) throw new HermesProfileRefusedError("unknown-folder");
      } finally {
        directory.closeSync();
      }
    }
    NodeFS.mkdirSync(home, { recursive: true });
    NodeFS.writeFileSync(marker, "Hermes Code data. Not a T3 Code folder.\n", { flag: "wx" });
  } catch (error) {
    if (error instanceof HermesProfileRefusedError) throw error;
    // Two first starts can race here; the marker is what matters.
    if (NodeFS.existsSync(marker)) return;
    throw new HermesProfileRefusedError("unavailable-folder", error);
  }
}

function knownVolume(homeDirectory: string): VolumeRecord | undefined {
  try {
    return readVolumeRecord(homeDirectory);
  } catch (error) {
    throw new HermesProfileRefusedError("other-volume", error);
  }
}

/** Throws for a folder that exists and cannot be listed: a disk below it would go unseen. */
const foldersIn = (folder: string) => {
  try {
    return NodeFS.readdirSync(folder, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() || entry.isSymbolicLink(),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new HermesProfileRefusedError("unavailable-folder", error);
  }
};

/**
 * Whether anything is written on another disk, which can be mounted in any folder. A link is judged
 * by where it leads and never opened, because it can lead to the data of the official app. So one
 * among the data may only lead to a folder that is walked here anyway.
 */
function writesElsewhere(real: string, volumes: VolumeReader): boolean {
  const isManaged = (path: string) =>
    MANAGED_DIRECTORIES.some((name) => contains(NodePath.join(real, name), path, process.platform));
  const pending = [{ folder: real, levels: Number.POSITIVE_INFINITY }];
  for (const { folder, levels } of pending) {
    if (leavesVolume(folder, volumes)) return true;
    if (levels === 0) continue;
    for (const entry of foldersIn(folder)) {
      const path = NodePath.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        if (leavesVolume(path, volumes)) return true;
        if (levels === Number.POSITIVE_INFINITY && !isManaged(canonical(path)))
          throw new HermesProfileRefusedError("redirected-folder");
        continue;
      }
      const isCheckouts = folder === real && !isManaged(path);
      pending.push({ folder: path, levels: isCheckouts ? CHECKOUT_LEVELS : levels - 1 });
    }
  }
  return false;
}

/** Throws unless `home` is on an open encrypted volume, and on the recorded one if there is one. */
export function requireVolume(
  home: string,
  record: VolumeRecord | undefined,
  volumes: VolumeReader,
) {
  if (!NodeFS.existsSync(NodePath.parse(home).root))
    throw new HermesProfileRefusedError("volume-closed");
  const real = canonical(home);
  const problem = volumeProblem(real, record, volumes);
  if (problem !== undefined) throw new HermesProfileRefusedError(problem);
  if (writesElsewhere(real, volumes)) throw new HermesProfileRefusedError("unprotected-folder");
  if (record !== undefined && !NodeFS.existsSync(NodePath.join(real, HERMES_HOME_MARKER)))
    throw new HermesProfileRefusedError("other-volume");
}

/**
 * Why the server may not start now, when this installation uses an encrypted volume. The volume
 * can close, or another disk can take its letter, while the app stays open.
 */
export function closedVolume(
  homeDirectory: string,
  volumes: VolumeReader = systemVolumes,
): HermesProfileRefusedError | undefined {
  try {
    const record = knownVolume(homeDirectory);
    if (record !== undefined) requireVolume(record.home, record, volumes);
    return undefined;
  } catch (error) {
    if (error instanceof HermesProfileRefusedError) return error;
    throw error;
  }
}

/**
 * Chooses and checks the Hermes home before anything else reads or writes. Outside development it
 * also drops what an official app exports to its terminals. HERMES_CODE_PROTECTED=1 accepts only a
 * home on an open encrypted volume, and every later start requires it, with or without the setting.
 */
export function prepareHermesProfile(input: HermesProfileInput): HermesProfile {
  const { env, platform, development, volumes = systemVolumes } = input;
  const record = development ? undefined : knownVolume(input.homeDirectory);
  const isProtected = !development && (record !== undefined || env.HERMES_CODE_PROTECTED === "1");
  const home =
    record !== undefined && trimmed(env.HERMES_CODE_HOME) === undefined
      ? record.home
      : configuredHome(input);
  if (record !== undefined && comparable(home, platform) !== comparable(record.home, platform))
    throw new HermesProfileRefusedError("other-volume");
  if (isProtected) requireVolume(home, record, volumes);
  const real = canonical(home);
  const inherited = development ? undefined : trimmed(env.T3CODE_HOME);
  const official = officialFolders(input);
  for (const candidate of [home, real]) {
    if (
      official.some(
        (folder) => contains(folder, candidate, platform) || contains(candidate, folder, platform),
      )
    )
      throw new HermesProfileRefusedError("official-folder");
    // The same folder can be this Hermes's own, inherited from its terminal; the marker decides.
    if (
      inherited !== undefined &&
      NodePath.isAbsolute(inherited) &&
      comparable(inherited, platform) !== comparable(candidate, platform) &&
      (contains(inherited, candidate, platform) || contains(candidate, inherited, platform))
    )
      throw new HermesProfileRefusedError("official-folder");
  }

  if (!development) {
    claimHome(home);
    if (isProtected && record === undefined) {
      try {
        writeVolumeRecord(input.homeDirectory, { home, serial: volumes.serialOf(canonical(home)) });
      } catch (error) {
        throw new HermesProfileRefusedError("unavailable-folder", error);
      }
    }
    for (const name of MANAGED_DIRECTORIES) {
      const expected = NodePath.join(real, name);
      if (comparable(canonical(expected), platform) !== comparable(expected, platform))
        throw new HermesProfileRefusedError("redirected-folder");
    }
    for (const name of Object.keys(env)) {
      if (/^T3(?:CODE)?_/i.test(name) || /^VITE_DEV_SERVER_URL$/i.test(name)) delete env[name];
    }
    // This fork has no update feed or telemetry project of its own.
    env.T3CODE_TELEMETRY_ENABLED = "false";
    env.T3CODE_DISABLE_AUTO_UPDATE = "true";
    env.HERMES_CODE_PACKAGED = "1";
    if (platform === "win32") {
      const temporary = NodePath.join(home, "tmp");
      try {
        NodeFS.mkdirSync(temporary, { recursive: true });
      } catch (error) {
        throw new HermesProfileRefusedError("unavailable-folder", error);
      }
      env.TEMP = temporary;
      env.TMP = temporary;
    }
  }
  env.T3CODE_HOME = home;
  return { home, userData: NodePath.join(home, ELECTRON_DIRECTORY, "profile") };
}
