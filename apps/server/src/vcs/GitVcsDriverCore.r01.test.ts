// oxlint-disable effecttsgo/node-builtin-import -- disposable Git repositories, including real Windows junctions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { disconnect, git } from "../../testkit/OfflineWorktree.ts";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import type { GitVcsDriver } from "./GitVcsDriver.ts";

const services = ServerConfig.layerTest(process.cwd(), { prefix: "r01-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function repo() {
  const root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "r01-")),
  );
  const cwd = NodePath.join(root, "repo");
  NodeFS.mkdirSync(cwd);
  git(cwd, "init", "-b", "main");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
  const add = (name: string) => {
    const target = NodePath.join(root, name);
    git(cwd, "worktree", "add", "-b", name, target);
    return target;
  };
  return { root, cwd, add };
}

function check<E>(
  name: string,
  test: (
    input: ReturnType<typeof repo> & { driver: GitVcsDriver["Service"] },
  ) => Effect.Effect<void, E>,
  denied = false,
) {
  it.live(name, () =>
    Effect.gen(function* () {
      const fixture = repo();
      return yield* Effect.gen(function* () {
        const io = yield* FileSystem.FileSystem;
        const blocked = NodePath.join(fixture.root, "blocked");
        const deny = Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "lstat",
            cause: Object.assign(new Error("EACCES"), { code: "EACCES" }),
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            denied
              ? {
                  ...io,
                  stat: (p) => (p === blocked ? deny : io.stat(p)),
                  lstat: (p) => (p === blocked ? deny : io.lstat(p)),
                  exists: (p) => (p === blocked ? deny : io.exists(p)),
                  realPath: (p) => (p === blocked ? deny : io.realPath(p)),
                }
              : io,
          ),
        );
        yield* test({ ...fixture, driver });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 3 });
          }),
        ),
      );
    }).pipe(Effect.provide(services), Effect.scoped),
  );
}

const fails = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.isFailure(effect).pipe(Effect.map(assert.isTrue));

check(
  "releases only the named deleted checkout and handles an unregistered retry",
  ({ root, cwd, add, driver }) =>
    Effect.gen(function* () {
      const target = add("gone");
      const sibling = add("sibling");
      NodeFS.rmSync(target, { recursive: true });
      const reconnect = disconnect(sibling);
      yield* driver.removeWorktree({ cwd, path: NodePath.join(root, "never-registered") });
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/gone");
      yield* driver.pruneWorktrees({ cwd, path: target });
      yield* driver.removeWorktree({ cwd, path: target });
      assert.notInclude(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/gone");
      reconnect();
    }),
);

for (const action of ["removeWorktree", "pruneWorktrees"] as const) {
  check(
    action + " preserves its own offline staged index even on a reachable parent",
    ({ cwd, add, driver }) =>
      Effect.gen(function* () {
        const target = add("staged");
        const reconnect = disconnect(target);
        yield* fails(driver[action]({ cwd, path: target }));
        assert.deepEqual(yield* driver.listWorktreePaths(cwd), [cwd]);
        reconnect();
      }),
  );
  check(action + " refuses an inaccessible parent", ({ cwd, root, driver }) =>
    Effect.gen(function* () {
      const parent = NodePath.join(root, "volume");
      const target = NodePath.join(parent, "offline");
      git(cwd, "worktree", "add", "-b", "offline", target);
      NodeFS.renameSync(parent, parent + "-detached");
      yield* fails(driver[action]({ cwd, path: target }));
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/offline");
    }),
  );
  check(
    action + " never treats EACCES as already gone",
    ({ cwd, add, driver }) =>
      Effect.gen(function* () {
        const target = add("blocked");
        NodeFS.renameSync(target, target + "-aside");
        yield* fails(driver[action]({ cwd, path: target }));
        assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/blocked");
      }),
    true,
  );
}

check(
  "refuses to recreate on a disconnected volume before creating a branch",
  ({ cwd, root, driver }) =>
    Effect.gen(function* () {
      const destination = NodePath.join(root, "blocked");
      let created = false;
      yield* fails(
        driver.createWorktree(
          { cwd, path: destination, refName: "main", newRefName: "unsafe" },
          {
            progress: {
              onBranchCreated: () =>
                Effect.sync(() => {
                  created = true;
                }),
            },
          },
        ),
      );
      assert.isFalse(created);
      assert.notInclude(git(cwd, "show-ref"), "unsafe");
      assert.isFalse(NodeFS.existsSync(destination));
    }),
  true,
);

check(
  "refuses a populated directory with no gitfile and never forgets it",
  ({ cwd, add, driver }) =>
    Effect.gen(function* () {
      const target = add("inconsistent");
      NodeFS.renameSync(NodePath.join(target, ".git"), NodePath.join(target, "keep"));
      yield* fails(driver.pruneWorktrees({ cwd, path: target }));
      yield* fails(driver.removeWorktree({ cwd, path: target, force: true }));
      assert.isTrue(NodeFS.existsSync(NodePath.join(target, "keep")));
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/inconsistent");
    }),
);

check("protects connected dirty checkouts and custom and creation locks", ({ cwd, add, driver }) =>
  Effect.gen(function* () {
    const target = add("dirty");
    const file = NodePath.join(target, "file");
    NodeFS.writeFileSync(file, "new");
    yield* fails(driver.removeWorktree({ cwd, path: target }));
    git(target, "add", ".");
    yield* fails(driver.removeWorktree({ cwd, path: target }));
    NodeFS.writeFileSync(file, "unstaged");
    yield* fails(driver.removeWorktree({ cwd, path: target }));
    assert.equal(git(target, "show", ":file"), "new");
    for (const reason of ["custom", "t3-create-12345678-1234-4123-8123-123456789abc"]) {
      const locked = add(reason);
      git(cwd, "worktree", "lock", "--reason", reason, locked);
      NodeFS.renameSync(locked, locked + "-away");
      yield* fails(driver.removeWorktree({ cwd, path: locked, force: true }));
      yield* fails(driver.pruneWorktrees({ cwd, path: locked }));
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "locked " + reason);
    }
  }),
);

