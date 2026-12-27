// oxlint-disable effecttsgo/node-builtin-import -- Local CI artifacts are hashed from the linked worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  CiEvidence,
  GitEvidence,
  ProviderCapability,
  RuntimePolicy,
  T3Link,
  TerminalEvidence,
} from "@t3tools/hermes-core/types";
import * as Effect from "effect/Effect";

import {
  hermesCapabilityAllowed,
  hermesRuntimeAllowed,
  hermesRuntimeCeiling,
  type RuntimeMode,
} from "./hermesGovernance.ts";
import {
  observeHermesGit,
  type HermesGitObservation,
  type HermesGitRun,
} from "./hermesGitObserver.ts";
import { projectTerminalSummary } from "./hermesTerminalObserver.ts";

export interface T4ThreadFacts {
  readonly threadId: string;
  readonly runtimeMode: string | undefined;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly provider: string | undefined;
  readonly available: boolean;
}

export interface T4Capture {
  readonly git: ReadonlyArray<Omit<GitEvidence, "id" | "p" | "by" | "account">>;
  readonly ci: ReadonlyArray<Omit<CiEvidence, "id" | "p" | "by" | "account">>;
  readonly terminals: ReadonlyArray<Omit<TerminalEvidence, "id" | "p" | "by" | "account">>;
  readonly policies: ReadonlyArray<Omit<RuntimePolicy, "id" | "p" | "by" | "account">>;
  readonly capabilities: ReadonlyArray<Omit<ProviderCapability, "id" | "p" | "by" | "account">>;
  readonly graph: ReadonlyArray<T4GraphNode>;
}

export interface T4GraphNode {
  readonly environment: string;
  readonly id: string;
  readonly provenance: string;
  readonly kind: "run" | "child_run" | "worktree" | "branch" | "sha" | "terminal";
  readonly state: "active" | "orphan" | "unavailable";
  readonly parentId?: string | undefined;
}

export interface ObserveT4 {
  readonly capture: (links: ReadonlyArray<T3Link>) => Effect.Effect<T4Capture>;
  readonly thread: (threadId: string) => Effect.Effect<T4ThreadFacts | null>;
  readonly managedCeiling: RuntimeMode | undefined;
}

export const EMPTY_T4_CAPTURE: T4Capture = {
  git: [],
  ci: [],
  terminals: [],
  policies: [],
  capabilities: [],
  graph: [],
};

interface T4Reader {
  readonly now: () => string;
  readonly gitRun: HermesGitRun;
  readonly terminals: Effect.Effect<
    ReadonlyArray<{
      readonly threadId: string;
      readonly terminalId: string;
      readonly cwd: string;
      readonly worktreePath: string | null;
      readonly status: "starting" | "running" | "exited" | "error";
      readonly exitCode: number | null;
      readonly hasRunningSubprocess: boolean;
    }>
  >;
  readonly thread: (threadId: string) => Effect.Effect<T4ThreadFacts | null>;
  readonly managedCeiling: RuntimeMode | undefined;
  readonly ciArtifacts?: ReadonlyArray<{
    readonly node: string;
    readonly runId: string;
    readonly bytes: Uint8Array;
    readonly sourceRef: string;
  }>;
  readonly sha256: (bytes: Uint8Array) => string;
}

const pathOf = (link: T3Link): string | undefined =>
  link.worktreePath ?? (link.targetKind === "worktree" ? link.externalId : undefined);

const worktreePathOfNode = (links: ReadonlyArray<T3Link>, node: string): string | undefined => {
  const match = links.find((link) => link.node === node && pathOf(link) !== undefined);
  return match === undefined ? undefined : pathOf(match);
};

const runOnNode = (links: ReadonlyArray<T3Link>, node: string) =>
  links.find(
    (link) => (link.targetKind === "run" || link.targetKind === "child_run") && link.node === node,
  );

