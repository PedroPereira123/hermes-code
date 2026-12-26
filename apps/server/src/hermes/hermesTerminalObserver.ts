import type { TerminalSummary } from "@t3tools/contracts/terminal";

/** Metadata only. Transcripts, commands, and environment never leave this projection. */
export function projectTerminalSummary(summary: TerminalSummary) {
  return {
    terminalId: summary.terminalId,
    cwd: summary.cwd,
    worktreePath: summary.worktreePath,
    status: summary.status,
    exitCode: summary.exitCode,
    hasRunningSubprocess: summary.hasRunningSubprocess,
  };
}
