import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  GitCommandError,
  type MissingWorktreeConfirmation,
  type MissingWorktreeRisk,
  type VcsUnregisterMissingWorktreeInput,
  type VcsUnregisterMissingWorktreeResult,
} from "@t3tools/contracts/git";
import type { LocalApi } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import { readLocalApi } from "./localApi";

/** One confirmation per missing checkout; no task folder gets near this many. */
export const MISSING_WORKTREE_CONFIRMATION_LIMIT = 16;

const isGitCommandError = Schema.is(GitCommandError);

/** The path to confirm, when the server refused because a missing worktree needs a person. */
export function missingWorktreeToConfirm(error: unknown): string | undefined {
  return isGitCommandError(error) && error.reason === "worktree_unregister_confirmation_required"
    ? error.worktreePath
    : undefined;
}

// What confirming destroys, worded here: the server's sentences are English only.
const riskMessages: Record<MissingWorktreeRisk, string | Msg> = {
  "staged-changes": msg("Staged changes that exist only in this worktree are lost."),
  submodules: msg("Submodule repositories kept inside this registration are deleted."),
  "operation-in-progress": msg(
    "The unfinished Git operation can no longer be continued or aborted.",
  ),
  "detached-head": msg("The detached HEAD of this worktree is forgotten."),
  "detached-unreachable": msg(
    "Commits reachable only from the detached HEAD can be garbage-collected by Git.",
  ),
  reflog: msg("This worktree's reflog is deleted."),
  "worktree-config": msg("This worktree's own Git configuration is deleted."),
  "worktree-refs": msg("Refs private to this worktree are deleted."),
  "orig-head": msg("The ORIG_HEAD of this worktree is deleted."),
  backlink: msg(
    "If the folder was only renamed or its drive disconnected, 'git worktree repair' can no longer reattach it.",
  ),
  "leftover-folders": msg("The leftover node_modules and .next folders are deleted."),
};

// The server names each leftover folder in a sentence; only its path is shown.
const LEFTOVER_PREFIX = "Leftover folder: ";

function confirmationMessage(preview: MissingWorktreeConfirmation, m: MessageResolver): string {
  const { path, adminDir, branch, head } = preview;
  const leftovers = preview.willRemove.flatMap((entry) =>
    entry.startsWith(LEFTOVER_PREFIX) ? [entry.slice(LEFTOVER_PREFIX.length)] : [],
  );
  return [
    m(msg("Unregister this missing worktree?")),
    m(msg`Worktree folder: ${{ path }}`),
    m(msg`Git data folder: ${{ adminDir }}`),
    branch === null ? m(msg("Branch: no branch (detached HEAD)")) : m(msg`Branch: ${{ branch }}`),
    head === null ? m(msg("HEAD: unknown")) : m(msg`HEAD: ${{ head }}`),
    "",
    m(msg("This will be removed:")),
    `• ${m(msg("Git's registration of this worktree"))}`,
    `• ${m(msg("Its index, HEAD and other Git state kept for this worktree"))}`,
    ...leftovers.map((folder) => `• ${m(msg`Leftover folder: ${{ folder }}`)}`),
    "",
    m(msg("Risks found. These consequences cannot be undone:")),
    ...preview.risks.map((risk) => `• ${m(riskMessages[risk])}`),
  ].join("\n");
}

export type MissingWorktreeUnregisterOutcome =
  | { readonly confirmed: true }
  /** `error` is absent when the person cancelled. */
  | { readonly confirmed: false; readonly error?: string };

/**
 * Previews the missing worktrees at `path` and unregisters each one the person confirms, until
 * none is left. A token that went stale comes back as a fresh preview and is asked again.
 */
export async function confirmMissingWorktreeUnregister<E>({
  cwd,
  path,
  unregister,
  m,
  dialogs = readLocalApi()?.dialogs,
}: {
  readonly cwd: string;
  readonly path: string;
  readonly unregister: (
    input: VcsUnregisterMissingWorktreeInput,
  ) => Promise<AtomCommandResult<VcsUnregisterMissingWorktreeResult, E>>;
  readonly m: MessageResolver;
  readonly dialogs?: Pick<LocalApi["dialogs"], "confirm"> | undefined;
}): Promise<MissingWorktreeUnregisterOutcome> {
  let asked = 0;
  let result = await unregister({ cwd, path });
  for (;;) {
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return { confirmed: false };
      return {
        confirmed: false,
        error:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      };
    }
    const outcome = result.value;
    if (outcome.status === "not_registered") return { confirmed: true };
    if (outcome.status === "unregistered") {
      // A task folder can miss more than one checkout.
      result = await unregister({ cwd, path });
      continue;
    }
    if (asked === MISSING_WORKTREE_CONFIRMATION_LIMIT) {
      return {
        confirmed: false,
        error: m(msg("Too many missing worktrees to confirm at once. Try again.")),
      };
    }
    asked += 1;
    const { confirmation } = outcome;
    const accepted = await dialogs?.confirm(confirmationMessage(confirmation, m), {
      variant: "destructive",
    });
    if (!accepted) return { confirmed: false };
    result = await unregister({
      cwd,
      path,
      confirmation: { path: confirmation.path, token: confirmation.token },
    });
  }
}
