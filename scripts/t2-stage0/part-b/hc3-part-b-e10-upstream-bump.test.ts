// oxlint-disable effecttsgo/node-builtin-import -- Disposable Stage 0 HC3-E10b test (CI-only bump of Migrations.ts 181->182).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, describe, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EXPECTED_T3_SHA,
  HERMES_FILE,
  HERMES_MIGRATIONS,
  T3_FILE,
  addLink,
  count,
  createSanitizer,
  dump,
  fileHash,
  integrity,
  realT3ThreadLookup,
  reconcile,
  rmDirSafe,
  seedHermes,
  withDb,
  withHermes,
  writeReportFiles,
} from "./hermesStage0Store.ts";

describe("HC3-E10b — Real Migrations.ts bump 181 -> 182 in disposable CI copy", () => {
  it("upgrades statev2.sqlite from 181 to 182 without touching hermes.sqlite", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc3-partb-e10b-"));
    const stateDir = path.join(baseDir, "userdata");
    const t3DbPath = path.join(stateDir, T3_FILE);
    const workspaceDir = path.join(baseDir, "workspace");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const sanitize = createSanitizer({ "<REPORT_DIR>": process.env.HC3_PARTB_REPORT_DIR ?? "" });
    const started = performance.now();
    try {
      assert.equal(BUILD_MIGRATION_HEAD, 182, "Migrations.ts deve estar em 182 nesta cópia descartável do CI");
      // Seed T3 at 181 with a real thread
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* runMigrations({ toMigrationInclusive: 181 });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES ('t3-thread-e10b', 'p-e10b', 'Thread E10b', 'codex', 'full-access', 'default', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', '{}')`;
        }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: t3DbPath })),
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );

      // Seed Hermes alongside 181 statev2.sqlite
      const content = withHermes(stateDir, (db) => {
        seedHermes(db);
        addLink(db, "link-1", "t3-thread-e10b");
        return dump(db);
      });
      const hermesHashBefore = fileHash(path.join(stateDir, HERMES_FILE));

      // Boot real SqlitePersistence.layerConfig -> triggers 181 -> 182 upgrade
      const configLayer = ServerConfig.layerTest(workspaceDir, baseDir).pipe(Layer.provide(NodeServices.layer));
      const sqliteLayer = SqlitePersistence.layerConfig.pipe(Layer.provideMerge(configLayer));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const max = yield* sql<{ readonly id: number }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
            assert.equal(max[0]?.id, 182);
            const tbl = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'synthetic_upstream_probe'
            `;
            assert.equal(tbl[0]?.name, "synthetic_upstream_probe");
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );

      assert.equal(fileHash(path.join(stateDir, HERMES_FILE)), hermesHashBefore, "hermes.sqlite inalterado");
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      withHermes(stateDir, (db) => {
        assert.deepEqual(dump(db), content);
        assert.equal(count(db, "hermes_migrations"), HERMES_MIGRATIONS.length);
        assert.equal(reconcile(db, realT3ThreadLookup(t3DbPath)).changed, 0);
        assert.equal(integrity(db), "ok");
      });

      const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
      const outDir = process.env.HC3_PARTB_REPORT_DIR;
      if (outDir) {
        const report = {
          schema: "hc3-part-b-e10b/1",
          repositorySha: EXPECTED_T3_SHA,
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          buildMigrationHead: BUILD_MIGRATION_HEAD,
          upgradedFrom: 181,
          upgradedTo: 182,
          hermesUnchanged: true,
          status: "PASS",
          durationMs,
        };
        writeReportFiles(
          outDir,
          "hc3-part-b-e10b-report.json",
          "hc3-part-b-e10b-run.log",
          report,
          [`PART-B HC3-E10b · PASS · 181 -> 182 · ${durationMs} ms`],
          sanitize,
        );
      }
    } finally {
      rmDirSafe(baseDir);
    }
  });
});
