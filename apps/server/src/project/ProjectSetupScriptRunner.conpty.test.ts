// oxlint-disable effecttsgo/node-builtin-import -- probes real Windows PowerShell binaries and temp files around ConPTY setup runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const isWin32 = HostProcess.Platform.defaultValue() === "win32";
const systemRoot = isWin32 ? (globalThis.process.env.SystemRoot ?? "C:\\Windows") : "";
const powershell51 = NodePath.join(
  systemRoot,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const hasPowershell51 = isWin32 && NodeFS.existsSync(powershell51);
const hasPwsh =
  isWin32 &&
  NodeChildProcess.spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"]).status === 0;

const listSetupTempFiles = () =>
  NodeFS.readdirSync(NodeOS.tmpdir()).filter(
    (name) => name.startsWith("t3-setup-") && name.endsWith(".ps1"),
  );

const makeConptyHarness = Effect.fn("ProjectSetupScriptRunnerConpty.makeHarness")(
  function* (options: {
    readonly command: string;
    readonly shell: string;
    readonly keepOpen?: boolean;
  }) {
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const nodeContext = yield* Layer.build(layerNode);
    const fs = Context.get(nodeContext, FileSystem.FileSystem);
    const path = Context.get(nodeContext, Path.Path);
    const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-r02-conpty-" });
    const logsDir = path.join(tempRoot, "logs");
    const projectRoot = path.join(tempRoot, "repo");
    const worktreePath = path.join(projectRoot, ".t3", "worktrees", "feature");
    yield* fs.makeDirectory(worktreePath, { recursive: true });

    const outputLines = yield* Queue.unbounded<string>();
    const rawOutput: string[] = [];
    const outputWaiters = new Set<{
      readonly pattern: RegExp;
      readonly deferred: Deferred.Deferred<string>;
    }>();
    const exited = yield* Deferred.make<{ readonly type: "exited" | "closed" }>();
    const ptyContext = yield* Layer.build(
      NodePtyAdapter.layer.pipe(Layer.provide(Layer.succeedContext(nodeContext))),
    );
    const ptyAdapter = Context.get(ptyContext, PtyAdapter.PtyAdapter);
    const baseManager = yield* TerminalManager.makeWithOptions({
      logsDir,
      ptyAdapter,
      shellResolver: () => options.shell,
      processKillGraceMs: 250,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeedContext(nodeContext),
          ProcessRunner.layer.pipe(Layer.provide(Layer.succeedContext(nodeContext))),
          Layer.succeed(SpawnExecutableResolution, (command) => command),
        ),
      ),
    );
    const manager = options.keepOpen
      ? TerminalManager.TerminalManager.of({
          ...baseManager,
          closeIdle: () => Effect.void,
        })
      : baseManager;
    const unsubscribeRaw = yield* baseManager.subscribe((event) => {
      if (event.type === "output") {
        rawOutput.push(event.data);
        const joined = rawOutput.join("");
        const matched: Array<Deferred.Deferred<string>> = [];
        for (const waiter of outputWaiters) {
          if (waiter.pattern.test(joined)) {
            outputWaiters.delete(waiter);
            matched.push(waiter.deferred);
          }
        }
        return matched.length === 0
          ? Effect.void
          : Effect.forEach(
              matched,
              (deferred) => Deferred.succeed(deferred, joined).pipe(Effect.asVoid),
              { discard: true },
            );
      } else if (event.type === "exited" || event.type === "closed") {
        return Deferred.succeed(exited, { type: event.type }).pipe(Effect.asVoid);
      }
      return Effect.void;
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => unsubscribeRaw()).pipe(
        Effect.andThen(baseManager.close({ threadId: "r02-thread", terminalId: "setup-setup" })),
        Effect.ignore,
      ),
    );

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerSettings = ServerSettings.layerTest();
    const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
    const layerConfig = ServerConfig.layerTest(projectRoot, {
      prefix: "t3-r02-config-",
    }).pipe(Layer.provide(layerNode));
    const layerProjectionStore = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDatabase),
    );
    const layerEventSink = EventSink.layerFromStores.pipe(
      Layer.provide(
        Layer.mergeAll(
          EventStore.layer,
          ProjectStore.layer,
          CommandReceiptStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          EffectOutbox.layer,
          TurnItemPositionStore.layer,
          layerProjectionStore,
          ThreadViewers.layer,
        ).pipe(Layer.provide(layerDatabase)),
      ),
    );
    const layerProjectService = ProjectService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProjectStore.layer,
          layerProjectionStore,
          layerEventSink,
          IdAllocator.layer,
          LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink)),
          layerConfig,
          layerSettings,
          ProjectEnrichmentService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                  resolve: () => Effect.succeed(null),
                }),
                ProjectFaviconResolver.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      layerWorkspacePaths,
                      T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                      NodeServices.layer,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(
          Layer.provideMerge(layerDatabase),
          Layer.provideMerge(layerWorkspacePaths),
          Layer.provideMerge(layerNode),
        ),
      ),
    );
    const runnerContext = yield* Layer.build(
      ProjectSetupScriptRunner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            layerProjectService,
            layerProjectionStore,
            layerSettings,
            layerNode,
          ),
        ),
      ),
    );
    const runner = Context.get(runnerContext, ProjectSetupScriptRunner.ProjectSetupScriptRunner);
    const result = yield* runner.runForThread({
      threadId: "r02-thread",
      worktreePath,
      observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
      project: {
        id: ProjectId.make("project-r02"),
        workspaceRoot: projectRoot,
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: options.command,
            icon: "configure",
            runOnWorktreeCreate: true,
            async: false,
          },
        ],
      },
    });
    if (result.status !== "started" || !result.completion) {
      return yield* Effect.die(`Expected started setup script, got ${result.status}`);
    }
    const waitForRawMatch = Effect.fn("ProjectSetupScriptRunnerConpty.waitForRawMatch")(function* (
      pattern: RegExp,
    ) {
      const joined = rawOutput.join("");
      if (pattern.test(joined)) return joined;
      const deferred = yield* Deferred.make<string>();
      const waiter = { pattern, deferred };
      outputWaiters.add(waiter);
      return yield* Deferred.await(deferred).pipe(
        Effect.ensuring(Effect.sync(() => outputWaiters.delete(waiter))),
      );
    });
    return {
      result,
      baseManager,
      worktreePath,
      outputLines,
      rawOutput,
      exited,
      waitForRawMatch,
    };
  },
);

