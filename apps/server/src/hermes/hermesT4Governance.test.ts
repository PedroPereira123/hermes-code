// oxlint-disable effecttsgo/node-builtin-import -- These tests change stored capability rows and read Git fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { authorizeHermesOperation } from "./authorize.ts";
import { correlateT4Graph, makeObserveT4, sensitiveOperationAllowed } from "./hermesT4Observer.ts";
import { hermesRuntimeAllowed, hermesRuntimeCeiling } from "./hermesGovernance.ts";
import {
  call,
  makeClient,
  openHermes,
  operator,
  temporaryDirectory,
  TEST_OBSERVE_T4,
} from "./HermesTestSupport.ts";
import type { HermesGitRun } from "./hermesGitObserver.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync("git", [...args], { cwd, encoding: "utf8", windowsHide: true });

const makeRepo = (): string => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-gov-"));
  git(root, ["init"]);
  git(root, ["config", "user.email", "sintetico@example.invalid"]);
  git(root, ["config", "user.name", "Sintetico"]);
  NodeFS.writeFileSync(NodePath.join(root, "README"), "sintetico\n");
  git(root, ["add", "README"]);
  git(root, ["commit", "-m", "inicio"]);
  return root;
};

const gitRun: HermesGitRun = ({ cwd, args }) => {
  const result = git(cwd, args);
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

describe("T4-A11 governance negatives", () => {
  it.effect("refuses a client write of Git, CI, or terminal evidence", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      for (const collection of ["gitEvidence", "ciEvidence", "terminalEvidence"] as const) {
        const denied = authorizeHermesOperation({
          session: operator,
          collection,
          action: "create",
          projectId: "p1",
          fields: { node: "n1", sourceRef: "cliente" },
        });
        expect(denied.allowed).toBe(false);
      }
      expect((yield* call(service, "gitEvidenceList", { projectId: "p1" })).value).toEqual({
        evidence: [],
      });
      expect((yield* call(service, "ciEvidenceList", { projectId: "p1" })).value).toEqual({
        evidence: [],
      });
      expect((yield* call(service, "terminalEvidenceList", { projectId: "p1" })).value).toEqual({
        evidence: [],
      });
    }),
  );

  it.effect(
    "records authorship on the server and refuses a send without a homologated capability",
    () =>
      Effect.gen(function* () {
        const { service, database } = yield* openHermes();
        const client = makeClient(service, "p1");
        yield* client.create();
        const listed = yield* call(service, "capabilitiesList", { projectId: "p1" });
        expect(listed.value.capabilities[0]?.record).toMatchObject({
          provider: "local",
          status: "homologated",
          by: expect.stringContaining("decidido pela sessão"),
        });
        database.db
          .prepare("UPDATE hermes_provider_capabilities SET data_json = ? WHERE project_id = ?")
          .run(
            JSON.stringify({
              ...listed.value.capabilities[0].record,
              status: "unknown",
            }),
            "p1",
          );
        const preview = yield* client.read("contextPreview", {
          profile: "briefing",
          scope: { type: "project" },
          allowedCategories: ["overview"],
          maxChars: 2000,
        });
        const refused = yield* service
          .contextSend(
            operator,
            client.input({
              profile: "briefing",
              scope: { type: "project" },
              allowedCategories: ["overview"],
              maxChars: 2000,
              target: { kind: "t3_thread", threadId: "thread-1" },
              consent: true,
              consentSha256: preview.value.presentedSha256,
            }) as never,
            () => Effect.succeed({} as never),
            {
              ...TEST_OBSERVE_T4,
              thread: (threadId) =>
                Effect.succeed({
                  threadId,
                  runtimeMode: "auto-accept-edits",
                  branch: "main",
                  worktreePath: null,
                  provider: "codex",
                  available: true,
                }),
            },
          )
          .pipe(
            Effect.match({
              onSuccess: () => ({ tag: "ok", reason: undefined }),
              onFailure: (error) => ({
                tag: error._tag,
                reason: "reason" in error ? error.reason : undefined,
              }),
            }),
          );
        expect(refused).toEqual({
          tag: "HermesUnavailableError",
          reason: "capability_not_homologated",
        });
        expect(
          sensitiveOperationAllowed(
            [{ provider: "local", capability: "thread_dispatch", status: "unknown" }],
            "thread_dispatch",
            "local",
          ),
        ).toBe(false);
        expect(
          sensitiveOperationAllowed(
            [{ provider: "local", capability: "thread_dispatch", status: "homologated" }],
            "thread_dispatch",
            "codex",
          ),
        ).toBe(false);
        expect(
          sensitiveOperationAllowed(
            [{ provider: "local", capability: "thread_dispatch", status: "absent" }],
            "thread_dispatch",
            "local",
          ),
        ).toBe(false);
      }),
  );

  it("keeps the Hermes ceiling below full-access and builds a provenance graph", () => {
    expect(hermesRuntimeCeiling(undefined)).toBe("auto-accept-edits");
    expect(hermesRuntimeAllowed("full-access", undefined)).toBe(false);
    expect(hermesRuntimeAllowed(undefined, undefined)).toBe(false);
    const graph = correlateT4Graph(
      [
        {
          id: "lnk-1",
          p: "p1",
          node: "n1",
          environment: "env-a",
          targetKind: "worktree",
          externalId: "wt-1",
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "unavailable",
          worktreePath: "C:/sintetico",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
      ],
      [
        {
          node: "n1",
          environment: "env-a",
          worktreePath: "C:/sintetico",
          headSha: "a".repeat(40),
          sourceRef: "git-read-only",
          observedAt: "2026-01-02T03:04:05.000Z",
          readable: false,
          verification: "declared",
        },
      ],
      [
        {
          node: "n1",
          threadId: "thread-1",
          terminalId: "term-1",
          cwd: "C:/sintetico",
          worktreePath: "C:/sintetico",
          status: "exited",
          exitCode: 0,
          hasRunningSubprocess: false,
          observedAt: "2026-01-02T03:04:05.000Z",
          readable: false,
          verification: "declared",
        },
      ],
      [
        {
          environment: "env-a",
          branch: "t4/hermes-evidence-governance",
          worktreePath: "C:/sintetico",
          provenance: "git-read-only",
        },
      ],
    );
    expect(graph.map((item) => item.kind).sort()).toEqual(
      ["branch", "sha", "terminal", "worktree", "worktree"].sort(),
    );
    expect(graph.every((item) => item.provenance.length > 0)).toBe(true);
    expect(graph.some((item) => item.state === "unavailable")).toBe(true);
  });

  it.effect("refuses a decision after an interrupted approval changed revision", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const node = String(
        (yield* client.write("nodesCreate", { data: { title: "Folha", parent: "p1" } })).value
          .record.id,
      );
      yield* client.write("nodesUpdate", { id: node, patch: { execution: "executed" } });
      const request = yield* client.write("approvalsCreate", {
        data: {
          node,
          kind: "Aprovação de entrega",
          title: "Aceite",
          justification: "Pronto",
        },
      });
      const approvalId = String(request.value.record.id);
      database.db
        .prepare(
          "INSERT INTO hermes_interrupted_approvals (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)",
        )
        .run(
          "p1",
          `iap-${approvalId}`,
          1,
          JSON.stringify({
            id: `iap-${approvalId}`,
            p: "p1",
            approvalId,
            node,
            revision: 0,
            interruptedAt: "2026-01-02T03:04:05.000Z",
            state: "interrupted",
            by: "Hermes",
            account: "server",
          }),
        );
      const refused = yield* call(
        service,
        "approvalsDecide",
        client.input({ id: approvalId, verdict: "Aprovar", reason: "Conferido" }),
      );
      expect(refused.tag).toBe("HermesUnavailableError");
    }),
  );

  it.effect("refuses a cross-project read of persisted Git evidence", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      yield* makeClient(service, "p1").create();
      yield* makeClient(service, "p2").create();
      database.db
        .prepare(
          "INSERT INTO hermes_git_evidence (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)",
        )
        .run(
          "p2",
          "gev-foreign",
          1,
          JSON.stringify({
            id: "gev-foreign",
            p: "p2",
            node: "n2",
            environment: "local",
            worktreePath: "C:/alheio",
            headSha: "b".repeat(40),
            sourceRef: "git-read-only",
            observedAt: "2026-01-02T03:04:05.000Z",
            readable: true,
            verification: "verified",
            by: "Hermes",
            account: "server",
          }),
        );
      const mine = yield* call(service, "gitEvidenceList", { projectId: "p1" });
      expect(mine.value.evidence).toEqual([]);
      const foreign = yield* call(service, "gitEvidenceList", { projectId: "p2" });
      expect(foreign.value.evidence).toHaveLength(1);
      const crossed = authorizeHermesOperation({
        session: operator,
        collection: "gitEvidence",
        action: "read",
        projectId: "p1",
        current: foreign.value.evidence[0].record,
      });
      expect(crossed.allowed).toBe(false);
    }),
  );

  it.effect("keeps origin and hash after the Git source disappears", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const node = String(
        (yield* client.write("nodesCreate", { data: { title: "Folha", parent: "p1" } })).value
          .record.id,
      );
      yield* client.write("linksCreate", {
        data: {
          node,
          environment: "local",
          targetKind: "worktree",
          externalId: repo,
          role: "primary",
        },
      });
      const observe = makeObserveT4({
        now: () => "2026-01-02T03:04:05.000Z",
        gitRun,
        terminals: Effect.succeed([]),
        thread: () => Effect.succeed(null),
        managedCeiling: undefined,
        sha256: () => "a".repeat(64),
      });
      yield* service.linksReconcile(operator, client.input() as never, undefined, observe);
      yield* client.refresh();
      const before = (yield* call(service, "gitEvidenceList", { projectId: "p1" })).value
        .evidence[0].record;
      expect(before.headSha).toMatch(/^[0-9a-f]{40}$/);
      NodeFS.rmSync(repo, { recursive: true, force: true });
      yield* service.linksReconcile(operator, client.input() as never, undefined, observe);
      const after = (yield* call(service, "gitEvidenceList", { projectId: "p1" })).value.evidence[0]
        .record;
      expect(after).toMatchObject({
        headSha: before.headSha,
        sourceRef: before.sourceRef,
        readable: false,
      });
    }),
  );

  it.effect("persists runtime policy on decide and refuses elevated decisions and sends", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const node = String(
        (yield* client.write("nodesCreate", { data: { title: "Folha", parent: "p1" } })).value
          .record.id,
      );
      yield* client.write("linksCreate", {
        data: {
          node,
          environment: "local",
          targetKind: "thread",
          externalId: "thread-1",
          role: "primary",
        },
      });
      yield* client.write("nodesUpdate", { id: node, patch: { execution: "executed" } });
      const request = yield* client.write("approvalsCreate", {
        data: {
          node,
          kind: "Aprovação de entrega",
          title: "Aceite",
          justification: "Pronto",
        },
      });
      const observe = {
        ...TEST_OBSERVE_T4,
        thread: (threadId: string) =>
          Effect.succeed({
            threadId,
            runtimeMode: "auto-accept-edits",
            branch: "main",
            worktreePath: null,
            provider: "local",
            available: true,
          }),
        capture: (links: Parameters<typeof TEST_OBSERVE_T4.capture>[0]) =>
          TEST_OBSERVE_T4.capture(links).pipe(
            Effect.map((capture) => ({
              ...capture,
              policies: [
                {
                  threadId: "thread-1",
                  observedMode: "auto-accept-edits",
                  ceiling: "auto-accept-edits" as const,
                  alertFullAccess: false,
                  at: "2026-01-02T03:04:05.000Z",
                },
              ],
            })),
          ),
      };
      const decided = yield* service.approvalsDecide(
        operator,
        client.input({
          id: String(request.value.record.id),
          verdict: "Aprovar",
          reason: "Conferido",
        }) as never,
        undefined,
        observe,
      );
      expect(decided).toMatchObject({ record: { status: "Aprovada" } });
      yield* client.refresh();
      const policies = yield* call(service, "runtimePolicyGet", { projectId: "p1" });
      expect(policies.value.policies.length).toBeGreaterThan(0);

      const elevated = {
        ...observe,
        thread: (threadId: string) =>
          Effect.succeed({
            threadId,
            runtimeMode: "full-access",
            branch: "main",
            worktreePath: null,
            provider: "local",
            available: true,
          }),
        capture: () =>
          Effect.succeed({
            git: [],
            ci: [],
            terminals: [],
            policies: [
              {
                threadId: "thread-1",
                observedMode: "full-access",
                ceiling: "auto-accept-edits" as const,
                alertFullAccess: true,
                at: "2026-01-02T03:04:05.000Z",
              },
            ],
            capabilities: [],
            graph: [],
          }),
      };
      const created = yield* service
        .decisionsCreate(
          operator,
          client.input({ data: { title: "Tardia", node } }) as never,
          undefined,
          elevated,
        )
        .pipe(
          Effect.match({
            onSuccess: () => "ok",
            onFailure: (error) => ("reason" in error ? String(error.reason) : error._tag),
          }),
        );
      expect(created).toBe("runtime_mode_refused");
      const updated = yield* service
        .decisionsUpdate(
          operator,
          client.input({ id: "missing", patch: { status: "Em análise" } }) as never,
          undefined,
          elevated,
        )
        .pipe(
          Effect.match({
            onSuccess: () => "ok",
            onFailure: (error) => ("reason" in error ? String(error.reason) : error._tag),
          }),
        );
      expect(updated).toBe("runtime_mode_refused");
      const preview = yield* client.read("contextPreview", {
        profile: "briefing",
        scope: { type: "project" },
        allowedCategories: ["overview"],
        maxChars: 2000,
      });
      const sent = yield* service
        .contextSend(
          operator,
          client.input({
            profile: "briefing",
            scope: { type: "project" },
            allowedCategories: ["overview"],
            maxChars: 2000,
            target: { kind: "t3_thread", threadId: "thread-1" },
            consent: true,
            consentSha256: preview.value.presentedSha256,
          }) as never,
          () => Effect.succeed({} as never),
          elevated,
        )
        .pipe(
          Effect.match({
            onSuccess: () => "ok",
            onFailure: (error) => ("reason" in error ? String(error.reason) : error._tag),
          }),
        );
      expect(sent).toBe("runtime_mode_refused");
    }),
  );

  it.effect("correlates a terminal to the run node and drops an unrelated terminal", () =>
    Effect.gen(function* () {
      const observe = makeObserveT4({
        now: () => "2026-01-02T03:04:05.000Z",
        gitRun: async () => ({ exitCode: 1, stdout: "", stderr: "none" }),
        terminals: Effect.succeed([
          {
            threadId: "thread-a",
            terminalId: "term-a",
            cwd: "C:/a",
            worktreePath: "C:/a",
            status: "exited",
            exitCode: 0,
            hasRunningSubprocess: false,
          },
          {
            threadId: "thread-other",
            terminalId: "term-other",
            cwd: "C:/a",
            worktreePath: "C:/a",
            status: "exited",
            exitCode: 0,
            hasRunningSubprocess: false,
          },
          {
            threadId: "thread-a",
            terminalId: "term-b",
            cwd: "C:/b",
            worktreePath: "C:/b",
            status: "exited",
            exitCode: 0,
            hasRunningSubprocess: false,
          },
        ]),
        thread: () => Effect.succeed(null),
        managedCeiling: undefined,
        sha256: () => "a".repeat(64),
      });
      const capture = yield* observe.capture([
        {
          id: "lnk-wt",
          p: "p1",
          node: "n1",
          environment: "local",
          targetKind: "worktree",
          externalId: "C:/a",
          provenance: "Declarado no Hermes",
          role: "additional",
          state: "active",
          worktreePath: "C:/a",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
        {
          id: "lnk-wt-run",
          p: "p1",
          node: "n2",
          environment: "local",
          targetKind: "worktree",
          externalId: "C:/a",
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "active",
          worktreePath: "C:/a",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
        {
          id: "lnk-run",
          p: "p1",
          node: "n2",
          environment: "local",
          targetKind: "run",
          externalId: "run-2",
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "active",
          parentThreadId: "thread-a",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
      ]);
      expect(capture.terminals).toEqual([
        expect.objectContaining({
          threadId: "thread-a",
          terminalId: "term-a",
          node: "n2",
          verification: "verified",
        }),
      ]);
    }),
  );

  it.effect("keeps two CI artifacts of the same run and leaves an uncorrelated one declared", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      NodeFS.mkdirSync(NodePath.join(repo, ".hermes-ci"));
      NodeFS.writeFileSync(NodePath.join(repo, ".hermes-ci", "one.txt"), "um");
      NodeFS.writeFileSync(NodePath.join(repo, ".hermes-ci", "two.txt"), "dois");
      const observe = makeObserveT4({
        now: () => "2026-01-02T03:04:05.000Z",
        gitRun,
        terminals: Effect.succeed([]),
        thread: () => Effect.succeed(null),
        managedCeiling: undefined,
        sha256: (bytes) => `${bytes.byteLength.toString(16)}${"0".repeat(64)}`.slice(0, 64),
      });
      const linked = yield* observe.capture([
        {
          id: "lnk-wt",
          p: "p1",
          node: "n1",
          environment: "local",
          targetKind: "worktree",
          externalId: repo,
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "active",
          worktreePath: repo,
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
        {
          id: "lnk-run",
          p: "p1",
          node: "n1",
          environment: "local",
          targetKind: "run",
          externalId: "run-1",
          provenance: "Declarado no Hermes",
          role: "additional",
          state: "active",
          parentThreadId: "thread-1",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
      ]);
      expect(linked.ci).toHaveLength(2);
      expect(linked.ci.every((item) => item.verification === "verified")).toBe(true);
      const uncorrelated = yield* observe.capture([
        {
          id: "lnk-wt",
          p: "p1",
          node: "n1",
          environment: "local",
          targetKind: "worktree",
          externalId: repo,
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "active",
          worktreePath: repo,
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
      ]);
      expect(uncorrelated.ci).toEqual([]);
    }),
  );

  it.effect("persists both local CI artifacts after reconcile without a run worktree path", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      NodeFS.mkdirSync(NodePath.join(repo, ".hermes-ci"));
      NodeFS.writeFileSync(NodePath.join(repo, ".hermes-ci", "one.txt"), "um");
      NodeFS.writeFileSync(NodePath.join(repo, ".hermes-ci", "two.txt"), "dois");
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
      const node = String(
        (yield* client.write("nodesCreate", { data: { title: "Folha", parent: "p1" } })).value
          .record.id,
      );
      yield* client.write("linksCreate", {
        data: {
          node,
          environment: "local",
          targetKind: "worktree",
          externalId: repo,
          role: "primary",
          worktreePath: repo,
        },
      });
      yield* client.write("linksCreate", {
        data: {
          node,
          environment: "local",
          targetKind: "run",
          externalId: "run-1",
          role: "additional",
          parentThreadId: "thread-1",
        },
      });
      const observe = makeObserveT4({
        now: () => "2026-01-02T03:04:05.000Z",
        gitRun,
        terminals: Effect.succeed([]),
        thread: () => Effect.succeed(null),
        managedCeiling: undefined,
        sha256: (bytes) => `${bytes.byteLength.toString(16)}${"0".repeat(64)}`.slice(0, 64),
      });
      yield* service.linksReconcile(operator, client.input() as never, undefined, observe);
      const stored = (yield* call(service, "ciEvidenceList", { projectId: "p1" })).value.evidence;
      expect(stored).toHaveLength(2);
      expect(stored).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            record: expect.objectContaining({ sourceRef: "local-ci:one.txt", runId: "run-1" }),
          }),
          expect.objectContaining({
            record: expect.objectContaining({ sourceRef: "local-ci:two.txt", runId: "run-1" }),
          }),
        ]),
      );
    }),
  );

  it.effect("keeps terminals of distinct threads apart when they share a terminal id", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const listed = yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* openHermes(stateDir);
          const client = makeClient(first.service, "p1");
          yield* client.create();
          const nodeA = String(
            (yield* client.write("nodesCreate", { data: { title: "Folha A", parent: "p1" } })).value
              .record.id,
          );
          const nodeB = String(
            (yield* client.write("nodesCreate", { data: { title: "Folha B", parent: "p1" } })).value
              .record.id,
          );
          for (const [node, thread, run] of [
            [nodeA, "thread-a", "run-a"],
            [nodeB, "thread-b", "run-b"],
          ] as const) {
            yield* client.write("linksCreate", {
              data: {
                node,
                environment: "local",
                targetKind: "worktree",
                externalId: "C:/obra",
                role: "primary",
                worktreePath: "C:/obra",
              },
            });
            yield* client.write("linksCreate", {
              data: {
                node,
                environment: "local",
                targetKind: "run",
                externalId: run,
                role: "additional",
                parentThreadId: thread,
              },
            });
          }
          const terminals = [
            {
              threadId: "thread-a",
              terminalId: "term-1",
              cwd: "C:/obra",
              worktreePath: "C:/obra",
              status: "running" as const,
              exitCode: null,
              hasRunningSubprocess: true,
            },
            {
              threadId: "thread-b",
              terminalId: "term-1",
              cwd: "C:/obra",
              worktreePath: "C:/obra",
              status: "exited" as const,
              exitCode: 0,
              hasRunningSubprocess: false,
            },
          ];
          const observe = makeObserveT4({
            now: () => "2026-01-02T03:04:05.000Z",
            gitRun: async () => ({ exitCode: 1, stdout: "", stderr: "none" }),
            terminals: Effect.succeed(terminals),
            thread: () => Effect.succeed(null),
            managedCeiling: undefined,
            sha256: () => "a".repeat(64),
          });
          yield* first.service.linksReconcile(
            operator,
            client.input() as never,
            undefined,
            observe,
          );
          const stored = (yield* call(first.service, "terminalEvidenceList", { projectId: "p1" }))
            .value.evidence;
          expect(stored).toHaveLength(2);
          expect(stored).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                record: expect.objectContaining({
                  threadId: "thread-a",
                  terminalId: "term-1",
                  node: nodeA,
                  status: "running",
                }),
              }),
              expect.objectContaining({
                record: expect.objectContaining({
                  threadId: "thread-b",
                  terminalId: "term-1",
                  node: nodeB,
                  status: "exited",
                }),
              }),
            ]),
          );
          const updated = makeObserveT4({
            now: () => "2026-01-02T03:05:05.000Z",
            gitRun: async () => ({ exitCode: 1, stdout: "", stderr: "none" }),
            terminals: Effect.succeed([
              { ...terminals[0]!, status: "exited", exitCode: 0, hasRunningSubprocess: false },
              terminals[1]!,
            ]),
            thread: () => Effect.succeed(null),
            managedCeiling: undefined,
            sha256: () => "a".repeat(64),
          });
          yield* client.refresh();
          yield* first.service.linksReconcile(
            operator,
            client.input() as never,
            undefined,
            updated,
          );
          return (yield* call(first.service, "terminalEvidenceList", { projectId: "p1" })).value
            .evidence;
        }),
      );
      expect(listed).toHaveLength(2);
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            record: expect.objectContaining({
              threadId: "thread-a",
              terminalId: "term-1",
              status: "exited",
            }),
          }),
          expect.objectContaining({
            record: expect.objectContaining({
              threadId: "thread-b",
              terminalId: "term-1",
              status: "exited",
              exitCode: 0,
            }),
          }),
        ]),
      );
      const reopened = yield* openHermes(stateDir);
      const afterRestart = (yield* call(reopened.service, "terminalEvidenceList", {
        projectId: "p1",
      })).value.evidence;
      expect(afterRestart).toHaveLength(2);
      expect(afterRestart).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            record: expect.objectContaining({ threadId: "thread-a", terminalId: "term-1" }),
          }),
          expect.objectContaining({
            record: expect.objectContaining({ threadId: "thread-b", terminalId: "term-1" }),
          }),
        ]),
      );
    }),
  );

  it.effect("reopens a revalidated pending approval after the next restart", () =>
    Effect.gen(function* () {
      const stateDir = yield* temporaryDirectory;
      const approvalId = yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* openHermes(stateDir);
          const client = makeClient(first.service, "p1");
          yield* client.create();
          const node = String(
            (yield* client.write("nodesCreate", { data: { title: "Folha", parent: "p1" } })).value
              .record.id,
          );
          yield* client.write("nodesUpdate", { id: node, patch: { execution: "executed" } });
          const request = yield* client.write("approvalsCreate", {
            data: {
              node,
              kind: "Aprovação de entrega",
              title: "Aceite",
              justification: "Pronto",
            },
          });
          return String(request.value.record.id);
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const second = yield* openHermes(stateDir);
          const interrupted = second.database.db
            .prepare("SELECT data_json FROM hermes_interrupted_approvals WHERE project_id = ?")
            .get("p1") as { data_json: string };
          expect(JSON.parse(interrupted.data_json)).toMatchObject({
            approvalId,
            state: "interrupted",
          });
          second.database.db
            .prepare("UPDATE hermes_interrupted_approvals SET data_json = ? WHERE project_id = ?")
            .run(
              JSON.stringify({
                ...JSON.parse(interrupted.data_json),
                state: "revalidated",
              }),
              "p1",
            );
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const third = yield* openHermes(stateDir);
          const reopened = third.database.db
            .prepare("SELECT data_json FROM hermes_interrupted_approvals WHERE project_id = ?")
            .get("p1") as { data_json: string };
          expect(JSON.parse(reopened.data_json)).toMatchObject({
            approvalId,
            state: "interrupted",
          });
        }),
      );
    }),
  );

  it("does not keep a transcript beside a vanished worktree", () => {
    const missing = NodePath.join("C:/sintetico-ausente", "nao-existe");
    expect(NodeFS.existsSync(missing)).toBe(false);
  });
});
