import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { nextActions } from "../src/actions.ts";
import { deliveryContentHash } from "../src/canonical.ts";
import {
  addEvidence,
  canApproveDelivery,
  createApproval,
  createDecision,
  decideApproval,
  importCiResults,
  isSubmittedEvidence,
  updateNode,
  verifyEvidence,
  type NodePatch,
} from "../src/ops.ts";
import { progressOf } from "../src/progress.ts";
import { undeclaredPaths } from "../src/schema.ts";
import {
  applyImport,
  BODY_LIMIT,
  DEFAULT_MAPPING,
  type MappingInput,
  type SnapshotItem,
} from "../src/sync.ts";
import type { Criterion, Dependency, Evidence, HermesNode, HermesState } from "../src/types.ts";
import { validate } from "../src/validate.ts";
import { demoSnapshot } from "./support/githubDemo.ts";
import { must } from "./support/must.ts";
import { seed } from "./support/seed.ts";
import { EXECUTED, nodeById, projectIds, testNode, testState } from "./support/state.ts";
import { FIXED_ISO, createNodeSha256Digest, createTestDeps } from "./support/testPorts.ts";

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
    const s = acceptedLeaf();
    updateNode(s, "leaf", { criteria: [required, optional, added] }, createTestDeps());
    NodeAssert.deepEqual(acceptance(s, "leaf"), WITHDRAWN);
    NodeAssert.equal(nodeById(s, "leaf").reviewStale?.invalidated, true);
    NodeAssert.equal(
      s.events.some((event) => event.node === "leaf" && /Aceite desatualizado/.test(event.title)),
      true,
    );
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
    NodeAssert.equal(nodeById(s, "g").reviewStale?.invalidated, true);
    NodeAssert.equal(
      s.events.some((event) => event.node === "g" && /Aceite desatualizado/.test(event.title)),
      true,
    );
  });
});

describe("cross-project isolation and mixed patches", () => {
  it("refuses addEvidence targeting a node from another project", () => {
    const s = acceptedLeaf();
    s.projects.push({ ...PROJECT, id: "other-project", name: "Outro", code: "O" });
    NodeAssert.throws(
      () =>
        addEvidence(
          s,
          {
            p: "other-project",
            node: "leaf",
            type: "Commit",
            title: "Evidência cruzada",
            author: "Diretor",
          },
          createTestDeps(),
        ),
      /Etapa fora deste projeto/,
    );
    NodeAssert.equal(s.evidence.length, 0);
    NodeAssert.deepEqual(acceptance(s, "leaf"), KEPT);
  });

  it("refuses decideApproval when the target node belongs to another project", () => {
    const s = testState(
      [
        testNode("leaf", "x", { ...EXECUTED, approval: "awaiting" }),
        testNode("other-leaf", "y", { ...EXECUTED, p: "y", approval: "awaiting" }),
      ],
      {
        projects: [PROJECT, { ...PROJECT, id: "y", name: "Y", code: "Y" }],
      },
    );
    const foreign = createApproval(
      s,
      {
        p: "x",
        node: "leaf",
        kind: "Aprovação de entrega",
        title: "Aprovar",
        justification: "Teste",
      },
      createTestDeps(),
    );
    foreign.node = "other-leaf";
    NodeAssert.throws(
      () => decideApproval(s, foreign.id, "Rejeitar", "Cruzado", createTestDeps()),
      /Etapa fora deste projeto/,
    );
    NodeAssert.equal(foreign.status, "Aguardando aprovação");
    NodeAssert.equal(nodeById(s, "other-leaf").approval, "awaiting");
    NodeAssert.equal(s.events.length, 1);

    const sameIdState = testState(
      [
        testNode("dup", "x", { ...EXECUTED, approval: "awaiting" }),
        testNode("dup", "y", { ...EXECUTED, p: "y", approval: "awaiting" }),
      ],
      {
        projects: [PROJECT, { ...PROJECT, id: "y", name: "Y", code: "Y" }],
      },
    );
    const second = createApproval(
      sameIdState,
      {
        p: "y",
        node: "dup",
        kind: "Aprovação de entrega",
        title: "Aprovar Y",
        justification: "Teste",
      },
      createTestDeps(),
    );
    decideApproval(sameIdState, second.id, "Rejeitar", "Em Y", createTestDeps());
    NodeAssert.equal(sameIdState.nodes[0]?.approval, "awaiting");
    NodeAssert.equal(sameIdState.nodes[1]?.approval, "rejected");
  });

  it("refuses decideApproval when the linked decision belongs to another project", () => {
    const s = testState(
      [
        testNode("leaf", "x", { ...EXECUTED, approval: "awaiting" }),
        testNode("other-leaf", "y", { ...EXECUTED, p: "y", approval: "awaiting" }),
      ],
      {
        projects: [PROJECT, { ...PROJECT, id: "y", name: "Y", code: "Y" }],
      },
    );
    const deps = createTestDeps();
    const foreignDec = createDecision(s, { p: "y", node: "other-leaf", title: "Decisão Y" }, deps);
    const crossDec = createApproval(
      s,
      {
        p: "x",
        node: "leaf",
        kind: "Decisão arquitetural",
        title: "Decisão cruzada",
        justification: "Teste",
      },
      deps,
    );
    crossDec.decision = foreignDec.id;
    NodeAssert.throws(
      () => decideApproval(s, crossDec.id, "Aprovar", "Cruzado", deps),
      /Decisão fora deste projeto/,
    );
    NodeAssert.equal(foreignDec.status, "Proposta");
    NodeAssert.equal(crossDec.status, "Aguardando aprovação");
  });

  it("refuses mixing a material change with review or approval in one updateNode patch", () => {
    const s = acceptedLeaf();
    NodeAssert.throws(
      () => updateNode(s, "leaf", { title: "Novo", approval: "rejected" }, createTestDeps()),
      /mesmo patch/,
    );
    NodeAssert.equal(nodeById(s, "leaf").title, "Entrega");
    NodeAssert.deepEqual(acceptance(s, "leaf"), KEPT);
  });

  it("NB-03: invalid iteration startDate produces null due date instead of NaN-NaN-NaN", () => {
    const s = seed();
    const snap = demoSnapshot();
    const first = snap.items[0];
    if (!first) throw new Error("missing demo item");
    first.fields = [
      {
        fieldId: "F_sprint",
        name: "Sprint",
        type: "iteration",
        value: "Sprint X",
        startDate: "not-a-date",
        duration: 14,
      },
    ];
    const mapping = {
      ...structuredClone(DEFAULT_MAPPING),
      fields: { ...DEFAULT_MAPPING.fields, due: "Sprint" },
    };
    const result = applyImport(s, snap, createTestDeps(), mapping);
    const importedNode = s.nodes.find((n) => n.p === result.projectId && n.title === first.title);
    NodeAssert.equal(importedNode?.due ?? null, null);
  });
});

