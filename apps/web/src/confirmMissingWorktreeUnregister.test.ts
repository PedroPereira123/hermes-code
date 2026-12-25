import type {
  MissingWorktreeConfirmation,
  VcsUnregisterMissingWorktreeInput,
  VcsUnregisterMissingWorktreeResult,
} from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages } from "gt-react";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  confirmMissingWorktreeUnregister,
  MISSING_WORKTREE_CONFIRMATION_LIMIT,
} from "./confirmMissingWorktreeUnregister";

// Records each question and answers it as the person would.
let accept = true;
let asked: Array<{ readonly message: string; readonly options: unknown }> = [];
const dialogs = {
  confirm: async (message: string, options?: unknown) => {
    asked.push({ message, options });
    return accept;
  },
};

const confirmation = (
  name: string,
  overrides: Partial<MissingWorktreeConfirmation> = {},
): MissingWorktreeConfirmation => ({
  path: `/task/${name}`,
  adminDir: `/repos/${name}/.git/worktrees/${name}`,
  branch: "feature",
  head: "0123abcd",
  risks: ["backlink"],
  willRemove: ["Git's registration of this worktree: /x"],
  irreversible: ["English server text."],
  token: `token-${name}`,
  ...overrides,
});

const required = (preview: MissingWorktreeConfirmation) =>
  ({ status: "confirmation_required", confirmation: preview }) as const;
const released = (path: string) => ({ status: "unregistered", path }) as const;
const gone = { status: "not_registered" } as const;

// Answers each call with the next scripted result and records what was asked.
const scripted = (...results: ReadonlyArray<VcsUnregisterMissingWorktreeResult>) => {
  const calls: Array<VcsUnregisterMissingWorktreeInput> = [];
  const unregister = async (input: VcsUnregisterMissingWorktreeInput) => {
    calls.push(input);
    const next = results[calls.length - 1] ?? results.at(-1)!;
    return AsyncResult.success(next);
  };
  return { calls, unregister };
};

const run = async (unregister: ReturnType<typeof scripted>["unregister"]) =>
  confirmMissingWorktreeUnregister({
    cwd: "/repos/api",
    path: "/task",
    unregister,
    m: await getMessages(),
    dialogs,
  });

const target = { cwd: "/repos/api", path: "/task" };

beforeEach(() => {
  accept = true;
  asked = [];
});

describe("confirmMissingWorktreeUnregister", () => {
  it("previews, asks once, and confirms with the previewed path and token", async () => {
    const { calls, unregister } = scripted(
      required(confirmation("web")),
      released("/task/web"),
      gone,
    );

    expect(await run(unregister)).toEqual({ confirmed: true });
    expect(calls).toEqual([
      target,
      { ...target, confirmation: { path: "/task/web", token: "token-web" } },
      target,
    ]);
    expect(asked.map((question) => question.options)).toEqual([{ variant: "destructive" }]);
  });

  it("shows the registration, its risks, what goes away and what cannot be undone", async () => {
    const { unregister } = scripted(
      required(
        confirmation("web", {
          branch: null,
          risks: ["detached-head", "leftover-folders", "staged-changes"],
          willRemove: ["Leftover folder: /task/web/node_modules"],
        }),
      ),
      gone,
    );
    await run(unregister);

    const message = asked[0]!.message;
    expect(message.split("\n")[0]!.endsWith("?")).toBe(true);
    for (const text of [
      "/task/web",
      "/repos/web/.git/worktrees/web",
      "no branch (detached HEAD)",
      "0123abcd",
      "Leftover folder: /task/web/node_modules",
      "cannot be undone",
      "Staged changes",
      "detached HEAD of this worktree is forgotten",
      "node_modules and .next",
    ]) {
      expect(message).toContain(text);
    }
    expect(message).not.toContain("English server text.");
  });

  it("changes nothing when the person cancels", async () => {
    accept = false;
    const { calls, unregister } = scripted(required(confirmation("web")));

    expect(await run(unregister)).toEqual({ confirmed: false });
    expect(calls).toEqual([target]);
  });

  it("asks again with the new preview when the token went stale", async () => {
    const stale = confirmation("web", { token: "old" });
    const fresh = confirmation("web", { token: "new" });
    const { calls, unregister } = scripted(required(stale), required(fresh), released("x"), gone);

    expect(await run(unregister)).toEqual({ confirmed: true });
    expect(asked).toHaveLength(2);
    expect(calls[2]).toEqual({ ...target, confirmation: { path: "/task/web", token: "new" } });
  });

  it("walks every missing checkout of a task folder, one confirmation each", async () => {
    const { calls, unregister } = scripted(
      required(confirmation("web")),
      released("/task/web"),
      required(confirmation("docs")),
      released("/task/docs"),
      gone,
    );

    expect(await run(unregister)).toEqual({ confirmed: true });
    expect(asked).toHaveLength(2);
    expect(calls[3]).toEqual({
      ...target,
      confirmation: { path: "/task/docs", token: "token-docs" },
    });
  });

  it("stops after the confirmation limit", async () => {
    const { unregister } = scripted(required(confirmation("web")));

    const outcome = await run(unregister);
    expect(outcome.confirmed).toBe(false);
    expect(!outcome.confirmed && outcome.error).toBeTruthy();
    expect(asked).toHaveLength(MISSING_WORKTREE_CONFIRMATION_LIMIT);
  });

  it("reports a failed request without asking", async () => {
    const outcome = await confirmMissingWorktreeUnregister({
      ...target,
      unregister: async () => AsyncResult.failure(Cause.fail(new Error("locked worktree"))),
      m: await getMessages(),
      dialogs,
    });

    expect(outcome).toEqual({ confirmed: false, error: "locked worktree" });
    expect(asked).toEqual([]);
  });
});
