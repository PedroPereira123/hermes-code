// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- These tests prove what reaches the disk and the environment of real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { decryptHermesBackup, encryptHermesBackup } from "./HermesBackupCrypto.ts";
import { passphraseProblem } from "./HermesBackupProtection.ts";
import {
  isSavedCopy,
  listSavedCopies,
  restoreBackupOffline,
  restoreSavedCopy,
} from "./HermesSqlite.ts";
import {
  fingerprint,
  makeClient,
  moduleUrl,
  openDatabase,
  openHermes,
  temporaryDirectory,
} from "./HermesTestSupport.ts";

const LATER = "2026-01-03T00:00:00.000Z";
/** Written after the backup, so only the live database and the copy that a restore keeps hold it. */
const NEWEST = "Etapa sintetica posterior ao backup";
const PASSPHRASE = "seis lagartos cruzam a ponte 47";
const VARIABLES = ["HERMES_BACKUP_PASSPHRASE", "HERMES_CODE_PACKAGED", "HERMES_CODE_PROTECTED"];

const kept = new Map<string, string | undefined>();
beforeEach(() => {
  for (const name of VARIABLES) {
    kept.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env.HERMES_CODE_PACKAGED = "1";
  process.env.HERMES_BACKUP_PASSPHRASE = PASSPHRASE;
});
afterEach(() => {
  for (const [name, value] of kept) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const databasePath = (stateDir: string) => NodePath.join(stateDir, "hermes.sqlite");
const backupsPath = (stateDir: string) => NodePath.join(stateDir, "hermes-backups");
const problemsOf = (work: () => unknown): ReadonlyArray<string> => {
  try {
    work();
    return [];
  } catch (error) {
    return (error as { problems?: ReadonlyArray<string> }).problems ?? [String(error)];
  }
};

const files = (directory: string) =>
  NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((name) => NodePath.join(directory, name))
    .filter((path) => NodeFS.statSync(path).isFile());
const holding = (directory: string, text: string) =>
  files(directory)
    .filter((path) => {
      const bytes = NodeFS.readFileSync(path);
      return [text, Buffer.from(text).toString("base64").replace(/=+$/, "")].some(
        (needle) => bytes.includes(needle) || bytes.includes(Buffer.from(needle, "utf16le")),
      );
    })
    .map((path) => NodePath.relative(directory, path));
/** Every SQLite file in the clear, apart from the live database and the lock. */
const plaintextCopies = (directory: string) =>
  files(directory)
    .filter((path) => NodeFS.readFileSync(path).subarray(0, 15).toString() === "SQLite format 3")
    .map((path) => NodePath.relative(directory, path))
    .filter((name) => name !== "hermes.sqlite" && name !== "hermes-owner.sqlite");
const savedCopies = (stateDir: string) =>
  NodeFS.readdirSync(stateDir).filter((name) => name.includes("before-restore"));

const withBackup = Effect.fn("withBackup")(function* (stateDir?: string) {
  const hermes = yield* openHermes(stateDir);
  const client = makeClient(hermes.service, "p1");
  yield* client.create();
  yield* client.write("nodesCreate", { data: { title: "Antes", parent: "p1" } });
  const backup = yield* client.write("backupCreate");
  yield* client.refresh();
  yield* client.write("nodesCreate", { data: { title: NEWEST, parent: "p1" } });
  return { ...hermes, client, backup, backupId: String(backup.value.backupId) };
});
const closedWithBackup = Effect.fn("closedWithBackup")(function* () {
  const stateDir = yield* temporaryDirectory;
  const { backupId } = yield* Effect.scoped(withBackup(stateDir));
  return { stateDir, backupId };
});

function titlesOf(path: string): ReadonlyArray<string> {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    return db
      .prepare("SELECT data_json FROM hermes_nodes ORDER BY id")
      .all()
      .map((row) => String((JSON.parse(String(row.data_json)) as { title: string }).title));
  } finally {
    db.close();
  }
}

/** Runs `work` and calls `before` ahead of every change that it makes to the disk. */
function watchingDisk<T>(
  before: (step: string, args: ReadonlyArray<unknown>) => void,
  work: () => T,
  names = ["writeFileSync", "copyFileSync", "renameSync", "linkSync", "rmSync"],
): T {
  const nodeFs: Record<string, any> = NodeModule.createRequire(import.meta.url)("node:fs");
  const originals = names.map((name) => [name, nodeFs[name]] as const);
  let inside = false;
  for (const [name, original] of originals) {
    nodeFs[name] = (...args: Array<unknown>) => {
      if (!inside) {
        inside = true;
        try {
          before(name, args);
        } finally {
          inside = false;
        }
      }
      return original(...args);
    };
  }
  NodeModule.syncBuiltinESMExports();
  try {
    return work();
  } finally {
    Object.assign(nodeFs, Object.fromEntries(originals));
    NodeModule.syncBuiltinESMExports();
  }
}

describe("backup passphrase", () => {
  it.each([
    ["nothing", undefined, "passphrase_missing"],
    ["an empty one", "", "passphrase_missing"],
    ["a short one", "curta-demais-15", "passphrase_weak"],
    ["one character repeated", "a".repeat(40), "passphrase_weak"],
    ["a block repeated", "Senha123Senha123Senha123", "passphrase_weak"],
    ["a sequence", "abcdefghijklmnopqrstuvwx", "passphrase_weak"],
    ["few distinct characters", "abcabdabeabfabcabb", "passphrase_weak"],
    ["a strong one", PASSPHRASE, undefined],
    ["a strong one with accents", "açúcar é útil às 9 da manhã", undefined],
  ])("judges %s", (_, passphrase, problem) => {
    expect(passphraseProblem(passphrase)).toBe(problem);
  });
});

describe("protected mode", () => {
  it.effect.each([
    ["no passphrase", undefined, "passphrase_missing"],
    ["an empty passphrase", "", "passphrase_missing"],
    ["a weak passphrase", "senha-curta-1", "passphrase_weak"],
  ] as const)("refuses a backup with %s and writes nothing", ([, passphrase, problem]) =>
    Effect.gen(function* () {
      if (passphrase === undefined) delete process.env.HERMES_BACKUP_PASSPHRASE;
      else process.env.HERMES_BACKUP_PASSPHRASE = passphrase;
      const { backup, stateDir } = yield* withBackup();
      expect(backup).toMatchObject({
        tag: "HermesUnavailableError",
        error: { reason: `backup_refused: ${problem}` },
      });
      expect(NodeFS.existsSync(backupsPath(stateDir))).toBe(false);
      expect(plaintextCopies(stateDir)).toEqual([]);
    }),
  );

  it.effect("can be asked for outside the packaged app", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      process.env.HERMES_CODE_PROTECTED = "1";
      expect((yield* withBackup()).backup.tag).toBe("HermesUnavailableError");
    }),
  );

  it.effect("never falls back to the clear when a passphrase was set but is too short", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      process.env.HERMES_BACKUP_PASSPHRASE = "curta";
      const { backup, stateDir } = yield* withBackup();
      expect(backup.tag).toBe("HermesUnavailableError");
      expect(plaintextCopies(stateDir)).toEqual([]);
    }),
  );

  it.effect("writes only encrypted backups, and refuses a passphrase that is not theirs", () =>
    Effect.gen(function* () {
      const { client, database, stateDir, backup, backupId } = yield* withBackup();
      expect(backup.tag).toBe("ok");
      expect(database.verifyBackup("p1", backupId)).toMatchObject({ valid: true, problems: [] });
      expect(plaintextCopies(stateDir)).toEqual([]);
      const before = fingerprint(backupsPath(stateDir));

      // A typing mistake would otherwise make backups that nobody can open.
      process.env.HERMES_BACKUP_PASSPHRASE = `${PASSPHRASE}!`;
      yield* client.refresh();
      expect(yield* client.write("backupCreate")).toMatchObject({
        error: { reason: "backup_refused: passphrase_changed" },
      });
      expect(database.verifyBackup("p1", backupId).valid).toBe(false);
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      expect(database.verifyBackup("p1", backupId).problems).toContain("passphrase_missing");
      expect(fingerprint(backupsPath(stateDir))).toEqual(before);
    }),
  );

  it.effect("keeps an encrypted copy of the project that a restore replaces", () =>
    Effect.gen(function* () {
      const { client, database, stateDir, backupId } = yield* withBackup();
      yield* client.refresh();
      expect((yield* client.write("backupRestore", { backupId })).tag).toBe("ok");
      const saved = savedCopies(stateDir);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatch(/\.enc$/);
      expect(plaintextCopies(stateDir)).toEqual([]);
      database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(titlesOf(databasePath(stateDir))).not.toContain(NEWEST);

      const opened = NodePath.join(yield* temporaryDirectory, "previous.sqlite");
      const sealed = NodeFS.readFileSync(NodePath.join(stateDir, saved[0] ?? ""));
      NodeFS.writeFileSync(opened, decryptHermesBackup(sealed, PASSPHRASE));
      expect(titlesOf(opened)).toContain(NEWEST);
    }),
  );

  it.effect("keeps an encrypted copy of the database that an offline restore replaces", () =>
    Effect.gen(function* () {
      const { stateDir, backupId } = yield* closedWithBackup();
      const previous = NodeFS.readFileSync(databasePath(stateDir));
      expect(restoreBackupOffline(stateDir, backupId, LATER).records.nodes).toBe(1);
      const saved = savedCopies(stateDir);
      expect(saved).toEqual(["hermes.sqlite.before-restore-2026-01-03T00-00-00.000Z.enc"]);
      const sealed = NodeFS.readFileSync(NodePath.join(stateDir, saved[0] ?? ""));
      expect(decryptHermesBackup(sealed, PASSPHRASE).equals(previous)).toBe(true);
      expect(plaintextCopies(stateDir)).toEqual([]);
      expect(holding(stateDir, NEWEST)).toEqual([]);
    }),
  );

  it.effect("keeps an unreadable database and its log, encrypted, and repairs it", () =>
    Effect.gen(function* () {
      const { stateDir, backupId } = yield* closedWithBackup();
      const damaged = Buffer.from("banco sintetico danificado".repeat(400));
      NodeFS.writeFileSync(databasePath(stateDir), damaged);
      NodeFS.writeFileSync(`${databasePath(stateDir)}-wal`, "registro sintetico");
      restoreBackupOffline(stateDir, backupId, LATER);
      const saved = savedCopies(stateDir).toSorted();
      expect(saved).toHaveLength(2);
      expect(
        saved.map((name) =>
          decryptHermesBackup(
            NodeFS.readFileSync(NodePath.join(stateDir, name)),
            PASSPHRASE,
          ).toString(),
        ),
      ).toEqual(expect.arrayContaining([damaged.toString(), "registro sintetico"]));
      expect(holding(stateDir, "danificado")).toEqual([]);
      expect(titlesOf(databasePath(stateDir))).toEqual(["Antes"]);
    }),
  );

  it.effect("offers a copy to return to only once its log is saved too", () =>
    Effect.gen(function* () {
      const { stateDir, backupId } = yield* closedWithBackup();
      NodeFS.writeFileSync(databasePath(stateDir), "banco sintetico danificado");
      NodeFS.writeFileSync(`${databasePath(stateDir)}-wal`, "registro sintetico");
      const before = fingerprint(stateDir);
      let published = 0;
      let halfway: ReadonlyArray<string> = [];
      const attempt = () =>
        watchingDisk(
          (step) => {
            if (step === "linkSync") published += 1;
            if (published < 2 || (step !== "linkSync" && step !== "copyFileSync")) return;
            halfway = savedCopies(stateDir).filter((name) => name.endsWith(".enc"));
            throw new Error("disco-cheio-sintetico");
          },
          () => restoreBackupOffline(stateDir, backupId, LATER),
        );
      expect(attempt).toThrow(/disco-cheio-sintetico/);
      expect(halfway).toEqual([expect.stringMatching(/-wal\.enc$/)]);
      expect(savedCopies(stateDir)).toEqual([]);
      expect(fingerprint(stateDir)).toEqual(before);
    }),
  );

  it.effect.each(["encrypted", "in the clear"])(
    "does not put back a copy, %s, without the very log that belongs to it",
    (kind) =>
      Effect.gen(function* () {
        const sealed = kind === "encrypted";
        if (!sealed) {
          delete process.env.HERMES_CODE_PACKAGED;
          delete process.env.HERMES_BACKUP_PASSPHRASE;
        }
        const { stateDir, backupId } = yield* closedWithBackup();
        const live = databasePath(stateDir);
        restoreBackupOffline(stateDir, backupId, LATER);
        const [first] = listSavedCopies(stateDir);
        // A stopped process: the newest step is only in the log.
        const revisionOf = () => {
          const db = new NodeSqlite.DatabaseSync(live);
          try {
            return db.prepare("SELECT max(revision) AS newest FROM hermes_nodes").get()?.newest;
          } finally {
            db.close();
          }
        };
        const db = new NodeSqlite.DatabaseSync(live);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
        db.exec("UPDATE hermes_nodes SET revision = 4747");
        const pair = ["", "-wal"].map((suffix) => NodeFS.readFileSync(live + suffix));
        db.close();
        NodeFS.writeFileSync(live, pair[0]!);
        expect(revisionOf()).not.toBe(4747);
        NodeFS.writeFileSync(live, pair[0]!);
        NodeFS.writeFileSync(`${live}-wal`, pair[1]!);

        restoreSavedCopy(stateDir, first!, LATER);
        const name = listSavedCopies(stateDir).find((copy) => copy !== first)!;
        expect(name).toMatch(/-with-log-/);
        const log = NodePath.join(
          stateDir,
          sealed ? name.replace(/\.enc$/, "-wal.enc") : `${name}-wal`,
        );
        const kept = NodeFS.readFileSync(log);
        const other = Buffer.from(pair[1]!.subarray(0, 4096));
        const damages: ReadonlyArray<readonly [string, () => void]> = [
          ["missing_log", () => NodeFS.rmSync(log)],
          ["missing_log", () => NodeFS.writeFileSync(log, "")],
          [
            "sha256_mismatch",
            () =>
              NodeFS.writeFileSync(log, sealed ? encryptHermesBackup(other, PASSPHRASE) : other),
          ],
        ];
        for (const [problem, damage] of damages) {
          damage();
          // Only the passphrase could tell that an encrypted log is another one.
          const offered = sealed && problem === "sha256_mismatch" ? [first, name] : [first];
          expect(listSavedCopies(stateDir).toSorted()).toEqual(offered.toSorted());
          const before = fingerprint(stateDir);
          expect(problemsOf(() => restoreSavedCopy(stateDir, name, LATER))).toEqual([problem]);
          expect(fingerprint(stateDir)).toEqual(before);
        }
        NodeFS.writeFileSync(log, kept);
        restoreSavedCopy(stateDir, name, LATER);
        expect(revisionOf()).toBe(4747);
      }),
  );

  it.effect("offers the other copies when one of them cannot be read", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      const { stateDir, backupId } = yield* closedWithBackup();
      restoreBackupOffline(stateDir, backupId, LATER);
      const [good] = listSavedCopies(stateDir);
      const pair = ["banco sintetico", "registro sintetico"];
      const checksum = NodeCrypto.createHash("sha256").update(pair.join("")).digest("hex");
      const other = `hermes.sqlite.before-restore-with-log-${checksum.slice(0, 16)}-2026-01-04`;
      NodeFS.writeFileSync(NodePath.join(stateDir, other), pair[0]!);
      NodeFS.writeFileSync(NodePath.join(stateDir, `${other}-wal`), pair[1]!);
      expect(listSavedCopies(stateDir)).toEqual([good, other].toSorted());
      const offered = () =>
        watchingDisk(
          (_step, [path]) => {
            if (String(path).endsWith(`${other}-wal`)) throw new Error("EACCES sintetico");
          },
          () => listSavedCopies(stateDir),
          ["readFileSync"],
        );
      expect(offered).not.toThrow();
      expect(offered()).toEqual([good]);
    }),
  );

  it.effect("gives a copy in the clear its name only once it is whole", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      const { stateDir, backupId } = yield* closedWithBackup();
      const previous = NodeFS.readFileSync(databasePath(stateDir));
      const written: Array<string> = [];
      watchingDisk(
        (step, args) => {
          if (step === "copyFileSync") written.push(NodePath.basename(String(args[1])));
        },
        () => restoreBackupOffline(stateDir, backupId, LATER),
      );
      expect(written.filter((name) => name.includes("before-restore"))).toHaveLength(1);
      expect(written.filter(isSavedCopy)).toEqual([]);
      const saved = savedCopies(stateDir);
      expect(saved.filter(isSavedCopy)).toEqual(saved);
      expect(saved).toHaveLength(1);
      expect(NodeFS.readFileSync(NodePath.join(stateDir, saved[0]!)).equals(previous)).toBe(true);
    }),
  );

  it.effect.each([
    ["encrypted", ".sqlite.enc", ["Antes"], []],
    ["in the clear", ".sqlite", ["Antes"], []],
    ["for an older Node", ".sqlite", ["Antes", NEWEST], ["sha256_mismatch"]],
  ] as const)(
    "restores only what it checked, when the backup %s changes meanwhile",
    ([kind, extension, titles, problems]) =>
      Effect.gen(function* () {
        if (kind !== "encrypted") {
          delete process.env.HERMES_CODE_PACKAGED;
          delete process.env.HERMES_BACKUP_PASSPHRASE;
        }
        const { stateDir, backupId } = yield* closedWithBackup();
        const database = openDatabase(stateDir);
        const { prototype } = NodeSqlite.DatabaseSync;
        const deserialize = Object.getOwnPropertyDescriptor(prototype, "deserialize")!;
        try {
          if (kind === "for an older Node") Reflect.deleteProperty(prototype, "deserialize");
          // Another whole backup of the same project, which only the checksum tells apart.
          database.createBackup("p1", "outro", LATER);
          const file = (id: string) => NodePath.join(backupsPath(stateDir), id + extension);
          let swapped = false;
          expect(
            problemsOf(() =>
              watchingDisk(
                () => {
                  if (swapped) return;
                  swapped = true;
                  NodeFS.writeFileSync(file(backupId), NodeFS.readFileSync(file("outro")));
                },
                () => database.restoreBackupInPlace("p1", backupId, LATER),
              ),
            ),
          ).toEqual(problems);
          expect(swapped).toBe(true);
          database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally {
          Object.defineProperty(prototype, "deserialize", deserialize);
          database.close();
        }
        expect(titlesOf(databasePath(stateDir)).toSorted()).toEqual(titles);
      }),
  );

  it.effect("puts the previous database back when the swap fails", () =>
    Effect.gen(function* () {
      const { stateDir, backupId } = yield* closedWithBackup();
      const previous = NodeFS.readFileSync(databasePath(stateDir));
      let failed = false;
      const attempt = () =>
        watchingDisk(
          (step) => {
            if (step !== "renameSync") return;
            failed = true;
            throw new Error("troca-sintetica");
          },
          () => restoreBackupOffline(stateDir, backupId, LATER),
        );
      expect(attempt).toThrow(/troca-sintetica/);
      expect(failed).toBe(true);
      expect(NodeFS.readFileSync(databasePath(stateDir)).equals(previous)).toBe(true);
      expect(plaintextCopies(stateDir)).toEqual([]);
    }),
  );

  it.effect("refuses to restore an older cleartext backup without a passphrase", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      delete process.env.HERMES_BACKUP_PASSPHRASE;
      const { stateDir, backupId } = yield* closedWithBackup();
      process.env.HERMES_CODE_PACKAGED = "1";
      const before = fingerprint(stateDir);
      expect(problemsOf(() => restoreBackupOffline(stateDir, backupId, LATER))).toEqual([
        "passphrase_missing",
      ]);
      expect(fingerprint(stateDir)).toEqual(before);
      const database = openDatabase(stateDir);
      try {
        expect(problemsOf(() => database.restoreBackupInPlace("p1", backupId, LATER))).toEqual([
          "passphrase_missing",
        ]);
      } finally {
        database.close();
      }
      expect(savedCopies(stateDir)).toEqual([]);
    }),
  );
});

