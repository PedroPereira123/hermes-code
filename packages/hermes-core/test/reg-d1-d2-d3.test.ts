import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { nextActions } from "../src/actions.ts";
import { addEvidence, updateNode, type NodePatch } from "../src/ops.ts";
import { progressOf } from "../src/progress.ts";
import type { Criterion, Dependency, HermesNode, HermesState } from "../src/types.ts";
import { validate } from "../src/validate.ts";
import { seed } from "./support/seed.ts";
import { EXECUTED, nodeById, projectIds, testNode, testState } from "./support/state.ts";
import { FIXED_ISO, createTestDeps } from "./support/testPorts.ts";

const NOW = Date.parse(FIXED_ISO);
const ACCEPTED = {
  ...EXECUTED,
  requiresReview: true,
  review: "approved",
  approval: "approved",
} as const;

const required: Criterion = { id: "c1", text: "Resultado conferido", met: true };
const optional: Criterion = { id: "c2", text: "Registro extra", met: false, required: false };

const PROJECT = {
  id: "x",
  name: "X",
  type: "Teste",
  description: "",
  color: "#000000",
  code: "X",
  team: [],
  origin: "local",
};

const acceptedLeaf = (): HermesState =>
  testState(
    [
      testNode("leaf", "x", {
        ...ACCEPTED,
        title: "Entrega",
        description: "Conteúdo aprovado",
        criteria: [required, optional],
      }),
      testNode("other", "x"),
    ],
    { projects: [PROJECT] },
  );

/** What the acceptance of `id` became, with the record that must be kept when it is withdrawn. */
function acceptance(s: HermesState, id: string) {
  const { review, approval, acceptanceHistory = [] } = nodeById(s, id);
  const last = acceptanceHistory.at(-1);
  return { review, approval, recorded: last ? [last.review, last.approval] : null };
}

const KEPT = { review: "approved", approval: "approved", recorded: null };
const WITHDRAWN = {
  review: "not_requested",
  approval: "awaiting",
  recorded: ["approved", "approved"],
};

function afterPatch(patch: NodePatch) {
  const s = acceptedLeaf();
  updateNode(s, "leaf", patch, createTestDeps());
  return acceptance(s, "leaf");
}

describe("D1: a material edit withdraws the acceptance of a local leaf", () => {
  it("REG-D1-01: a new criterion", () => {
    const added: Criterion = { id: "c3", text: "Novo critério", met: false };
    NodeAssert.deepEqual(afterPatch({ criteria: [required, optional, added] }), WITHDRAWN);
  });

  it("REG-D1-02: the title, the description, or the text of a criterion", () => {
    const reworded = { ...required, text: "Outro resultado" };
    NodeAssert.deepEqual(
      {
        title: afterPatch({ title: "Outra entrega" }),
        description: afterPatch({ description: "Outro conteúdo" }),
        criterionText: afterPatch({ criteria: [reworded, optional] }),
      },
      { title: WITHDRAWN, description: WITHDRAWN, criterionText: WITHDRAWN },
    );
  });

  it("REG-D1-03: a criterion that is no longer met", () => {
    const unmet = { ...required, met: false };
    NodeAssert.deepEqual(afterPatch({ criteria: [unmet, optional] }), WITHDRAWN);
  });

  it("REG-D1-04: a change in the submitted evidence", () => {
    const s = acceptedLeaf();
    addEvidence(
      s,
      { p: "x", node: "leaf", type: "Commit", title: "Outra prova", author: "Diretor" },
      createTestDeps(),
    );
    NodeAssert.deepEqual(acceptance(s, "leaf"), WITHDRAWN);
  });

  it("REG-D1-05: planning fields and a newly met criterion keep the acceptance", () => {
    const linked = acceptedLeaf();
    linked.dependencies.push({ from: "other", to: "leaf" });
    updateNode(linked, "leaf", { weight: 2 }, createTestDeps());
    NodeAssert.deepEqual(
      {
        weight: afterPatch({ weight: 7 }),
        priority: afterPatch({ priority: 1 }),
        due: afterPatch({ due: "2026-12-31" }),
        agent: afterPatch({ agent: 2 }),
        newlyMet: afterPatch({ criteria: [required, { ...optional, met: true }] }),
        dependencies: acceptance(linked, "leaf"),
      },
      {
        weight: KEPT,
        priority: KEPT,
        due: KEPT,
        agent: KEPT,
        newlyMet: KEPT,
        dependencies: KEPT,
      },
    );
  });
});