const runForTerminal = (
  links: ReadonlyArray<T3Link>,
  threadId: string,
  worktreePath: string | null,
) =>
  worktreePath === null
    ? undefined
    : links.find((link) => {
        if (link.targetKind !== "run" && link.targetKind !== "child_run") return false;
        if (link.parentThreadId !== threadId) return false;
        return (link.worktreePath ?? worktreePathOfNode(links, link.node)) === worktreePath;
      });

const readLocalCiArtifacts = (
  worktreePath: string,
  node: string,
  runId: string,
): Array<{ node: string; runId: string; bytes: Uint8Array; sourceRef: string }> => {
  const directory = NodePath.join(worktreePath, ".hermes-ci");
  if (!NodeFS.existsSync(directory) || !NodeFS.statSync(directory).isDirectory()) return [];
  return NodeFS.readdirSync(directory)
    .filter((name) => NodeFS.statSync(NodePath.join(directory, name)).isFile())
    .map((name) => ({
      node,
      runId,
      bytes: NodeFS.readFileSync(NodePath.join(directory, name)),
      sourceRef: `local-ci:${name}`,
    }));
};

/** Builds the observational graph. An unavailable source never concludes the activity. */
export function correlateT4Graph(
  links: ReadonlyArray<T3Link>,
  git: T4Capture["git"],
  terminals: T4Capture["terminals"],
  branches: ReadonlyArray<{
    readonly environment: string;
    readonly branch: string;
    readonly worktreePath: string | null;
    readonly provenance: string;
  }> = [],
): Array<T4GraphNode> {
  const graph: Array<T4GraphNode> = [];
  for (const link of links) {
    graph.push({
      environment: link.environment,
      id: link.externalId,
      provenance: link.provenance,
      kind:
        link.targetKind === "run" ||
        link.targetKind === "child_run" ||
        link.targetKind === "worktree"
          ? link.targetKind
          : "run",
      state: link.state,
      parentId: link.parentRunId ?? link.parentThreadId,
    });
  }
  for (const item of git) {
    graph.push({
      environment: item.environment,
      id: item.worktreePath,
      provenance: item.sourceRef,
      kind: "worktree",
      state: item.readable ? "active" : "unavailable",
    });
    if (item.headSha !== undefined) {
      graph.push({
        environment: item.environment,
        id: item.headSha,
        provenance: item.sourceRef,
        kind: "sha",
        state: item.readable ? "active" : "unavailable",
        parentId: item.worktreePath,
      });
    }
  }
  for (const item of terminals) {
    graph.push({
      environment: "local",
      id: item.threadId === undefined ? item.terminalId : `${item.threadId}:${item.terminalId}`,
      provenance: "TerminalSummary",
      kind: "terminal",
      state: item.readable ? "active" : "unavailable",
      parentId: item.worktreePath,
    });
  }
  for (const item of branches) {
    graph.push({
      environment: item.environment,
      id: item.branch,
      provenance: item.provenance,
      kind: "branch",
      state: "active",
      ...(item.worktreePath ? { parentId: item.worktreePath } : {}),
    });
  }
  return graph;
}