const DELIVERY = {
  p: "x",
  node: "leaf",
  kind: "Aprovação de entrega",
  title: "Aceite",
  justification: "Pronto",
};

/** A state with one open request for `leaf`, and what must stay equal when a verdict is refused. */
function requested(leaf: Partial<HermesNode>, others: Array<HermesNode> = []) {
  const deps = createTestDeps();
  const node = testNode("leaf", "x", { ...EXECUTED, approval: "awaiting", ...leaf });
  const s = testState([node, ...others], { projects: [PROJECT] });
  const request = createApproval(s, DELIVERY, deps);
  return { s, deps, request, before: structuredClone(s) };
}

describe("B-01: a verdict holds for one revision of the delivery", () => {
  it.each(["Aprovar", "Rejeitar", "Solicitar revisão"])("refuses to %s another one", (verdict) => {
    for (const [asked, current] of [
      ["rev-a", "rev-b"],
      ["rev-a", null],
      [undefined, "rev-b"],
      [null, null],
    ] as const) {
      const { s, deps, request } = requested({});
      request.deliveryRevision = asked;
      const before = structuredClone(s);
      const decide = () =>
        decideApproval(s, request.id, verdict, "Conferido", deps, {
          requireEligible: true,
          currentDeliveryRevision: current,
        });
      NodeAssert.throws(decide, /A entrega mudou/);
      NodeAssert.deepEqual(s, before);
    }
  });

  it("records the revision that was decided", () => {
    const { s, deps, request } = requested({});
    request.deliveryRevision = "rev-a";
    decideApproval(s, request.id, "Aprovar", "Conferido", deps, {
      requireEligible: true,
      currentDeliveryRevision: "rev-a",
    });
    NodeAssert.equal(nodeById(s, "leaf").approval, "approved");
    NodeAssert.equal(request.history?.at(-1)?.deliveryRevision, "rev-a");
  });

  it("does not ask for a revision where the request is not about a delivery", () => {
    const { s, deps } = requested({});
    const risk = createApproval(s, { ...DELIVERY, kind: "Aceite de risco" }, deps);
    decideApproval(s, risk.id, "Aprovar", "Aceito", deps, { currentDeliveryRevision: "rev-a" });
    NodeAssert.equal(risk.status, "Aprovada");
  });
});

describe("B-02: only a delivery that is ready can be approved", () => {
  const child = (id: string, extra: Partial<HermesNode> = {}) =>
    testNode(id, "leaf", { ...EXECUTED, ...extra });
  const pending = { ...required, met: false };
  const refused: Array<[name: string, leaf: Partial<HermesNode>, others?: Array<HermesNode>]> = [
    ["not executed", { execution: "in_progress", progress: 50 }],
    ["blocked", { blocked: { reason: "Falta acesso" } }],
    ["with a required criterion pending", { criteria: [pending] }],
    ["without the review it requires", { requiresReview: true }],
    ["sent back for changes", { review: "changes_requested" }],
    ["a group with a step that waits", {}, [child("a"), child("b", { approval: "awaiting" })]],
    ["a group with only cancelled steps", {}, [child("a", { execution: "cancelled" })]],
    ["a cancelled group", { execution: "cancelled" }, [child("a")]],
    ["a blocked group", { blocked: { reason: "Falta acesso" } }, [child("a")]],
    ["a group with its own criterion pending", { criteria: [pending] }, [child("a")]],
    ["a group without the review it requires", { requiresReview: true }, [child("a")]],
  ];

  it.each(refused)("refuses a delivery that is %s, and changes nothing", (_name, leaf, others) => {
    const { s, deps, request, before } = requested(leaf, others);
    NodeAssert.equal(canApproveDelivery(s, nodeById(s, "leaf")), false);
    NodeAssert.throws(
      () => decideApproval(s, request.id, "Aprovar", "Sim", deps, { requireEligible: true }),
      /ainda não pode ser aprovada/,
    );
    NodeAssert.deepEqual(s, before);
    NodeAssert.equal(decideApproval(s, request.id, "Aprovar", "Sim", deps), request);
    NodeAssert.deepEqual(s, before);
  });

  it.each(refused)("still lets a delivery that is %s be rejected", (_name, leaf, others) => {
    const { s, deps, request } = requested(leaf, others);
    decideApproval(s, request.id, "Rejeitar", "Não", deps, { requireEligible: true });
    NodeAssert.equal(nodeById(s, "leaf").approval, "rejected");
  });

  it("completes what it approves", () => {
    const met: Partial<HermesNode> = {
      requiresReview: true,
      review: "approved",
      criteria: [required, optional],
    };
    const cancelled = child("b", { execution: "cancelled" });
    for (const others of [[], [child("a"), cancelled]]) {
      const { s, deps, request } = requested(met, others);
      decideApproval(s, request.id, "Aprovar", "Sim", deps, { requireEligible: true });
      NodeAssert.equal(progressOf(s, "leaf").complete, true);
    }
  });
});

describe("B-04: criteria are unique, and evidence names one that exists", () => {
  const codes = (criteria: Array<Criterion>, criterion: string | null) => {
    const s = testState([testNode("leaf", "x", { criteria })], { projects: [PROJECT] });
    const input = { p: "x", node: "leaf", type: "Commit", title: "Prova", author: "Equipe" };
    addEvidence(s, { ...input, criterion }, createTestDeps());
    return validate(s, ["x"]).map((issue) => issue.code);
  };

  it("finds a repeated criterion and evidence without its criterion", () => {
    NodeAssert.deepEqual(codes([required, optional], "c1"), []);
    NodeAssert.deepEqual(codes([required, optional], null), []);
    NodeAssert.deepEqual(codes([required, { ...optional, id: "c1" }], "c1"), ["duplicate-id"]);
    NodeAssert.deepEqual(codes([optional], "c1"), ["missing-ref"]);
  });
});

describe("B-05: a verdict that is not an approval takes the signature back", () => {
  it.each([
    ["Rejeitar", "Rejeitada"],
    ["Solicitar revisão", "Proposta"],
  ])("%s leaves the decision %s and unsigned", (verdict, status) => {
    const { s, deps } = requested({});
    const decision = createDecision(s, { p: "x", node: "leaf", title: "Decisão" }, deps);
    const ask = () =>
      createApproval(s, { ...DELIVERY, kind: "Decisão arquitetural", decision: decision.id }, deps);
    const first = ask();
    decideApproval(s, first.id, "Aprovar", "Sim", deps);
    Object.assign(decision, { approverAccount: "conta" });
    NodeAssert.deepEqual([decision.approver, !!decision.effective], ["Diretor", true]);
    const kept = structuredClone({ first, events: s.events });

    decideApproval(s, ask().id, verdict, "Mudou", deps);
    NodeAssert.deepEqual(
      [decision.status, decision.approver, decision.effective, "approverAccount" in decision],
      [status, null, null, false],
    );
    NodeAssert.deepEqual(first, kept.first);
    NodeAssert.deepEqual(s.events.slice(-kept.events.length), kept.events);
  });
});

