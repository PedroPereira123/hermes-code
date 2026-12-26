import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads the module it checks.
import * as NodeFS from "node:fs";
import { describe, it } from "vite-plus/test";

import { addEvidence, updateNode } from "../src/ops.ts";
import {
  computeReapprovalFatigue,
  handoffEvidence,
  linkEvidence,
  reconcileObservations,
  type ReconciliationInput,
  type T3Observations,
} from "../src/reconciliation.ts";
import { SCHEMA, schemaIssues } from "../src/schema.ts";
import type { AcceptanceRecord, HandoffCheckpoint, T3Link } from "../src/types.ts";
import { ambientEffects, importsOf, prohibitedImports } from "./support/boundary.ts";
import { must } from "./support/must.ts";
import { EXECUTED, nodeById, testNode, testState } from "./support/state.ts";
import { FIXED_ISO, createNodeSha256Digest, createTestDeps } from "./support/testPorts.ts";

const LATER = "2026-12-02T00:00:00.000Z";
const digest = createNodeSha256Digest();

const link = (id: string, extra: Partial<T3Link> = {}): T3Link => ({
  id,
  p: "x",
  node: "a",
  environment: "local",
  targetKind: "thread",
  externalId: `thread-${id}`,
  provenance: "Declarado no Hermes",
  role: "primary",
  state: "active",
  createdAt: FIXED_ISO,
  by: "sessão",
  account: "conta",
  ...extra,
});
const checkpoint = (extra: Partial<HandoffCheckpoint> = {}): HandoffCheckpoint => ({
  id: "hof-1",
  p: "x",
  node: "a",
  environment: "local",
  fromThreadId: "thread-1",
  toThreadId: "thread-2",
  manifestId: "brf-1",
  manifestSha256: "a".repeat(64),
  deliveryRevision: "b".repeat(64),
  summary: "Continuar a revisão",
  governance: "governed",
  provenance: "Registrado no Hermes",
  at: FIXED_ISO,
  by: "sessão",
  account: "conta",
  ...extra,
});
const nothing: T3Observations = { links: [], childRuns: [], handoffs: [] };
const reconcile = (
  observations: Partial<T3Observations>,
  input: Partial<Omit<ReconciliationInput, "observations">> = {},
) =>
  reconcileObservations({
    links: [],
    checkpoints: [],
    knownKeys: new Set<string>(),
    now: LATER,
    ...input,
    observations: { ...nothing, ...observations },
  });

const childRun = {
  environment: "local",
  threadId: "child-1",
  runId: "run-9",
  parentThreadId: "thread-1",
  status: "running",
};
const handoff = {
  environment: "local",
  handoffId: "h-1",
  fromThreadId: "thread-1",
  toThreadId: "thread-2",
};

describe("BY-03 child runs that T3 started on its own", () => {
  it("shows one that no link refers to, and records it once", () => {
    const first = reconcile({ childRuns: [childRun, childRun] }, { links: [link("1")] });
    NodeAssert.equal(first.externalChildRuns.length, 1);
    NodeAssert.equal(first.newExternalChildRuns.length, 1);
    const knownKeys = new Set(first.newExternalChildRuns.map(({ key }) => key));
    const again = reconcile({ childRuns: [childRun] }, { links: [link("1")], knownKeys });
    NodeAssert.deepEqual(again.externalChildRuns, first.externalChildRuns);
    NodeAssert.deepEqual(again.newExternalChildRuns, []);
  });

  it("accepts a link to the run or to its thread, but only in the same environment", () => {
    const external = (extra: Partial<T3Link>) =>
      reconcile({ childRuns: [childRun] }, { links: [link("9", extra)] }).externalChildRuns.length;
    NodeAssert.equal(external({ targetKind: "child_run", externalId: "run-9" }), 0);
    NodeAssert.equal(external({ externalId: "child-1" }), 0);
    NodeAssert.equal(external({ externalId: "run-9", environment: "remoto" }), 1);
    NodeAssert.equal(external({ externalId: "run-9", targetKind: "worktree" }), 1);
  });

  it("makes a removed child run an orphan and keeps its reference", () => {
    const child = link("9", { targetKind: "child_run", externalId: "run-9" });
    const { links, changedLinks } = reconcile(
      { links: [{ linkId: "9", presence: "absent" }] },
      { links: [child] },
    );
    NodeAssert.deepEqual(links, [
      { ...child, state: "orphan", lastObservedAt: LATER, lastObservedStatus: "absent" },
    ]);
    NodeAssert.deepEqual(
      changedLinks.map(({ previousState }) => previousState),
      ["active"],
    );
  });
});

