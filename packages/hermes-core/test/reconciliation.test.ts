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
      reconcile(
        { childRuns: [childRun], links: [{ linkId: "9", presence: "present" }] },
        { links: [link("9", extra)] },
      ).externalChildRuns.length;
    const parentThreadId = "thread-1";
    NodeAssert.equal(external({ targetKind: "child_run", externalId: "run-9", parentThreadId }), 0);
    NodeAssert.equal(
      external({ targetKind: "child_run", externalId: "child-1", parentThreadId }),
      0,
    );
    NodeAssert.equal(
      external({ targetKind: "run", externalId: "run-9", parentThreadId: "child-1" }),
      0,
    );
    NodeAssert.equal(external({ externalId: "child-1" }), 0);
    NodeAssert.equal(external({ externalId: "run-9", environment: "remoto" }), 1);
    NodeAssert.equal(external({ externalId: "run-9", targetKind: "worktree" }), 1);
  });

  it("B-05 keeps showing a run that a link names only in part", () => {
    const parent = link("1", { externalId: "thread-1" });
    const external = (extra: Partial<T3Link>, presence: "present" | "absent" = "present") =>
      reconcile(
        {
          childRuns: [childRun],
          links: [
            { linkId: "1", presence: "present" },
            { linkId: "9", presence },
          ],
        },
        { links: [parent, link("9", extra)] },
      ).externalChildRuns.map(({ runId }) => runId);
    const child = { targetKind: "child_run" as const, externalId: "run-9" };
    // The link that the audit used: T3 does not find it under the parent that it names.
    NodeAssert.deepEqual(external({ ...child, parentThreadId: "another" }, "absent"), ["run-9"]);
    NodeAssert.deepEqual(external({ ...child, parentThreadId: "another" }), ["run-9"]);
    NodeAssert.deepEqual(external(child), ["run-9"]);
    // An orphan refers to nothing any more, even when every identifier of it matches.
    NodeAssert.deepEqual(external({ ...child, parentThreadId: "thread-1" }, "absent"), ["run-9"]);
    NodeAssert.deepEqual(
      external({ targetKind: "run", externalId: "run-9", parentThreadId: "another" }),
      ["run-9"],
    );
    NodeAssert.deepEqual(external({ externalId: "run-9" }), ["run-9"]);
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

describe("B-04 a checkpoint stays with the handoff that it governed", () => {
  const h1 = { ...handoff, handoffId: "H1", at: "2026-01-02T00:00:00.000Z" };
  const h2 = { ...handoff, handoffId: "H2", at: "2026-02-02T00:00:00.000Z" };
  const c1 = checkpoint({ id: "C1", at: "2026-01-01T23:00:00.000Z" });
  const ungovernedIds = (found: ReturnType<typeof reconcile>) =>
    found.ungovernedHandoffs.map(({ handoffId }) => handoffId);

  it("never moves on to a later handoff, even after its own disappeared", () => {
    const first = reconcile({ handoffs: [h1] }, { checkpoints: [c1] });
    NodeAssert.deepEqual(ungovernedIds(first), []);
    NodeAssert.deepEqual(first.checkpoints, [{ ...c1, observedHandoffId: "H1" }]);
    NodeAssert.deepEqual(first.boundCheckpoints, first.checkpoints);
    NodeAssert.equal(first.hasChanges, true);

    const second = reconcile({ handoffs: [h1, h2] }, { checkpoints: first.checkpoints });
    NodeAssert.deepEqual(ungovernedIds(second), ["H2"]);
    const knownKeys = new Set(second.newUngovernedHandoffs.map(({ key }) => key));

    const third = reconcile({ handoffs: [h2] }, { checkpoints: second.checkpoints, knownKeys });
    NodeAssert.deepEqual(ungovernedIds(third), ["H2"]);
    NodeAssert.deepEqual(third.checkpoints, first.checkpoints);

    const fourth = reconcile({ handoffs: [h2] }, { checkpoints: third.checkpoints, knownKeys });
    NodeAssert.deepEqual(ungovernedIds(fourth), ["H2"]);
    NodeAssert.deepEqual(fourth.boundCheckpoints, []);
    NodeAssert.equal(fourth.hasChanges, false);
  });

  it("gives a bound handoff to its own checkpoint first, whatever their order is", () => {
    const newer = checkpoint({ id: "C2", at: h1.at });
    const bound = { ...c1, observedHandoffId: "H1" };
    const found = reconcile({ handoffs: [h1, h2] }, { checkpoints: [newer, bound] });
    NodeAssert.deepEqual(ungovernedIds(found), []);
    NodeAssert.deepEqual(found.checkpoints, [{ ...newer, observedHandoffId: "H2" }, bound]);
    NodeAssert.deepEqual(
      found.boundCheckpoints.map(({ id }) => id),
      ["C2"],
    );
  });

  it("does not change the checkpoints that it was given", () => {
    const given = Object.freeze({ ...c1 });
    reconcile({ handoffs: [h1] }, { checkpoints: [given] });
    NodeAssert.deepEqual(given, c1);
  });

  it("NB-10 counts two runs with the same handoff as one handoff", () => {
    const early = "2026-01-01T23:30:00.000Z";
    const runs = [h1, { ...h1, at: "sem data" }, { ...h1, at: early }];
    const governed = reconcile({ handoffs: runs }, { checkpoints: [c1] });
    NodeAssert.deepEqual(ungovernedIds(governed), []);
    NodeAssert.deepEqual(
      reconcile({ handoffs: runs }).ungovernedHandoffs.map(({ handoffId, at }) => [handoffId, at]),
      [["H1", early]],
    );
  });

  it("never binds a new checkpoint retroactively to an already-recorded ungoverned handoff", () => {
    const seen = reconcile({ handoffs: [h1] });
    const knownKeys = new Set(seen.newUngovernedHandoffs.map(({ key }) => key));
    const afterCheckpoint = reconcile({ handoffs: [h1] }, { checkpoints: [c1], knownKeys });
    NodeAssert.deepEqual(ungovernedIds(afterCheckpoint), ["H1"]);
    NodeAssert.deepEqual(afterCheckpoint.boundCheckpoints, []);
    NodeAssert.deepEqual(afterCheckpoint.checkpoints, [c1]);
    NodeAssert.equal(afterCheckpoint.hasChanges, false);

    const next = reconcile({ handoffs: [h1, h2] }, { checkpoints: [c1], knownKeys });
    NodeAssert.deepEqual(ungovernedIds(next), ["H1"]);
    NodeAssert.deepEqual(next.checkpoints, [{ ...c1, observedHandoffId: "H2" }]);
    NodeAssert.deepEqual(next.boundCheckpoints, next.checkpoints);
  });

  it("keeps handoffEvidence ref and hash identical before and after binding", () => {
    const unbound = handoffEvidence(c1, digest);
    const bound = handoffEvidence({ ...c1, observedHandoffId: "H1" }, digest);
    NodeAssert.deepEqual(bound, unbound);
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
    const bound = checkpoint({ observedHandoffId: "h-1" });
    NodeAssert.deepEqual(schemaIssues("handoffCheckpoints", bound), []);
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

  it("counts every invalidation once, under its cause", () => {
    const s = testState([
      testNode("a", "x", {
        ...EXECUTED,
        approval: "approved",
        acceptanceHistory: [
          lost("Conteúdo alterado: título"),
          lost("Conteúdo alterado: critérios"),
          lost("Conteúdo alterado: título, regressão de critério"),
          lost("Critério regredido"),
          lost("Evidência excluída"),
          lost("Issue reaberta no GitHub"),
          lost("Motivo que ninguém conhece"),
        ],
      }),
      testNode("b", "x", {
        approval: "awaiting",
        acceptanceHistory: [lost("Escopo alterado em A: Conteúdo alterado: regressão de critério")],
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
      invalidationsTotal: 8,
      invalidationsByCause: {
        material_edit: 3,
        criterion_regression: 2,
        group_scope_change: 1,
        sync_change: 1,
        other: 1,
      },
      reapprovalCycles: 7,
      nodesWithReapproval: 1,
      staleReviewWarnings: 1,
      maxDeliveriesOnNode: 6,
      avgDeliveriesPerAcceptedNode: 3.5,
      perNode: [
        {
          node: "a",
          title: "a",
          invalidations: 7,
          reapprovals: 7,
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

  const criteria = [
    { id: "c1", text: "Critério", met: true },
    { id: "c2", text: "Outro", met: true },
  ];
  const edits: ReadonlyArray<readonly [string, typeof criteria, number, number]> = [
    ["a new text", [{ id: "c1", text: "Redigido", met: true }, criteria[1]!], 1, 0],
    ["another order", criteria.toReversed(), 1, 0],
    ["a removal", [criteria[0]!], 1, 0],
    ["a loss", [{ id: "c1", text: "Critério", met: false }, criteria[1]!], 0, 1],
    ["a new text and a loss", [{ id: "c1", text: "Redigido", met: false }, criteria[1]!], 0, 1],
  ];
  it.each(edits)(
    "NB-11 finds the cause of %s in the criteria",
    (_name, after, edited, lostOnes) => {
      const s = testState(
        [testNode("a", "x", { ...EXECUTED, review: "approved", approval: "approved", criteria })],
        { projects: [project] },
      );
      updateNode(s, "a", { criteria: after }, createTestDeps());
      NodeAssert.equal(nodeById(s, "a").approval, "awaiting");
      NodeAssert.deepEqual(computeReapprovalFatigue(s, new Map()).invalidationsByCause, {
        material_edit: edited,
        criterion_regression: lostOnes,
        group_scope_change: 0,
        sync_change: 0,
        other: 0,
      });
    },
  );

  it("measures an empty project as zero", () => {
    const fatigue = computeReapprovalFatigue(testState([]), new Map());
    NodeAssert.equal(fatigue.maxDeliveriesOnNode, 0);
    NodeAssert.equal(fatigue.avgDeliveriesPerAcceptedNode, 0);
    NodeAssert.deepEqual(fatigue.perNode, []);
  });
});