describe("B-06: canonical criterion.required and description changes invalidate acceptance", () => {
  const acceptedWithGroup = (leafExtra: Partial<HermesNode>) =>
    testState(
      [
        testNode("group", "x", { approval: "approved" }),
        testNode("leaf", "group", { ...ACCEPTED, ...leafExtra }),
      ],
      { projects: [PROJECT] },
    );

  it("invalidates leaf and ancestor group when required: true is added to a criterion", () => {
    const s = acceptedWithGroup({ criteria: [{ id: "c1", text: "OK", met: true }] });
    updateNode(
      s,
      "leaf",
      { criteria: [{ id: "c1", text: "OK", met: true, required: true }] },
      createTestDeps(),
    );
    NodeAssert.deepEqual(acceptance(s, "leaf"), WITHDRAWN);
    NodeAssert.deepEqual(acceptance(s, "group"), {
      ...WITHDRAWN,
      recorded: ["not_requested", "approved"],
    });
    for (const id of ["leaf", "group"]) {
      NodeAssert.equal(nodeById(s, id).reviewStale?.invalidated, true);
    }
  });

  it("invalidates leaf and ancestor group when description moves between undefined and empty", () => {
    const s = acceptedWithGroup({ description: undefined });
    updateNode(s, "leaf", { description: "" }, createTestDeps());
    NodeAssert.deepEqual(acceptance(s, "leaf"), WITHDRAWN);
    NodeAssert.deepEqual(acceptance(s, "group"), {
      ...WITHDRAWN,
      recorded: ["not_requested", "approved"],
    });
    for (const id of ["leaf", "group"]) {
      NodeAssert.equal(nodeById(s, id).reviewStale?.invalidated, true);
    }
  });
});

describe("NB-06: updateNode preserves group acceptance semantics and no-op patches", () => {
  it("keeps review: approved on a group whose own execution is not_started", () => {
    const s = testState(
      [
        testNode("group", "x", { requiresReview: true, approval: "awaiting" }),
        testNode("leaf", "group", ACCEPTED),
      ],
      { projects: [PROJECT] },
    );
    updateNode(s, "group", { review: "approved" }, createTestDeps());
    NodeAssert.equal(nodeById(s, "group").review, "approved");
    NodeAssert.equal(canApproveDelivery(s, nodeById(s, "group")), true);
  });

  it("keeps approval: approved when a group receives a no-op review patch", () => {
    const s = testState(
      [testNode("group", "x", { approval: "approved" }), testNode("leaf", "group", ACCEPTED)],
      { projects: [PROJECT] },
    );
    updateNode(s, "group", { review: "not_requested" }, createTestDeps());
    NodeAssert.equal(nodeById(s, "group").approval, "approved");
    NodeAssert.equal(progressOf(s, "group").formalState, "complete");
  });
});

describe("parallel open delivery requests are cleared when acceptance is invalidated", () => {
  it("refuses a second open request after criterion.met regresses and returns to true", () => {
    const deps = createTestDeps();
    const s = testState(
      [
        testNode("leaf", "x", {
          ...EXECUTED,
          approval: "awaiting",
          criteria: [{ id: "c1", text: "OK", met: true }],
        }),
      ],
      { projects: [PROJECT] },
    );
    const first = createApproval(s, DELIVERY, deps);
    const second = createApproval(s, { ...DELIVERY, title: "Aceite paralelo" }, deps);
    first.deliveryRevision = "rev-1";
    second.deliveryRevision = "rev-1";
    decideApproval(s, first.id, "Aprovar", "Ok", deps, {
      requireEligible: true,
      currentDeliveryRevision: "rev-1",
    });
    updateNode(s, "leaf", { criteria: [{ id: "c1", text: "OK", met: false }] }, deps);
    NodeAssert.equal(second.deliveryRevision, null);
    updateNode(s, "leaf", { criteria: [{ id: "c1", text: "OK", met: true }] }, deps);
    NodeAssert.throws(
      () =>
        decideApproval(s, second.id, "Aprovar", "Ok", deps, {
          requireEligible: true,
          currentDeliveryRevision: "rev-1",
        }),
      /A entrega mudou/,
    );
  });
});

/** Everything short of an acceptance that a change in the content makes obsolete. */
const PENDING: ReadonlyArray<Partial<HermesNode>> = [
  { review: "approved", approval: "rejected" },
  { review: "not_requested", approval: "rejected" },
  { review: "awaiting", approval: "awaiting" },
  { review: "in_review", approval: "awaiting" },
  { review: "changes_requested", approval: "awaiting" },
  { review: "in_review", approval: "not_required" },
];
const UNACCEPTED = PENDING.filter(({ review }) => review !== "approved");

const PROOF = { p: "x", node: "leaf", type: "Commit", title: "Prova", author: "Equipe" };

