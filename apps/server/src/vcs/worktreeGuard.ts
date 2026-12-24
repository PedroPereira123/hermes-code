import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type { GitVcsDriver } from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

const PROBE_TIMEOUT_MS = 5_000;
const leftovers = new Set(["node_modules", ".next"]);

export const isLeftoverWorktreeFolder = Effect.fn("WorktreeGuard.isLeftoverWorktreeFolder")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, target: string) {
    if ((yield* fs.lstat(target)).type !== "Directory") return false;
    for (const entry of yield* fs.readDirectory(target)) {
      if (!leftovers.has(entry) || (yield* fs.lstat(path.join(target, entry))).type !== "Directory")
        return false;
    }
    return true;
  },
  (effect) =>
    effect.pipe(
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.orElseSucceed(() => false),
    ),
);

export function makeWorktreeGuard(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  execute: GitVcsDriver["Service"]["execute"],
) {
  const refuse = (cwd: string, target: string, cause?: unknown) =>
    new GitCommandError({
      operation: "GitVcsDriver.inspectWorktree",
      command: "git worktree",
      cwd,
      detail:
        "Cannot safely access or release worktree '" +
        target +
        "'. Check the volume, lock and staged changes, then retry.",
      ...(cause === undefined ? {} : { cause }),
    });

  // lstat sees dangling links. A missing leaf alone says nothing about a disconnected mount.
  const inspect = (target: string) =>
    fs
      .lstat(target)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  const state = Effect.fn("WorktreeGuard.state")(
    function* (target: string) {
      const info = yield* inspect(target);
      if (info !== null) return info.type === "Directory" ? "present" : "inaccessible";
      const parent = path.dirname(target);
      if ((yield* fs.stat(parent)).type !== "Directory") return "inaccessible";
      yield* fs.realPath(parent);
      const entries = yield* fs.readDirectory(parent);
      return entries.some((entry) => path.relative(path.join(parent, entry), target) === "")
        ? "inaccessible"
        : "absent-confirmed";
    },
    (effect) =>
      effect.pipe(
        Effect.timeout(PROBE_TIMEOUT_MS),
        Effect.orElseSucceed(() => "inaccessible" as const),
      ),
  );

  const writable = Effect.fn("WorktreeGuard.writable")(
    function* (cwd: string, target: string) {
      let ancestor = target;
      while ((yield* inspect(ancestor)) === null) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return yield* refuse(cwd, target);
        ancestor = parent;
      }
      if (ancestor === target && (yield* fs.lstat(target)).type !== "Directory")
        return yield* refuse(cwd, target);
      const physical = yield* fs.realPath(ancestor);
      if ((yield* fs.stat(physical)).type !== "Directory") return yield* refuse(cwd, target);
      yield* fs.access(physical, { writable: true });
    },
    (effect, cwd, target) =>
      effect.pipe(
        Effect.timeout(PROBE_TIMEOUT_MS),
        Effect.mapError((cause) => refuse(cwd, target, cause)),
      ),
  );

  // Inspect local backlinks, never probe the contents of a sibling checkout. The main
  // checkout has no entry here and can never be selected for removal.
  const registration = Effect.fn("WorktreeGuard.registration")(
    function* (cwd: string, target: string, common: string) {
      const root = path.join(common, "worktrees");
      const directory = yield* inspect(root);
      if (directory === null) return null;
      if (directory.type !== "Directory") return yield* refuse(cwd, target);
      const entries = yield* fs
        .readDirectory(root)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
      let match: string | null = null;
      for (const entry of entries) {
        const admin = path.join(root, entry);
        const pointer = path.join(admin, "gitdir");
        const raw = yield* fs
          .readFileString(pointer)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
        if (raw === null) {
          // Only refuse when the incomplete admin entry matches this target's own basename;
          // an in-flight or broken sibling without gitdir must not lock out the whole repo.
          if (
            (yield* inspect(admin)) !== null &&
            path.relative(path.join(root, path.basename(target)), admin) === ""
          ) {
            return yield* refuse(cwd, target);
          }
          continue;
        }
        if (!raw || raw.includes("\0")) return yield* refuse(cwd, target);
        const file = path.resolve(admin, raw.replace(/\r?\n$/, ""));
        const registered = path.dirname(file);
        if (path.relative(registered, target) !== "") {
          // The leaf may no longer exist. Resolve just its parent, including Windows junctions.
          const candidate = path.join(path.dirname(target), path.basename(registered));
          if (path.relative(candidate, target) !== "") continue;
          const left = yield* fs.realPath(path.dirname(registered));
          if (path.relative(left, yield* fs.realPath(path.dirname(target))) !== "") continue;
        }
        if (
          path.basename(file) !== ".git" ||
          match !== null ||
          (yield* fs.lstat(admin)).type !== "Directory" ||
          (yield* fs.lstat(pointer)).type !== "File"
        )
          return yield* refuse(cwd, target);
        const shared = (yield* fs.readFileString(path.join(admin, "commondir"))).replace(
          /\r?\n$/,
          "",
        );
        if (
          !shared ||
          path.relative(yield* fs.realPath(path.resolve(admin, shared)), common) !== ""
        )
          return yield* refuse(cwd, target);
        match = admin;
      }
      return match;
    },
    (effect, cwd, target) =>
      effect.pipe(
        Effect.timeout(PROBE_TIMEOUT_MS),
        Effect.mapError((cause) => refuse(cwd, target, cause)),
      ),
  );

  const release = Effect.fn("WorktreeRemoval.release")(
    function* (input: Parameters<GitVcsDriver["Service"]["pruneWorktrees"]>[0], common: string) {
      const { cwd } = input;
      const target = path.resolve(cwd, input.path);
      const unavailable = refuse(cwd, target);
      if (isSameOrInsideProjectPath(target, yield* HostProcess.WorkingDirectory))
        return yield* unavailable;
      const admin = yield* registration(cwd, target, common);
      const status = yield* state(target);
      if (input.forRecreation) yield* writable(cwd, target);
      if (status === "inaccessible") {
        // A fresh managed checkout can need new parent folders. Never create those to
        // manufacture evidence of absence for an existing registration.
        if (
          input.forRecreation &&
          admin === null &&
          (yield* inspect(path.dirname(target))) === null
        )
          return;
        return yield* unavailable;
      }
      if (
        status === "present" &&
        (!input.forRecreation || !(yield* isLeftoverWorktreeFolder(fs, path, target)))
      )
        return yield* unavailable;
      if (admin !== null) {
        for (const name of ["locked", "index.lock"]) {
          if ((yield* inspect(path.join(admin, name))) !== null) return yield* unavailable;
        }
        if ((yield* fs.lstat(path.join(admin, "index"))).type !== "File") return yield* unavailable;
        // Git drops even a *modified* index when the checkout is missing. Read it
        // against this worktree's HEAD without touching or refreshing the worktree.
        yield* execute({
          operation: "GitVcsDriver.checkMissingIndex",
          cwd,
          args: [
            "--git-dir=" + admin,
            "--work-tree=" + cwd,
            "diff-index",
            "--cached",
            "--quiet",
            "HEAD",
            "--",
          ],
          timeoutMs: PROBE_TIMEOUT_MS,
        });
      }
      if (status === "present") {
        for (const entry of yield* fs.readDirectory(target)) {
          if (!leftovers.has(entry)) return yield* unavailable;
          const child = path.join(target, entry);
          if ((yield* fs.lstat(child)).type !== "Directory") return yield* unavailable;
          yield* fs.remove(child, { recursive: true });
        }
        if (admin === null) return;
        // Git refuses a still-present empty directory without a .git file.
        if (!(yield* removeEmptyDirectory(target))) return yield* unavailable;
      }
      if (admin === null) return;
      if (
        (yield* state(target)) !== "absent-confirmed" ||
        (yield* registration(cwd, target, common)) !== admin ||
        (yield* inspect(path.join(admin, "locked"))) !== null ||
        (yield* inspect(path.join(admin, "index.lock"))) !== null
      )
        return yield* unavailable;
      const result = yield* execute({
        operation: "GitVcsDriver.pruneWorktrees",
        cwd,
        args: ["worktree", "remove", "--", target],
        timeoutMs: 15_000,
        allowNonZeroExit: true,
      });
      if (
        (yield* registration(cwd, target, common)) !== null ||
        (result.exitCode !== 0 && (yield* state(target)) !== "absent-confirmed")
      )
        return yield* unavailable;
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeout(30_000),
        Effect.mapError((cause) => refuse(input.cwd, input.path, cause)),
      ),
  );

  const prepareCreation = Effect.fn("WorktreeRemoval.prepareCreation")(function* (
    cwd: string,
    target: string,
    common: string,
  ) {
    yield* writable(cwd, target);
    // Git can create a branch before rejecting a still-registered destination.
    if ((yield* registration(cwd, target, common)) !== null) return yield* refuse(cwd, target);
  });

  return { state, release, prepareCreation, refuse };
}
