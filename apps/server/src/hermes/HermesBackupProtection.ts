// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env -- Takes the passphrase out of the real environment before any child process can inherit it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { decryptHermesBackup, encryptHermesBackup } from "./HermesBackupCrypto.ts";

const VARIABLE = "HERMES_BACKUP_PASSPHRASE";
const CHECK_FILE = "passphrase.check";
const CHECK_TEXT = "hermes-passphrase-check";
/** What T4 accepted. It still opens an old backup, and protected mode asks for more. */
const LEGACY_LENGTH = 12;
const MIN_LENGTH = 16;
const MIN_DISTINCT = 8;

export type PassphraseProblem = "passphrase_missing" | "passphrase_weak" | "passphrase_changed";

let held: string | undefined;

/**
 * Keeps the passphrase in memory and removes it from the environment. The server does this as it
 * loads, because every agent, terminal, and Git process started later copies that environment.
 */
export function holdBackupPassphrase(env: NodeJS.ProcessEnv = process.env): void {
  if (env[VARIABLE] === undefined) return;
  held = env[VARIABLE];
  delete env[VARIABLE];
}

const configuredPassphrase = (): string | undefined => process.env[VARIABLE] ?? held;

/** The packaged app is always protected. A development server is only when it is asked to be. */
export const isProtectedMode = (): boolean =>
  process.env.HERMES_CODE_PACKAGED === "1" || process.env.HERMES_CODE_PROTECTED === "1";

/** Refuses what a guess would find at once. It does not measure how hard a phrase is to guess. */
export function passphraseProblem(passphrase: string | undefined): PassphraseProblem | undefined {
  if (passphrase === undefined || passphrase === "") return "passphrase_missing";
  const text = passphrase.normalize("NFC");
  const codes = Array.from(text, (character) => character.codePointAt(0) ?? 0);
  const inSequence = codes.filter(
    (code, index) => index > 0 && Math.abs(code - (codes[index - 1] ?? 0)) <= 1,
  ).length;
  const weak =
    codes.length < MIN_LENGTH ||
    new Set(codes).size < MIN_DISTINCT ||
    /^(.+?)\1+$/su.test(text) ||
    inSequence * 2 >= codes.length;
  return weak ? "passphrase_weak" : undefined;
}

/** The passphrase that opens an existing backup, if one that could have made it is known. */
export function openingPassphrase(): string | undefined {
  const passphrase = configuredPassphrase();
  return passphrase !== undefined && passphrase.length >= LEGACY_LENGTH ? passphrase : undefined;
}

/**
 * The passphrase for a new copy, `undefined` where a copy in the clear is allowed, or the problem
 * that refuses it. One that was set but does not qualify never falls back to the clear.
 */
export function sealingPassphrase(): string | undefined | { readonly problem: PassphraseProblem } {
  const passphrase = configuredPassphrase();
  if (isProtectedMode()) {
    const problem = passphraseProblem(passphrase);
    return problem === undefined ? passphrase : { problem };
  }
  if (passphrase === undefined || passphrase === "") return undefined;
  return passphrase.length >= LEGACY_LENGTH ? passphrase : { problem: "passphrase_weak" };
}

/**
 * Compares the passphrase with the one that made the first backup of this folder. Without this, a
 * typing mistake would make backups that nobody can open, and nothing would say so.
 */
export function isPassphraseOfFolder(backups: string, passphrase: string): boolean {
  const path = NodePath.join(backups, CHECK_FILE);
  if (NodeFS.existsSync(path)) {
    try {
      return decryptHermesBackup(NodeFS.readFileSync(path), passphrase).toString() === CHECK_TEXT;
    } catch {
      return false;
    }
  }
  NodeFS.mkdirSync(backups, { recursive: true });
  NodeFS.writeFileSync(path, encryptHermesBackup(Buffer.from(CHECK_TEXT), passphrase), {
    flag: "wx",
  });
  return true;
}
