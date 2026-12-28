// oxlint-disable effecttsgo/node-builtin-import -- The crash hook must write to stdout and block inside one transaction.
import * as NodeFS from "node:fs";

import type { ClockPort } from "@t3tools/hermes-core/ports";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { holdBackupPassphrase } from "./HermesBackupProtection.ts";
import { HermesNewerSchemaError } from "./HermesMigrations.ts";
import { makeHermesRepository, type HermesRepository } from "./HermesRepository.ts";
import {
  HermesService,
  describeHermesFailure,
  makeLiveHermesService,
  makeUnavailableLayer,
} from "./HermesService.ts";
import { makeSourceReader } from "./hermesSourceReader.ts";
import { openHermesDatabase } from "./HermesSqlite.ts";
import { HermesWriterBusyError } from "./HermesWriterLock.ts";

// As the module loads, so before any layer can start a process that would copy the environment.
holdBackupPassphrase();

const INGEST_PROJECT = "hermes-ingest";
const INGEST_EVENTS = 20;
const INGEST_PAUSE_AT = 5;

/**
 * Test only, and reached only when test hooks are allowed and `T3CODE_HERMES_TEST_INGEST_PAUSE_PATH`
 * is set. While that file exists, the server stops inside the transaction of the fifth event, so a
 * test can kill it there.
 */
function ingestForCrashTest(repository: HermesRepository, pausePath: string, at: string): void {
  const events = Array.from({ length: INGEST_EVENTS }, (_, index) => ({
    sequence: index + 1,
    event: {
      id: `ev-synthetic-${index + 1}`,
      p: INGEST_PROJECT,
      title: `Evento sintético ${index + 1}`,
      date: at,
      by: "Ingestão sintética",
      source: "Teste",
      nature: "agent_claim" as const,
      ai: true,
    },
  }));
  repository.ingestSyntheticEvents("synthetic", events, {
    pauseAfterInsert(checkpoint) {
      if (checkpoint !== INGEST_PAUSE_AT || !NodeFS.existsSync(pausePath)) return;
      NodeFS.writeSync(1, "HERMES_INGEST_IN_TX\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    },
  });
}

const isNewerSchema = Schema.is(HermesNewerSchemaError);
const isWriterBusy = Schema.is(HermesWriterBusyError);
const unavailableReason = (cause: unknown): string => {
  if (isNewerSchema(cause)) return "newer_schema";
  if (isWriterBusy(cause)) return "writer_busy";
  return "open_failed";
};

/** Opens Hermes for the server's lifetime. When it cannot open, T3 still starts without it. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    if (env.HERMES_DISABLED === "1" || env.HERMES_DISABLED === "true") {
      return makeUnavailableLayer("disabled");
    }
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const time = yield* Clock.Clock;
    const nowMs = () => time.currentTimeMillisUnsafe();
    const clock: ClockPort = {
      nowMs,
      nowIso: () => DateTime.formatIso(DateTime.makeUnsafe(nowMs())),
    };
    // Both must be set, so a variable left over in a real environment never writes test data.
    const testHooks =
      env.T3CODE_ISOLATED_ENVIRONMENT === "1" && env.T3CODE_HERMES_ALLOW_TEST_HOOKS === "1";
    const failMigration = testHooks && env.T3CODE_HERMES_TEST_FAIL_MIGRATION === "1";
    const pausePath = testHooks ? env.T3CODE_HERMES_TEST_INGEST_PAUSE_PATH : undefined;

    const opened = yield* Effect.acquireRelease(
      Effect.sync(() => {
        try {
          const nowIso = clock.nowIso();
          const database = openHermesDatabase(stateDir, {
            nowIso,
            failAtMigration: failMigration ? 1 : undefined,
          });
          return { database };
        } catch (cause) {
          const reason = failMigration ? "migration_failed" : unavailableReason(cause);
          return { reason, error: describeHermesFailure(cause) };
        }
      }),
      ({ database }) =>
        Effect.suspend(() =>
          database === undefined || database.close()
            ? Effect.void
            : Effect.logError("Hermes did not close cleanly and keeps its writer lock until exit"),
        ),
    );
    if (opened.database === undefined) {
      const { reason, error } = opened;
      yield* Effect.logWarning("Hermes is unavailable", { reason, error });
      return makeUnavailableLayer(reason);
    }
    const repository = makeHermesRepository(opened.database, clock);
    if (pausePath) {
      yield* Effect.sync(() => ingestForCrashTest(repository, pausePath, clock.nowIso()));
    }
    // Without the variable, no source can be read. It never comes from a client.
    const readSource = makeSourceReader(env.HERMES_SYNTHETIC_SOURCES_ROOT);
    return Layer.succeed(
      HermesService,
      makeLiveHermesService(opened.database, repository, clock, { readSource }),
    );
  }),
);