check(
  "concurrent sibling releases respect relative gitdir and Windows spelling",
  ({ cwd, add, driver }) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      git(cwd, "config", "worktree.useRelativePaths", "true");
      const targets = [add("first"), add("second")];
      const sibling = add("third");
      const admin = git(targets[0]!, "rev-parse", "--absolute-git-dir");
      assert.isFalse(
        NodePath.isAbsolute(NodeFS.readFileSync(NodePath.join(admin, "gitdir"), "utf8").trim()),
      );
      const reconnect = disconnect(sibling);
      for (const target of targets) NodeFS.rmSync(target, { recursive: true });
      yield* Effect.forEach(
        targets,
        (target) =>
          driver.pruneWorktrees({
            cwd,
            path: platform === "win32" ? target.toUpperCase().replaceAll("\\", "/") : target,
          }),
        { concurrency: "unbounded", discard: true },
      );
      const list = git(cwd, "worktree", "list", "--porcelain");
      assert.notInclude(list, "refs/heads/first");
      assert.notInclude(list, "refs/heads/second");
      reconnect();
    }),
);

check(
  "never deletes the checkout through a junction or the main checkout",
  ({ cwd, root, add, driver }) =>
    Effect.gen(function* () {
      const target = add("linked");
      const alias = NodePath.join(root, "alias");
      NodeFS.symlinkSync(target, alias, "junction");
      yield* fails(driver.removeWorktree({ cwd, path: alias, force: true }));
      yield* fails(driver.pruneWorktrees({ cwd, path: cwd }));
      assert.isTrue(NodeFS.existsSync(NodePath.join(target, ".git")));
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/linked");
    }),
);

check(
  "never creates a branch at a registered offline path or clears its leftover files",
  ({ cwd, add, driver }) =>
    Effect.gen(function* () {
      const target = add("retained");
      const reconnect = disconnect(target);
      let created = false;
      yield* fails(
        driver.createWorktree(
          { cwd, path: target, refName: "main", newRefName: "unsafe" },
          {
            progress: {
              onBranchCreated: () =>
                Effect.sync(() => {
                  created = true;
                }),
            },
          },
        ),
      );
      assert.isFalse(created);
      const cache = NodePath.join(target, ".next");
      NodeFS.mkdirSync(cache, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cache, "keep"), "mine");
      yield* fails(driver.pruneWorktrees({ cwd, path: target, forRecreation: true }));
      assert.equal(NodeFS.readFileSync(NodePath.join(cache, "keep"), "utf8"), "mine");
      NodeFS.rmSync(target, { recursive: true });
      reconnect();
    }),
);

