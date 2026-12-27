import type { TerminalSummary } from "@t3tools/contracts/terminal";

type TerminalMetadata = Pick<
  TerminalSummary,
  | "threadId"
  | "terminalId"
  | "cwd"
  | "worktreePath"
  | "status"
  | "exitCode"
  | "hasRunningSubprocess"
>;

/** Metadata only. Transcripts, commands, and environment never leave this projection. */
export function projectTerminalSummary(summary: TerminalMetadata) {
  return {
    threadId: summary.threadId,
    terminalId: summary.terminalId,
    cwd: summary.cwd,
    worktreePath: summary.worktreePath,
    status: summary.status,
    exitCode: summary.exitCode,
    hasRunningSubprocess: summary.hasRunningSubprocess,
  };
}