describe("a crash", () => {
  /** What the disk holds at every step is what a crash there would leave behind. */
  const crashes = (stateDir: string, root: string, work: () => unknown) => {
    const left: Array<string> = [];
    watchingDisk((step) => {
      const copy = NodePath.join(root, `${left.length}-${step}`);
      NodeFS.cpSync(stateDir, copy, {
        recursive: true,
        filter: (path) => !NodePath.basename(path).startsWith("hermes-owner.sqlite"),
      });
      left.push(copy);
    }, work);
    return left;
  };

  it.effect("leaves no backup in the clear, and nothing at all once Hermes opens again", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const { stateDir, backupId } = yield* closedWithBackup();
      const folder = (name: string) => {
        const path = NodePath.join(root, name);
        NodeFS.mkdirSync(path);
        return path;
      };
      const database = openDatabase(stateDir);
      const left: Array<string> = [];
      try {
        left.push(
          ...crashes(stateDir, folder("create"), () => database.createBackup("p1", "novo", LATER)),
          ...crashes(stateDir, folder("verify"), () => database.verifyBackup("p1", backupId)),
          ...crashes(stateDir, folder("in-place"), () =>
            database.restoreBackupInPlace("p1", backupId, LATER),
          ),
        );
      } finally {
        database.close();
      }
      expect(left.length).toBeGreaterThan(5);
      for (const copy of left) expect([copy, plaintextCopies(copy)]).toEqual([copy, []]);
      const offline = crashes(stateDir, folder("offline"), () =>
        restoreBackupOffline(stateDir, backupId, LATER),
      );
      // The next live database, which the disk below has to protect like the one it replaces. It
      // is also the control: without it, a scan that finds nothing would prove nothing.
      expect(new Set(offline.flatMap(plaintextCopies))).toEqual(
        new Set(["hermes.sqlite.restoring"]),
      );
      left.push(...offline);
      for (const copy of left) {
        openDatabase(copy).close();
        expect([copy, plaintextCopies(copy)]).toEqual([copy, []]);
        expect(["Antes", NEWEST]).toEqual(
          expect.arrayContaining([...titlesOf(databasePath(copy))]),
        );
        expect(titlesOf(databasePath(copy))).toContain("Antes");
      }
    }),
  );

  it.effect("of a killed process leaves nothing in the clear either", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* closedWithBackup();
      const script = `
        import * as NodeModule from "node:module";
        const fs = NodeModule.createRequire(import.meta.url)("node:fs");
        const { openHermesDatabase } = await import(${JSON.stringify(moduleUrl("HermesSqlite.ts"))});
        const database = openHermesDatabase(process.argv[1], { nowIso: ${JSON.stringify(LATER)} });
        const write = fs.writeFileSync;
        fs.writeFileSync = (path, ...rest) => {
          write(path, ...rest);
          process.kill(process.pid, "SIGKILL");
        };
        NodeModule.syncBuiltinESMExports();
        database.createBackup("p1", "interrompido", ${JSON.stringify(LATER)});`;
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", script, stateDir],
        { encoding: "utf8", windowsHide: true },
      );
      expect(result.stderr).not.toMatch(/Error/);
      expect(result.status).not.toBe(0);
      const left = NodeFS.readdirSync(backupsPath(stateDir));
      expect(left.filter((name) => name.startsWith("interrompido"))).toEqual([
        "interrompido.sqlite.vacuum",
      ]);
      expect(plaintextCopies(stateDir)).toEqual([]);
      openDatabase(stateDir).close();
      expect(NodeFS.readdirSync(backupsPath(stateDir)).join()).not.toContain("interrompido");
    }),
  );

  it.effect("of an earlier version leaves copies in the clear, which the next start removes", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* closedWithBackup();
      for (const suffix of ["vacuum", "decrypting", "decrypting-wal"]) {
        const path = NodePath.join(backupsPath(stateDir), `antigo.sqlite.${suffix}`);
        NodeFS.copyFileSync(databasePath(stateDir), path);
      }
      expect(plaintextCopies(stateDir)).toHaveLength(3);
      openDatabase(stateDir).close();
      expect(plaintextCopies(stateDir)).toEqual([]);
    }),
  );
});