check("refuses a checkout containing the active process directory", ({ cwd, add, driver }) =>
  Effect.gen(function* () {
    const target = add("active");
    const active = NodePath.join(target, "session");
    NodeFS.mkdirSync(active);
    yield* fails(
      driver
        .removeWorktree({ cwd, path: target, force: true })
        .pipe(Effect.provideService(HostProcess.WorkingDirectory, active)),
    );
    assert.isTrue(NodeFS.existsSync(NodePath.join(target, ".git")));
  }),
);

check(
  "matches the physical parent through a junction when releasing an absent path",
  ({ cwd, root, driver }) =>
    Effect.gen(function* () {
      const parent = NodePath.join(root, "real");
      const alias = NodePath.join(root, "alias");
      NodeFS.mkdirSync(parent);
      NodeFS.symlinkSync(parent, alias, "junction");
      const target = NodePath.join(parent, "checkout");
      git(cwd, "worktree", "add", "-b", "alias-test", target);
      NodeFS.rmSync(target, { recursive: true });
      yield* driver.pruneWorktrees({ cwd, path: NodePath.join(alias, "checkout") });
      assert.notInclude(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/alias-test");
    }),
);

check(
  "retains even a clean registration when the offline checkout is the active cwd",
  ({ cwd, add, driver }) =>
    Effect.gen(function* () {
      const target = add("active-offline");
      NodeFS.renameSync(target, target + "-away");
      yield* fails(
        driver
          .pruneWorktrees({ cwd, path: target })
          .pipe(
            Effect.provideService(HostProcess.WorkingDirectory, NodePath.join(target, "session")),
          ),
      );
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/active-offline");
    }),
);

check(
  "keeps a staged sibling through real connected and missing removals",
  ({ cwd, add, driver }) =>
    Effect.gen(function* () {
      const linked = add("connected");
      const missing = add("missing");
      const reconnect = disconnect(add("reserved"));
      NodeFS.rmSync(missing, { recursive: true });
      yield* driver.removeWorktree({ cwd, path: linked });
      yield* driver.removeWorktree({ cwd, path: missing });
      assert.isFalse(NodeFS.existsSync(linked));
      const registrations = git(cwd, "worktree", "list", "--porcelain");
      assert.notInclude(registrations, "refs/heads/connected");
      assert.notInclude(registrations, "refs/heads/missing");
      reconnect();
    }),
);

check(
  "ignores an incomplete sibling entry without gitdir during creation and release",
  ({ cwd, root, add, driver }) =>
    Effect.gen(function* () {
      const gone = add("gone");
      NodeFS.rmSync(gone, { recursive: true });
      const brokenAdmin = NodePath.join(cwd, ".git", "worktrees", "broken-sibling");
      NodeFS.mkdirSync(brokenAdmin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(brokenAdmin, "HEAD"), "ref: refs/heads/broken\n");

      const fresh = NodePath.join(root, "fresh");
      yield* driver.createWorktree({ cwd, path: fresh, refName: "main", newRefName: "fresh" });
      assert.isTrue(NodeFS.existsSync(NodePath.join(fresh, ".git")));

      yield* driver.pruneWorktrees({ cwd, path: gone });
      assert.notInclude(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/gone");

      yield* driver.pruneWorktrees({ cwd, path: NodePath.join(root, "broken-sibling") });
      assert.isTrue(NodeFS.existsSync(NodePath.join(brokenAdmin, "HEAD")));
    }),
);

check("allows parallel createWorktree calls on the same repository", ({ cwd, root, driver }) =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      ["par-a", "par-b"],
      (name) =>
        driver.createWorktree({
          cwd,
          path: NodePath.join(root, name),
          refName: "main",
          newRefName: name,
        }),
      { concurrency: "unbounded", discard: true },
    );
    assert.isTrue(NodeFS.existsSync(NodePath.join(root, "par-a", ".git")));
    assert.isTrue(NodeFS.existsSync(NodePath.join(root, "par-b", ".git")));
  }),
);