describe("NB-09: a change in the content also ends an open review or a rejection", () => {
  const pending = (leaf: Partial<HermesNode>, group: Partial<HermesNode> = {}) =>
    testState(
      [
        testNode("group", "x", group),
        testNode("leaf", "group", { ...EXECUTED, description: "A", criteria: [required], ...leaf }),
      ],
      { projects: [PROJECT] },
    );
  const reworded = [{ ...required, text: "Outro resultado" }];
  const changes: ReadonlyArray<[name: string, change: (s: HermesState) => void]> = [
    ["title", (s) => void updateNode(s, "leaf", { title: "B" }, createTestDeps())],
    ["description", (s) => void updateNode(s, "leaf", { description: "B" }, createTestDeps())],
    ["criteria", (s) => void updateNode(s, "leaf", { criteria: reworded }, createTestDeps())],
    ["evidence", (s) => void addEvidence(s, PROOF, createTestDeps())],
  ];
  /** What a reset leaves behind, with no trace of an acceptance that never happened. */
  const outcome = (s: HermesState, id: string) => {
    const { review, approval, acceptanceHistory = [], reviewStale = null } = nodeById(s, id);
    const stale = s.events.filter(
      (event) => event.node === id && /Aceite desatualizado/.test(event.title),
    );
    return { review, approval, recorded: acceptanceHistory.length, reviewStale, stale };
  };
  const reset = ({ approval }: Partial<HermesNode>) => ({
    review: "not_requested",
    approval: approval === "not_required" ? "not_required" : "awaiting",
    recorded: 0,
    reviewStale: null,
    stale: [],
  });

  it.each(changes)("resets the step after a change in its %s", (_name, change) => {
    for (const state of UNACCEPTED) {
      const s = pending(state);
      change(s);
      NodeAssert.deepEqual(outcome(s, "leaf"), reset(state));
    }
  });

  it.each(changes)("resets the group after a change in the %s of its step", (_name, change) => {
    for (const state of UNACCEPTED) {
      const s = pending({}, state);
      change(s);
      NodeAssert.deepEqual(outcome(s, "group"), reset(state));
    }
  });

  it("records the review that was approved when the delivery had been rejected", () => {
    const s = pending({ review: "approved", approval: "rejected" });
    updateNode(s, "leaf", { title: "B" }, createTestDeps());
    NodeAssert.deepEqual(acceptance(s, "leaf"), {
      review: "not_requested",
      approval: "awaiting",
      recorded: ["approved", "rejected"],
    });
  });

  it("keeps the state after incidental evidence or a planning change", () => {
    for (const state of PENDING) {
      const s = pending(state, state);
      addEvidence(s, { ...PROOF, submitted: false }, createTestDeps());
      updateNode(s, "leaf", { priority: 1 }, createTestDeps());
      for (const id of ["leaf", "group"]) {
        const { review, approval } = nodeById(s, id);
        NodeAssert.deepEqual({ review, approval }, state);
      }
    }
  });

  it("keeps the review that GitHub asks for together with a new text", () => {
    const s = seed();
    const status = (value: string) => [
      { fieldId: "S", name: "Status", type: "single_select", value },
    ];
    const read = (title: string, value: string) => {
      const snapshot = demoSnapshot();
      const [first] = snapshot.items;
      if (!first) throw new Error("missing demo item");
      Object.assign(first, { title, fields: status(value) });
      applyImport(s, snapshot, createTestDeps(), structuredClone(DEFAULT_MAPPING));
      return s.nodes.find((node) => node.external?.nodeId === first.nodeId)?.review;
    };
    NodeAssert.equal(read("Painel", "In Progress"), "not_requested");
    NodeAssert.equal(read("Painel revisto", "In Review"), "awaiting");
    NodeAssert.equal(read("Painel revisto outra vez", "In Review"), "not_requested");
  });
});

describe("NB-10: an open request never outlives the delivery it was made for", () => {
  const met = { id: "c1", text: "OK", met: true };
  const refused = (s: HermesState, request: { readonly id: string }) =>
    NodeAssert.throws(
      () =>
        decideApproval(s, request.id, "Aprovar", "Ok", createTestDeps(), {
          requireEligible: true,
          currentDeliveryRevision: "rev-1",
        }),
      { message: "A entrega mudou depois da solicitação." },
    );
  /** `node` with an open request that names the first delivery of it. */
  const open = (s: HermesState, node: string, deps = createTestDeps()) => {
    const request = createApproval(s, { ...DELIVERY, node, title: "Aceite paralelo" }, deps);
    request.deliveryRevision = "rev-1";
    return request;
  };

  it("refuses the second request after the step is reopened, changed, and executed again", () => {
    const s = testState(
      [testNode("leaf", "x", { ...ACCEPTED, requiresReview: false, criteria: [met] })],
      { projects: [PROJECT] },
    );
    const second = open(s, "leaf");
    const deps = createTestDeps();
    updateNode(s, "leaf", { execution: "in_progress" }, deps);
    updateNode(s, "leaf", { criteria: [{ ...met, met: false }] }, deps);
    updateNode(s, "leaf", { execution: "executed", review: "approved", criteria: [met] }, deps);
    NodeAssert.equal(canApproveDelivery(s, nodeById(s, "leaf")), true);
    refused(s, second);
  });

  it("clears the request as soon as the execution is reopened, and not when it is cancelled", () => {
    for (const [execution, kept] of [
      ["in_progress", null],
      ["not_started", null],
      ["cancelled", "rev-1"],
      ["executed", "rev-1"],
    ] as const) {
      const s = testState([testNode("leaf", "x", EXECUTED)], { projects: [PROJECT] });
      const request = open(s, "leaf");
      updateNode(s, "leaf", { execution }, createTestDeps());
      NodeAssert.deepEqual([execution, request.deliveryRevision], [execution, kept]);
    }
  });

  it("clears the request of a group that was never approved when a step of it changes", () => {
    const s = testState(
      [testNode("group", "x"), testNode("leaf", "group", { ...EXECUTED, criteria: [met] })],
      { projects: [PROJECT] },
    );
    const request = open(s, "group");
    const deps = createTestDeps();
    updateNode(s, "leaf", { criteria: [{ ...met, met: false }] }, deps);
    updateNode(s, "leaf", { criteria: [met] }, deps);
    NodeAssert.equal(canApproveDelivery(s, nodeById(s, "group")), true);
    refused(s, request);
  });

  it("clears the request of a group whose own execution is reopened", () => {
    const s = testState([testNode("group", "x", EXECUTED), testNode("leaf", "group", EXECUTED)], {
      projects: [PROJECT],
    });
    const request = open(s, "group");
    updateNode(s, "group", { execution: "in_progress" }, createTestDeps());
    refused(s, request);
  });

  it("leaves other requests alone: closed, of another kind, or about another step", () => {
    const s = testState([testNode("leaf", "x", EXECUTED), testNode("other", "x", EXECUTED)], {
      projects: [PROJECT],
    });
    const deps = createTestDeps();
    const closed = open(s, "leaf", deps);
    closed.status = "Rejeitada";
    const risk = open(s, "leaf", deps);
    risk.kind = "Aceite de risco";
    const elsewhere = open(s, "other", deps);
    updateNode(s, "leaf", { title: "B" }, deps);
    updateNode(s, "leaf", { execution: "in_progress" }, deps);
    const kept = [closed, risk, elsewhere].map(({ deliveryRevision }) => deliveryRevision);
    NodeAssert.deepEqual(kept, ["rev-1", "rev-1", "rev-1"]);
  });
});

