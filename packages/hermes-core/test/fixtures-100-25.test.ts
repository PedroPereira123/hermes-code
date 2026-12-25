import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { progressOf } from "../src/progress.ts";
import { isComplete } from "../src/states.ts";
import type { HermesNode } from "../src/types.ts";
import { EXECUTED, testNode, testState } from "./support/state.ts";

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
    NodeAssert.equal(isComplete({ ...delivered("a", 1, "approved"), review: "awaiting" }), false);
    NodeAssert.equal(isComplete(delivered("a", 1, "approved")), true);
  });
});
