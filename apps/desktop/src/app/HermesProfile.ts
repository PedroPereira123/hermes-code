// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Runs synchronously before Electron, the compile cache, or any Effect runtime touches the disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * The one folder of a Hermes Code installation. Everything the packaged app keeps lives below it:
 * the server state, the Electron profile and, on Windows, temporary files. Hermes Code is a fork
 * of T3 Code and may run beside it, so it never opens, lists or inherits an official folder.
 */
export const HERMES_HOME_DIRECTORY = ".hermes-code";
export const HERMES_HOME_MARKER = ".hermes-code-home";
export const ELECTRON_DIRECTORY = "electron";
const MANAGED_DIRECTORIES = [ELECTRON_DIRECTORY, "userdata", "tmp"];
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

/**
 * Chooses and checks the Hermes home before anything else reads or writes. Outside development it
 * also drops what an official app exports to its terminals, which would otherwise choose the
 * home, the port or the telemetry of a Hermes started there.
 */
export function prepareHermesProfile(input: HermesProfileInput): HermesProfile {
  const { env, platform, development } = input;
  const home = configuredHome(input);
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