/** A project at GitHub that each test changes and then reads again, with its local records. */
function github() {
  const s = seed();
  const deps = createTestDeps();
  const snapshot = demoSnapshot();
  const item = (number: number): SnapshotItem =>
    must(
      snapshot.items.find((entry) => entry.number === number),
      `item ${number}`,
    );
  const node = (number: number): HermesNode => {
    const { nodeId } = item(number);
    return must(
      s.nodes.find((entry) => entry.external?.nodeId === nodeId),
      `node ${number}`,
    );
  };
  const place = (number: number, parent: number | null) => {
    item(number).parentNodeId = parent === null ? null : (item(parent).nodeId ?? null);
  };
  const add = (number: number, parent: number | null) => {
    const names = { nodeId: `N_${number}`, itemId: `I_${number}`, title: `Item ${number}` };
    snapshot.items.push({ ...structuredClone(item(4)), number, blockedBy: [], ...names });
    place(number, parent);
  };
  const remove = (number: number) => {
    snapshot.items = snapshot.items.filter((entry) => entry.number !== number);
  };
  const status = (number: number, value: string) => {
    const fields = [{ fieldId: "S", name: "Status", type: "single_select", value }];
    Object.assign(item(number), { state: "OPEN", stateReason: null, fields });
  };
  const read = (mapping: MappingInput = DEFAULT_MAPPING) =>
    applyImport(s, structuredClone(snapshot), deps, mapping);
  /** An open request that names the first delivery of `target`. */
  const request = (target: HermesNode) => {
    const approval = createApproval(s, { ...DELIVERY, p: target.p, node: target.id }, deps);
    approval.deliveryRevision = "rev-1";
    return approval;
  };
  const withdrawals = (target: HermesNode) =>
    s.events.filter(
      (event) => event.node === target.id && event.title.startsWith("Aceite desatualizado"),
    ).length;
  return { s, deps, item, node, place, add, remove, status, read, request, withdrawals };
}

type Standing = Pick<HermesNode, "review" | "approval">;
const APPROVED: Standing = { review: "approved", approval: "approved" };
const OPEN_OR_REFUSED: ReadonlyArray<Standing> = [
  { review: "not_requested", approval: "rejected" },
  { review: "in_review", approval: "awaiting" },
  { review: "changes_requested", approval: "awaiting" },
];
/** What a reset leaves: only an acceptance that existed is recorded. */
const resetFrom = ({ review, approval }: Standing) => ({
  review: "not_requested",
  approval: "awaiting",
  recorded: approval === "approved" ? [review, approval] : null,
});

describe("B-01: a request about an imported step does not outlive its delivery", () => {
  it.each(["Aguardando aprovação", "Revisão solicitada"])(
    "refuses a parallel request that was %s",
    (waiting) => {
      const { s, deps, node, read, request } = github();
      read();
      const leaf = node(2);
      const criterion = { id: "c1", text: "OK", met: true };
      Object.assign(leaf, { review: "approved", criteria: [criterion] });
      const first = request(leaf);
      const second = request(leaf);
      const decide = (id: string, verdict = "Aprovar") =>
        decideApproval(s, id, verdict, "Conferido", deps, {
          requireEligible: true,
          currentDeliveryRevision: "rev-1",
        });
      if (waiting === "Revisão solicitada") {
        decide(second.id, "Solicitar revisão");
        updateNode(s, leaf.id, { review: "approved" }, deps);
      }
      NodeAssert.equal(second.status, waiting);
      decide(first.id);
      NodeAssert.equal(leaf.approval, "approved");

      updateNode(s, leaf.id, { criteria: [{ ...criterion, met: false }] }, deps);
      updateNode(s, leaf.id, { criteria: [criterion] }, deps);
      updateNode(s, leaf.id, { review: "approved" }, deps);
      NodeAssert.equal(canApproveDelivery(s, leaf), true);
      NodeAssert.throws(() => decide(second.id), {
        message: "A entrega mudou depois da solicitação.",
      });
      NodeAssert.equal(leaf.approval, "awaiting");
    },
  );
});

describe("B-02: a local change in an imported step ends its acceptance or its review", () => {
  const edits: ReadonlyArray<[name: string, edit: (s: HermesState, leaf: HermesNode) => void]> = [
    [
      "the text of a criterion",
      (s, leaf) => {
        const criteria = [{ ...required, text: "Outro resultado" }];
        updateNode(s, leaf.id, { criteria }, createTestDeps());
      },
    ],
    [
      "submitted evidence",
      (s, { id, p }) => void addEvidence(s, { ...PROOF, p, node: id }, createTestDeps()),
    ],
  ];

  it.each(edits)("resets the step after a change in %s", (_name, edit) => {
    for (const standing of [APPROVED, ...OPEN_OR_REFUSED]) {
      const { s, node, read, withdrawals } = github();
      read();
      const leaf = Object.assign(node(2), { ...standing, criteria: [required] });
      edit(s, leaf);
      NodeAssert.deepEqual(acceptance(s, leaf.id), resetFrom(standing));
      NodeAssert.equal(withdrawals(leaf), standing === APPROVED ? 1 : 0);
      NodeAssert.equal(leaf.reviewStale?.invalidated ?? false, standing === APPROVED);
    }
  });

  it("keeps the state after incidental evidence", () => {
    for (const standing of [APPROVED, ...OPEN_OR_REFUSED]) {
      const { s, node, read } = github();
      read();
      const leaf = Object.assign(node(2), standing);
      const { id, p } = leaf;
      addEvidence(s, { ...PROOF, p, node: id, submitted: false }, createTestDeps());
      NodeAssert.deepEqual(acceptance(s, id), { ...standing, recorded: null });
    }
  });
});

type Origin = ReturnType<typeof github>;

