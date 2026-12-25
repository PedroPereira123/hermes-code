// oxlint-disable effecttsgo/node-builtin-import -- worker threads and Node streams implement the platform spawner boundary.
// oxlint-disable effecttsgo/global-timers -- the taskkill deadline runs outside any Effect fiber, during teardown.
import * as NodeEvents from "node:events";
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { rawAsset } from "../rawAsset.ts";

// Windows runs CreateProcess synchronously on the calling thread, and antivirus or a busy disk can
// hold it for seconds; Linux's spawn waits for chdir and the PATH search, which a hung mount
// stalls. Workers own the children, so only the worker waits.
const MAX_WORKERS = 4;
const MAX_IDLE_WORKERS = 1;
const SHUTDOWN_KILL_TREE_TIMEOUT_MS = 1_000;
// A loaded machine can take seconds to run taskkill; only shutdown needs the short deadline.
const NORMAL_KILL_TREE_TIMEOUT_MS = 5_000;
// How long close() waits for launches still inside CreateProcess to report their process.
const LAUNCH_SETTLE_TIMEOUT_MS = 500;

type ToWorker =
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly options: NodeChildProcess.SpawnOptions;
    }
  | { readonly type: "write"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | { readonly type: "end"; readonly id: number; readonly fd: number }
  | { readonly type: "flow"; readonly id: number; readonly fd: number; readonly paused: boolean }
  | { readonly type: "destroy"; readonly id: number; readonly fd: number }
  | { readonly type: "kill"; readonly id: number; readonly signal: NodeJS.Signals | number }
  | { readonly type: "shutdown"; readonly preserveIds: ReadonlyArray<number> };

interface SerializedError {
  readonly message: string;
  readonly [key: string]: unknown;
}

type FromWorker =
  | { readonly type: "spawn"; readonly id: number; readonly pid: number | undefined }
  | { readonly type: "error"; readonly id: number; readonly error: SerializedError }
  | { readonly type: "data"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | {
      readonly type: "written";
      readonly id: number;
      readonly fd: number;
      readonly error?: SerializedError;
    }
  | { readonly type: "eof"; readonly id: number; readonly fd: number }
  | { readonly type: "finished"; readonly id: number; readonly fd: number }
  | {
      readonly type: "stream-error";
      readonly id: number;
      readonly fd: number;
      readonly error: SerializedError;
    }
  | {
      readonly type: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly type: "close"; readonly id: number };

// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another worker launches meanwhile inherits them and holds the first child's output open. Every
// pool's workers take this lock around spawn(); it holds the owning worker's threadId.
const windowsSpawnLock = new Int32Array(new SharedArrayBuffer(4));

const workerSource = rawAsset("process/spawn.raw.cjs");

const toError = (serialized: SerializedError) =>
  Object.assign(new Error(serialized.message), serialized);

const toBuffer = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

const stdioOf = ({ stdio: io }: NodeChildProcess.SpawnOptions) =>
  typeof io === "string" || io === undefined ? [io ?? "pipe", io ?? "pipe", io ?? "pipe"] : io;

const killPid = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

/** Ends a process tree from this thread, for shutdown: no launcher thread and no spawn lock. */
const killTreeDirect = (pid: number, timeoutMs = SHUTDOWN_KILL_TREE_TIMEOUT_MS): Promise<void> =>
  new Promise((resolve) => {
    if (HostProcess.Platform.defaultValue() !== "win32") {
      killPid(pid);
      resolve();
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (killed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!killed) killPid(pid);
      resolve();
    };
    try {
      const killer = NodeChildProcess.spawn(
        windowsSystem32Path(process.env, "taskkill.exe"),
        ["/pid", String(pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.on("error", () => finish(false)).on("exit", (code) => finish(code === 0));
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
    } catch {
      finish(false);
    }
  });

export const killTreeDirectForTest = killTreeDirect;

/** What a child needs from the thread that owns it. */
interface ChildHost {
  readonly closed: boolean;
  readonly pool: SpawnWorkerPool;
  post(message: ToWorker, transfer?: ReadonlyArray<ArrayBuffer>): void;
  syncRef(): void;
}

class WorkerChild
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: NodeStream.Writable | null = null;
  stdout: NodeStream.Readable | null = null;
  stderr: NodeStream.Readable | null = null;
  readonly stdio: Array<NodeStream.Readable | NodeStream.Writable | null | undefined> = [];
  referenced = true;
  killed = false;
  spawned = false;
  exited = false;
  killsTree = false;
  readonly #writes = new Map<number, Array<(error?: Error | null) => void>>();
  readonly #finals = new Map<number, (error?: Error | null) => void>();
  readonly #paused = new Set<number>();

  readonly worker: ChildHost;
  readonly id: number;

  constructor(worker: ChildHost, id: number, stdio: ReadonlyArray<unknown>) {
    super();
    this.worker = worker;
    this.id = id;
    stdio.forEach((option, fd) => {
      if (option !== "pipe" && option !== "overlapped") return;
      const stream = this.#relay(fd);
      this.stdio[fd] = stream;
      if (fd === 0) this.stdin = stream as NodeStream.Writable;
      else if (fd === 1) this.stdout = stream as NodeStream.Readable;
      else if (fd === 2) this.stderr = stream as NodeStream.Readable;
    });
  }

  #relay(fd: number): NodeStream.Readable | NodeStream.Writable {
    const read = () => {
      if (this.#paused.delete(fd))
        this.worker.post({ type: "flow", id: this.id, fd, paused: false });
    };
    const write = (
      chunk: Buffer,
      _encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ) => {
      if (this.worker.closed) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        return;
      }
      const pending = this.#writes.get(fd) ?? [];
      pending.push(callback);
      this.#writes.set(fd, pending);
      const data = new Uint8Array(chunk);
      this.worker.post({ type: "write", id: this.id, fd, data }, [data.buffer]);
    };
    const final = (callback: (error?: Error | null) => void) => {
      this.#finals.set(fd, callback);
      this.worker.post({ type: "end", id: this.id, fd });
    };
    // A caller that destroys its end closes the child pipe, as it would with a real pipe.
    const destroy = (error: Error | null, callback: (error?: Error | null) => void) => {
      if (!this.exited) this.worker.post({ type: "destroy", id: this.id, fd });
      callback(error);
    };
    if (fd === 0) return new NodeStream.Writable({ write, final, destroy });
    if (fd <= 2) return new NodeStream.Readable({ read, destroy });
    return new NodeStream.Duplex({ read, write, final, destroy, allowHalfOpen: true });
  }

  onData(fd: number, data: Uint8Array): void {
    const stream = this.stdio[fd];
    if (!stream || !("push" in stream)) return;
    if (!stream.push(toBuffer(data)) && !this.#paused.has(fd)) {
      this.#paused.add(fd);
      this.worker.post({ type: "flow", id: this.id, fd, paused: true });
    }
  }

  onEof(fd: number): void {
    const stream = this.stdio[fd];
    if (stream && "push" in stream) stream.push(null);
  }

  onFinished(fd: number): void {
    const callback = this.#finals.get(fd);
    this.#finals.delete(fd);
    callback?.();
  }

  onWritten(fd: number, error: SerializedError | undefined): void {
    const callback = this.#writes.get(fd)?.shift();
    callback?.(error === undefined ? null : toError(error));
  }

  onStreamError(fd: number, error: SerializedError): void {
    this.stdio[fd]?.destroy(toError(error));
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.exited) return false;
    this.killed = true;
    if (this.killsTree && this.pid !== undefined) this.worker.pool.killTree(this.pid, () => {});
    else this.worker.post({ type: "kill", id: this.id, signal });
    return true;
  }

  ref(): void {
    this.referenced = true;
    this.worker.syncRef();
  }

  unref(): void {
    this.referenced = false;
    this.worker.syncRef();
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signalCode = signal;
    // Node destroys stdin on exit; the Effect sink may already have removed its error listener.
    this.stdin?.on("error", () => {});
    this.stdin?.destroy();
    this.emit("exit", code, signal);
  }

  /** Ends this child's tree during shutdown and reports it as killed. */
  async terminate(): Promise<void> {
    if (this.pid !== undefined) await killTreeDirect(this.pid);
    this.killed = true;
    this.exit(null, "SIGKILL");
    this.abandon();
  }

  /** The worker is gone: end output so readers finish, and let the exit report the kill. */
  abandon(): void {
    // Not destroy(error): Effect leaves an unread stderr's pipe without an error listener.
    for (const stream of this.stdio) {
      if (stream && "push" in stream && !stream.readableEnded) stream.push(null);
      else if (stream && !("push" in stream)) stream.destroy();
    }
  }
}

// An unreferenced child without pipes, such as an opened editor, cannot block and keeps running.
const isPreserved = (child: WorkerChild) => !child.referenced && !child.stdio.some(Boolean);

class SpawnWorker implements ChildHost {
  readonly worker: NodeWorkerThreads.Worker;
  readonly children = new Map<number, WorkerChild>();
  readonly pool: SpawnWorkerPool;
  /** Node sets `worker.threadId` to -1 once the thread exits, so keep the id the lock holds. */
  readonly threadId: number;
  /** Launches sent but not yet answered; the worker is inside CreateProcess for one of them. */
  launching = 0;
  closed = false;

  constructor(pool: SpawnWorkerPool) {
    this.pool = pool;
    this.worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: { lock: pool.platform === "win32" ? windowsSpawnLock : undefined },
    });
    this.threadId = this.worker.threadId;
    this.worker.on("message", (message: FromWorker) => this.onMessage(message));
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", () => this.fail(new Error("The process launcher thread exited.")));
    this.worker.unref();
  }

  post(message: ToWorker, transfer?: ReadonlyArray<ArrayBuffer>): void {
    if (!this.closed) this.worker.postMessage(message, transfer);
  }

  spawn(
    id: number,
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ): WorkerChild {
    const stdio = stdioOf(options);
    const child = new WorkerChild(this, id, stdio);
    // An AbortSignal cannot cross to the worker, so this thread kills on abort as Node would.
    const { signal, ...rest } = options;
    if (signal !== undefined) {
      const abort = () => child.kill();
      if (signal.aborted) queueMicrotask(abort);
      else {
        signal.addEventListener("abort", abort, { once: true });
        child.once("exit", () => signal.removeEventListener("abort", abort));
      }
    }
    this.children.set(id, child);
    this.launching++;
    this.syncRef();
    this.post({
      type: "spawn",
      id,
      command,
      args: [...args],
      // A worker's process.env is a copy from when it started; children get the server's current one.
      options: { ...rest, stdio, env: rest.env ?? { ...process.env } },
    });
    return child;
  }

  syncRef(): void {
    if (this.closed) return;
    const referenced =
      this.launching > 0 || [...this.children.values()].some((child) => child.referenced);
    if (referenced) this.worker.ref();
    else this.worker.unref();
  }

  onMessage(message: FromWorker): void {
    const child = this.children.get(message.id);
    if (child === undefined) return;
    switch (message.type) {
      case "spawn":
        this.launching--;
        child.spawned = true;
        child.pid = message.pid;
        child.emit("spawn");
        // Launched while the pool was closing: nothing else will end it.
        if (this.pool.isClosed && !isPreserved(child)) this.pool.terminateLate(child);
        break;
      case "error":
        if (!child.spawned) {
          this.launching--;
          child.exited = true;
          this.release(child);
        }
        child.emit("error", toError(message.error));
        break;
      case "data":
        child.onData(message.fd, message.data);
        break;
      case "written":
        child.onWritten(message.fd, message.error);
        break;
      case "eof":
        child.onEof(message.fd);
        break;
      case "finished":
        child.onFinished(message.fd);
        break;
      case "stream-error":
        child.onStreamError(message.fd, message.error);
        break;
      case "exit":
        child.exit(message.code, message.signal);
        break;
      case "close":
        child.emit("close", child.exitCode, child.signalCode);
        this.release(child);
        break;
    }
  }

  release(child: WorkerChild): void {
    this.children.delete(child.id);
    this.syncRef();
    this.pool.release(this);
  }

  fail(error: Error): void {
    if (this.closed) return;
    void this.close();
    for (const child of this.children.values()) {
      if (child.exited) {
        child.abandon();
        continue;
      }
      if (!child.spawned) {
        child.exited = true;
        child.emit("error", error);
        continue;
      }
      // The worker owned the only handle, so try to end the whole tree before reporting the exit.
      const finish = () => {
        child.exit(null, "SIGKILL");
        child.abandon();
      };
      if (child.pid === undefined) finish();
      else this.pool.killTree(child.pid, finish);
    }
    this.children.clear();
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.pool.workers.delete(this);
    return this.worker
      .terminate()
      .catch(() => 0)
      .then(() => {
        // The thread may have died holding the lock, or between its unlock and notify, or after
        // a notify woke it: free the lock and wake every waiter so none sleeps on a free lock.
        Atomics.compareExchange(windowsSpawnLock, 0, this.threadId, 0);
        Atomics.notify(windowsSpawnLock, 0);
      });
  }
}

