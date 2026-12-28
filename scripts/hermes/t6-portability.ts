// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/no-global-process-runtime -- Standalone CI proof with no Effect runtime; it runs on synthetic data.
// Proves T6-A9 between two machines. `create` runs on one system and `restore` on the other, with
// only the files in between. `restore` also returns a migrated database to the persistence code of
// T4, whose schema is older, and then brings it forward again.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  openHermesDatabase,
  restoreBackupOffline,
  restoreSavedCopy,
} from "../../apps/server/src/hermes/HermesSqlite.ts";

type Rows = Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>;

const NOW = "2026-01-02T03:04:05.000Z";
const LATER = "2026-01-03T00:00:00.000Z";
const PROJECT = "p-portátil";
// Synthetic, and part of the proof: both machines have to type the same phrase.
const PASSPHRASE = "açúcar é útil às 9 da manhã";
/** T3's composed and decomposed accents are the same phrase on every keyboard. */
const DECOMPOSED = PASSPHRASE.normalize("NFD");

const { positionals, values } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    folder: { type: "string" },
    "previous-app": { type: "string" },
    output: { type: "string" },
  },
});
const [command] = positionals;
if (!values.folder || (command !== "create" && command !== "restore"))
  throw new Error("Usage: t6-portability.ts <create | restore> --folder <folder>");
const folder = NodePath.resolve(values.folder);
process.env.HERMES_CODE_PACKAGED = "1";
process.env.HERMES_BACKUP_PASSPHRASE = PASSPHRASE;

function rowsOf(db: NodeSqlite.DatabaseSync): Rows {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => String(name));
  return Object.fromEntries(
    tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  ) as Rows;
}
/** Rows as text, without what a restore changes on purpose: the lineage and what it guards. */
const comparable = (rows: Rows) =>
  JSON.stringify(
    Object.entries(rows)
      .filter(([table]) => !["hermes_meta", "hermes_idempotency"].includes(table))
      .map(([table, all]) => [table, all.map(({ lineage_id: _, ...row }) => row)]),
  );
const sha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

function seed(db: NodeSqlite.DatabaseSync, nodes: number) {
  const insert = db.prepare("INSERT INTO hermes_nodes VALUES (?, ?, ?, ?)");
  db.prepare(
    `INSERT INTO hermes_projects
      (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
      VALUES (?, 'lin-origem', ?, 'active', ?, ?, ?)`,
  ).run(PROJECT, nodes, JSON.stringify({ id: PROJECT, name: "Portabilidade ✓ ção" }), NOW, NOW);
  for (let index = 0; index < nodes; index += 1) {
    insert.run(
      PROJECT,
      `n${index}`,
      1,
      JSON.stringify({ id: `n${index}`, title: `Etapa ${index} 日本` }),
    );
  }
  db.prepare("INSERT INTO hermes_events (project_id, id, data_json) VALUES (?, 'ev-1', '{}')").run(
    PROJECT,
  );
}

type App = { readonly openHermesDatabase: typeof openHermesDatabase };
/** The persistence code of T4, which the workflow takes from its commit. */
const previousApp = async (): Promise<App | undefined> =>
  values["previous-app"] === undefined
    ? undefined
    : ((await import(
        NodeURL.pathToFileURL(
          NodePath.join(NodePath.resolve(values["previous-app"]), "HermesSqlite.ts"),
        ).href
      )) as App);

async function create() {
  const current = NodePath.join(folder, "current");
  const older = NodePath.join(folder, "older");
  const byPrevious = NodePath.join(folder, "by-previous");
  for (const path of [current, older, byPrevious]) NodeFS.mkdirSync(path, { recursive: true });

  const database = openHermesDatabase(current, { nowIso: NOW });
  seed(database.db, 300);
  database.createBackup(PROJECT, "bkp-portatil", NOW);
  const expected = comparable(rowsOf(database.db));
  database.close();

  // A database of schema 5, as the app of T4 leaves it.
  NodeAssert.throws(() => openHermesDatabase(older, { nowIso: NOW, failAtMigration: 6 }));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(NodePath.join(older, "hermes.sqlite"));
  db.exec("INSERT OR REPLACE INTO hermes_meta VALUES ('lineage_id', 'lin-origem')");
  seed(db, 40);
  const expectedOlder = comparable(rowsOf(db));
  db.close();

  const t4 = (await previousApp())?.openHermesDatabase(byPrevious, { nowIso: NOW });
  if (t4 !== undefined) {
    seed(t4.db, 60);
    t4.createBackup(PROJECT, "bkp-t4", NOW);
    t4.close();
  }

  // Only the sealed backups travel, never the live database of the first machine.
  for (const path of [current, byPrevious]) {
    for (const name of NodeFS.readdirSync(path)) {
      if (name !== "hermes-backups") NodeFS.rmSync(NodePath.join(path, name), { force: true });
    }
  }
  NodeFS.rmSync(NodePath.join(older, "hermes-owner.sqlite"), { force: true });
  NodeFS.writeFileSync(
    NodePath.join(folder, "expected.json"),
    JSON.stringify({ system: process.platform, expected, expectedOlder }),
  );
  console.log(`Created on ${process.platform}.`);
}