describe("B-02: a change of scope at GitHub reaches the groups above it", () => {
  /** 10 › 1 › 2 and 3, and beside them 11 › 12, where every group has an open request. */
  const twoBranches = (standing: Standing) => {
    const origin = github();
    origin.add(10, null);
    origin.add(11, null);
    origin.add(12, 11);
    origin.place(1, 10);
    origin.read();
    const groups = [10, 1, 11, 12].map((number) => {
      const group = origin.node(number);
      const request = origin.request(group);
      Object.assign(group, standing);
      return { number, group, request };
    });
    Object.assign(origin.node(12), standing);
    const outcome = () =>
      groups.map(({ number, group, request }) => ({
        number,
        ...acceptance(origin.s, group.id),
        revision: request.deliveryRevision,
        withdrawals: origin.withdrawals(group),
      }));
    const expected = (changed: ReadonlyArray<number>) =>
      groups.map(({ number }) =>
        changed.includes(number)
          ? {
              number,
              ...resetFrom(standing),
              revision: null,
              withdrawals: standing === APPROVED ? 1 : 0,
            }
          : { number, ...standing, recorded: null, revision: "rev-1", withdrawals: 0 },
      );
    return { ...origin, outcome, expected };
  };

  const changes: ReadonlyArray<
    [name: string, change: (origin: Origin) => void, groups: ReadonlyArray<number>]
  > = [
    ["a new title", ({ item }) => void (item(2).title = "Outro"), [10, 1]],
    ["a new body", ({ item }) => void (item(2).body = "Outro"), [10, 1]],
    ["a reopened step", ({ status }) => status(2, "Done"), [10, 1]],
    ["an added step", ({ add }) => add(20, 1), [10, 1]],
    ["a removed step", ({ remove }) => remove(3), [10, 1]],
    ["an archived step", ({ item }) => void (item(3).archived = true), [10, 1]],
    ["a step moved to another group", ({ place }) => place(2, 12), [10, 1, 11, 12]],
    ["a step moved out of every group", ({ place }) => place(2, null), [10, 1]],
    ["a group moved with its steps", ({ place }) => place(1, 12), [10, 11, 12]],
    ["nothing", () => {}, []],
    ["the labels of a step", ({ item }) => void (item(2).labels = []), []],
    ["the progress of a step", ({ status }) => status(3, "In Progress"), []],
  ];

  it.each(changes)("after %s", (_name, change, groups) => {
    for (const standing of [APPROVED, ...OPEN_OR_REFUSED]) {
      const project = twoBranches(standing);
      change(project);
      project.read();
      NodeAssert.deepEqual(project.outcome(), project.expected(groups));
      project.read();
      NodeAssert.deepEqual(project.outcome(), project.expected(groups));
    }
  });

  it("after a removed step comes back", () => {
    const project = twoBranches(APPROVED);
    const kept = project.item(3);
    project.remove(3);
    project.read();
    const group = Object.assign(project.node(1), APPROVED);
    project.add(3, 1);
    Object.assign(project.item(3), kept);
    project.read();
    NodeAssert.deepEqual([group.review, group.approval], ["not_requested", "awaiting"]);
    NodeAssert.equal(project.withdrawals(group), 2);
  });

  it("keeps the review that GitHub asks for a group together with the change", () => {
    const project = twoBranches(APPROVED);
    project.status(1, "In Review");
    project.item(2).title = "Outro";
    project.read();
    const { review, approval } = project.node(1);
    NodeAssert.deepEqual([review, approval], ["awaiting", "awaiting"]);
  });
});

describe("NB-A01: GitHub asks for a review when the status changes to it", () => {
  const imported = (value: string) => {
    const origin = github();
    origin.status(2, value);
    origin.read();
    return origin;
  };

  it("also from another status that means executed", () => {
    for (const title of ["Contrato de leitura", "Outro contrato"]) {
      const { item, node, status, read } = imported("Done");
      NodeAssert.equal(node(2).review, "not_requested");
      status(2, "In Review");
      item(2).title = title;
      read();
      NodeAssert.equal(node(2).review, "awaiting");
    }
  });

  it("after a new title withdraws the acceptance", () => {
    const { s, item, node, status, read } = imported("Done");
    Object.assign(node(2), APPROVED);
    status(2, "In Review");
    item(2).title = "Outro contrato";
    read();
    NodeAssert.deepEqual(acceptance(s, node(2).id), { ...WITHDRAWN, review: "awaiting" });
  });

  it("but not again while the status stays the same", () => {
    const { item, node, read } = imported("In Review");
    NodeAssert.equal(node(2).review, "awaiting");
    item(2).title = "Outro contrato";
    read();
    NodeAssert.equal(node(2).review, "not_requested");
    read();
    NodeAssert.equal(node(2).review, "not_requested");
  });

  it("keeps a review that already goes on for the same text", () => {
    for (const review of ["in_review", "changes_requested", "approved"] as const) {
      const { node, status, read } = imported("Done");
      node(2).review = review;
      status(2, "In Review");
      read();
      NodeAssert.equal(node(2).review, review);
    }
  });

  it("when the mapping starts to read the same status as a review", () => {
    const { node, read } = imported("Triagem");
    NodeAssert.equal(node(2).review, "not_requested");
    read({ statuses: { ...DEFAULT_MAPPING.statuses, triagem: "in_review" } });
    NodeAssert.equal(node(2).review, "awaiting");
  });

  it("R-NB01: once, when the mapping turns an execution status into a review", () => {
    const { item, node, read } = imported("Done");
    const mapping = { statuses: { ...DEFAULT_MAPPING.statuses, done: "in_review" } };
    NodeAssert.equal(node(2).review, "not_requested");
    read(mapping);
    NodeAssert.deepEqual([node(2).execution, node(2).review], ["executed", "awaiting"]);
    read(mapping);
    NodeAssert.equal(node(2).review, "awaiting");
    item(2).title = "Outro contrato";
    read(mapping);
    NodeAssert.equal(node(2).review, "not_requested");
  });

  it("RC-NB01: keeps the review remap across a truncated read", () => {
    const { item, node, read } = imported("Done");
    const mapping = { statuses: { ...DEFAULT_MAPPING.statuses, done: "in_review" } };
    NodeAssert.deepEqual([node(2).execution, node(2).review], ["executed", "not_requested"]);
    const savedFields = must(item(2).fields, "fields");
    item(2).fields = [];
    item(2).truncated = ["fieldValues"];
    read(mapping);
    NodeAssert.deepEqual([node(2).execution, node(2).review], ["executed", "not_requested"]);
    item(2).fields = savedFields;
    delete item(2).truncated;
    read(mapping);
    NodeAssert.deepEqual([node(2).execution, node(2).review], ["executed", "awaiting"]);
    item(2).title = "Outro contrato";
    read(mapping);
    NodeAssert.equal(node(2).review, "not_requested");
  });
});

/** 10 › 1 › 2, all accepted, each with another request still open. */
function acceptedBranch(title: string, body: string) {
  const origin = github();
  const { s, item, node, request } = origin;
  origin.add(10, null);
  origin.place(1, 10);
  Object.assign(item(2), { title, body });
  origin.read();
  const branch = [2, 1, 10].map((number) => {
    const step = Object.assign(node(number), APPROVED);
    return { step, open: request(step) };
  });
  const leaf = node(2);
  const external = must(leaf.external, "external");
  const outcome = () =>
    branch.map(({ step, open }) => ({
      ...acceptance(s, step.id),
      revision: open.deliveryRevision,
      withdrawals: origin.withdrawals(step),
    }));
  return { ...origin, leaf, external, outcome };
}
const ALL_KEPT = Array.from({ length: 3 }, () => ({
  ...KEPT,
  revision: "rev-1",
  withdrawals: 0,
}));
const ALL_WITHDRAWN = Array.from({ length: 3 }, () => ({
  ...WITHDRAWN,
  revision: null,
  withdrawals: 1,
}));