check(
  "allows same-basename task-folder creation and release beside a broken sibling without gitdir",
  ({ cwd, root, driver }) =>
    Effect.gen(function* () {
      const brokenAdmin = NodePath.join(cwd, ".git", "worktrees", "api");
      NodeFS.mkdirSync(brokenAdmin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(brokenAdmin, "HEAD"), "ref: refs/heads/broken\n");

      const task1Api = NodePath.join(root, "task-1", "api");
      NodeFS.mkdirSync(NodePath.dirname(task1Api), { recursive: true });
      git(cwd, "worktree", "add", "-b", "task-1-api", task1Api);
      NodeFS.rmSync(task1Api, { recursive: true });

      const task2Api = NodePath.join(root, "task-2", "api");
      yield* driver.createWorktree({
        cwd,
        path: task2Api,
        refName: "main",
        newRefName: "task-2-api",
      });
      assert.isTrue(NodeFS.existsSync(NodePath.join(task2Api, ".git")));

      yield* driver.pruneWorktrees({ cwd, path: task1Api });
      assert.notInclude(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/task-1-api");

      NodeFS.renameSync(NodePath.join(root, "task-2"), NodePath.join(root, "task-2-offline"));

      const task3Parent = NodePath.join(root, "task-3");
      NodeFS.mkdirSync(task3Parent, { recursive: true });
      const task3Api = NodePath.join(task3Parent, "api");
      yield* driver.createWorktree({
        cwd,
        path: task3Api,
        refName: "main",
        newRefName: "task-3-api",
      });
      assert.isTrue(NodeFS.existsSync(NodePath.join(task3Api, ".git")));

      assert.isTrue(NodeFS.existsSync(NodePath.join(brokenAdmin, "HEAD")));
      assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/task-2-api");
    }),
);

check(
  "ignores empty or NUL-corrupted sibling gitdir entries during creation and release",
  ({ cwd, root, add, driver }) =>
    Effect.gen(function* () {
      const emptyAdmin = NodePath.join(cwd, ".git", "worktrees", "empty-sibling");
      NodeFS.mkdirSync(emptyAdmin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(emptyAdmin, "HEAD"), "ref: refs/heads/empty\n");
      NodeFS.writeFileSync(NodePath.join(emptyAdmin, "gitdir"), "");

      const nulAdmin = NodePath.join(cwd, ".git", "worktrees", "nul-sibling");
      NodeFS.mkdirSync(nulAdmin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(nulAdmin, "HEAD"), "ref: refs/heads/nul\n");
      NodeFS.writeFileSync(NodePath.join(nulAdmin, "gitdir"), "bad\0path\n");

      const cleanGone = add("clean-gone");
      NodeFS.rmSync(cleanGone, { recursive: true });

      const afterCorrupt = NodePath.join(root, "after-corrupt");
      yield* driver.createWorktree({
        cwd,
        path: afterCorrupt,
        refName: "main",
        newRefName: "after-corrupt",
      });
      assert.isTrue(NodeFS.existsSync(NodePath.join(afterCorrupt, ".git")));

      yield* driver.pruneWorktrees({ cwd, path: cleanGone });
      assert.notInclude(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/clean-gone");

      assert.isTrue(NodeFS.existsSync(NodePath.join(emptyAdmin, "HEAD")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(nulAdmin, "HEAD")));
    }),
);

check(
  "allows parallel createWorktree calls with the same basename in different parent folders",
  ({ cwd, root, driver }) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        ["task-a", "task-b", "task-c"],
        (folder) =>
          driver.createWorktree({
            cwd,
            path: NodePath.join(root, folder, "api"),
            refName: "main",
            newRefName: folder,
          }),
        { concurrency: "unbounded", discard: true },
      );
      for (const folder of ["task-a", "task-b", "task-c"]) {
        assert.isTrue(NodeFS.existsSync(NodePath.join(root, folder, "api", ".git")));
        assert.include(git(cwd, "worktree", "list", "--porcelain"), "refs/heads/" + folder);
      }
    }),
);
