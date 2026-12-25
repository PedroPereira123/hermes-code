import {
  GitCommandError,
  type MissingWorktreeConfirmation,
  type MissingWorktreeRisk,
  type VcsUnregisterMissingWorktreeInput,
  type VcsUnregisterMissingWorktreeResult,
} from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type { GitVcsDriver } from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

const PROBE_TIMEOUT_MS = 5_000;
const leftovers = new Set(["node_modules", ".next"]);
const operationMarkers = [
  "rebase-merge",
  "rebase-apply",
  "REBASE_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "BISECT_LOG",
  "AUTO_MERGE",
  "sequencer",
];
/** What confirming destroys, per risk. Clients may word these themselves from `risks`. */
const irreversibleByRisk: Partial<Record<MissingWorktreeRisk, string>> = {
  "staged-changes": "Staged changes that exist only in this worktree's index are lost.",
  submodules: "Submodule repositories kept inside this registration are deleted.",
  "operation-in-progress": "The unfinished Git operation can no longer be continued or aborted.",
  "detached-head": "The detached HEAD of this worktree is forgotten.",
  "detached-unreachable":
    "Commits reachable only from the detached HEAD can be garbage-collected by Git.",
  reflog: "This worktree's reflog is deleted.",
  "worktree-config": "This worktree's own Git configuration is deleted.",
  "worktree-refs": "Refs private to this worktree are deleted.",
  "orig-head": "ORIG_HEAD of this worktree is deleted.",
  backlink:
    "If the folder was only renamed or its drive disconnected, 'git worktree repair' can no longer reattach it.",
  "leftover-folders": "The leftover node_modules and .next folders are deleted.",
};