describe("BY-04 a target that is gone, and one that nobody could check", () => {
  const worktree = link("w", {
    targetKind: "worktree",
    externalId: "wt",
    worktreePath: "C:/wt",
    lastObservedAt: FIXED_ISO,
    lastObservedStatus: "exists",
  });
  const stateFor = (observation: Partial<T3Observations["links"][number]> | null) =>
    must(
      reconcile(
        {
          links: observation ? [{ linkId: "w", presence: "present", ...observation }] : [],
        },
        { links: [worktree] },
      ).links[0],
      "link",
    );

  it("tells orphan from unavailable, and keeps what was last seen", () => {
    NodeAssert.equal(stateFor({ presence: "absent" }).state, "orphan");
    NodeAssert.equal(stateFor({ deleted: true }).state, "orphan");
    NodeAssert.equal(stateFor({ deleted: true }).lastObservedStatus, "deleted");
    for (const unseen of [stateFor({ presence: "unreachable" }), stateFor(null)]) {
      NodeAssert.deepEqual(unseen, { ...worktree, state: "unavailable" });
    }
  });

  it("does not call an unreachable target deleted, even if the answer says so", () => {
    NodeAssert.equal(stateFor({ presence: "unreachable", deleted: true }).state, "unavailable");
  });

  it("takes a target that is back as active again", () => {
    const [back] = reconcile(
      { links: [{ linkId: "w", presence: "present", status: "exists" }] },
      { links: [{ ...worktree, state: "orphan" }] },
    ).links;
    NodeAssert.equal(back?.state, "active");
  });
});

describe("BY-07 handoffs that Hermes did not govern", () => {
  it("flags a native handoff without a checkpoint, and records it once", () => {
    const { ungovernedHandoffs, newUngovernedHandoffs } = reconcile({ handoffs: [handoff] });
    NodeAssert.deepEqual(
      ungovernedHandoffs.map(({ governance, handoffId }) => [governance, handoffId]),
      [["ungoverned", "h-1"]],
    );
    const knownKeys = new Set(newUngovernedHandoffs.map(({ key }) => key));
    const again = reconcile({ handoffs: [handoff] }, { knownKeys });
    NodeAssert.equal(again.ungovernedHandoffs.length, 1);
    NodeAssert.equal(again.hasChanges, false);
  });

  it("accepts a checkpoint only between the same two threads of the same environment", () => {
    const left = (extra: Partial<HandoffCheckpoint>) =>
      reconcile({ handoffs: [handoff] }, { checkpoints: [checkpoint(extra)] }).ungovernedHandoffs
        .length;
    NodeAssert.equal(left({}), 0);
    NodeAssert.equal(left({ toThreadId: "thread-3" }), 1);
    NodeAssert.equal(left({ fromThreadId: "thread-3" }), 1);
    NodeAssert.equal(left({ environment: "remoto" }), 1);
  });

  it("lets one checkpoint govern one handoff, the nearest in time", () => {
    const handoffs = [
      { ...handoff, handoffId: "antigo", at: "2025-01-01T00:00:00.000Z" },
      { ...handoff, handoffId: "governado", at: "2026-01-02T00:00:00.000Z" },
      { ...handoff, handoffId: "novo", at: "2026-09-01T00:00:00.000Z" },
    ];
    const checkpoints = [checkpoint({ at: "2026-01-01T23:00:00.000Z" })];
    NodeAssert.deepEqual(
      reconcile({ handoffs }, { checkpoints }).ungovernedHandoffs.map((item) => item.handoffId),
      ["antigo", "novo"],
    );
  });
});

