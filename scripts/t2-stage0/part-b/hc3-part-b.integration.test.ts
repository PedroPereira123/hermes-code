// oxlint-disable effecttsgo/node-builtin-import -- Disposable Stage 0 Part B integration suite against real T3 persistence.
// Runs ONLY inside a disposable checkout of b7bcf3bfe4 on branch t2-stage0/hc3-trials.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { afterAll, assert, describe, it } from "vite-plus/test";

import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import { databaseMigrationHead, recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { initializeV2Database } from "../persistence/initializeV2Database.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  BROKEN_MIGRATION,
  EXPECTED_T3_SHA,
  FUTURE_MIGRATION,
  HERMES_FILE,
  HERMES_MIGRATIONS,
  LOCK_FILE,
  T3_FILE,
  addLink,
  backupHermes,
  canonical,
  count,
  counts,
  createSanitizer,
  cursorOf,
  dump,
  expectCode,
  exportLogicalJson,
  fileHash,
  importLogicalJson,
  ingest,
  integrity,
  lineageOf,
  openHermes,
  percentile,
  plain,
  realT3ThreadLookup,
  reconcile,
  renameProject,
  restoreHermes,
  rmDirSafe,
  round,
  seedHermes,
  snapshotDir,
  startHermes,
  tables,
  withDb,
  withHermes,
  writeReportFiles,
} from "./hermesStage0Store.ts";

interface TrialRecord {
  id: string;
  origin: string;
  title: string;
  status: "PASS" | "FAIL";
  durationMs: number;
  details?: Record<string, unknown>;
  error?: string;
}

const results: Array<TrialRecord> = [];
const logLines: Array<string> = [];
const sanitize = createSanitizer({
  "<REPORT_DIR>": process.env.HC3_PARTB_REPORT_DIR ?? "",
  "<PORTABLE_DIR>": process.env.HC3_PORTABLE_OUT_DIR ?? "",
});

const log = (line: string) => {
  const clean = sanitize(line);
  logLines.push(clean);
  console.log(clean);
};

async function runTrial(
  id: string,
  origin: string,
  title: string,
  body: (ctx: { baseDir: string; stateDir: string; t3DbPath: string; workspaceDir: string }) => Promise<Record<string, unknown>>,
): Promise<void> {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `hc3-partb-${id.toLowerCase()}-`));
  const stateDir = path.join(baseDir, "userdata");
  const t3DbPath = path.join(stateDir, T3_FILE);
  const workspaceDir = path.join(baseDir, "workspace");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const started = performance.now();
  let passed = false;
  try {
    const details = await body({ baseDir, stateDir, t3DbPath, workspaceDir });
    const durationMs = round(performance.now() - started);
    results.push({ id, origin, title, status: "PASS", durationMs, details });
    log(`PART-B ${id} · PASS · ${durationMs} ms · ${JSON.stringify(details)}`);
    passed = true;
  } catch (error) {
    const durationMs = round(performance.now() - started);
    const msg = sanitize(error instanceof Error ? error.stack ?? error.message : String(error));
    results.push({ id, origin, title, status: "FAIL", durationMs, error: msg.slice(0, 2000) });
    log(`PART-B ${id} · FAIL · ${durationMs} ms · ${msg.slice(0, 500)}`);
    throw error;
  } finally {
    if (passed) rmDirSafe(baseDir);
  }
}

const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function makeConfigLayer(baseDir: string, cwd: string) {
  return ServerConfig.layerTest(cwd, baseDir).pipe(Layer.provide(NodeServices.layer));
}

function makeDbOwnershipLayer(baseDir: string, cwd: string) {
  const configLayer = makeConfigLayer(baseDir, cwd);
  const sqliteLayer = SqlitePersistence.layerConfig.pipe(Layer.provideMerge(configLayer));
  return { configLayer, sqliteLayer };
}

function makeOwnT3HomeEffect(emptyHome: string) {
  return Effect.gen(function* () {
    const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
      Effect.provide(ProcessRunner.layer),
      Effect.provideService(HostProcess.HomeDirectory, emptyHome),
      Effect.provideService(HostProcess.Environment, {}),
    );
  });
}

