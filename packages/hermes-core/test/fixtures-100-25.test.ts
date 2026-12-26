import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { nextActions } from "../src/actions.ts";
import { addEvidence, createApproval, decideApproval } from "../src/ops.ts";
import { progressOf } from "../src/progress.ts";
import { isComplete } from "../src/states.ts";
import type { HermesNode } from "../src/types.ts";
import { validate } from "../src/validate.ts";
import { EXECUTED, nodeById, testNode, testState } from "./support/state.ts";
import { FIXED_ISO, createTestDeps } from "./support/testPorts.ts";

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

const delivered = (id: string, weight: number, approval: HermesNode["approval"]): HermesNode =>
  testNode(id, "g", {
    ...EXECUTED,
    weight,
    requiresReview: true,
    review: "approved",
    approval,
  });

describe("execution and completion are separate measures", () => {
  it("100/25: everything executed, and only the part with weight 1 of 4 approved", () => {
    const s = testState([
      testNode("g", "x"),
      delivered("heavy", 3, "awaiting"),
      delivered("light", 1, "approved"),
    ]);
    const { execution, completion, complete, count, done } = progressOf(s, "g");
    NodeAssert.deepEqual(
      { execution, completion, complete, count, done },
      { execution: 100, completion: 25, complete: false, count: 2, done: 1 },
    );
    NodeAssert.equal(progressOf(s, "x").completion, 25);
  });

  it("100/100: everything executed and approved", () => {
    const s = testState([
      testNode("g", "x"),
      delivered("heavy", 3, "approved"),
      delivered("light", 1, "approved"),
    ]);
    const { execution, completion, complete } = progressOf(s, "g");
    NodeAssert.deepEqual(
      { execution, completion, complete },
      { execution: 100, completion: 100, complete: true },
    );
  });

  it("execution, review, and approval stay independent on a leaf", () => {
    NodeAssert.equal(isComplete(delivered("a", 1, "awaiting")), false);
    NodeAssert.equal(isComplete(delivered("a", 1, "rejected")), false);
    NodeAssert.equal(
      isComplete({ ...delivered("a", 1, "approved"), review: "awaiting" as const }),
      false,
    );
    NodeAssert.equal(isComplete(delivered("a", 1, "approved")), true);
  });

  it("reports formalState separately from weighted execution and completion", () => {
    const empty = progressOf(testState([]), "x");
    const cancelled = progressOf(testState([testNode("g", "x", { execution: "cancelled" })]), "g");
    const open = progressOf(
      testState([testNode("g", "x"), delivered("a", 3, "awaiting"), delivered("b", 1, "approved")]),
      "g",
    );
    const awaiting = progressOf(
      testState([
        testNode("g", "x", { approval: "awaiting" }),
        delivered("a", 3, "approved"),
        delivered("b", 1, "approved"),
      ]),
      "g",
    );
    const rejected = progressOf(
      testState([
        testNode("g", "x", { approval: "rejected" }),
        delivered("a", 3, "approved"),
        delivered("b", 1, "approved"),
      ]),
      "g",
    );
    const complete = progressOf(
      testState([
        testNode("g", "x", { approval: "approved" }),
        delivered("a", 3, "approved"),
        delivered("b", 1, "approved"),
      ]),
      "g",
    );
    NodeAssert.deepEqual(
      [
        empty.formalState,
        cancelled.formalState,
        open.formalState,
        awaiting.formalState,
        rejected.formalState,
        complete.formalState,
      ],
      ["empty", "cancelled", "open", "awaiting_approval", "rejected", "complete"],
    );
    NodeAssert.deepEqual(
      [awaiting.execution, awaiting.completion, awaiting.complete],
      [100, 100, false],
    );
    NodeAssert.deepEqual(
      [rejected.execution, rejected.completion, rejected.complete],
      [100, 100, false],
    );
  });

  it("approving a group through decideApproval succeeds once all children are complete", () => {
    const deps = createTestDeps();
    const s = testState(
      [
        testNode("top", "x"),
        testNode("g", "top", { approval: "awaiting" }),
        delivered("g1", 1, "approved"),
        delivered("g2", 1, "approved"),
        testNode("after", "x"),
      ],
      { projects: [PROJECT], dependencies: [{ from: "g", to: "after" }] },
    );
    const request = createApproval(
      s,
      {
        p: "x",
        node: "g",
        kind: "Aprovação de entrega",
        title: "Aprovar grupo",
        justification: "Filhas concluídas",
      },
      deps,
    );
    decideApproval(s, request.id, "Aprovar", "Entrega conferida", deps);
    NodeAssert.equal(nodeById(s, "g").approval, "approved");
    NodeAssert.equal(progressOf(s, "g").formalState, "complete");
    NodeAssert.equal(progressOf(s, "top").complete, true);
    NodeAssert.deepEqual(validate(s, ["x"]), []);
    NodeAssert.equal(
      nextActions(s, "x", Date.parse(FIXED_ISO)).groups.ready.some(
        (item) => item.node.id === "after",
      ),
      true,
    );
  });

  it("nested subgroup blocks parent approval until the subgroup itself is complete", () => {
    const deps = createTestDeps();
    const s = testState(
      [
        testNode("parent", "x", { approval: "awaiting" }),
        testNode("sub", "parent", { approval: "awaiting" }),
        { ...delivered("leaf", 1, "approved"), parent: "sub" },
      ],
      { projects: [PROJECT] },
    );
    const parentReq = createApproval(
      s,
      {
        p: "x",
        node: "parent",
        kind: "Aprovação de entrega",
        title: "Aprovar pai",
        justification: "Teste",
      },
      deps,
    );
    decideApproval(s, parentReq.id, "Aprovar", "Ainda cedo", deps);
    NodeAssert.equal(nodeById(s, "parent").approval, "awaiting");
    NodeAssert.equal(progressOf(s, "parent").formalState, "open");
    NodeAssert.equal(parentReq.status, "Aguardando aprovação");
    NodeAssert.equal(parentReq.history?.length, 0);

    const subReq = createApproval(
      s,
      {
        p: "x",
        node: "sub",
        kind: "Aprovação de entrega",
        title: "Aprovar subgrupo",
        justification: "Filha pronta",
      },
      deps,
    );
    decideApproval(s, subReq.id, "Aprovar", "Ok", deps);
    NodeAssert.equal(progressOf(s, "sub").complete, true);

    const parentRetry = createApproval(
      s,
      {
        p: "x",
        node: "parent",
        kind: "Aprovação de entrega",
        title: "Aprovar pai 2",
        justification: "Subgrupo concluído",
      },
      deps,
    );
    decideApproval(s, parentRetry.id, "Aprovar", "Agora completo", deps);
    NodeAssert.equal(nodeById(s, "parent").approval, "approved");
    NodeAssert.equal(progressOf(s, "parent").formalState, "complete");
    NodeAssert.deepEqual(validate(s, ["x"]), []);
  });

  it("incidental evidence warns without invalidating an accepted node", () => {
    const deps = createTestDeps();
    const s = testState([
      testNode("leaf", "x", {
        ...EXECUTED,
        requiresReview: true,
        review: "approved",
        approval: "approved",
      }),
    ]);
    addEvidence(
      s,
      {
        p: "x",
        node: "leaf",
        type: "Documento",
        title: "Nota complementar",
        author: "Diretor",
        submitted: false,
      },
      deps,
    );
    const leaf = nodeById(s, "leaf");
    NodeAssert.equal(leaf.review, "approved");
    NodeAssert.equal(leaf.approval, "approved");
    NodeAssert.equal(leaf.reviewStale?.invalidated, false);
  });
});