describe("BY-12 repetition changes nothing, and nothing advances the work", () => {
  it("reports no change when the same answers come again", () => {
    const observations: Partial<T3Observations> = {
      links: [
        { linkId: "1", presence: "present", status: "completed" },
        { linkId: "2", presence: "absent" },
        { linkId: "3", presence: "unreachable" },
      ],
      childRuns: [childRun],
      handoffs: [handoff],
    };
    const first = reconcile(observations, { links: [link("1"), link("2"), link("3")] });
    NodeAssert.equal(first.hasChanges, true);
    NodeAssert.equal(first.changedLinks.length, 3);
    const second = reconcile(observations, {
      links: first.links,
      now: "2027-01-01T00:00:00.000Z",
      knownKeys: new Set(
        [...first.newExternalChildRuns, ...first.newUngovernedHandoffs].map(({ key }) => key),
      ),
    });
    NodeAssert.equal(second.hasChanges, false);
    NodeAssert.deepEqual(second.links, first.links);
  });

  it("does not change what it was given", () => {
    const links = [Object.freeze(link("1"))];
    reconcile({ links: [{ linkId: "1", presence: "absent" }] }, { links });
    NodeAssert.deepEqual(links, [link("1")]);
  });

  it("leaves execution, review, and approval alone when it becomes candidate evidence", () => {
    const s = testState([
      testNode("a", "x", { ...EXECUTED, review: "awaiting", approval: "awaiting" }),
    ]);
    const before = structuredClone(nodeById(s, "a"));
    const source = link("1", { lastObservedAt: LATER, lastObservedStatus: "completed" });
    for (const input of [linkEvidence(source, digest), handoffEvidence(checkpoint(), digest)]) {
      const evidence = addEvidence(s, { ...input, p: "x", node: "a" }, createTestDeps());
      NodeAssert.equal(evidence.verification, "declared");
      NodeAssert.equal(evidence.submitted, false);
      NodeAssert.match(evidence.ref, /SHA-256 [0-9a-f]{64}$/);
      NodeAssert.deepEqual(schemaIssues("evidence", evidence), []);
    }
    NodeAssert.deepEqual(nodeById(s, "a"), before);
    NodeAssert.match(
      must(s.evidence[0], "evidence").ref,
      /^local\/thread\/thread-1 · observado em/,
    );
  });
});

describe("the shape of the new records", () => {
  it("accepts both, and has no field for a message or a transcript", () => {
    NodeAssert.deepEqual(schemaIssues("t3Links", link("1")), []);
    NodeAssert.deepEqual(schemaIssues("handoffCheckpoints", checkpoint()), []);
    for (const collection of ["t3Links", "handoffCheckpoints"] as const) {
      const fields = Object.keys(SCHEMA[collection]).join(" ");
      NodeAssert.doesNotMatch(fields, /message|transcript|prompt|text|history|output/i);
      const [issue] = schemaIssues(collection, { id: "1", transcript: "conversa" });
      NodeAssert.equal(issue?.code, "unknown");
    }
  });

  it("reads no network, clock, or runtime", () => {
    const path = new URL("../src/reconciliation.ts", import.meta.url);
    const source = NodeFS.readFileSync(path, "utf8");
    NodeAssert.deepEqual(prohibitedImports(source), []);
    NodeAssert.deepEqual(ambientEffects(source), []);
    NodeAssert.ok(importsOf(source).every((name) => /^\.\/[A-Za-z]+\.ts$/.test(name)));
  });
});