describe("R-B01: any other text from GitHub withdraws the acceptance", () => {
  const up = "Resultado \u{1f44d}";
  const down = "Resultado \u{1f44e}";
  type Text = readonly [title: string, body: string];
  const emoji: ReadonlyArray<[name: string, old: Text, now: Text]> = [
    ["title", [up, "Texto"], [down, "Texto"]],
    ["body", ["Contrato", up], ["Contrato", down]],
  ];

  it.each(emoji)("after an emoji with the same first code unit, in the %s", (_name, old, now) => {
    const { item, leaf, external, read, outcome } = acceptedBranch(...old);
    const [title, body] = now;
    Object.assign(item(2), { title, body });
    read();
    NodeAssert.deepEqual(outcome(), ALL_WITHDRAWN);
    NodeAssert.notEqual(leaf.external?.fingerprint, external.fingerprint);
  });

  it("also in a record that was stored without a fingerprint", () => {
    const { item, external, read, outcome } = acceptedBranch("Contrato", "Texto");
    external.fingerprint = undefined;
    item(2).title = "Outro contrato";
    read();
    NodeAssert.deepEqual(outcome(), ALL_WITHDRAWN);
  });
});

describe("R-B02: only the text that is stored counts, up to its limit", () => {
  it("withdraws the acceptance when CRLF pushes the last character out", () => {
    const body = `a\n${"x".repeat(BODY_LIMIT - 3)}Y`;
    const { item, leaf, read, outcome } = acceptedBranch("Contrato", body);
    NodeAssert.equal(leaf.description, body);
    item(2).body = body.replace("\n", "\r\n");
    read();
    NodeAssert.equal(leaf.description?.endsWith("Y"), false);
    NodeAssert.deepEqual(outcome(), ALL_WITHDRAWN);
  });

  it("keeps the acceptance after a change past the limit", () => {
    const stored = "x".repeat(BODY_LIMIT);
    const { item, leaf, read, outcome } = acceptedBranch("Contrato", `${stored}A`);
    item(2).body = `${stored}B, e mais`;
    read();
    NodeAssert.equal(leaf.description, stored);
    NodeAssert.deepEqual(outcome(), ALL_KEPT);
  });

  it.each([BODY_LIMIT - 2, BODY_LIMIT - 1, BODY_LIMIT])(
    "RC-B01: never cuts a surrogate pair at prefix %i",
    (prefix) => {
      const digest = createNodeSha256Digest();
      const body = `${"a".repeat(prefix)}\u{1f44d}`;
      const { item, leaf, node, read } = acceptedBranch("Contrato", body);
      item(2).body = body;
      read();
      const description = leaf.description ?? "";
      NodeAssert.equal(description.isWellFormed(), true);
      NodeAssert.equal(leaf.descriptionTruncated, body.length > BODY_LIMIT);
      const leafHash = deliveryContentHash({ title: leaf.title, description }, digest);
      const parentHash = deliveryContentHash(
        { title: node(1).title, children: [{ id: leaf.id, deliveryContentHash: leafHash }] },
        digest,
      );
      NodeAssert.match(leafHash, /^[0-9a-f]{64}$/);
      NodeAssert.match(parentHash, /^[0-9a-f]{64}$/);
    },
  );
});

describe("R-NB02: the first read after an import from the Atlas", () => {
  /** How the Atlas made it: over the raw text, with its line breaks and outer spaces. */
  const atlasFingerprint = (title: string, body: string): string => {
    const text = `${title}\u0000${body}`;
    let hash = 0x811c9dc5;
    for (const character of text) {
      hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0;
    }
    const readable = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
    return `${readable.slice(-12)}${hash.toString(36)}:${title.length + body.length}`;
  };

  it.each([
    ["the same text", "  Contrato ", "a\r\nb  \r\n"],
    ["the same content without the spaces", "Contrato", "a\nb"],
  ])("keeps the acceptance of %s", (_name, title, body) => {
    const old = { title: "  Contrato ", body: "a\r\nb  \r\n" };
    const { item, external, read, outcome } = acceptedBranch(old.title, old.body);
    external.fingerprint = atlasFingerprint(old.title, old.body);
    Object.assign(item(2), { title, body });
    read();
    NodeAssert.deepEqual(outcome(), ALL_KEPT);
  });
});

describe("R-B03: evidence that was imported is never part of what was submitted", () => {
  const evidence = (extra: Partial<Evidence>) => ({
    verification: "declared" as const,
    origin: "Local",
    ...extra,
  });

  it("marks what comes with an item and from CI", () => {
    const { s, deps, item, node, read } = github();
    const url = "https://github.com/demo/web";
    item(2).pullRequests = [{ number: 7, title: "PR", state: "OPEN", url: `${url}/pull/7` }];
    item(2).commits = [
      { oid: "abc1234", message: "Commit", relation: "closes", url: `${url}/commit/abc1234` },
    ];
    read();
    const { id } = node(2);
    const runs = [
      { name: "test", conclusion: "success", app: "github-actions", url: `${url}/runs/1` },
    ];
    importCiResults(s, id, { repository: "demo/web", sha: "abc1234", runs }, deps);
    const imported = s.evidence.filter((entry) => entry.node === id);
    NodeAssert.deepEqual(
      imported.map((entry) => [entry.type, entry.submitted, isSubmittedEvidence(entry)]),
      [
        ["Pull Request", false, false],
        ["Commit", false, false],
        ["Teste automatizado", false, false],
      ],
    );
  });

  const records: ReadonlyArray<[name: string, extra: Partial<Evidence>, submitted: boolean]> = [
    ["an old import", { verification: "imported" }, false],
    ["an old record from GitHub", { origin: "GitHub" }, false],
    ["one from GitHub that was verified", { origin: "GitHub", verification: "verified" }, false],
    ["an old record from GitHub Actions", { origin: "GitHub Actions" }, false],
    ["an old CI result", { ci: true }, false],
    ["incidental local evidence", { submitted: false }, false],
    ["old local evidence", { submitted: undefined }, true],
    ["submitted local evidence", { submitted: true }, true],
  ];

  it.each(records)("reads %s", (_name, extra, submitted) => {
    NodeAssert.equal(isSubmittedEvidence(evidence(extra)), submitted);
  });

  it("RC-B02: keeps legacy imported evidence incidental after verification", () => {
    const s = seed();
    const deps = createTestDeps();
    const legacy = addEvidence(
      s,
      { p: "atlas", node: "atlas-15", type: "Commit", title: "Legado", author: "Equipe" },
      deps,
    );
    legacy.origin = "Importação";
    legacy.verification = "imported";
    delete legacy.submitted;
    verifyEvidence(s, legacy.id, deps);
    NodeAssert.deepEqual(
      [legacy.verification, legacy.submitted, isSubmittedEvidence(legacy)],
      ["verified", false, false],
    );

    const local = addEvidence(
      s,
      { p: "atlas", node: "atlas-15", type: "Commit", title: "Local", author: "Equipe" },
      deps,
    );
    delete local.submitted;
    verifyEvidence(s, local.id, deps);
    NodeAssert.equal(local.submitted, undefined);
    NodeAssert.equal(isSubmittedEvidence(local), true);
  });
});

