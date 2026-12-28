import { describe, expect, it } from "vite-plus/test";

import {
  backupPassphraseEnvironment,
  hasPersistedPassphrase,
  holdBackupPassphrase,
} from "./HermesPassphrase.ts";

const PASSPHRASE = "frase sintetica do teste 47";

describe("the backup passphrase in the desktop process", () => {
  it("leaves the environment that children inherit, and reaches the server alone", () => {
    const env: NodeJS.ProcessEnv = { HERMES_BACKUP_PASSPHRASE: PASSPHRASE, PATH: "x" };
    holdBackupPassphrase(env);
    expect(env).toEqual({ PATH: "x" });
    expect(backupPassphraseEnvironment()).toEqual({ HERMES_BACKUP_PASSPHRASE: PASSPHRASE });
    // Nothing that lists the global object, such as a crash report, shows it.
    expect(Object.keys(globalThis)).not.toContain("HERMES_BACKUP_PASSPHRASE");
    expect(JSON.stringify(globalThis[Symbol.for("hermes-code.backup-passphrase") as never])).toBe(
      undefined,
    );

    holdBackupPassphrase({});
    expect(backupPassphraseEnvironment()).toEqual({});
  });

  it("notices one that Windows keeps for every program", () => {
    const asked: Array<string> = [];
    const answer = (found: string) => (key: string) => {
      asked.push(key);
      return key.startsWith(found);
    };
    expect(hasPersistedPassphrase("win32", answer("HKCU"))).toBe(true);
    expect(hasPersistedPassphrase("win32", answer("HKLM"))).toBe(true);
    // It stops at the first place that holds it.
    expect(asked).toHaveLength(3);
    asked.length = 0;
    expect(hasPersistedPassphrase("win32", answer("nothing"))).toBe(false);
    expect(asked).toHaveLength(2);
    expect(hasPersistedPassphrase("linux", answer("HK"))).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it("asks the real registry of this computer without an error", () => {
    expect(typeof hasPersistedPassphrase("win32")).toBe("boolean");
  });
});