describe("where the passphrase goes", () => {
  it.effect("never to the disk, an error, or a manifest", () =>
    Effect.gen(function* () {
      const { client, database, stateDir, backupId } = yield* withBackup();
      yield* client.refresh();
      yield* client.write("backupRestore", { backupId });
      yield* client.refresh();
      process.env.HERMES_BACKUP_PASSPHRASE = `${PASSPHRASE}!`;
      const refused = yield* client.write("backupCreate");
      expect(refused.tag).toBe("HermesUnavailableError");
      expect(JSON.stringify(refused)).not.toContain(PASSPHRASE);
      database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(holding(stateDir, PASSPHRASE)).toEqual([]);
      // The control: the scan does find it when it is there, in either encoding.
      const planted = NodePath.join(stateDir, "controle.log");
      for (const encoding of ["utf8", "utf16le"] as const) {
        NodeFS.writeFileSync(planted, `x${PASSPHRASE}`, encoding);
        expect(holding(stateDir, PASSPHRASE)).toEqual(["controle.log"]);
      }
    }),
  );

  it("leaves the environment when the server loads, so no agent or terminal inherits it", async () => {
    vi.resetModules();
    await import("./HermesRuntime.ts");
    expect(process.env.HERMES_BACKUP_PASSPHRASE).toBeUndefined();
    const protection = await import("./HermesBackupProtection.ts");
    expect(protection.sealingPassphrase()).toBe(PASSPHRASE);
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      ["-e", "console.log(JSON.stringify(process.env))"],
      { encoding: "utf8", windowsHide: true },
    );
    expect(child.stdout).toContain("HERMES_CODE_PACKAGED");
    expect(child.stdout).not.toContain(PASSPHRASE);
    vi.resetModules();
  });
});