describe("NB-A02: a text from GitHub changes only when its content does", () => {
  const reads = (title: string, body: string) => {
    const { s, item, node, read, request } = github();
    Object.assign(item(2), { title: "caf\u00e9", body: "a\nb" });
    read();
    const leaf = Object.assign(node(2), APPROVED);
    const group = Object.assign(node(1), APPROVED);
    const open = request(leaf);
    Object.assign(item(2), { title, body });
    read();
    const states = [leaf, group].map(({ id }) => acceptance(s, id));
    return { states, revision: open.deliveryRevision, title: leaf.title };
  };

  it.each([
    ["a trailing space in the title", "caf\u00e9 ", "a\nb"],
    ["a trailing space in the body", "caf\u00e9", "a\nb "],
    ["CRLF in the body", "caf\u00e9", "a\r\nb\r\n"],
  ])("keeps the acceptance after %s", (_name, title, body) => {
    NodeAssert.deepEqual(reads(title, body), { states: [KEPT, KEPT], revision: "rev-1", title });
  });

  it.each([
    ["another title", "caf\u00e9s", "a\nb"],
    ["another body", "caf\u00e9", "a\nc"],
    ["a line break that is gone", "caf\u00e9", "a b"],
    ["another Unicode form", "cafe\u0301", "a\nb"],
  ])("withdraws the acceptance after %s", (_name, title, body) => {
    NodeAssert.deepEqual(reads(title, body), {
      states: [WITHDRAWN, WITHDRAWN],
      revision: null,
      title,
    });
  });
});

describe("NB-08: a text changes only when the hash of the delivery does", () => {
  type Content = Pick<HermesNode, "title" | "description" | "criteria">;
  const digest = createNodeSha256Digest();
  const hash = ({ title, description, criteria }: Content) =>
    deliveryContentHash(
      { title, description, criteria: criteria?.map(({ id, text }) => ({ id, text })) },
      digest,
    );
  const wording = (text: string): { criteria: Array<Criterion> } => ({
    criteria: [{ id: "c1", text, met: true }],
  });
  /** Whether an edit withdrew the acceptance, and whether it changed the hash. */
  const effects = (before: Partial<HermesNode>, patch: NodePatch) => {
    const s = testState([testNode("leaf", "x", { ...ACCEPTED, ...before })], {
      projects: [PROJECT],
    });
    const request = createApproval(s, DELIVERY, createTestDeps());
    request.deliveryRevision = "rev-1";
    const node = nodeById(s, "leaf");
    const old = hash(node);
    updateNode(s, "leaf", patch, createTestDeps());
    return {
      withdrawn: node.approval === "awaiting" && node.review === "not_requested",
      cleared: request.deliveryRevision === null,
      hashed: hash(node) !== old,
    };
  };
  const cases: ReadonlyArray<
    [name: string, before: Partial<HermesNode>, patch: NodePatch, changes: boolean]
  > = [
    ["spaces around the title", { title: "A" }, { title: "  A\t" }, false],
    ["line breaks in the title", { title: "a\nb" }, { title: "a\r\nb" }, false],
    ["a blank description", { description: "" }, { description: "   " }, false],
    ["an emptied description", { description: "   " }, { description: "" }, false],
    ["CRLF in the description", { description: "a\nb" }, { description: "a\r\nb" }, false],
    ["LF in the description", { description: "a\r\nb" }, { description: "a\nb" }, false],
    ["spaces around a criterion", wording("OK"), wording(" OK "), false],
    ["CRLF in a criterion", wording("a\nb"), wording("a\r\nb"), false],
    ["a first empty description", { description: undefined }, { description: "" }, true],
    // The type has no null, but the hash accepts one, and older stored data may hold it.
    ["a null description", JSON.parse('{"description":null}'), { description: "" }, true],
    ["another Unicode form", { title: "caf\u00e9" }, { title: "cafe\u0301" }, true],
    ["spaces inside the title", { title: "A B" }, { title: "A  B" }, true],
    ["another title", { title: "A" }, { title: "B" }, true],
    ["another description", { description: "A" }, { description: "B" }, true],
    ["another criterion", wording("OK"), wording("Ok"), true],
  ];

  it.each(cases)("agrees on %s", (_name, before, patch, changes) => {
    NodeAssert.deepEqual(effects(before, patch), {
      withdrawn: changes,
      cleared: changes,
      hashed: changes,
    });
  });
});

describe("undeclaredPaths checks each key where it sits", () => {
  it("refuses a literal key that only spells a nested path", () => {
    const external = { connectionId: "c1" };
    NodeAssert.deepEqual(undeclaredPaths("nodes", { "blocked.reason": "A" }), ["blocked.reason"]);
    NodeAssert.deepEqual(undeclaredPaths("nodes", { "criteria[].text": "A" }), ["criteria[].text"]);
    NodeAssert.deepEqual(
      undeclaredPaths("nodes", { external, "blocked.reason": "A", "criteria[].text": "B" }),
      ["blocked.reason", "criteria[].text"],
    );
    NodeAssert.deepEqual(undeclaredPaths("snapshots", { nodes: [{ "blocked.reason": "A" }] }), [
      "nodes[].blocked.reason",
    ]);
  });

  it("accepts the same fields where the schema declares them", () => {
    const record = {
      blocked: { reason: "A" },
      criteria: [{ id: "c1", text: "B", met: false }],
      external: { connectionId: "c1", previousIdentities: [{ any: { key: 1 } }] },
      fields: { "Free key": { nested: true } },
      agent: null,
      reviewStale: null,
    };
    NodeAssert.deepEqual(undeclaredPaths("nodes", record), []);
    NodeAssert.deepEqual(undeclaredPaths("projects", { team: [1, null] }), []);
  });

  it("names what is undeclared once, at any depth", () => {
    const criteria = [{ evil: 1 }, { evil: 2 }];
    NodeAssert.deepEqual(undeclaredPaths("nodes", { criteria }), ["criteria[].evil"]);
    NodeAssert.deepEqual(undeclaredPaths("nodes", { title: [{ a: 1 }] }), ["title[]"]);
    NodeAssert.deepEqual(undeclaredPaths("nodes", { execution: { a: 1 } }), ["execution.a"]);
    NodeAssert.deepEqual(undeclaredPaths("projects", { team: [{ a: 1 }] }), ["team[]"]);
    NodeAssert.deepEqual(undeclaredPaths("nodes", { toString: "A" }), ["toString"]);
    NodeAssert.deepEqual(undeclaredPaths("secrets", { a: 1, b: { c: 2 } }), ["a", "b"]);
  });
});
