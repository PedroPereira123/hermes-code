// oxlint-disable effecttsgo/node-builtin-import -- Chooses the data folder before the compile cache, Electron, or any Effect runtime touches the disk.
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";

import * as Electron from "electron";

import { hasPersistedPassphrase, holdBackupPassphrase } from "./app/HermesPassphrase.ts";
import { HermesProfileRefusedError, prepareHermesProfile } from "./app/HermesProfile.ts";

try {
  const passphraseGiven = process.env.HERMES_BACKUP_PASSPHRASE !== undefined;
  holdBackupPassphrase(process.env);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before any Effect runtime.
  if (passphraseGiven && hasPersistedPassphrase(process.platform)) {
    throw new HermesProfileRefusedError("persisted-passphrase");
  }
  const profile = prepareHermesProfile({
    env: process.env,
    homeDirectory: NodeOS.homedir(),
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before any Effect runtime.
    platform: process.platform,
    development: !Electron.app.isPackaged && !!process.env.VITE_DEV_SERVER_URL,
  });
  // Electron would otherwise create a profile named after the package before the app sets one.
  NodeFS.mkdirSync(profile.userData, { recursive: true });
  Electron.app.setPath("userData", profile.userData);
  require("./compileCache.cjs");
  require("./main.cjs");
} catch (error) {
  if (!(error instanceof HermesProfileRefusedError)) throw error;
  process.stderr.write(`HERMES_PROFILE_REFUSED ${error.reason}\n`);
  Electron.dialog.showErrorBox("Hermes Code", error.message);
  Electron.app.exit(78);
}
