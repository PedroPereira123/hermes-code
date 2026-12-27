import { describe, expect, it } from "vite-plus/test";

import { projectTerminalSummary } from "./hermesTerminalObserver.ts";

describe("BY-01 terminal observation", () => {
  it("keeps TerminalSummary metadata and drops transcripts, commands, and environment", () => {
    const summary = {
      threadId: "thread-1",
      terminalId: "term-1",
      cwd: "/tmp/work",
      worktreePath: "/tmp/work",
      status: "exited" as const,
      pid: 12,
      exitCode: 0,
      exitSignal: null,
      hasRunningSubprocess: false,
      label: "shell",
      updatedAt: "2026-01-02T03:04:05.000Z",
    };
    const projected = projectTerminalSummary(summary);
    expect(projected).toEqual({
      threadId: "thread-1",
      terminalId: "term-1",
      cwd: "/tmp/work",
      worktreePath: "/tmp/work",
      status: "exited",
      exitCode: 0,
      hasRunningSubprocess: false,
    });
    expect(JSON.stringify(projected)).not.toMatch(/transcript|command|environ/i);
  });
});