class SpawnWorkerPool {
  readonly workers = new Set<SpawnWorker>();
  readonly platform: NodeJS.Platform;
  #nextId = 0;
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #pendingTerminates = new Set<Promise<void>>();

  constructor(platform: NodeJS.Platform) {
    this.platform = platform;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  readonly spawn = (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => {
    if (this.#closed) return this.#refuse(options);
    const workers = [...this.workers];
    // A worker inside CreateProcess cannot start another launch until it returns.
    const worker =
      workers.find((candidate) => candidate.launching === 0) ??
      (workers.length < MAX_WORKERS
        ? this.#add()
        : workers.reduce((best, candidate) =>
            candidate.launching < best.launching ? candidate : best,
          ));
    return worker.spawn(++this.#nextId, command, args, options);
  };

  /** A launch after close starts no thread or process; it fails as an aborted one would. */
  #refuse(options: NodeChildProcess.SpawnOptions): WorkerChild {
    const host: ChildHost = { closed: true, pool: this, post: () => {}, syncRef: () => {} };
    const child = new WorkerChild(host, ++this.#nextId, stdioOf(options));
    child.exited = true;
    child.killed = true;
    child.stdin?.on("error", () => {});
    child.abandon();
    // A caller that only reads the streams must not turn the refusal into an uncaught error.
    child.on("error", () => {});
    queueMicrotask(() => {
      child.emit(
        "error",
        Object.assign(new Error("SpawnWorkerPool is closed."), { code: "ECANCELED" }),
      );
      child.emit("close", null, null);
    });
    return child;
  }

  killTree(pid: number, done: () => void): void {
    if (this.#closed) {
      void killTreeDirect(pid).then(done);
      return;
    }
    if (this.platform !== "win32") {
      killPid(pid);
      done();
      return;
    }
    let settled = false;
    const finish = (killed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // As Effect's own kill does when taskkill fails, end at least the direct child.
      if (!killed) killPid(pid);
      done();
    };
    const timer = setTimeout(() => finish(false), NORMAL_KILL_TREE_TIMEOUT_MS);
    timer.unref();
    this.spawn(
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/pid", String(pid), "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    )
      .on("error", () => finish(false))
      .on("exit", (code) => finish(code === 0));
  }

  #add(): SpawnWorker {
    const worker = new SpawnWorker(this);
    this.workers.add(worker);
    return worker;
  }

  release(worker: SpawnWorker): void {
    if (worker.children.size > 0 || worker.launching > 0) return;
    const idle = [...this.workers].filter(
      (candidate) => candidate.children.size === 0 && candidate.launching === 0,
    );
    if (idle.length > MAX_IDLE_WORKERS) void worker.close();
  }

  /** Ends a child whose launch was only answered once the pool was closing. */
  terminateLate(child: WorkerChild): void {
    const pending: Promise<void> = child
      .terminate()
      .finally(() => this.#pendingTerminates.delete(pending));
    this.#pendingTerminates.add(pending);
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    this.#closed = true;
    // A launch still in flight has no pid here, so only its worker can end it. A child with a pid
    // is left to the tree kill below: ending it first would orphan its grandchildren.
    for (const worker of this.workers) {
      const children = [...worker.children.values()];
      const preserveIds = children
        .filter((child) => child.pid !== undefined || isPreserved(child))
        .map((child) => child.id);
      if (worker.launching > 0 || preserveIds.length < children.length)
        worker.post({ type: "shutdown", preserveIds });
    }
    const deadline = performance.now() + LAUNCH_SETTLE_TIMEOUT_MS;
    while ([...this.workers].some((w) => w.launching > 0) && performance.now() < deadline)
      await NodeTimersPromises.setTimeout(10);
    // Children end first: a thread ending an unread stdin pipe blocks in FlushFileBuffers on
    // Windows until the reader is gone, which holds up its termination and the process's exit.
    const live = [...this.workers]
      .flatMap((worker) => [...worker.children.values()])
      .filter((child) => !child.exited && child.pid !== undefined && !isPreserved(child));
    await Promise.all([...live.map((child) => child.terminate()), ...this.#pendingTerminates]);
    await Promise.all([...this.workers].map((worker) => worker.close()));
  }
}

export const makePoolForTest = (platform: NodeJS.Platform) => new SpawnWorkerPool(platform);

let sharedPool: SpawnWorkerPool | undefined;

/** A piped `child_process.spawn` for Windows launches outside Effect's spawner. */
export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
) => {
  const child = (sharedPool ??= new SpawnWorkerPool("win32")).spawn(command, args, {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Windows has no process groups: ending only the CLI leaves its background shells running.
  child.killsTree = true;
  return child as WorkerChild & {
    readonly stdin: NodeStream.Writable;
    readonly stdout: NodeStream.Readable;
    readonly stderr: NodeStream.Readable;
  };
};

/** Ends the direct launches' children at shutdown; later `spawnPiped` calls fail. */
export const closeSharedPool = (): Promise<void> =>
  (sharedPool ??= new SpawnWorkerPool("win32")).close();

export const resetSharedPoolForTest = async (): Promise<void> => {
  await sharedPool?.close();
  sharedPool = undefined;
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const pool = yield* Effect.acquireRelease(
      Effect.sync(() => new SpawnWorkerPool(platform)),
      (pool) => Effect.promise(() => pool.close()),
    );
    return NodeChildProcessSpawner.layerWithSpawn(pool.spawn);
  }),
);

/** Workers on Windows, and on Linux where `NonBlockingSpawner` has no GNU `env -C` to use. */
export const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return layer;
    if (platform === "linux" && !(yield* Effect.promise(supportsEnvChdir))) return layer;
    return NodeChildProcessSpawner.layer;
  }),
).pipe(Layer.provide(NodeServices.layer));