interface ReleaseAuthorization {
  /** This same call created or deleted the checkout; never set from a request. */
  readonly ownRemoval?: true;
  readonly confirmation?: NonNullable<VcsUnregisterMissingWorktreeInput["confirmation"]>;
}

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
  digest: Digest.Digest["Service"],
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
        if (raw === null) continue;
        const trimmed = raw.replace(/\r?\n$/, "");
        if (!trimmed.trim() || trimmed.includes("\0")) continue;
        const file = path.resolve(admin, trimmed);
        const registered = path.dirname(file);
        if (path.relative(registered, target) !== "") {
          // The leaf may no longer exist. Resolve just its parent, including Windows junctions.
          const candidate = path.join(path.dirname(target), path.basename(registered));
          if (path.relative(candidate, target) !== "") continue;
          const left = yield* fs
            .realPath(path.dirname(registered))
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
          const right = yield* fs
            .realPath(path.dirname(target))
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
          if (left === null || right === null || path.relative(left, right) !== "") continue;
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

  const sha256 = (bytes: Uint8Array) => Effect.map(digest.digest(Digest.sha256, bytes), Hex.encode);

  // Everything dropping `admin` would destroy. Reads only the registration, never the checkout,
  // and writes nothing.
  const inspectRegistration = Effect.fn("WorktreeRemoval.inspectRegistration")(function* (
    cwd: string,
    target: string,
    admin: string,
    status: "absent-confirmed" | "present",
  ) {
    const exists = (name: string) =>
      Effect.map(inspect(path.join(admin, name)), (info) => info !== null);
    const git = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
      execute({
        operation: "GitVcsDriver.inspectMissingWorktree",
        cwd,
        args: ["--git-dir=" + admin, "--work-tree=" + cwd, ...args],
        timeoutMs: PROBE_TIMEOUT_MS,
        ...(allowNonZeroExit ? { allowNonZeroExit } : {}),
      });
    const risks = new Set<MissingWorktreeRisk>(["backlink"]);

    // Git drops even a *modified* index when the checkout is missing.
    const staged = yield* git(["diff-index", "--cached", "--quiet", "HEAD", "--"], true);
    if (staged.exitCode === 1) risks.add("staged-changes");
    else if (staged.exitCode !== 0) return yield* refuse(cwd, target);
    const index = yield* git(["ls-files", "--stage", "-z"]);
    if (
      (yield* exists("modules")) ||
      index.stdoutTruncated ||
      index.stdout.split("\0").some((entry) => entry.startsWith("160000 "))
    )
      risks.add("submodules");
    for (const marker of operationMarkers) {
      if (yield* exists(marker)) risks.add("operation-in-progress");
    }

    const headFile = (yield* fs.readFileString(path.join(admin, "HEAD"))).trim();
    const ref = headFile.startsWith("ref:") ? headFile.slice("ref:".length).trim() : null;
    const resolved = yield* git(["rev-parse", "--verify", "--quiet", "HEAD"], true);
    const head = resolved.exitCode === 0 ? resolved.stdout.trim() : null;
    if (ref === null) {
      if (head === null) return yield* refuse(cwd, target);
      risks.add("detached-head");
      const holders = yield* git([
        "for-each-ref",
        "--count=1",
        "--contains",
        head,
        "refs/heads",
        "refs/remotes",
        "refs/tags",
      ]);
      if (holders.stdout.trim() === "") risks.add("detached-unreachable");
    }

    if (yield* exists("logs")) risks.add("reflog");
    if (yield* exists("config.worktree")) risks.add("worktree-config");
    if (yield* exists("ORIG_HEAD")) risks.add("orig-head");
    // Git creates an empty refs/ for every worktree.
    if (yield* exists("refs")) {
      for (const entry of yield* fs.readDirectory(path.join(admin, "refs"), { recursive: true })) {
        if ((yield* fs.lstat(path.join(admin, "refs", entry))).type !== "Directory")
          risks.add("worktree-refs");
      }
    }
    const folders = status === "present" ? (yield* fs.readDirectory(target)).toSorted() : [];
    if (status === "present") risks.add("leftover-folders");

    const sorted = [...risks].toSorted();
    // NUL cannot occur in a path or a file name, so the parts cannot run together.
    const token = yield* sha256(
      new TextEncoder().encode(
        [
          target,
          admin,
          yield* sha256(yield* fs.readFile(path.join(admin, "gitdir"))),
          yield* sha256(yield* fs.readFile(path.join(admin, "HEAD"))),
          yield* sha256(yield* fs.readFile(path.join(admin, "index"))),
          sorted.join(),
          ...folders,
        ].join("\0"),
      ),
    );
    return {
      path: target,
      adminDir: admin,
      branch: ref === null ? null : ref.replace(/^refs\/heads\//, ""),
      head,
      risks: sorted,
      willRemove: [
        "Git's registration of this worktree: " + admin,
        "Its index, HEAD and other per-worktree Git state",
        ...folders.map((folder) => "Leftover folder: " + path.join(target, folder)),
      ],
      irreversible: sorted.flatMap((risk) => irreversibleByRisk[risk] ?? []),
      token,
    } satisfies MissingWorktreeConfirmation;
  });

  // The only path that drops a registration. Every refusal here is final; only a clean
  // inspection can be confirmed.
  const drop = Effect.fn("WorktreeRemoval.drop")(
    function* (
      input: Parameters<GitVcsDriver["Service"]["pruneWorktrees"]>[0],
      common: string,
      authorization: ReleaseAuthorization & { readonly keepUnregistered?: true },
    ) {
      const { cwd } = input;
      const target = path.resolve(cwd, input.path);
      const unavailable = refuse(cwd, target);
      const released = { status: "unregistered", path: target } as const;
      const unregistered = { status: "not_registered" } as const;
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
          return unregistered;
        return yield* unavailable;
      }
      // A request to unregister never touches a folder Git does not list.
      if (admin === null && authorization.keepUnregistered) return unregistered;
      if (
        status === "present" &&
        (!(input.forRecreation || authorization.keepUnregistered) ||
          !(yield* isLeftoverWorktreeFolder(fs, path, target)))
      )
        return yield* unavailable;
      if (admin !== null) {
        for (const name of ["locked", "index.lock"]) {
          if ((yield* inspect(path.join(admin, name))) !== null) return yield* unavailable;
        }
        if ((yield* fs.lstat(path.join(admin, "index"))).type !== "File") return yield* unavailable;
        if (authorization.ownRemoval) {
          // Read the index against this worktree's HEAD without touching the worktree.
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
        } else {
          const current = yield* inspectRegistration(cwd, target, admin, status);
          const { confirmation } = authorization;
          if (
            confirmation === undefined ||
            path.relative(path.resolve(cwd, confirmation.path), target) !== "" ||
            confirmation.token !== current.token
          )
            return { status: "confirmation_required", confirmation: current } as const;
        }
      }
      if (status === "present") {
        for (const entry of yield* fs.readDirectory(target)) {
          if (!leftovers.has(entry)) return yield* unavailable;
          const child = path.join(target, entry);
          if ((yield* fs.lstat(child)).type !== "Directory") return yield* unavailable;
          yield* fs.remove(child, { recursive: true });
        }
        if (admin === null) return unregistered;
        // Git refuses a still-present empty directory without a .git file.
        if (!(yield* removeEmptyDirectory(target))) return yield* unavailable;
      }
      if (admin === null) return unregistered;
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
      return released;
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeout(30_000),
        Effect.mapError((cause) => refuse(input.cwd, input.path, cause)),
      ),
  );

  // Rewrites the missing `.git` file of a checkout whose registration Git still holds.
  const repair = Effect.fn("WorktreeRemoval.repair")(
    function* (cwd: string, target: string, common: string) {
      const failed = new GitCommandError({
        operation: "GitVcsDriver.repairWorktree",
        command: "git worktree repair",
        cwd,
        detail:
          "Could not reattach '" +
          target +
          "' to Git, so nothing was changed. Move its files elsewhere, then retry.",
      });
      const admin = yield* registration(cwd, target, common);
      if (admin === null || (yield* state(target)) !== "present") return yield* failed;
      for (const name of ["locked", "index.lock"]) {
        if ((yield* inspect(path.join(admin, name))) !== null) return yield* failed;
      }
      // Git exits 1 even after rewriting a missing `.git` file, so the result is checked on disk.
      yield* execute({
        operation: "GitVcsDriver.repairWorktree",
        cwd,
        args: ["worktree", "repair", "--", target],
        timeoutMs: 15_000,
        allowNonZeroExit: true,
      });
      if ((yield* inspect(path.join(target, ".git")))?.type !== "File") return yield* failed;
      const resolved = yield* execute({
        operation: "GitVcsDriver.repairWorktree",
        cwd: target,
        args: ["rev-parse", "--absolute-git-dir"],
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (
        path.relative(yield* fs.realPath(resolved.stdout.trim()), yield* fs.realPath(admin)) !== ""
      )
        return yield* failed;
    },
    (effect, cwd, target) =>
      effect.pipe(
        Effect.timeout(30_000),
        Effect.mapError((cause) =>
          cause._tag === "GitCommandError" && cause.operation === "GitVcsDriver.repairWorktree"
            ? cause
            : refuse(cwd, target, cause),
        ),
      ),
  );

  const release = Effect.fn("WorktreeRemoval.release")(function* (
    input: Parameters<GitVcsDriver["Service"]["pruneWorktrees"]>[0],
    common: string,
    internal?: ReleaseAuthorization,
  ) {
    const outcome = yield* drop(input, common, internal ?? {});
    if (outcome.status !== "confirmation_required") return;
    const target = outcome.confirmation.path;
    return yield* new GitCommandError({
      operation: "GitVcsDriver.pruneWorktrees",
      command: "git worktree remove",
      cwd: input.cwd,
      reason: "worktree_unregister_confirmation_required",
      worktreePath: target,
      detail:
        "Worktree '" +
        target +
        "' is still registered but its folder is missing or holds only leftovers. Review and confirm before unregistering it.",
    });
  });

  const unregister = (
    input: VcsUnregisterMissingWorktreeInput,
    common: string,
  ): Effect.Effect<VcsUnregisterMissingWorktreeResult, GitCommandError> =>
    drop({ cwd: input.cwd, path: input.path }, common, {
      keepUnregistered: true,
      ...(input.confirmation === undefined ? {} : { confirmation: input.confirmation }),
    });

  const prepareCreation = Effect.fn("WorktreeRemoval.prepareCreation")(function* (
    cwd: string,
    target: string,
    common: string,
  ) {
    yield* writable(cwd, target);
    // Git can create a branch before rejecting a still-registered destination.
    if ((yield* registration(cwd, target, common)) !== null) return yield* refuse(cwd, target);
  });

  return { state, release, unregister, repair, prepareCreation, refuse };
}