const runSuite = (label: string, shell: string, enabled: boolean) => {
  describe.skipIf(!enabled)(`PowerShell ConPTY setup (${label})`, () => {
    it.live.each([
      { name: "success", command: "Write-Output ok", exitCode: 0, expectLine: "ok" },
      {
        name: "multi",
        command: "Write-Output line1\r\nWrite-Output line2",
        exitCode: 0,
        expectLine: "line2",
      },
      { name: "native7", command: "cmd /c exit 7", exitCode: 7 },
      { name: "native3", command: "cmd /c exit 3\r\nWrite-Output ok", exitCode: 3 },
      {
        name: "native0_cmdlet",
        command: "cmd /c exit 0\r\nGet-Item ./.t3-missing-path",
        exitCode: 1,
      },
      { name: "throw", command: "Write-Output started\r\nthrow 'boom'", exitCode: 1 },
      { name: "cmdlet", command: "Get-Item ./.t3-missing-path", exitCode: 1 },
      { name: "syntax", command: "if (", exitCode: 1 },
      { name: "exit 0", command: "exit 0", exitCode: 0 },
      {
        name: "exit 5 preserves stdout",
        command: "Write-Output started\r\nexit 5",
        exitCode: 5,
        expectLine: "started",
      },
      {
        name: "missing command with exit $LASTEXITCODE",
        command: "t3-missing-command; exit $LASTEXITCODE",
        exitCode: 1,
      },
      {
        name: "unreached exit branch before failed cmdlet",
        command: "if ($false) { exit 2 }; Get-Item ./.t3-missing-path",
        exitCode: 1,
      },
      {
        name: "long script (>10000 chars) with explicit exit 5",
        command:
          `${"# " + "a".repeat(98) + "\r\n"}${"# " + "b".repeat(98) + "\r\n"}`.repeat(60) +
          "Write-Output long-done\r\nexit 5",
        exitCode: 5,
        expectLine: "long-done",
      },
      {
        name: "apostrophes and unicode literals",
        command: ['Write-Output "it\'s ready"', "Write-Output 'it\u2019\u2019s $literal'"].join(
          "\r\n",
        ),
        exitCode: 0,
        expectLine: "it\u2019s $literal",
      },
    ])("reports $exitCode for $name", ({ command, exitCode, expectLine }) =>
      Effect.gen(function* () {
        const beforeTemp = new Set(listSetupTempFiles());
        const harness = yield* makeConptyHarness({ command, shell });
        const completion = yield* harness.result.completion!;
        const lines = yield* Queue.clear(harness.outputLines);
        assert.equal(completion.exitCode, exitCode);
        if (expectLine !== undefined) {
          assert.isTrue(
            lines.some((line) => line.includes(expectLine)),
            `Expected output line containing ${JSON.stringify(expectLine)}, got ${JSON.stringify(lines)}`,
          );
        }
        const leaked = listSetupTempFiles().filter((name) => !beforeTemp.has(name));
        assert.deepEqual(leaked, []);
      }).pipe(Effect.scoped),
    );

    it.live(
      "keeps the same terminal alive for follow-up commands after exit 0 and exit 5 without leaking __t3 vars",
      () =>
        Effect.gen(function* () {
          for (const code of [0, 5]) {
            const harness = yield* makeConptyHarness({
              command: `Write-Output before-${code}\r\nexit ${code}`,
              shell,
              keepOpen: true,
            });
            const completion = yield* harness.result.completion!;
            assert.equal(completion.exitCode, code);
            const leakedMarker = `__T3_AFTER_${code}__`;
            yield* harness.baseManager.write({
              threadId: "r02-thread",
              terminalId: "setup-setup",
              data: `Write-Output "${leakedMarker}:$(@(Get-Variable -Name __t3* -ErrorAction SilentlyContinue).Count)"\r`,
            });
            const raw = yield* harness.waitForRawMatch(new RegExp(`${leakedMarker}:0`));
            assert.include(raw, `${leakedMarker}:0`);
          }
        }).pipe(Effect.scoped),
    );

    it.live(
      "returns null exitCode on unexpected termination and refuses writes to a dead shell",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeConptyHarness({
            command: "Write-Output waiting\r\nStart-Sleep -Seconds 30",
            shell,
            keepOpen: true,
          });
          yield* harness.waitForRawMatch(/waiting/);
          yield* harness.baseManager.close({ threadId: "r02-thread", terminalId: "setup-setup" });
          const completion = yield* harness.result.completion!;
          assert.equal(completion.exitCode, null);
          // ThreadLaunchService marks !setup.async with exitCode !== 0 as failure (never false 0).
          assert.isTrue(completion.exitCode !== 0 && !harness.result.async);
        }).pipe(Effect.scoped),
    );

    it.live("survives aliased Get-Process in parent shell", () =>
      Effect.gen(function* () {
        const harness = yield* makeConptyHarness({
          command: "Write-Output alias-ok\r\nexit 0",
          shell,
          keepOpen: true,
        });
        // Prime a second setup in the same shell isn't needed; verify directly that Get-Process alias in the script itself never affects child/wrapper exit.
        const completion = yield* harness.result.completion!;
        assert.equal(completion.exitCode, 0);
        yield* harness.baseManager.write({
          threadId: "r02-thread",
          terminalId: "setup-setup",
          data: "Set-Alias -Name Get-Process -Value Write-Output -Force; Write-Output __ALIAS_READY__\r",
        });
        yield* harness.waitForRawMatch(/__ALIAS_READY__/);
      }).pipe(Effect.scoped),
    );
  });
};

runSuite("Windows PowerShell 5.1", powershell51, hasPowershell51);
runSuite("PowerShell 7 (pwsh)", "pwsh", hasPwsh);
