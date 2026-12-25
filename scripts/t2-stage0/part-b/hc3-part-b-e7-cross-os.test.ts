// oxlint-disable effecttsgo/node-builtin-import -- Disposable Stage 0 HC3-E7 cross-OS transfer test.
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
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  EXPECTED_T3_SHA,
  HERMES_FILE,
  T3_FILE,
  createSanitizer,
  dump,
  fileHash,
  importLogicalJson,
  integrity,
  rmDirSafe,
  withDb,
  withHermes,
  writeReportFiles,
} from "./hermesStage0Store.ts";

interface PortableManifest {
  readonly schema: string;
  readonly sourcePlatform: string;
  readonly sourceArch: string;
  readonly sourceNode: string;
  readonly repositorySha: string;
  readonly sqliteSha256: string;
  readonly jsonSha256: string;
  readonly expectedDump: Record<string, Array<string>>;
}

describe("HC3-E7 Cross-OS Portability", () => {
  it("imports peer OS portable bundle alongside real T3 persistence and runs T3 with Hermes disabled", async () => {
    const inDir = process.env.HC3_PORTABLE_IN_DIR;
    assert.ok(inDir && fs.existsSync(inDir), "HC3_PORTABLE_IN_DIR obrigatório");
    const manifestPath = path.join(inDir, "portable-manifest.json");
    const sqliteSrc = path.join(inDir, "hermes-portable.sqlite");
    const jsonSrc = path.join(inDir, "hermes-portable.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PortableManifest;

    assert.equal(manifest.schema, "hc3-e7-portable/1");
    assert.equal(manifest.repositorySha, EXPECTED_T3_SHA);
    assert.notEqual(manifest.sourcePlatform, process.platform, "transferência deve cruzar sistemas operacionais");
    assert.equal(fileHash(sqliteSrc), manifest.sqliteSha256, "SHA-256 do SQLite portátil conferido");
    assert.equal(fileHash(jsonSrc), manifest.jsonSha256, "SHA-256 do JSON portátil conferido");

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc3-e7-cross-"));
    const stateDir = path.join(baseDir, "userdata");
    const workspaceDir = path.join(baseDir, "workspace");
    const importedDir = path.join(baseDir, "imported");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(importedDir, { recursive: true });
    const sanitize = createSanitizer({
      "<IN_DIR>": inDir,
      "<REPORT_DIR>": process.env.HC3_PARTB_REPORT_DIR ?? "",
    });
    const started = performance.now();
    try {
      const originSqliteHash = fileHash(sqliteSrc);
      const destSqlite = path.join(stateDir, HERMES_FILE);
      fs.copyFileSync(sqliteSrc, destSqlite, fs.constants.COPYFILE_EXCL);

      const configLayer = ServerConfig.layerTest(workspaceDir, baseDir).pipe(Layer.provide(NodeServices.layer));
      const sqliteLayer = SqlitePersistence.layerConfig.pipe(Layer.provideMerge(configLayer));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.equal(
              (yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM effect_sql_migrations`)[0]?.n,
              BUILD_MIGRATION_HEAD,
            );
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );

      const receivedDump = withHermes(stateDir, (db) => {
        assert.equal(integrity(db), "ok");
        return dump(db);
      });
      assert.deepEqual(receivedDump, manifest.expectedDump);

      const exportedJson = JSON.parse(fs.readFileSync(jsonSrc, "utf8")) as Record<string, Array<Record<string, unknown>>>;
      withHermes(importedDir, (db) => {
        importLogicalJson(db, exportedJson);
        assert.deepEqual(dump(db), manifest.expectedDump);
        assert.equal(integrity(db), "ok");
      });

      const dumpText = JSON.stringify(receivedDump);
      assert.ok(!dumpText.includes(os.homedir()), "sem caminho absoluto do host destino");
      assert.equal(fileHash(sqliteSrc), originSqliteHash, "bundle de origem preservado");

      // Reversibility on target OS
      fs.renameSync(destSqlite, path.join(stateDir, "hermes.disabled"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('t3-peer-ok', 'Peer OK', ${workspaceDir}, '[]', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`;
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );
      withDb(path.join(stateDir, T3_FILE), (db) => assert.equal(integrity(db), "ok"), { readOnly: true });

      const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
      const outDir = process.env.HC3_PARTB_REPORT_DIR;
      if (outDir) {
        const report = {
          schema: "hc3-e7-cross-os/1",
          repositorySha: EXPECTED_T3_SHA,
          sourcePlatform: manifest.sourcePlatform,
          targetPlatform: process.platform,
          sourceArch: manifest.sourceArch,
          targetArch: process.arch,
          sqliteSha256Verified: true,
          jsonSha256Verified: true,
          dumpMatchesManifest: true,
          t3RunsWithHermesDisabled: true,
          status: "PASS",
          durationMs,
        };
        writeReportFiles(
          outDir,
          "hc3-e7-cross-os-report.json",
          "hc3-e7-cross-os-run.log",
          report,
          [`CROSS-OS E7 ${manifest.sourcePlatform} -> ${process.platform} · PASS · ${durationMs} ms`],
          sanitize,
        );
      }
    } finally {
      rmDirSafe(baseDir);
    }
  });
});
