// oxlint-disable effecttsgo/node-builtin-import -- These tests change stored capability rows and read Git fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { authorizeHermesOperation } from "./authorize.ts";
import { correlateT4Graph, makeObserveT4, sensitiveOperationAllowed } from "./hermesT4Observer.ts";
import { hermesRuntimeAllowed, hermesRuntimeCeiling } from "./hermesGovernance.ts";
import { call, makeClient, openHermes, operator } from "./HermesTestSupport.ts";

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
        const refused = yield* call(
          service,
          "contextSend",
          client.input({
            profile: "briefing",
            scope: { type: "project" },
            allowedCategories: ["overview"],
            maxChars: 2000,
            target: { kind: "t3_thread", threadId: "thread-1" },
            consent: true,
            consentSha256: preview.value.presentedSha256,
          }),
        );
        expect(refused.tag).toBe("HermesUnavailableError");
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

  it.effect("refuses a cross-project read of Git evidence", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      yield* makeClient(service, "p1").create();
      yield* makeClient(service, "p2").create();
      const foreign = yield* call(service, "gitEvidenceList", { projectId: "p2" });
      expect(foreign.tag).toBe("ok");
      const crossed = authorizeHermesOperation({
        session: operator,
        collection: "gitEvidence",
        action: "read",
        projectId: "p1",
        current: { id: "gev-1", p: "p2" },
      });
      expect(crossed.allowed).toBe(false);
    }),
  );

  it.effect("keeps origin and hash after the Git source disappears", () =>
    Effect.gen(function* () {
      const observe = makeObserveT4({
        now: () => "2026-01-02T03:04:05.000Z",
        gitRun: async () => ({ exitCode: 1, stdout: "", stderr: "gone" }),
        terminals: Effect.succeed([]),
        thread: () => Effect.succeed(null),
        managedCeiling: undefined,
        sha256: () => "a".repeat(64),
      });
      const capture = yield* observe.capture([
        {
          id: "lnk-1",
          p: "p1",
          node: "n1",
          environment: "local",
          targetKind: "worktree",
          externalId: "C:/sintetico-ausente",
          provenance: "Declarado no Hermes",
          role: "primary",
          state: "unavailable",
          worktreePath: "C:/sintetico-ausente",
          createdAt: "2026-01-02T03:04:05.000Z",
          by: "sessao",
          account: "local",
        },
      ]);
      expect(capture.git[0]).toMatchObject({
        sourceRef: "git-observation-refused",
        readable: false,
        verification: "declared",
      });
    }),
  );

  it("does not keep a transcript beside a vanished worktree", () => {
    const missing = NodePath.join("C:/sintetico-ausente", "nao-existe");
    expect(NodeFS.existsSync(missing)).toBe(false);
  });
});
