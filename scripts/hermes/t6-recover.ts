// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone operator command with no Effect runtime.
// Recovery while Hermes Code is closed. The passphrase comes only from HERMES_BACKUP_PASSPHRASE, so
// it never appears in a command line or in the history of the shell.
//
//   node scripts/hermes/t6-recover.ts list    --home <folder>
//   node scripts/hermes/t6-recover.ts restore --home <folder> --backup <backup id>
//   node scripts/hermes/t6-recover.ts return  --home <folder> --copy <file name>
//
// Both write a live database, which only the disk protects. So the folder has to be on an open
// encrypted volume, unless `--unprotected` says that the data may stay in the clear.
//
// `restore` brings a backup back. `return` puts back what a migration or a restore replaced, without
// migrating it, so an earlier version of the app can open it.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { requireVolume } from "../../apps/desktop/src/app/HermesProfile.ts";
import { systemVolumes } from "../../apps/desktop/src/app/HermesVolume.ts";
import {
  restoreBackupOffline,
  restoreSavedCopy,
} from "../../apps/server/src/hermes/HermesSqlite.ts";

const USAGE =
  "Usage: t6-recover.ts <list | restore --backup <id> | return --copy <name>> --home <folder> [--unprotected]";

/** The check of the app, except for which volume it is: after a loss, the volume is a new one. */
function requireEncryptedVolume(home: string): void {
  // The app is bundled as CommonJS, and loads the library that asks Windows from its own folder.
  const app = new URL("../../apps/desktop/package.json", import.meta.url);
  Object.assign(globalThis, { require: NodeModule.createRequire(app) });
  try {
    requireVolume(home, undefined, systemVolumes);
  } catch (cause) {
    throw new Error(
      "This folder is not wholly on an open encrypted volume. Nothing was changed. Use --unprotected only for data that may stay in the clear.",
      { cause },
    );
  }
}

function main(): void {
  const { positionals, values } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      backup: { type: "string" },
      copy: { type: "string" },
      unprotected: { type: "boolean", default: false },
    },
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !values.home) throw new Error(USAGE);
  const home = NodePath.resolve(values.home);
  // The marker proves that the folder is of Hermes Code, and never the one of T3 Code.
  if (!NodeFS.existsSync(NodePath.join(home, ".hermes-code-home")))
    throw new Error("This folder does not belong to Hermes Code. Nothing was changed.");
  // Copies are made with the same protection as in the app.
  process.env.HERMES_CODE_PACKAGED = "1";
  const protect = () => {
    if (!values.unprotected) requireEncryptedVolume(home);
  };
  const stateDir = NodePath.join(home, "userdata");
  const now = new Date().toISOString();
  if (command === "list") {
    const backups = NodePath.join(stateDir, "hermes-backups");
    const names = (folder: string) =>
      NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder).toSorted() : [];
    console.log(
      JSON.stringify(
        {
          backups: names(backups)
            .filter((name) => name.endsWith(".manifest.json"))
            .map((name) => name.slice(0, -".manifest.json".length)),
          copies: names(stateDir).filter(
            (name) =>
              name.startsWith("hermes.sqlite.before-") && !/-(?:wal|shm)(?:\.enc)?$/.test(name),
          ),
        },
        null,
        2,
      ),
    );
  } else if (command === "restore" && values.backup) {
    protect();
    const { projectId, revision, records } = restoreBackupOffline(stateDir, values.backup, now);
    console.log(JSON.stringify({ restored: values.backup, projectId, revision, records }, null, 2));
  } else if (command === "return" && values.copy) {
    protect();
    console.log(
      JSON.stringify({ returned: values.copy, ...restoreSavedCopy(stateDir, values.copy, now) }),
    );
  } else throw new Error(USAGE);
}

try {
  main();
} catch (error) {
  // The message alone: a stack would repeat private paths in a report.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