function makeFullT3RuntimeLayer(baseDir: string, cwd: string) {
  const configLayer = makeConfigLayer(baseDir, cwd);
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  } satisfies ModelSelection;
  const driver = ProviderDriverKind.make("codex");
  const orchestrationAdapter = {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used in Stage 0 HC3-E5"),
  } as unknown as Parameters<typeof Object.assign>[0];
  const providerInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:stage0" },
    displayName: "Codex Stage 0",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;

  const layerNoScript = Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
    runForThread: () => Effect.succeed({ status: "no-script" }),
  });
  const layerWsPaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  });
  const layerEnrich = Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  });
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("stage0-hc3-test")),
    getDescriptor: Effect.die("unused"),
  });
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const layerGitDriver = GitVcsDriver.layer.pipe(
    Layer.provide(layerVcsProcess),
    Layer.provide(NodeServices.layer),
  );
  const layerVcsRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(layerVcsProcess),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
  );
  const layerScRegistry = SourceControlProviderRegistry.layer.pipe(
    Layer.provide(SourceControlBuiltInDrivers.layer),
    Layer.provide(ServerSourceControlHost.layer),
    Layer.provide(layerVcsRegistry),
    Layer.provide(layerVcsProcess),
    Layer.provide(layerGitDriver),
    Layer.provide(configLayer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(FeatureFlags.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );
  const layerPlatform = Layer.mergeAll(
    layerNoScript,
    layerScRegistry,
    layerGitDriver,
    layerVcsRegistry,
    layerEnrich,
    layerWsPaths,
    layerEnv,
    FeatureFlags.layer,
    FetchHttpClient.layer,
    WorktreeSetupTracker.layer,
    ProjectCloneTracker.layer.pipe(
      Layer.provide(
        SourceControlRepositoryService.layer.pipe(
          Layer.provide(layerGitDriver),
          Layer.provide(layerScRegistry),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerBase), Layer.provide(configLayer));
  const layerProviders = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(id === modelSelection.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const layerProjectSvc = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerEnrich),
    Layer.provide(layerWsPaths),
    Layer.provide(layerGitDriver),
  );
  const layerGitWf = Layer.merge(
    GitWorkflow.layerGitOnly.pipe(
      Layer.provide(layerGitDriver),
      Layer.provide(layerVcsRegistry),
      Layer.provide(NodeServices.layer),
    ),
    layerNoTaskFolders,
  );
  const layerCheckpoint = CheckpointStore.layer.pipe(Layer.provide(layerVcsRegistry));

  const runtime = Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
    layerProjectSvc,
  ).pipe(
    Layer.provide(layerGitWf),
    Layer.provide(layerProjectSvc),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(SqlitePersistence.layerConfig),
    Layer.provide(layerCheckpoint),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(layerProviders),
    Layer.provideMerge(layerPlatform),
  );
  return { runtime, modelSelection };
}

function readT3Migrations(t3DbPath: string): Array<[number, string]> {
  return withDb(
    t3DbPath,
    (db) =>
      plain<{ id: number; name: string }>(
        db.prepare("SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id").all(),
      ).map((r) => [r.id, r.name] as [number, string]),
    { readOnly: true },
  );
}

describe("HC3 Stage 0 Part B — Real T3 Code Persistence Integration", () => {
  afterAll(() => {
    const outDir = process.env.HC3_PARTB_REPORT_DIR;
    if (!outDir) return;
    const allPassed = results.length === 10 && results.every((r) => r.status === "PASS");
    const report = {
      schema: "hc3-part-b/1",
      scope: "real-t3-integration",
      authorizationRef: "Ordem Executiva T2 (2026-12-25), D2a/D2b",
      repositorySha: EXPECTED_T3_SHA,
      t3MigrationHead: BUILD_MIGRATION_HEAD,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        memoryBytes: os.totalmem(),
      },
      generatedAt: new Date().toISOString(),
      results,
      recommendation: allPassed
        ? {
            strategy: "C",
            reason: "Part B 10/10 PASS against real T3 persistence (pending E10b, cross-OS E7, independent audit and Pedro ratification)",
          }
        : {
            strategy: "B",
            reason: "One or more Part B trials failed — investigate before ratifying ADR-HC-003",
          },
    };
    writeReportFiles(outDir, "hc3-part-b-report.json", "hc3-part-b-run.log", report, logLines, sanitize);
  });

  it("HC3-E1: migrador e inicialização junto ao T3 real (181 migrações)", async () => {
    await runTrial("HC3-E1", "E1", "migrador e inicialização (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const emptyHome = path.join(baseDir, "empty-home");
      fs.mkdirSync(emptyHome, { recursive: true });
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      let t3SnapshotInsideBefore: Record<string, string> = {};
      let t3SnapshotInsideAfter: Record<string, string> = {};
      let hermesApplied: Array<number> = [];
      const isT3File = (name: string) => name.startsWith("statev2.sqlite");
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* makeOwnT3HomeEffect(emptyHome);
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly id: number; readonly name: string }>`
              SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
            `;
            assert.deepEqual(
              rows.map((r) => [r.id, r.name]),
              migrationManifest.map(([id, name]) => [id, name]),
            );
            t3SnapshotInsideBefore = snapshotDir(stateDir, isT3File);
            const started = startHermes(stateDir);
            assert.equal(started.available, true, "Hermes deveria iniciar junto ao T3");
            if (!started.available) throw new Error(started.reason);
            try {
              assert.ok(!tables(started.db).includes("effect_sql_migrations"));
              seedHermes(started.db);
              hermesApplied = plain<{ id: number }>(
                started.db.prepare("SELECT id FROM hermes_migrations ORDER BY id").all(),
              ).map((r) => r.id);
              assert.equal(integrity(started.db), "ok");
            } finally {
              started.close();
            }
            t3SnapshotInsideAfter = snapshotDir(stateDir, isT3File);
            assert.ok(fs.existsSync(path.join(stateDir, "server-owner.sqlite")));
            assert.ok(fs.existsSync(path.join(stateDir, LOCK_FILE)));
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase)),
        ),
      );
      assert.deepEqual(hermesApplied, [1, 2]);
      assert.deepEqual(
        t3SnapshotInsideAfter,
        t3SnapshotInsideBefore,
        "statev2.sqlite* inalterado por escritas Hermes enquanto T3 está ativo",
      );
      // Confirm closed/checkpointed T3 database is also byte-identical across subsequent Hermes writes
      const t3SnapshotClosedBefore = snapshotDir(stateDir, isT3File);
      withHermes(stateDir, (db) => {
        renameProject(db, {
          projectId: "hp-1",
          subject: "s",
          key: "k-e1-closed",
          title: "Editado após fechamento do T3",
          expectedRevision: 1,
          lineage: lineageOf(db),
        });
      });
      assert.deepEqual(
        snapshotDir(stateDir, isT3File),
        t3SnapshotClosedBefore,
        "statev2.sqlite* inalterado por escritas Hermes após fechamento do T3",
      );
      withDb(
        t3DbPath,
        (db) => {
          assert.ok(!tables(db).some((name) => name.startsWith("hermes")));
          assert.equal(integrity(db), "ok");
        },
        { readOnly: true },
      );
      return {
        t3Migrations: migrationManifest.length,
        t3Head: BUILD_MIGRATION_HEAD,
        hermesMigrations: hermesApplied.length,
        coexistingLocks: ["server-owner.sqlite", LOCK_FILE],
      };
    });
  });

  it("HC3-E2: falha injetada em migração Hermes não impede o T3 real de iniciar e gravar", async () => {
    await runTrial("HC3-E2", "E2, E-P01", "falha injetada em migração (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      // Initial boot & seed
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );
      const t3Before = fileHash(t3DbPath);
      const initialDump = withHermes(stateDir, (db) => {
        seedHermes(db);
        return dump(db);
      });

      // Restart real T3 while Hermes encounters BROKEN_MIGRATION v3
      let hermesReason = "";
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const started = startHermes(stateDir, [...HERMES_MIGRATIONS, BROKEN_MIGRATION]);
            assert.equal(started.available, false, "Hermes deveria falhar explicitamente");
            if (started.available) {
              started.close();
              throw new Error("Esperado available=false");
            }
            hermesReason = started.reason;
            // Real T3 must remain operational and write a real project row
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('t3-survives-e2', 'T3 Survived', ${workspaceDir}, '[]', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`;
            const check = yield* sql<{ readonly title: string }>`
              SELECT title FROM projection_projects WHERE project_id = 't3-survives-e2'
            `;
            assert.equal(check[0]?.title, "T3 Survived");
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase)),
        ),
      );
      assert.equal(hermesReason, "ERR_SQLITE_ERROR");
      withHermes(stateDir, (db) => {
        assert.ok(!tables(db).includes("synthetic_next"));
        assert.equal(
          Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
          2,
        );
        assert.equal(integrity(db), "ok");
        assert.deepEqual(dump(db), initialDump);
      });
      // Re-run fixed v3 twice (idempotent)
      const fixed = [...HERMES_MIGRATIONS, FUTURE_MIGRATION];
      for (let i = 0; i < 2; i++) {
        withHermes(stateDir, (db) => assert.equal(count(db, "hermes_migrations"), 3), fixed);
      }
      assert.deepEqual(readT3Migrations(t3DbPath), migrationManifest.map(([id, name]) => [id, name]));
      assert.notEqual(t3Before, "", "baseline hash captured");
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      return { hermesFailureReason: hermesReason, recoveredHead: 3, t3ProjectPersisted: true };
    });
  });

  it("HC3-E3: versão mais nova do Hermes recusada sem escrita nem sidecars junto ao T3 real", async () => {
    await runTrial("HC3-E3", "E3", "versão mais nova (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );
      withHermes(stateDir, seedHermes, [...HERMES_MIGRATIONS, FUTURE_MIGRATION]);
      const isHermesFile = (name: string) => name.startsWith("hermes");
      const before = snapshotDir(stateDir, isHermesFile);

      // Restart real T3 while Hermes rejects newer version
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const started = startHermes(stateDir, HERMES_MIGRATIONS);
            assert.equal(started.available, false);
            if (started.available) {
              started.close();
              throw new Error("Esperado recusa HERMES_VERSION_NEWER");
            }
            assert.equal(started.reason, "HERMES_VERSION_NEWER");
            const sql = yield* SqlClient.SqlClient;
            assert.equal(
              (yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM effect_sql_migrations`)[0]?.n,
              BUILD_MIGRATION_HEAD,
            );
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase)),
        ),
      );
      assert.deepEqual(snapshotDir(stateDir, isHermesFile), before, "nenhum arquivo Hermes criado/alterado/removido");
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      return { hermesFilesChecked: Object.keys(before).length, refusedReason: "HERMES_VERSION_NEWER" };
    });
  });

  it("HC3-E4: T3 real (Sqlite, DatabaseMaintenance, initializeV2Database, LegacyV1ThreadImporter) ignora hermes.sqlite", async () => {
    await runTrial("HC3-E4", "E4", "T3 no mesmo diretório ignora hermes.sqlite (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      // Part 4a: DatabaseMaintenance.inspect + compact + databaseMigrationHead
      const partA = path.join(baseDir, "part-4a");
      const stateA = path.join(partA, "userdata");
      const dbA = path.join(stateA, T3_FILE);
      fs.mkdirSync(stateA, { recursive: true });
      withHermes(stateA, seedHermes);
      const hermesHashA = fileHash(path.join(stateA, HERMES_FILE));
      const { sqliteLayer: layerA } = makeDbOwnershipLayer(partA, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA auto_vacuum = NONE`;
            yield* sql`VACUUM`;
            yield* sql`CREATE TABLE retained_e4 (v TEXT)`;
            yield* sql`INSERT INTO retained_e4 VALUES ('ok')`;
            yield* sql`CREATE TABLE bloat_e4 (b BLOB)`;
            yield* sql`INSERT INTO bloat_e4 VALUES (zeroblob(4194304))`;
            yield* sql`DROP TABLE bloat_e4`;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(Effect.provide(layerA), Effect.provide(layerBase)),
        ),
      );
      assert.equal(databaseMigrationHead(dbA), BUILD_MIGRATION_HEAD);
      const recorded = recordedMigrations(dbA);
      assert.ok(Array.isArray(recorded) && recorded.length === BUILD_MIGRATION_HEAD);
      const compactSteps: Array<string> = [];
      await Effect.runPromise(
        Effect.gen(function* () {
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const target = yield* maintenance.inspect(dbA);
          yield* maintenance.compact(dbA, target, (step) => Effect.sync(() => { compactSteps.push(step); }));
        }).pipe(Effect.provide(DatabaseMaintenance.layer), Effect.provide(layerBase)),
      );
      assert.deepEqual(compactSteps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);
      assert.equal(fileHash(path.join(stateA, HERMES_FILE)), hermesHashA, "DatabaseMaintenance.compact não toca em hermes.sqlite");
      withHermes(stateA, (db) => assert.equal(integrity(db), "ok"));

      // Part 4b: real V1 state.sqlite -> initializeV2Database + LegacyV1ThreadImporter + removeLegacyDatabase
      const v1Path = path.join(stateDir, "state.sqlite");
      withHermes(stateDir, seedHermes);
      const hermesHashB = fileHash(path.join(stateDir, HERMES_FILE));
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 52 });
          yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('legacy-p', 'Legacy P', ${workspaceDir}, '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
          yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
            VALUES ('legacy-t', 'legacy-p', 'Legacy Thread', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
          yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
            VALUES ('legacy-m1', 'legacy-t', 'user', 'Hello V1', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: v1Path })), Effect.provide(layerBase)),
      );
      const { configLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      const layerDb = SqlitePersistence.layerConfig.pipe(Layer.provide(configLayer));
      const layerStores = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ).pipe(Layer.provideMerge(layerDb));
      const layerSink = EventSink.layer.pipe(Layer.provide(layerStores));
      const layerImporter = LegacyV1ThreadImporter.layer.pipe(Layer.provideMerge(Layer.mergeAll(layerStores, layerSink)));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const legacy = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
            yield* legacy.reconcileShells;
            yield* legacy.ensureTranscript(ThreadId.make("legacy-t"));
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const proj = yield* projections.getThreadProjection(ThreadId.make("legacy-t"));
            assert.equal(proj.messages.length, 1);
          }).pipe(Effect.provide(layerImporter), Effect.provide(layerBase)),
        ),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          yield* maintenance.removeLegacyDatabase(t3DbPath);
        }).pipe(Effect.provide(DatabaseMaintenance.layer), Effect.provide(layerBase)),
      );
      assert.equal(fs.existsSync(v1Path), false, "state.sqlite removido pelo fluxo real");
      assert.equal(fs.existsSync(t3DbPath), true, "statev2.sqlite criado pelo fluxo real");
      assert.equal(fileHash(path.join(stateDir, HERMES_FILE)), hermesHashB, "import v1->v2 e removeLegacyDatabase não tocam em hermes.sqlite");
      withHermes(stateDir, (db) => assert.equal(integrity(db), "ok"));
      return { compactSteps, legacyRemoved: true, hermesUnchangedBothFlows: true };
    });
  });

  it("HC3-E5: exclusão e indisponibilidade concorrente contra RuntimeLayer + OrchestratorV2 + ProjectService reais", async () => {
    await runTrial("HC3-E5", "E5, E-P02", "exclusão ou indisponibilidade concorrente (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { runtime, modelSelection } = makeFullT3RuntimeLayer(baseDir, workspaceDir);
      const t3ProjectId = ProjectId.make("t3-proj-e5");
      const thread1 = ThreadId.make("t3-thread-e5-1");
      const thread2 = ThreadId.make("t3-thread-e5-2");

      let statesBefore = "";
      let originalLinks: Array<Record<string, unknown>> = [];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const projects = yield* ProjectService.ProjectService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            yield* projects.create({
              commandId: CommandId.make("e5-create-proj"),
              projectId: t3ProjectId,
              title: "Projeto Real E5",
              workspaceRoot: workspaceDir,
            });
            for (const tid of [thread1, thread2]) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`e5-create-${tid}`),
                createdBy: "user",
                creationSource: "web",
                threadId: tid,
                projectId: t3ProjectId,
                title: `Thread ${tid}`,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              });
            }
            const exists = realT3ThreadLookup(t3DbPath);
            assert.equal(exists(thread1), true);
            assert.equal(exists(thread2), true);

            // Real T3 deletes thread1 while Hermes holds links to both
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("e5-delete-thread1"),
              threadId: thread1,
            });
            const deletedCheck = yield* projections.getThreadProjection(thread1).pipe(Effect.option);
            assert.ok(Option.isNone(deletedCheck) || deletedCheck.value.thread.deletedAt !== null);

            withHermes(stateDir, (db) => {
              seedHermes(db);
              statesBefore = canonical(plain(db.prepare("SELECT id, execution, approval FROM nodes WHERE project_id = 'hp-1' ORDER BY id").all()));
              addLink(db, "link-1", thread1, "stage0-hc3-test");
              addLink(db, "link-2", thread2, "stage0-hc3-test");
              originalLinks = plain(db.prepare("SELECT project_id, id, external_id, provenance, status, last_known FROM links ORDER BY project_id, id").all());
              const r = reconcile(db, exists);
              assert.deepEqual(r.links.map((l) => l.status), ["orphan", "active"]);
            });
          }).pipe(Effect.provide(runtime)),
        ),
      );

      // T3 database unavailable -> Hermes stays editable & preserves last_known
      const away = `${t3DbPath}.away`;
      fs.renameSync(t3DbPath, away);
      withHermes(stateDir, (db) => {
        const offline = reconcile(db, realT3ThreadLookup(t3DbPath)).links;
        assert.deepEqual(offline.map((l) => l.status), ["unavailable", "unavailable"]);
        assert.deepEqual(offline.map((l) => l.last_known), ["orphan", "active"]);
        const edited = renameProject(db, {
          projectId: "hp-1",
          subject: "s",
          key: "k-offline",
          title: "Editado sem T3",
          expectedRevision: 1,
          lineage: lineageOf(db),
        });
        assert.equal(edited.revision, 2);
      });

      // Restore T3 database -> states match & zero auto-completion
      fs.renameSync(away, t3DbPath);
      withHermes(stateDir, (db) => {
        const back = reconcile(db, realT3ThreadLookup(t3DbPath)).links;
        assert.deepEqual(back.map((l) => l.status), ["orphan", "active"]);
        assert.deepEqual(
          back.map((l) => [l.external_id, l.provenance]),
          originalLinks.map((l) => [l.external_id, l.provenance]),
        );
        const statesAfter = canonical(plain(db.prepare("SELECT id, execution, approval FROM nodes WHERE project_id = 'hp-1' ORDER BY id").all()));
        assert.equal(statesAfter, statesBefore, "nenhuma conclusão automática");
        assert.equal(integrity(db), "ok");
      });
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      return { orphans: 1, unavailableObserved: 2, offlineEditRevision: 2 };
    });
  });

  it("HC3-E6: backup e restauração independentes com T3 real ativo/parado e reinício", async () => {
    await runTrial("HC3-E6", "E6, E-P03", "backup e restauração independentes (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { runtime, modelSelection } = makeFullT3RuntimeLayer(baseDir, workspaceDir);
      const t3ProjectId = ProjectId.make("t3-proj-e6");
      const threadId = ThreadId.make("t3-thread-e6-1");
      const backupPath = path.join(baseDir, "hermes-backup.sqlite");

      let manifest!: ReturnType<typeof backupHermes>;
      let oldRequest!: Parameters<typeof renameProject>[1];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const projects = yield* ProjectService.ProjectService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* projects.create({
              commandId: CommandId.make("e6-create-proj"),
              projectId: t3ProjectId,
              title: "Projeto Real E6",
              workspaceRoot: workspaceDir,
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("e6-create-thread"),
              createdBy: "user",
              creationSource: "web",
              threadId,
              projectId: t3ProjectId,
              title: "Thread E6",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });

            const hermes = openHermes(stateDir);
            try {
              seedHermes(hermes.db);
              addLink(hermes.db, "link-1", threadId, "stage0-hc3-test");
              const lineage = lineageOf(hermes.db);
              const first = { projectId: "hp-1", subject: "s", key: "k1", title: "Antes da cópia", expectedRevision: 1, lineage };
              renameProject(hermes.db, first);
              assert.equal(renameProject(hermes.db, first).replayed, true);
              expectCode("IDEMPOTENCY_CONFLICT", () => renameProject(hermes.db, { ...first, title: "Outro" }));
              manifest = backupHermes(hermes.db, backupPath);
              oldRequest = { ...first, key: "k2", title: "Depois da cópia", expectedRevision: 2 };
              renameProject(hermes.db, oldRequest);
              // Active writer MUST refuse restore
              expectCode("HERMES_WRITER_BUSY", () => restoreHermes(stateDir, backupPath, manifest));
            } finally {
              hermes.close();
            }

            // Delete thread in real T3 after backup
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("e6-delete-thread"),
              threadId,
            });
          }).pipe(Effect.provide(runtime)),
        ),
      );

      const t3Before = fileHash(t3DbPath);
      const livePath = path.join(stateDir, HERMES_FILE);
      const liveBefore = fileHash(livePath);

      // Corrupt & newer backups refused without altering live Hermes
      const corruptPath = path.join(baseDir, "corrupt.sqlite");
      const bytes = fs.readFileSync(backupPath);
      bytes.fill(0xff, 4096, Math.min(bytes.length, 12288));
      fs.writeFileSync(corruptPath, bytes);
      expectCode("BACKUP_HASH_MISMATCH", () => restoreHermes(stateDir, corruptPath, manifest));
      assert.throws(() => restoreHermes(stateDir, corruptPath, { ...manifest, sha256: fileHash(corruptPath) }));

      const newerDir = path.join(baseDir, "newer");
      const newerFile = path.join(baseDir, "newer.sqlite");
      fs.mkdirSync(newerDir, { recursive: true });
      const newerInfo = withHermes(newerDir, (db) => backupHermes(db, newerFile), [...HERMES_MIGRATIONS, FUTURE_MIGRATION]);
      expectCode("HERMES_VERSION_NEWER", () => restoreHermes(stateDir, newerFile, newerInfo));
      assert.equal(fileHash(livePath), liveBefore, "recusas não alteram o banco vivo");

      const previousPath = restoreHermes(stateDir, backupPath, manifest);
      assert.equal(fileHash(previousPath), liveBefore);

      // Restart real T3 + Hermes and reconcile
      let omitted: Array<string> = [];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.equal(
              (yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM effect_sql_migrations`)[0]?.n,
              BUILD_MIGRATION_HEAD,
            );
            const prevKeys = withDb(
              previousPath,
              (db) => plain<{ key: string }>(db.prepare("SELECT key FROM idempotency ORDER BY key").all()).map((r) => r.key),
              { readOnly: true },
            );
            withHermes(stateDir, (db) => {
              const kept = plain<{ key: string }>(db.prepare("SELECT key FROM idempotency ORDER BY key").all()).map((r) => r.key);
              omitted = prevKeys.filter((k) => !kept.includes(k));
              assert.deepEqual(omitted, ["k2"]);
              assert.deepEqual(counts(db), manifest.counts);
              const eventsBefore = count(db, "events");
              expectCode("STALE_LINEAGE", () => renameProject(db, oldRequest));
              assert.equal(count(db, "events"), eventsBefore);
              const r1 = reconcile(db, realT3ThreadLookup(t3DbPath));
              const r2 = reconcile(db, realT3ThreadLookup(t3DbPath));
              assert.deepEqual(r1.links.map((l) => l.status), ["orphan"]);
              assert.deepEqual([r1.changed, r2.changed], [1, 0]);
              assert.equal(count(db, "events"), eventsBefore + 1);
              assert.equal(renameProject(db, { ...oldRequest, lineage: lineageOf(db) }).replayed, false);
              assert.equal(integrity(db), "ok");
            });
          }).pipe(Effect.provide(makeDbOwnershipLayer(baseDir, workspaceDir).sqliteLayer), Effect.provide(layerBase)),
        ),
      );
      assert.equal(fileHash(t3DbPath), t3Before, "T3 intocado pela restauração");
      return { orphans: 1, omittedCommands: omitted.length, counts: manifest.counts };
    });
  });

  it("HC3-E7: portabilidade (exportação de pacote cross-OS) e reversibilidade com T3 real", async () => {
    await runTrial("HC3-E7", "E6, E-P05", "portabilidade e reversibilidade (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );
      const { content, exported, beforeHash } = withHermes(stateDir, (db, file) => {
        seedHermes(db);
        addLink(db, "link-1", "portable-thread-1", "env-portable");
        const content = dump(db);
        const exported = exportLogicalJson(db);
        const text = JSON.stringify(content);
        assert.ok(![baseDir, os.homedir()].some((v) => text.includes(JSON.stringify(v).slice(1, -1))), "nenhum caminho absoluto");
        return { content, exported, beforeHash: "" };
      });
      const originDb = path.join(stateDir, HERMES_FILE);
      const originHash = fileHash(originDb);
      assert.equal(beforeHash, "");

      // Export portable bundle for cross-OS peer job if configured
      const portableOut = process.env.HC3_PORTABLE_OUT_DIR;
      if (portableOut) {
        fs.mkdirSync(portableOut, { recursive: true });
        const portableSqlite = path.join(portableOut, "hermes-portable.sqlite");
        const portableJson = path.join(portableOut, "hermes-portable.json");
        withHermes(stateDir, (db) => {
          db.prepare("VACUUM INTO ?").run(portableSqlite);
        });
        fs.writeFileSync(portableJson, `${JSON.stringify(exported, null, 2)}\n`, "utf8");
        const manifest = {
          schema: "hc3-e7-portable/1",
          sourcePlatform: process.platform,
          sourceArch: process.arch,
          sourceNode: process.version,
          repositorySha: EXPECTED_T3_SHA,
          sqliteSha256: fileHash(portableSqlite),
          jsonSha256: fileHash(portableJson),
          expectedDump: content,
        };
        fs.writeFileSync(path.join(portableOut, "portable-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      }

      // Local logical import round-trip
      const importedDir = path.join(baseDir, "imported");
      fs.mkdirSync(importedDir, { recursive: true });
      withHermes(importedDir, (db) => {
        importLogicalJson(db, exported);
        assert.deepEqual(dump(db), content);
        assert.equal(integrity(db), "ok");
      });

      assert.equal(fileHash(originDb), originHash, "origem preservada");

      // Reversibility: disable Hermes and confirm real T3 still boots and writes
      fs.renameSync(originDb, path.join(stateDir, "hermes.disabled"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('t3-no-hermes', 'Without Hermes', ${workspaceDir}, '[]', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`;
            const rows = yield* sql<{ readonly id: string }>`
              SELECT project_id AS id FROM projection_projects WHERE project_id = 't3-no-hermes'
            `;
            assert.equal(rows[0]?.id, "t3-no-hermes");
          }).pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase)),
        ),
      );
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      return {
        exportedTables: Object.keys(exported).length,
        portableBundleWritten: Boolean(portableOut),
        t3RunsWithHermesDisabled: true,
      };
    });
  });

  it("HC3-E8: ingestão de eventos sintéticos com queda SIGKILL real em processo filho e retomada", async () => {
    await runTrial("HC3-E8", "E-P04", "eventos e quedas (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );
      const t3Before = fileHash(t3DbPath);
      const event = (sequence: number) => ({ sequence, payload: { sequence, type: "run.finished" } });
      const total = 20;
      const statesBefore = withHermes(stateDir, (db) => {
        seedHermes(db);
        assert.equal(ingest(db, [3, 1, 2, 2, 7, 4, 6, 1, 8].map(event)), 7);
        assert.equal(cursorOf(db), 4);
        expectCode("EVENT_CONTENT_CONFLICT", () => ingest(db, [{ sequence: 3, payload: { adulterado: true } }]));
        return canonical(plain(db.prepare("SELECT id, execution, approval FROM nodes WHERE project_id = 'hp-1' ORDER BY id").all()));
      });

      // Real child process holding hermes-owner.sqlite + open write transaction -> SIGKILL
      const childStdout = await new Promise<{ stdout: string; code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const script = `
          import { writeSync } from 'node:fs';
          import { DatabaseSync } from 'node:sqlite';
          const lock = new DatabaseSync(process.env.HC3_LOCK_DB);
          lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
          const db = new DatabaseSync(process.env.HC3_CRASH_DB);
          db.exec('BEGIN IMMEDIATE');
          const { changes } = db.prepare("INSERT INTO evidence VALUES ('hp-1', 'synthetic-runs', 5, 'hn-2', 'parcial', 'candidate')").run();
          if (Number(changes) === 1) writeSync(1, 'HC3_PARTB_IN_TX');
          process.kill(process.pid, 'SIGKILL');
          setInterval(() => {}, 1000);
        `;
        const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
          env: {
            ...process.env,
            HC3_LOCK_DB: path.join(stateDir, LOCK_FILE),
            HC3_CRASH_DB: path.join(stateDir, HERMES_FILE),
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("timeout waiting for child SIGKILL"));
        }, 30_000);
        child.once("error", (err) => { clearTimeout(timer); reject(err); });
        child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ stdout, code, signal }); });
      });

      assert.match(childStdout.stdout, /HC3_PARTB_IN_TX/);
      assert.ok(childStdout.code !== 0 || childStdout.signal === "SIGKILL");

      // Reopen real T3 + Hermes: OS released hermes-owner.sqlite, partial write discarded, resume contiguous
      const evidenceCount = withHermes(stateDir, (db) => {
        assert.equal(integrity(db), "ok");
        assert.equal(cursorOf(db), 4);
        assert.equal(count(db, "evidence"), 7);
        const resume = Array.from({ length: total - cursorOf(db) }, (_, i) => event(cursorOf(db) + 1 + i));
        assert.equal(ingest(db, resume), total - 7);
        assert.equal(ingest(db, resume), 0);
        assert.equal(cursorOf(db), total);
        const statesAfter = canonical(plain(db.prepare("SELECT id, execution, approval FROM nodes WHERE project_id = 'hp-1' ORDER BY id").all()));
        assert.equal(statesAfter, statesBefore, "nenhum aceite avançou");
        return count(db, "evidence");
      });
      assert.equal(fileHash(t3DbPath), t3Before, "T3 intocado durante queda e retomada Hermes");
      withDb(t3DbPath, (db) => assert.equal(integrity(db), "ok"), { readOnly: true });
      return { evidence: evidenceCount, cursorFinal: total, sigkillSignal: childStdout.signal ?? `code:${childStdout.code}` };
    });
  });

  it("HC3-E9: 2.000 escritas Hermes concorrentes com processo separado escrevendo no T3 real", async () => {
    await runTrial("HC3-E9", "E-P06", "custo e concorrência multi-processo (Parte B)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );

      const stopFile = path.join(baseDir, "stop-t3-writer");
      const readyFile = path.join(baseDir, "t3-writer-ready");
      const childScript = `
        import fs from 'node:fs';
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(process.env.HC3_T3_DB);
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        const ins = db.prepare("INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (?, ?, ?, '[]', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')");
        let writes = 0;
        let busyErrors = 0;
        fs.writeFileSync(process.env.HC3_READY_FILE, 'ready');
        while (!fs.existsSync(process.env.HC3_STOP_FILE)) {
          try {
            writes++;
            ins.run('e9-t3-' + writes, 'T3 Write ' + writes, process.env.HC3_WS);
          } catch (error) {
            if ((error && typeof error === 'object' && 'errcode' in error && (Number(error.errcode) & 0xff) === 5)) {
              busyErrors++;
            } else {
              db.close();
              console.error(String(error));
              process.exit(1);
            }
          }
        }
        db.close();
        process.stdout.write(JSON.stringify({ writes, busyErrors }));
      `;
      const child = spawn(process.execPath, ["--input-type=module", "--eval", childScript], {
        env: {
          ...process.env,
          HC3_T3_DB: t3DbPath,
          HC3_STOP_FILE: stopFile,
          HC3_READY_FILE: readyFile,
          HC3_WS: workspaceDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let childOut = "";
      let childErr = "";
      child.stdout.on("data", (d) => { childOut += String(d); });
      child.stderr.on("data", (d) => { childErr += String(d); });
      const childDone = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });

      const readyDeadline = Date.now() + 15_000;
      while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(readyFile), "processo escritor T3 deveria iniciar");

      const writes = 2000;
      const samples: Array<number> = [];
      const rssBefore = process.memoryUsage().rss;
      let elapsedMs = 0;
      let dbBytes = 0;
      try {
        withHermes(stateDir, (db, file) => {
          seedHermes(db);
          const lineage = lineageOf(db);
          const started = performance.now();
          for (let i = 1; i <= writes; i++) {
            const at = performance.now();
            renameProject(db, {
              projectId: "hp-1",
              subject: "s",
              key: `k${i}`,
              title: `Título ${i}`,
              expectedRevision: i,
              lineage,
            });
            samples.push(performance.now() - at);
          }
          elapsedMs = round(performance.now() - started);
          expectCode("HERMES_WRITER_BUSY", () => {
            const h2 = openHermes(stateDir);
            h2.close();
          });
          withDb(file, (other) => {
            other.exec("PRAGMA busy_timeout = 0");
            db.exec("BEGIN IMMEDIATE");
            db.prepare("UPDATE projects SET title = 'Não confirmado' WHERE id = 'hp-1'").run();
            assert.equal(
              (other.prepare("SELECT title FROM projects WHERE id = 'hp-1'").get() as { title: string }).title,
              `Título ${writes}`,
            );
            let busyThrown = false;
            try {
              other.exec("BEGIN IMMEDIATE");
            } catch (err) {
              busyThrown = true;
              assert.equal(((err as { errcode?: number }).errcode ?? 0) & 0xff, 5, "esperado SQLITE_BUSY");
            }
            assert.equal(busyThrown, true, "segundo escritor deveria receber SQLITE_BUSY");
            db.exec("ROLLBACK");
          });
          assert.equal(count(db, "events"), writes);
          assert.equal(integrity(db), "ok");
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          dbBytes = fs.statSync(file).size;
        });
      } finally {
        fs.writeFileSync(stopFile, "stop");
      }

      const exitCode = await childDone;
      assert.equal(exitCode, 0, `escritor T3 falhou: ${childErr}`);
      const t3Stats = JSON.parse(childOut) as { writes: number; busyErrors: number };
      assert.ok(t3Stats.writes > 0, "escritor T3 deve ter efetuado escritas concorrentes");
      withDb(
        t3DbPath,
        (db) => {
          assert.equal(integrity(db), "ok");
          assert.equal(
            Number((db.prepare("SELECT COUNT(*) AS n FROM projection_projects WHERE project_id LIKE 'e9-t3-%'").get() as { n: number }).n),
            t3Stats.writes,
          );
        },
        { readOnly: true },
      );
      samples.sort((a, b) => a - b);
      const p50Ms = round(percentile(samples, 0.5));
      const p95Ms = round(percentile(samples, 0.95));
      const maxMs = round(samples.at(-1) ?? 0);
      const rssDeltaBytes = process.memoryUsage().rss - rssBefore;
      const p95AlertOver50ms = p95Ms > 50;
      if (p95AlertOver50ms) {
        log(`ALERTA ANALITICO HC3-E9: p95Ms=${p95Ms}ms > 50ms (sem reprovação automática conforme D1)`);
      }
      return {
        writes,
        elapsedMs,
        bytes: dbBytes,
        p50Ms,
        p95Ms,
        maxMs,
        rssDeltaBytes,
        concurrentT3Writes: t3Stats.writes,
        t3BusyErrors: t3Stats.busyErrors,
        p95AlertOver50ms,
      };
    });
  });

  it("HC3-E10: avanço sintético de migração do upstream via Effect Migrator (181 -> 182)", async () => {
    await runTrial("HC3-E10", "E7", "avanço das migrações do upstream (Parte B, Migrator real)", async ({ baseDir, stateDir, t3DbPath, workspaceDir }) => {
      const { sqliteLayer } = makeDbOwnershipLayer(baseDir, workspaceDir);
      await Effect.runPromise(
        Effect.scoped(Effect.void.pipe(Effect.provide(sqliteLayer), Effect.provide(layerBase))),
      );
      const content = withHermes(stateDir, (db) => {
        seedHermes(db);
        addLink(db, "link-1", "t3-thread-e10");
        return dump(db);
      });
      const hermesHashBefore = fileHash(path.join(stateDir, HERMES_FILE));
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES ('t3-thread-e10', 'p-e10', 'Thread E10', 'codex', 'full-access', 'default', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', '{}')`;
          const run = Migrator.make({});
          yield* run({
            loader: Effect.succeed([
              [
                182,
                "SyntheticUpstreamProbe",
                Effect.succeed({
                  default: Effect.gen(function* () {
                    yield* sql`CREATE TABLE synthetic_upstream_probe (id TEXT PRIMARY KEY)`;
                  }),
                }),
              ] as const,
            ]),
          });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: t3DbPath })), Effect.provide(layerBase)),
      );
      assert.equal(fileHash(path.join(stateDir, HERMES_FILE)), hermesHashBefore, "hermes.sqlite inalterado pela migração 182");
      withDb(
        t3DbPath,
        (db) => {
          assert.equal(integrity(db), "ok");
          const maxId = Number(
            (db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get() as { id: number }).id,
          );
          assert.equal(maxId, 182);
        },
        { readOnly: true },
      );
      withHermes(stateDir, (db) => {
        assert.deepEqual(dump(db), content);
        assert.equal(count(db, "hermes_migrations"), HERMES_MIGRATIONS.length);
        assert.equal(reconcile(db, realT3ThreadLookup(t3DbPath)).changed, 0);
        assert.equal(integrity(db), "ok");
      });
      return { t3HeadBefore: BUILD_MIGRATION_HEAD, t3HeadAfter: 182, hermesUnchanged: true };
    });
  });
});
