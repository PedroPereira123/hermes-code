// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- fixtures need real temp paths and the live environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SpawnWorker from "./SpawnWorker.ts";

const layer = SpawnWorker.layer.pipe(Layer.provide(NodeServices.layer));
const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);
const node = (script: string, args: ReadonlyArray<string> = [], options = {}) =>
  ChildProcess.make(process.execPath, ["-e", script, ...args], options);
const notWindows = HostProcess.Platform.defaultValue() !== "win32";
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const end = (pid: number | undefined) => {
  if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
};

describe("SpawnWorker", () => {
  it.live("preserves stdin, large output, env, cwd, literal args and additional descriptors", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const literal = "quote' \" $HOME; * & %PATH%";
      const cwd = NodeOS.tmpdir();
      const script = `
        const fs = require('node:fs');
        const input = fs.readFileSync(0, 'utf8');
        fs.writeSync(1, JSON.stringify([input, process.cwd(), process.env.SPAWN_WORKER_TEST, process.argv[1]]) + '\\n');
        fs.writeSync(1, 'a'.repeat(1024 * 1024));
        fs.writeSync(2, 'b'.repeat(1024 * 1024));
      `;
      for (let i = 0; i < 3; i++) {
        const child = yield* spawner.spawn(
          node(script, [literal], {
            cwd,
            env: { SPAWN_WORKER_TEST: "inherited value" },
            extendEnv: true,
            stdin: Stream.encodeText(Stream.make("stdin value")),
          }),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [text(child.stdout), text(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        expect(stdout).toBe(
          JSON.stringify(["stdin value", NodePath.resolve(cwd), "inherited value", literal]) +
            "\n" +
            "a".repeat(1024 * 1024),
        );
        expect(stderr).toBe("b".repeat(1024 * 1024));
        expect(code).toBe(0);
      }
      // The launcher threads already exist, so this needs the server's environment at launch time.
      process.env.SPAWN_WORKER_LATE = "set after start";
      yield* Effect.gen(function* () {
        const late = yield* spawner.spawn(
          node("process.stdout.write(process.env.SPAWN_WORKER_LATE)"),
        );
        expect(yield* text(late.stdout)).toBe("set after start");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete process.env.SPAWN_WORKER_LATE;
          }),
        ),
      );
      const extra = yield* spawner.spawn(
        node("require('node:fs').writeSync(3, 'fd3 value')", [], {
          additionalFds: { fd3: { type: "output" } },
        }),
      );
      const [fd3, extraCode] = yield* Effect.all([text(extra.getOutputFd(3)), extra.exitCode], {
        concurrency: "unbounded",
      });
      expect(fd3).toBe("fd3 value");
      expect(extraCode).toBe(0);
      const reader = yield* spawner.spawn(
        node("process.stdin.on('end', () => process.stdout.write('eof')).resume()"),
      );
      yield* Stream.fail("abandoned input").pipe(Stream.run(reader.stdin), Effect.ignore);
      expect(yield* text(reader.stdout)).toBe("eof");
      const pipeline = node("process.stdout.write('piped')").pipe(
        ChildProcess.pipeTo(
          node("process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()))"),
        ),
      );
      const piped = yield* spawner.spawn(pipeline);
      expect(yield* text(piped.stdout)).toBe("PIPED");
      expect(yield* piped.exitCode).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports launch errors and exit codes, and keeps launching after either", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missing = yield* spawner
        .spawn(ChildProcess.make("t3-missing-command-25245"))
        .pipe(Effect.result);
      expect(Result.isFailure(missing)).toBe(true);
      if (Result.isFailure(missing)) expect(missing.failure.reason._tag).toBe("NotFound");
      const failed = yield* spawner.spawn(node("process.exit(23)"));
      expect(yield* failed.exitCode).toBe(23);
      const healthy = yield* spawner.spawn(node("process.stdout.write('ok')"));
      expect(yield* text(healthy.stdout)).toBe("ok");
      expect(yield* healthy.exitCode).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a short child's output ends while a sibling launched beside it still runs", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const untilStdin =
        "process.stdout.write('ready');process.stdin.once('data',()=>process.exit(0))";
      // Workers that own a child stay alive, as beside a running agent, so each round's two
      // launches land on two warm workers at once.
      yield* Effect.all(
        Array.from({ length: 4 }, () =>
          Effect.gen(function* () {
            const holder = yield* spawner.spawn(node(untilStdin));
            expect(yield* holder.stdout.pipe(Stream.take(1), text)).toBe("ready");
          }),
        ),
        { concurrency: "unbounded" },
      );
      for (let round = 0; round < 20; round++) {
        const [sibling, output] = yield* Effect.all(
          [
            spawner.spawn(node(untilStdin, [], { stdin: { stream: Stream.never } })),
            spawner
              .spawn(node("process.stdout.write('ok')"))
              .pipe(Effect.flatMap((child) => text(child.stdout))),
          ],
          { concurrency: "unbounded" },
        );
        expect(output).toBe("ok");
        expect(yield* sibling.isRunning).toBe(true);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("kills running commands, detached or not, and on scope interruption", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const detached of [true, false]) {
        const child = yield* spawner.spawn(
          node("process.stdout.write(String(process.pid));process.stdin.resume()", [], {
            detached,
          }),
        );
        const pid = yield* child.stdout.pipe(Stream.take(1), text);
        expect(Number(pid)).toBe(child.pid);
        yield* child.kill();
        expect(yield* child.isRunning).toBe(false);
      }
      const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      const running = yield* Effect.gen(function* () {
        const scoped = yield* spawner.spawn(node("process.stdin.resume()"));
        yield* Deferred.succeed(started, scoped);
        return yield* Effect.never;
      }).pipe(Effect.scoped, Effect.forkChild);
      const scoped = yield* Deferred.await(started);
      yield* Fiber.interrupt(running);
      expect(yield* scoped.isRunning).toBe(false);
      // Direct callers such as the Claude adapter pass an AbortSignal, which cannot cross to a worker.
      const direct = SpawnWorker.spawnPiped(process.execPath, ["-e", "process.stdin.resume()"], {
        signal: AbortSignal.abort(),
      });
      const exited = new Promise((resolve) => direct.once("exit", () => resolve(direct.killed)));
      expect(yield* Effect.promise(() => exited)).toBe(true);
      // Windows has no process groups. Node ends a non-detached grandchild with its parent, but a
      // detached one, like a CLI's background shell, outlives it unless the kill ends the tree.
      if (HostProcess.Platform.defaultValue() === "win32") {
        const cli = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(c.pid));process.stdin.resume()",
          ],
          {},
        );
        const grandchild = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) =>
              cli.stdout.once("data", (pid) => resolve(Number(String(pid)))),
            ),
        );
        const cliExited = new Promise((resolve) => cli.once("exit", resolve));
        cli.kill();
        yield* Effect.promise(() => cliExited);
        const survived = (() => {
          try {
            return process.kill(grandchild, 0);
          } catch {
            return false;
          }
        })();
        if (survived) process.kill(grandchild);
        expect(survived).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // A CLI that has not read its stdin blocks its launcher thread in FlushFileBuffers once the pipe ends.
  it.live.skipIf(notWindows)(
    "closing the shared pool ends an unread-stdin CLI, its tree and later launches",
    () =>
      Effect.promise(async () => {
        const cli = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(c.pid));setTimeout(()=>{},8000)",
          ],
          {},
        );
        let grandchild: number | undefined;
        try {
          grandchild = await new Promise<number>((resolve) =>
            cli.stdout.once("data", (pid) => resolve(Number(String(pid)))),
          );
          cli.stdin.write("unread");
          cli.stdin.end();
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the pipe's blocked flush reports no event.
          await NodeTimersPromises.setTimeout(250);
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the close latency of real processes is the subject.
          const started = performance.now();
          await SpawnWorker.closeSharedPool();
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- as above.
          expect(performance.now() - started).toBeLessThan(1_500);
          expect(isAlive(cli.pid!)).toBe(false);
          expect(isAlive(grandchild)).toBe(false);
          const late = SpawnWorker.spawnPiped(process.execPath, ["-e", ""], {});
          late.stderr.resume();
          const events: Array<unknown> = [];
          late.on("error", (error: NodeJS.ErrnoException) => events.push(error.code));
          await new Promise<void>((resolve) =>
            late.once("close", (code, signal) => {
              events.push([code, signal]);
              resolve();
            }),
          );
          expect(events).toEqual(["ECANCELED", [null, null]]);
          expect(late.pid).toBeUndefined();
        } finally {
          end(cli.pid);
          end(grandchild);
          await SpawnWorker.resetSharedPoolForTest();
        }
      }),
  );

  it.live.skipIf(notWindows)(
    "a process exits promptly after closing the shared pool over an unread-stdin CLI",
    () =>
      Effect.promise(async () => {
        // CommonJS: under --input-type=module the pool's eval workers would load as ES modules.
        const script = `
          (async () => {
          const SpawnWorker = await import(${JSON.stringify(new URL("./SpawnWorker.ts", import.meta.url).href)});
          const started = Date.now();
          const cli = SpawnWorker.spawnPiped(process.execPath, ["-e", "process.stdout.write('ready');setTimeout(()=>{},8000)"], {});
          cli.stdout.once("data", () => {
            cli.stdin.write("unread");
            cli.stdin.end();
            setTimeout(async () => {
              await SpawnWorker.closeSharedPool();
              process.stdout.write(JSON.stringify({ pid: cli.pid, started, exiting: Date.now() }));
              process.exit(0);
            }, 250);
          });
          })();
        `;
        const child = NodeChildProcess.spawn(process.execPath, ["-e", script], {
          stdio: ["ignore", "pipe", "inherit"],
          windowsHide: true,
        });
        let output = "";
        child.stdout.on("data", (chunk) => (output += String(chunk)));
        const [code, closed] = await new Promise<[number | null, number]>((resolve) =>
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests, effecttsgo/global-date -- compared with the child process's own clock.
          child.once("close", (exitCode) => resolve([exitCode, Date.now()])),
        );
        const report = JSON.parse(output) as { pid: number; started: number; exiting: number };
        try {
          expect(code).toBe(0);
          const timing = { exitToClose: closed - report.exiting, total: closed - report.started };
          expect(timing.exitToClose, JSON.stringify(timing)).toBeLessThan(500);
          expect(timing.total, JSON.stringify(timing)).toBeLessThan(2_000);
          expect(isAlive(report.pid)).toBe(false);
        } finally {
          end(report.pid);
        }
      }),
  );

  it.live.skipIf(notWindows)(
    "closing the shared pool ends a child that is still launching, without an orphan",
    () =>
      Effect.promise(async () => {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-launching-"));
        const marker = NodePath.join(directory, "pid");
        // A booted launcher thread creates the process as soon as the message arrives.
        const warm = SpawnWorker.spawnPiped(process.execPath, ["-e", ""], {});
        warm.stdout.resume();
        warm.stderr.resume();
        await new Promise((resolve) => warm.once("close", resolve));
        const cli = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},8000)",
            marker,
          ],
          {},
        );
        const written = () =>
          NodeFS.existsSync(marker) ? Number(NodeFS.readFileSync(marker, "utf8")) : undefined;
        try {
          let exited = false;
          cli.once("exit", () => (exited = true));
          cli.stdin.write("unread");
          cli.stdin.end();
          expect(cli.pid).toBeUndefined();
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the close latency of real processes is the subject.
          const started = performance.now();
          await SpawnWorker.closeSharedPool();
          // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- as above.
          const elapsed = performance.now() - started;
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- an orphan needs time to report its pid.
          await NodeTimersPromises.setTimeout(750);
          const pid = cli.pid ?? written();
          const orphan = pid !== undefined && isAlive(pid);
          expect({ fast: elapsed < 2_000, exited, orphan }).toEqual({
            fast: true,
            exited: true,
            orphan: false,
          });
        } finally {
          end(cli.pid);
          end(written());
          await SpawnWorker.resetSharedPoolForTest();
          NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
        }
      }),
  );

  it.live("closing a pool leaves an unref'ed child without pipes running", () => {
    let pid: number | undefined;
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        node("setTimeout(()=>{},8000)", [], {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      pid = child.pid;
      yield* Effect.asVoid(child.unref);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      // The layer is released by now, so its pool has closed.
      Effect.andThen(Effect.sync(() => expect(isAlive(pid!)).toBe(true))),
      Effect.ensuring(Effect.sync(() => end(pid))),
    );
  });

  it.live.each([
    { unref: true, title: "preserves an unref'ed" },
    { unref: false, title: "ends a referenced" },
  ])("closing a pool $title child without pipes that is still launching", ({ unref }) =>
    Effect.promise(async () => {
      const pool = SpawnWorker.makePoolForTest(HostProcess.Platform.defaultValue());
      let pid: number | undefined;
      try {
        // A booted launcher thread creates the process as soon as the message arrives.
        const warm = pool.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        await new Promise((resolve) => warm.once("close", resolve));
        const child = pool.spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        const spawned = new Promise<void>((resolve) => child.once("spawn", () => resolve()));
        if (unref) child.unref();
        expect(child.pid).toBeUndefined();
        await pool.close();
        await spawned;
        pid = child.pid!;
        expect(isAlive(pid)).toBe(unref);
      } finally {
        end(pid);
        await pool.close();
      }
    }),
  );

  it.live.skipIf(notWindows)("a tree kill that misses its deadline ends the process itself", () =>
    Effect.promise(async () => {
      const target = NodeChildProcess.spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const exited = new Promise((resolve) => target.once("exit", resolve));
      const kill = vi.spyOn(process, "kill");
      try {
        await SpawnWorker.killTreeDirectForTest(target.pid!, 1);
        expect(kill).toHaveBeenCalledWith(target.pid, "SIGKILL");
        await exited;
        expect(isAlive(target.pid!)).toBe(false);
      } finally {
        kill.mockRestore();
        end(target.pid);
      }
    }),
  );
});
