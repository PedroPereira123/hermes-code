import type { HermesState } from "./types.ts";

export interface DomainIssue {
  code: string;
  id: string;
  message: string;
}

/** A supervision record may cite only a session of the supervised agent, in the same project. */
export function supervisionIssues(
  s: Partial<Pick<HermesState, "agentRuns" | "supervision">>,
): Array<DomainIssue> {
  const issues: Array<DomainIssue> = [];
  const runs = new Map((s.agentRuns ?? []).map((run) => [`${run.p}\n${run.id}`, run]));
  for (const record of s.supervision ?? []) {
    if (!record.targetRun) continue;
    const run = runs.get(`${record.p}\n${record.targetRun}`);
    if (!run) {
      issues.push({
        code: "missing-ref",
        id: record.id,
        message: `Supervisão cita sessão inexistente neste projeto: ${record.targetRun}`,
      });
    } else if (!record.targetAgent || run.ownerAccount !== record.targetAgent) {
      issues.push({
        code: "invalid-ref",
        id: record.id,
        message: "A sessão citada na supervisão não pertence ao agente supervisionado.",
      });
    }
  }
  return issues;
}
