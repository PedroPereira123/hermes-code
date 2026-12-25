import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";

import * as Ws from "./ws.ts";

const refusal = new GitCommandError({
  operation: "GitVcsDriver.pruneWorktrees",
  command: "git worktree remove",
  cwd: "/repo",
  detail: "Confirm before unregistering it.",
  reason: "worktree_unregister_confirmation_required",
  worktreePath: "/task-folder/web",
});

it.effect("keeps the confirmation reason and path when removing a worktree is refused", () =>
  Effect.gen(function* () {
    const handlers = Ws.makeWorktreeRemovalWsHandlers({
      taskFolders: {
        removeWorktree: () =>
          Effect.fail(
            new TaskFolderError({ operation: "remove", detail: "Kept web.", cause: refusal }),
          ),
        unregisterMissingWorktree: () => Effect.die("not a removal"),
      },
      vcsStatusBroadcaster: { refreshLocalStatus: () => Effect.die("nothing was removed") },
      projectCommands: "permitted",
    });
    const error = yield* Effect.flip(
      handlers[WS_METHODS.vcsRemoveWorktree]({ cwd: "/repo", path: "/task-folder" }),
    );
    assert.equal(error._tag, "GitCommandError");
    if (error._tag !== "GitCommandError") return;
    assert.equal(error.reason, "worktree_unregister_confirmation_required");
    assert.equal(error.worktreePath, "/task-folder/web");
    assert.equal(error.cwd, "/repo");
    assert.equal(error.detail, "Kept web.");
  }),
);

it.effect("routes vcs.unregisterMissingWorktree to the task folders with its confirmation", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const handlers = Ws.makeWorktreeRemovalWsHandlers({
      taskFolders: {
        removeWorktree: () => Effect.die("not a removal"),
        unregisterMissingWorktree: (input) =>
          Effect.sync(() => {
            calls.push(input);
            return { status: "not_registered" } as const;
          }),
      },
      vcsStatusBroadcaster: { refreshLocalStatus: () => Effect.die("nothing was released") },
      projectCommands: "permitted",
    });
    const input = {
      cwd: "/repo",
      path: "/task-folder",
      confirmation: { path: "/task-folder/web", token: "token" },
    };
    const result = yield* handlers[WS_METHODS.vcsUnregisterMissingWorktree](input);
    assert.deepEqual(result, { status: "not_registered" });
    assert.deepEqual(calls, [input]);
  }),
);
