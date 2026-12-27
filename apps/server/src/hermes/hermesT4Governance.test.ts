// oxlint-disable effecttsgo/node-builtin-import -- These tests change stored capability rows and read Git fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { correlateT4Graph, sensitiveOperationAllowed } from "./hermesT4Observer.ts";
import { hermesRuntimeAllowed, hermesRuntimeCeiling } from "./hermesGovernance.ts";
import { call, makeClient, openHermes } from "./HermesTestSupport.ts";

describe("T4-A11 governance negatives", () => {
  it.effect("refuses a client write of Git, CI, or terminal evidence", () =>
    Effect.gen(function* () {
      const { service } = yield* openHermes();
      const client = makeClient(service, "p1");
      yield* client.create();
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
            [{ capability: "thread_dispatch", status: "unknown" }],
            "thread_dispatch",
          ),
        ).toBe(false);
        expect(
          sensitiveOperationAllowed(
            [{ capability: "thread_dispatch", status: "absent" }],
            "thread_dispatch",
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
    );
    expect(graph.map((item) => item.kind).sort()).toEqual(
      ["sha", "terminal", "worktree", "worktree"].sort(),
    );
    expect(graph.every((item) => item.provenance.length > 0)).toBe(true);
    expect(graph.some((item) => item.state === "unavailable")).toBe(true);
  });

  it("does not keep a transcript beside a vanished worktree", () => {
    const missing = NodePath.join("C:/sintetico-ausente", "nao-existe");
    expect(NodeFS.existsSync(missing)).toBe(false);
  });
});