describe("the fatigue of repeated approvals", () => {
  const lost = (reason: string, approval: AcceptanceRecord["approval"] = "approved") => ({
    at: FIXED_ISO,
    reason,
    review: "approved" as const,
    approval,
    execution: "executed" as const,
  });

  it("counts every invalidation once, under its cause", () => {
    const s = testState([
      testNode("a", "x", {
        ...EXECUTED,
        approval: "approved",
        acceptanceHistory: [
          lost("Conteúdo alterado: título"),
          lost("Conteúdo alterado: critérios"),
          lost("Evidência excluída"),
          lost("Issue reaberta no GitHub"),
          lost("Motivo que ninguém conhece"),
        ],
      }),
      testNode("b", "x", {
        approval: "awaiting",
        acceptanceHistory: [lost("Escopo alterado em A: Conteúdo alterado: critérios")],
        reviewStale: { at: FIXED_ISO, reason: "Evidência nova", invalidated: false },
      }),
      testNode("c", "x", { ...EXECUTED, approval: "approved" }),
      testNode("d", "x"),
    ]);
    const deliveries = new Map([
      ["a", 6],
      ["b", 2],
      ["c", 1],
    ]);
    const before = structuredClone(s);
    const fatigue = computeReapprovalFatigue(s, deliveries);
    NodeAssert.deepEqual(fatigue, {
      invalidationsTotal: 6,
      invalidationsByCause: {
        material_edit: 2,
        criterion_regression: 1,
        group_scope_change: 1,
        sync_change: 1,
        other: 1,
      },
      reapprovalCycles: 5,
      nodesWithReapproval: 1,
      staleReviewWarnings: 1,
      maxDeliveriesOnNode: 6,
      avgDeliveriesPerAcceptedNode: 3.5,
      perNode: [
        {
          node: "a",
          title: "a",
          invalidations: 5,
          reapprovals: 5,
          deliveries: 6,
          reviewStale: false,
        },
        {
          node: "b",
          title: "b",
          invalidations: 1,
          reapprovals: 0,
          deliveries: 2,
          reviewStale: true,
        },
      ],
    });
    NodeAssert.deepEqual(computeReapprovalFatigue(s, deliveries), fatigue);
    NodeAssert.deepEqual(s, before);
  });

  it("does not take a lost review for a lost approval", () => {
    const s = testState([
      testNode("a", "x", {
        approval: "approved",
        acceptanceHistory: [lost("Conteúdo alterado: título", "awaiting")],
      }),
    ]);
    const fatigue = computeReapprovalFatigue(s, new Map());
    NodeAssert.equal(fatigue.invalidationsTotal, 1);
    NodeAssert.equal(fatigue.reapprovalCycles, 0);
  });

  it("knows the reasons that the domain itself writes", () => {
    const project = {
      id: "x",
      name: "X",
      type: "Teste",
      description: "",
      color: "#000000",
      code: "X",
      team: [],
      origin: "local",
    };
    const s = testState(
      [
        testNode("g", "x", { ...EXECUTED, review: "approved", approval: "approved" }),
        testNode("a", "g", {
          ...EXECUTED,
          review: "approved",
          approval: "approved",
          criteria: [{ id: "c1", text: "Critério", met: true }],
        }),
      ],
      { projects: [project] },
    );
    updateNode(
      s,
      "a",
      { criteria: [{ id: "c1", text: "Critério", met: false }] },
      createTestDeps(),
    );
    Object.assign(nodeById(s, "a"), { review: "approved", approval: "approved" });
    updateNode(s, "a", { title: "Outro" }, createTestDeps());
    NodeAssert.deepEqual(computeReapprovalFatigue(s, new Map()).invalidationsByCause, {
      material_edit: 1,
      criterion_regression: 1,
      group_scope_change: 1,
      sync_change: 0,
      other: 0,
    });
  });

  it("measures an empty project as zero", () => {
    const fatigue = computeReapprovalFatigue(testState([]), new Map());
    NodeAssert.equal(fatigue.maxDeliveriesOnNode, 0);
    NodeAssert.equal(fatigue.avgDeliveriesPerAcceptedNode, 0);
    NodeAssert.deepEqual(fatigue.perNode, []);
  });
});
