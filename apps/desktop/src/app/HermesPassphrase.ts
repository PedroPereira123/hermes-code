// oxlint-disable effecttsgo/node-builtin-import -- Runs synchronously before Electron or any Effect runtime, while the environment can still be cleaned.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const VARIABLE = "HERMES_BACKUP_PASSPHRASE";
// The boot and main bundles hold separate copies of this module, so they meet here.
const HELD = Symbol.for("hermes-code.backup-passphrase");
const holder = globalThis as { [HELD]?: (() => string) | undefined };

/**
 * Keeps the passphrase in memory and removes it from the environment, which every process that the
 * app starts would copy. Only the server receives it again, and it does the same.
 */
export function holdBackupPassphrase(env: NodeJS.ProcessEnv): void {
  const passphrase = env[VARIABLE];
  delete env[VARIABLE];
  holder[HELD] = passphrase === undefined ? undefined : () => passphrase;
}

export function backupPassphraseEnvironment(): Record<string, string> {
  const passphrase = holder[HELD]?.();
  return passphrase === undefined ? {} : { [VARIABLE]: passphrase };
}

const PERSISTED = [
  "HKCU\\Environment",
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
];

function registryHolds(key: string): boolean {
  const reg = NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  // Only the exit code is read: 0 means that the value exists.
  const { status } = NodeChildProcess.spawnSync(reg, ["query", key, "/v", VARIABLE], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 5_000,
  });
  return status === 0;
}

/** Whether Windows keeps the passphrase in the clear and gives it to every program. */
export const hasPersistedPassphrase = (
  platform: NodeJS.Platform,
  holds: (key: string) => boolean = registryHolds,
): boolean => platform === "win32" && PERSISTED.some((key) => holds(key));