export function makeObserveT4(reader: T4Reader): ObserveT4 {
  return {
    managedCeiling: reader.managedCeiling,
    thread: reader.thread,
    capture: Effect.fn("ObserveT4.capture")(function* (links) {
      const now = reader.now();
      const git: Array<T4Capture["git"][number]> = [];
      const branchesFromGit: Array<{
        environment: string;
        branch: string;
        worktreePath: string | null;
        provenance: string;
      }> = [];
      const worktrees = [
        ...new Set(
          links.flatMap((link) => {
            const path = pathOf(link);
            return path === undefined ? [] : [path];
          }),
        ),
      ];
      for (const worktreePath of worktrees) {
        const link =
          links.find((item) => pathOf(item) === worktreePath) ??
          links.find((item) => item.targetKind === "worktree" && item.externalId === worktreePath);
        if (link === undefined) continue;
        let observed: HermesGitObservation | undefined;
        const attempt = yield* Effect.promise(() =>
          observeHermesGit(worktreePath, reader.gitRun).then(
            (value) => value,
            () => undefined,
          ),
        );
        if (attempt !== undefined) observed = attempt;
        git.push({
          node: link.node,
          environment: link.environment,
          worktreePath,
          ...(observed?.headSha ? { headSha: observed.headSha } : {}),
          sourceRef: observed === undefined ? "git-observation-refused" : "git-read-only",
          observedAt: now,
          readable: observed !== undefined,
          verification: observed === undefined ? "declared" : "verified",
        });
        if (observed?.branch) {
          branchesFromGit.push({
            environment: link.environment,
            branch: observed.branch,
            worktreePath,
            provenance: "git-read-only",
          });
        }
      }
      const localCi = worktrees.flatMap((worktreePath) => {
        const nodes = [
          ...new Set(
            links.filter((item) => pathOf(item) === worktreePath).map((item) => item.node),
          ),
        ];
        return nodes.flatMap((node) => {
          const run = runOnNode(links, node);
          if (run === undefined) return [];
          return readLocalCiArtifacts(worktreePath, node, run.externalId);
        });
      });
      const listed = yield* reader.terminals.pipe(Effect.catchCause(() => Effect.succeed([])));
      const terminals = listed.flatMap((summary) => {
        const projected = projectTerminalSummary(summary);
        const run = runForTerminal(links, projected.threadId, projected.worktreePath);
        if (run === undefined) return [];
        return [
          {
            node: run.node,
            threadId: projected.threadId,
            terminalId: projected.terminalId,
            cwd: projected.cwd,
            worktreePath: projected.worktreePath ?? "",
            status: projected.status,
            exitCode: projected.exitCode,
            hasRunningSubprocess: projected.hasRunningSubprocess,
            observedAt: now,
            readable: true,
            verification: "verified" as const,
          },
        ];
      });
      const policies: Array<T4Capture["policies"][number]> = [];
      const capabilities: Array<T4Capture["capabilities"][number]> = [];
      const branches = [...branchesFromGit];
      const ceiling = hermesRuntimeCeiling(reader.managedCeiling);
      for (const link of links.filter((item) => item.targetKind === "thread")) {
        const facts = yield* reader
          .thread(link.externalId)
          .pipe(Effect.catchCause(() => Effect.succeed(null)));
        const mode = facts?.runtimeMode;
        policies.push({
          threadId: link.externalId,
          observedMode: mode ?? "unavailable",
          ceiling,
          alertFullAccess: mode === "full-access",
          at: now,
        });
        const provider = facts?.provider ?? "unknown";
        capabilities.push({
          provider,
          capability: "thread_dispatch",
          status: facts === null || !facts.available ? "absent" : "unknown",
          observedAt: now,
        });
        if (facts?.branch) {
          branches.push({
            environment: link.environment,
            branch: facts.branch,
            worktreePath: facts.worktreePath,
            provenance: "thread-shell",
          });
        }
      }
      const ci = [...localCi, ...(reader.ciArtifacts ?? [])].map((artifact) => {
        const correlated = links.some(
          (link) =>
            (link.targetKind === "run" || link.targetKind === "child_run") &&
            link.externalId === artifact.runId &&
            link.node === artifact.node,
        );
        return {
          node: artifact.node,
          runId: artifact.runId,
          artifactSha256: reader.sha256(artifact.bytes),
          sourceRef: artifact.sourceRef,
          observedAt: now,
          readable: true,
          verification: correlated ? ("verified" as const) : ("declared" as const),
        };
      });
      return {
        git,
        ci,
        terminals,
        policies,
        capabilities,
        graph: correlateT4Graph(links, git, terminals, branches),
      };
    }),
  };
}

export function sensitiveOperationAllowed(
  capabilities: ReadonlyArray<{
    readonly provider?: string;
    readonly capability: string;
    readonly status: string;
  }>,
  required: string,
  provider: string,
): boolean {
  const match = capabilities.find(
    (item) => item.capability === required && item.provider === provider,
  );
  return hermesCapabilityAllowed(match?.status);
}

export function decisionRuntimeAllowed(
  mode: string | undefined,
  managed: RuntimeMode | undefined,
): boolean {
  return hermesRuntimeAllowed(mode, managed);
}