/** `g` contains the leaf `a1` and the group `h`, which contains `h1`; `b` stands beside `g`. */
function cycleIssues(...edges: Array<[from: string, to: string]>): number {
  const nodes = [
    testNode("g", "x"),
    testNode("a1", "g"),
    testNode("h", "g"),
    testNode("h1", "h"),
    testNode("b", "x"),
  ];
  const dependencies = edges.map(([from, to]): Dependency => ({ from, to }));
  const issues = validate(testState(nodes, { dependencies }), ["x"]);
  return issues.filter((issue) => issue.code === "dependency-cycle").length;
}

describe("D2: a dependency cycle that closes through the hierarchy is refused", () => {
  it("REG-D2-01: a child that waits for its own group", () => {
    NodeAssert.equal(cycleIssues(["g", "a1"]), 1);
  });

  it("REG-D2-02: a group that waits for its own child", () => {
    NodeAssert.equal(cycleIssues(["a1", "g"]), 1);
  });

  it("REG-D2-03: a cycle through an item outside the group", () => {
    NodeAssert.equal(cycleIssues(["g", "b"], ["b", "a1"]), 1);
  });

  it("REG-D2-04: a group that another group inside it waits for", () => {
    NodeAssert.equal(cycleIssues(["g", "h"]), 1);
  });

  it("REG-D2-05: the seed and dependencies between separate branches are accepted", () => {
    const s = seed();
    NodeAssert.deepEqual(validate(s, projectIds(s)), []);
    NodeAssert.equal(cycleIssues(["g", "b"]), 0);
    NodeAssert.equal(cycleIssues(["a1", "h"], ["h1", "b"]), 0);
  });
});

/** `g` sits under `top`, all of its work is accepted, and `after` waits for it. */
const groupState = (approval: HermesNode["approval"]): HermesState =>
  testState(
    [
      testNode("top", "x"),
      testNode("g", "top", { ...ACCEPTED, approval }),
      testNode("g1", "g", ACCEPTED),
      testNode("g2", "g", ACCEPTED),
      testNode("after", "x"),
    ],
    { projects: [PROJECT], dependencies: [{ from: "g", to: "after" }] },
  );

function groupOutcome(s: HermesState) {
  const { groups } = nextActions(s, "x", NOW);
  const waiting = groups.waiting_deps.some((item) => item.node.id === "after");
  return {
    execution: progressOf(s, "g").execution,
    group: progressOf(s, "g").complete,
    ancestor: progressOf(s, "top").complete,
    dependentWaits: waiting,
  };
}

const UNFINISHED = { execution: 100, group: false, ancestor: false, dependentWaits: true };

describe("D3: a group has an approval of its own", () => {
  it("REG-D3-01: awaiting approval, it is unfinished and satisfies no dependency", () => {
    NodeAssert.deepEqual(groupOutcome(groupState("awaiting")), UNFINISHED);
  });

  it("REG-D3-02: rejected, neither it nor its ancestor is finished", () => {
    NodeAssert.deepEqual(groupOutcome(groupState("rejected")), UNFINISHED);
  });

  it("REG-D3-03: a material edit in a child withdraws the approval of the group", () => {
    const s = groupState("approved");
    updateNode(s, "g1", { title: "Outro conteúdo" }, createTestDeps());
    NodeAssert.deepEqual(acceptance(s, "g"), WITHDRAWN);
  });
});