async function restore() {
  const { system, expected, expectedOlder } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(folder, "expected.json"), "utf8"),
  ) as { system: string; expected: string; expectedOlder: string };
  const checks: Array<{ id: string; ok: boolean; detail?: string }> = [];
  const check = async (id: string, prove: () => void | Promise<void>) => {
    try {
      await prove();
      checks.push({ id, ok: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 400) : "unknown";
      checks.push({ id, ok: false, detail });
    }
    console.log(JSON.stringify(checks.at(-1)));
  };
  const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-portability-"));
  const current = NodePath.join(work, "current");
  const older = NodePath.join(work, "older");
  NodeFS.cpSync(NodePath.join(folder, "current"), current, { recursive: true });
  NodeFS.cpSync(NodePath.join(folder, "older"), older, { recursive: true });
  const olderDatabase = NodePath.join(older, "hermes.sqlite");
  const savedCopy = () =>
    NodeFS.readdirSync(older).find((name) => name.includes("before-migration-v5-")) ?? "";

  await check("other-system", () => NodeAssert.notEqual(system, process.platform));
  await check("wrong-passphrase-refused", () => {
    process.env.HERMES_BACKUP_PASSPHRASE = `${PASSPHRASE}!`;
    NodeAssert.throws(() => restoreBackupOffline(current, "bkp-portatil", LATER));
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(current, "hermes.sqlite")), false);
  });
  await check("backup-of-the-other-system-restored", () => {
    process.env.HERMES_BACKUP_PASSPHRASE = DECOMPOSED;
    restoreBackupOffline(current, "bkp-portatil", LATER);
    const database = openHermesDatabase(current, { nowIso: LATER });
    try {
      NodeAssert.equal(comparable(rowsOf(database.db)), expected);
      NodeAssert.equal(database.verifyBackup(PROJECT, "bkp-portatil").valid, true);
    } finally {
      database.close();
    }
  });
  process.env.HERMES_BACKUP_PASSPHRASE = PASSPHRASE;
  await check("backup-made-by-the-previous-app-restored", () => {
    const state = NodePath.join(work, "by-previous");
    NodeFS.cpSync(NodePath.join(folder, "by-previous"), state, { recursive: true });
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(state, "hermes-backups", "bkp-t4.sqlite.enc")));
    NodeAssert.deepEqual(restoreBackupOffline(state, "bkp-t4", LATER).records.nodes, 60);
    const database = openHermesDatabase(state, { nowIso: LATER });
    try {
      const { hermes_nodes: nodes } = rowsOf(database.db);
      NodeAssert.equal(nodes?.length, 60);
      NodeAssert.equal(
        nodes.find(({ id }) => id === "n59")?.data_json,
        JSON.stringify({ id: "n59", title: "Etapa 59 日本" }),
      );
    } finally {
      database.close();
    }
  });
  await check("older-database-of-the-other-system-migrated", () => {
    const database = openHermesDatabase(older, { nowIso: LATER });
    const projects = database.db.prepare("SELECT revision FROM hermes_projects").all();
    database.close();
    NodeAssert.equal(projects.length, 1);
    NodeAssert.match(savedCopy(), /\.enc$/);
  });

  const previous = await previousApp();
  if (previous !== undefined) {
    await check("previous-app-refuses-the-newer-database-without-writing", () => {
      const before = sha256(olderDatabase);
      NodeAssert.throws(() => previous.openHermesDatabase(older, { nowIso: LATER }), {
        _tag: "HermesNewerSchemaError",
      });
      NodeAssert.equal(sha256(olderDatabase), before);
    });
    await check("previous-app-opens-its-own-data-after-the-return", () => {
      NodeAssert.deepEqual(restoreSavedCopy(older, savedCopy(), LATER), { schemaVersion: 5 });
      const database = previous.openHermesDatabase(older, { nowIso: LATER });
      try {
        NodeAssert.equal(comparable(rowsOf(database.db)), expectedOlder);
      } finally {
        database.close();
      }
    });
    await check("current-app-comes-forward-again", () => {
      const database = openHermesDatabase(older, { nowIso: LATER });
      try {
        const [row] = database.db.prepare("PRAGMA user_version").all();
        NodeAssert.equal(row?.user_version, 6);
      } finally {
        database.close();
      }
    });
  }
  NodeFS.rmSync(work, { recursive: true, force: true });

  const failed = checks.filter(({ ok }) => !ok).length;
  const summary = {
    name: "portability",
    status: failed === 0 && checks.length === 8 ? "PASS" : "FAIL",
    from: system,
    to: process.platform,
    total: checks.length,
    passed: checks.length - failed,
    failed,
    skipped: 0,
    checks,
  };
  if (values.output) {
    NodeFS.mkdirSync(NodePath.dirname(values.output), { recursive: true });
    NodeFS.writeFileSync(values.output, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.exitCode = summary.status === "PASS" ? 0 : 1;
}

if (command === "create") await create();
else await restore();
