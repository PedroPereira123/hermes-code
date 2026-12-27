import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  HermesApprovalRequest,
  HermesBriefingCategory,
  HermesBriefingManifest,
  HermesBriefingProfile,
  HermesDecision,
  HermesDependency,
  HermesEvent,
  HermesEvidence,
  HermesCiEvidence,
  HermesGitEvidence,
  HermesHandoffCheckpoint,
  HermesInterruptedApproval,
  HermesMemorySource,
  HermesMilestone,
  HermesNode,
  HermesProject,
  HermesProviderCapability,
  HermesRuntimePolicy,
  HermesSnapshot,
  HermesSourceObservation,
  HermesT3Link,
  HermesTerminalEvidence,
} from "@t3tools/contracts/hermesDomain";
import { BRIEFING_CATEGORIES } from "@t3tools/hermes-core/briefing";
import { PROFILES } from "@t3tools/hermes-core/context";
import { declaredPaths, SCHEMA, stateFields } from "@t3tools/hermes-core/schema";
import { describe, expect, it } from "vite-plus/test";

import {
  authorizeHermesOperation,
  isRecordAuthorization,
  type HermesOperation,
} from "./authorize.ts";
import { HERMES_PERMISSIONS, type HermesFieldRule } from "./permissionTable.ts";

const HUMAN = [
  "projects",
  "nodes",
  "dependencies",
  "milestones",
  "approvals",
  "decisions",
  "evidence",
  "snapshots",
  "t3Links",
  "handoffCheckpoints",
  "memorySources",
];
/** The server writes these, and a session may only read them. */
const READ_ONLY = [
  "events",
  "briefingManifests",
  "gitEvidence",
  "ciEvidence",
  "terminalEvidence",
  "runtimePolicies",
  "providerCapabilities",
  "interruptedApprovals",
  "sourceObservations",
];
const DENIED = [
  "agentRuns",
  "syncRuns",
  "links",
  "docs",
  "integrations",
  "connections",
  "presets",
  "supervision",
  "learningLog",
];

const collections = Object.entries(HERMES_PERMISSIONS);
const withAccess = (access: string) =>
  collections.filter(([, policy]) => policy.rpcAccess === access).map(([name]) => name);
const paths = (matches: (rule: HermesFieldRule) => boolean) =>
  collections.flatMap(([collection, policy]) =>
    policy.rpcAccess === "human"
      ? Object.entries(policy.fields).flatMap(([path, rule]) =>
          matches(rule) ? [{ collection, path }] : [],
        )
      : [],
  );
const pair = (from: unknown, to: unknown) => JSON.stringify([from, to]);

const operator = {
  subject: "desktop",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const authorize = (operation: Omit<HermesOperation, "session"> & Partial<HermesOperation>) =>
  authorizeHermesOperation({ session: operator, projectId: "p1", ...operation });
const refused = (reason: string, path?: string) =>
  path === undefined
    ? expect.objectContaining({ allowed: false, reason })
    : { allowed: false, reason, path };

describe("HERMES_PERMISSIONS covers the whole Hermes schema", () => {
  it("classifies 29 collections: 11 human, 9 read-only, 9 denied", () => {
    expect(Object.keys(HERMES_PERMISSIONS).sort()).toEqual(Object.keys(SCHEMA).sort());
    expect(collections).toHaveLength(29);
    expect(withAccess("human").sort()).toEqual([...HUMAN].sort());
    expect(withAccess("read_only")).toEqual(READ_ONLY);
    expect(withAccess("denied").sort()).toEqual([...DENIED].sort());
  });

  it.each(collections)("classifies every field and nested path of %s", (collection, policy) => {
    expect(Object.keys(policy.fields).sort()).toEqual([...declaredPaths(collection)].sort());
  });

  it.each(collections)(
    "decides every state transition of %s exactly once",
    (collection, policy) => {
      const states = stateFields(collection);
      const classified = Object.entries(policy.fields).flatMap(([field, rule]) =>
        typeof rule === "object" ? [field] : [],
      );
      expect(classified.sort()).toEqual(states.map(([field]) => field).sort());
      for (const [field, values] of states) {
        const rule = policy.fields[field];
        const declared = typeof rule === "object" ? rule.transitions : [];
        const possible = [null, ...values].flatMap((from) =>
          values.filter((to) => to !== from).map((to) => pair(from, to)),
        );
        expect(declared.map(([from, to]) => pair(from, to)).sort()).toEqual(possible.sort());
      }
    },
  );

  it("lists 348 transitions in all", () => {
    const rules = collections.flatMap(([, policy]) => Object.values(policy.fields));
    expect(
      rules.flatMap((rule) => (typeof rule === "object" ? rule.transitions : [])),
    ).toHaveLength(348);
  });

  it.each(collections)("stamps each authorship field of %s", (_collection, policy) => {
    const stamped = policy.stamps.flatMap((rule) => Object.keys(rule.set));
    const classified = Object.keys(policy.fields).filter((path) => policy.fields[path] === "stamp");
    expect(stamped.sort()).toEqual(classified.sort());
  });

  it.each([
    ["projects", HermesProject],
    ["nodes", HermesNode],
    ["dependencies", HermesDependency],
    ["milestones", HermesMilestone],
    ["approvals", HermesApprovalRequest],
    ["decisions", HermesDecision],
    ["evidence", HermesEvidence],
    ["snapshots", HermesSnapshot],
    ["events", HermesEvent],
    ["briefingManifests", HermesBriefingManifest],
    ["t3Links", HermesT3Link],
    ["handoffCheckpoints", HermesHandoffCheckpoint],
    ["gitEvidence", HermesGitEvidence],
    ["ciEvidence", HermesCiEvidence],
    ["terminalEvidence", HermesTerminalEvidence],
    ["runtimePolicies", HermesRuntimePolicy],
    ["providerCapabilities", HermesProviderCapability],
    ["interruptedApprovals", HermesInterruptedApproval],
    ["memorySources", HermesMemorySource],
    ["sourceObservations", HermesSourceObservation],
  ] as const)("publishes the fields of %s as the schema declares them", (collection, contract) => {
    expect(Object.keys(contract.fields).sort()).toEqual(Object.keys(SCHEMA[collection]).sort());
  });

  it("publishes the profiles and the categories of a briefing as the domain declares them", () => {
    expect([...HermesBriefingProfile.literals]).toEqual(Object.keys(PROFILES));
    expect([...HermesBriefingCategory.literals]).toEqual(Object.keys(BRIEFING_CATEGORIES));
  });
});

describe("authorizeHermesOperation", () => {
  it.each(DENIED)("refuses every action on %s", (collection) => {
    const actions = ["read", "create", "update", "delete"];
    expect(actions.map((action) => authorize({ collection, action }))).toEqual(
      actions.map(() => refused("denied_collection")),
    );
  });

  it.each(
    READ_ONLY.flatMap((collection) =>
      ["create", "update", "delete"].map((action) => [collection, action] as const),
    ),
  )("may read %s, and refuses to %s it", (collection, action) => {
    expect(authorize({ collection, action })).toEqual(refused("read_only_collection"));
    expect(authorize({ collection, action: "read" }).allowed).toBe(true);
  });

  it.each(["brief", "reconcile"])("refuses every field in the act %s of a project", (action) => {
    const current = { id: "p1" };
    const act = { collection: "projects", action, current };
    expect(authorize(act).allowed).toBe(true);
    expect(authorize({ ...act, fields: { name: "Outro" } })).toEqual(
      refused("field_outside_act", "name"),
    );
  });

  it.each([
    ["snapshots", "update"],
    ["snapshots", "delete"],
    ["approvals", "update"],
    ["approvals", "delete"],
    ["decisions", "delete"],
    ["evidence", "update"],
    ["dependencies", "update"],
    ["t3Links", "update"],
    ["handoffCheckpoints", "update"],
    ["handoffCheckpoints", "delete"],
    ["memorySources", "update"],
    ["memorySources", "delete"],
  ])("refuses, on %s, to %s", (collection, action) => {
    expect(authorize({ collection, action })).toEqual(refused("action_not_allowed"));
  });

  it.each(["read", "create", "update", "delete", "restore", "brief", "reconcile"])(
    "refuses an MCP client that holds both scopes: %s",
    (action) => {
      const session = { ...operator, subject: "mcp-client" };
      expect(authorize({ session, collection: "projects", action })).toEqual(refused("mcp_client"));
    },
  );

  it.each([
    { action: "read", scopes: [AuthOrchestrationOperateScope] },
    { action: "create", scopes: [AuthOrchestrationReadScope] },
    { action: "update", scopes: [AuthOrchestrationReadScope] },
    { action: "delete", scopes: [] },
    { action: "backup", scopes: [AuthOrchestrationReadScope] },
    { action: "restore", scopes: [AuthOrchestrationReadScope] },
    { action: "brief", scopes: [AuthOrchestrationReadScope] },
    { action: "reconcile", scopes: [AuthOrchestrationReadScope] },
  ])("refuses to $action without its scope", ({ action, scopes }) => {
    const session = { ...operator, scopes };
    expect(authorize({ session, collection: "projects", action })).toEqual(
      refused("missing_scope"),
    );
  });

  it("refuses names that the table does not declare", () => {
    expect(authorize({ collection: "secrets", action: "read" })).toEqual(
      refused("undeclared_collection"),
    );
    expect(authorize({ collection: "constructor", action: "read" })).toEqual(
      refused("undeclared_collection"),
    );
    expect(authorize({ collection: "nodes", action: "toString" })).toEqual(
      refused("undeclared_action"),
    );
    expect(authorize({ collection: "nodes", action: "decide" })).toEqual(
      refused("undeclared_action"),
    );
  });

  it.each([
    [{ title: "A", evil: true }, "evil"],
    [{ criteria: [{ id: "c1", text: "A", met: false, evil: true }] }, "criteria[].evil"],
    [{ blocked: { reason: "A", until: "B" } }, "blocked.until"],
    [{ title: { nested: true } }, "title.nested"],
  ])("refuses the undeclared path in %j", (fields, path) => {
    expect(authorize({ collection: "nodes", action: "create", fields })).toEqual(
      refused("undeclared_field", path),
    );
  });

  it.each([
    ["blocked.reason", undefined],
    ["criteria[].text", undefined],
    ["blocked.reason", { connectionId: "c1" }],
    ["criteria[].text", { connectionId: "c1" }],
  ])("refuses the literal key %s, on an item with origin %j", (key, external) => {
    const current = { id: "n1", p: "p1", ...(external && { external }) };
    const fields = { [key]: "A" };
    expect(authorize({ collection: "nodes", action: "update", fields, current })).toEqual(
      refused("undeclared_field", key),
    );
    expect(authorize({ collection: "nodes", action: "create", fields })).toEqual(
      refused("undeclared_field", key),
    );
  });

  it("names the undeclared field even where the collection is denied", () => {
    expect(authorize({ collection: "links", action: "create", fields: { evil: true } })).toEqual(
      refused("undeclared_field", "evil"),
    );
  });

  it.each([
    ['{"__proto__":{"admin":true}}', "__proto__"],
    ['{"title":"A","constructor":"B"}', "constructor"],
    ['{"blocked":{"reason":"A","prototype":"B"}}', "prototype"],
    ['{"criteria":[{"id":"c1","__proto__":{}}]}', "__proto__"],
  ])("refuses the prototype key in %s", (json, path) => {
    expect(authorize({ collection: "nodes", action: "create", fields: JSON.parse(json) })).toEqual(
      refused("prototype_key", path),
    );
  });

  it.each([
    { rule: "server", reason: "server_field" },
    { rule: "stamp", reason: "stamp_field" },
    { rule: "key", reason: "key_field" },
  ])("refuses a client value in every $rule field", ({ rule, reason }) => {
    const targets = paths((candidate) => candidate === rule).filter(
      ({ path }) => !/[.[]/.test(path),
    );
    expect(targets.length).toBeGreaterThan(0);
    expect(
      targets.map(({ collection, path }) =>
        authorize({ collection, action: "create", fields: { [path]: null } }),
      ),
    ).toEqual(targets.map(({ path }) => refused(reason, path)));
  });

  it("creates a link and a checkpoint from what a session may declare, and nothing else", () => {
    const linkFields = {
      node: "n1",
      environment: "local",
      targetKind: "run",
      externalId: "run-1",
      role: "primary",
      parentThreadId: "thread-1",
    };
    const handoffFields = {
      node: "n1",
      environment: "local",
      fromThreadId: "thread-1",
      toThreadId: "thread-2",
      manifestId: "brf-1",
      summary: "Resumo",
    };
    const create = (collection: string, fields: Readonly<Record<string, unknown>>) =>
      authorize({ collection, action: "create", fields });
    expect(create("t3Links", linkFields).allowed).toBe(true);
    expect(create("handoffCheckpoints", handoffFields).allowed).toBe(true);
    for (const name of ["transcript", "messages", "prompt"]) {
      expect(create("t3Links", { ...linkFields, [name]: "texto" })).toEqual(
        refused("undeclared_field", name),
      );
    }
    expect(create("t3Links", { ...linkFields, lastObservedStatus: "completed" })).toEqual(
      refused("server_field", "lastObservedStatus"),
    );
    expect(create("handoffCheckpoints", { ...handoffFields, deliveryRevision: 9 })).toEqual(
      refused("server_field", "deliveryRevision"),
    );
    expect(create("handoffCheckpoints", { ...handoffFields, observedHandoffId: "h-1" })).toEqual(
      refused("server_field", "observedHandoffId"),
    );
  });

  it("refuses a server value nested in a field that the client may write", () => {
    const fields = { blocked: { reason: "A", source: "github" } };
    expect(authorize({ collection: "nodes", action: "create", fields })).toEqual(
      refused("server_field", "blocked.source"),
    );
  });

  it("accepts a fixed field on creation and refuses it afterwards", () => {
    const fields = { origin: "Local" };
    expect(authorize({ collection: "projects", action: "create", fields }).allowed).toBe(true);
    expect(authorize({ collection: "projects", action: "update", fields })).toEqual(
      refused("fixed_field", "origin"),
    );
  });

  it("limits an act to its own fields", () => {
    expect(
      authorize({
        collection: "approvals",
        action: "decide",
        fields: { status: "Aprovada", title: "Outro" },
      }),
    ).toEqual(refused("field_outside_act", "title"));
    expect(authorize({ collection: "nodes", action: "delete", fields: { title: "A" } })).toEqual(
      refused("field_outside_act", "title"),
    );
  });

  it("refuses a value outside a state field", () => {
    expect(
      authorize({ collection: "nodes", action: "update", fields: { execution: "done" } }),
    ).toEqual(refused("undeclared_transition", "execution"));
    expect(
      authorize({ collection: "nodes", action: "update", fields: { execution: null } }),
    ).toEqual(refused("undeclared_transition", "execution"));
  });

  it.each([
    ["approvals", "create", "status", undefined, "Aprovada"],
    ["approvals", "decide", "status", "Aprovada", "Rejeitada"],
    ["approvals", "decide", "status", "Rejeitada", "Aprovada"],
    ["approvals", "decide", "status", "Revisão solicitada", "Revisão solicitada"],
    ["approvals", "decide", "status", "Aguardando aprovação", "Aguardando aprovação"],
    ["decisions", "create", "status", undefined, "Aprovada"],
    ["evidence", "create", "verification", undefined, "verified"],
    ["evidence", "create", "verification", undefined, "imported"],
    ["evidence", "verify", "verification", "verified", "declared"],
    ["evidence", "verify", "verification", "verified", "verified"],
    ["evidence", "verify", "verification", "declared", "imported"],
    ["t3Links", "create", "state", undefined, "active"],
    ["t3Links", "create", "state", undefined, "orphan"],
    ["handoffCheckpoints", "create", "governance", undefined, "governed"],
    ["memorySources", "create", "state", undefined, "authorized"],
    ["memorySources", "create", "availability", undefined, "available"],
    ["memorySources", "revoke", "state", "revoked", "authorized"],
    ["memorySources", "revoke", "state", "revoked", "revoked"],
  ])("refuses, on %s, to %s with %s from %s to %s", (collection, action, field, from, to) => {
    const current = from === undefined ? undefined : { id: "r1", p: "p1", [field]: from };
    expect(authorize({ collection, action, fields: { [field]: to }, current })).toEqual(
      refused("forbidden_transition", field),
    );
  });

  it.each(["not_required", "awaiting", "approved", "rejected"])(
    "never moves the approval of a step from %s to a verdict, or away from an approval",
    (from) => {
      const move = (to: string, current?: object) =>
        authorize({
          collection: "nodes",
          action: "update",
          fields: { approval: to },
          ...(current && { current: { id: "n1", p: "p1", ...current } }),
        });
      for (const to of ["approved", "rejected"]) {
        expect(move(to)).toEqual(refused("forbidden_transition", "approval"));
        if (to === from) continue;
        expect(move(to, { approval: from })).toEqual(refused("forbidden_transition", "approval"));
      }
      expect(move("awaiting", { approval: from }).allowed).toBe(from !== "approved");
      expect(move("not_required", { approval: from }).allowed).toBe(from === "not_required");
    },
  );

  it("allows not_required only when creating a step or keeping it as not_required", () => {
    const create = (approval: string) =>
      authorize({ collection: "nodes", action: "create", fields: { approval } });
    expect(create("not_required").allowed).toBe(true);
    expect(create("awaiting").allowed).toBe(true);
  });

  it("refuses an imported verification before the record is even loaded", () => {
    const fields = { verification: "imported" };
    expect(authorize({ collection: "evidence", action: "verify", fields })).toEqual(
      refused("forbidden_transition", "verification"),
    );
  });

  it.each([undefined, "", "   "])("refuses a missing project: %j", (projectId) => {
    expect(authorize({ collection: "nodes", action: "read", projectId })).toEqual(
      refused("project_required"),
    );
  });

  it.each([
    ["nodes", "update", { id: "n1", p: "p2" }],
    ["nodes", "delete", { id: "n1" }],
    ["approvals", "decide", { id: "a1", p: "p2", status: "Aguardando aprovação" }],
    ["evidence", "read", { id: "e1", p: "p2" }],
    ["projects", "update", { id: "p2" }],
  ])("refuses, on %s, to %s a record of another project", (collection, action, current) => {
    expect(authorize({ collection, action, current })).toEqual(refused("cross_project"));
  });

  it.each([
    ["projects", "update", { name: "A" }, { id: "p1", origin: "github" }, "name"],
    ["projects", "delete", {}, { id: "p1", origin: "github" }, undefined],
    ["projects", "create", { origin: "github" }, undefined, undefined],
    ["nodes", "delete", {}, { p: "p1", external: { connectionId: "c1" } }, undefined],
    ["nodes", "update", { title: "A" }, { p: "p1", external: { connectionId: "c1" } }, "title"],
    [
      "nodes",
      "update",
      { due: null },
      { p: "p1", external: { connectionId: "c1", ownedFields: ["due"] } },
      "due",
    ],
    [
      "nodes",
      "update",
      { blocked: { reason: "A" } },
      { p: "p1", external: { connectionId: "c1" } },
      "blocked",
    ],
    [
      "nodes",
      "update",
      { blocked: null },
      { p: "p1", external: { connectionId: "c1" }, blocked: { source: "github" } },
      "blocked",
    ],
    ["milestones", "update", { title: "A" }, { p: "p1", externalId: "m1" }, "title"],
    ["dependencies", "delete", {}, { p: "p1", source: "github" }, undefined],
    ["evidence", "delete", {}, { p: "p1", origin: "GitHub Actions" }, undefined],
    ["evidence", "create", { origin: "GitHub" }, undefined, undefined],
  ])("keeps, on %s, what GitHub owns: %s %j", (collection, action, fields, current, path) => {
    expect(authorize({ collection, action, fields, current })).toEqual(
      refused("locked_by_origin", path),
    );
  });

  it("still lets a session plan an item imported from GitHub", () => {
    const external = { connectionId: "c1", ownedFields: ["due"] };
    const current = { p: "p1", external, weight: 1, blocked: { reason: "Local" } };
    const fields = { weight: 3, review: "in_review", blocked: null };
    expect(authorize({ collection: "nodes", action: "update", fields, current }).allowed).toBe(
      true,
    );
  });

  it("asks for the stored record before a change may be written", () => {
    const change = { collection: "nodes", action: "update", fields: { title: "A" } };
    const requested = authorize(change);
    expect(requested).toMatchObject({ allowed: true, stage: "request" });
    expect(isRecordAuthorization(requested)).toBe(false);
    const decided = authorize({ ...change, current: { id: "n1", p: "p1" } });
    expect(decided).toMatchObject({ allowed: true, stage: "record" });
    expect(isRecordAuthorization(decided)).toBe(true);
    expect(isRecordAuthorization(authorize({ collection: "links", action: "read" }))).toBe(false);
  });

  it.each([
    ["decisions", "update", { status: "Aprovada" }],
    ["approvals", "decide", { status: "Aprovada" }],
    ["evidence", "verify", { verification: "verified" }],
  ])("signs nothing, on %s, before %s has the stored record", (collection, action, fields) => {
    expect(authorize({ collection, action, fields })).toMatchObject({
      allowed: true,
      stage: "request",
      stamps: {},
    });
  });

  it("signs with the session and its method, never with a person", () => {
    const decided = authorize({
      collection: "decisions",
      action: "update",
      fields: { status: "Aprovada" },
      current: { id: "d1", p: "p1", status: "Em análise" },
    });
    expect(decided).toEqual({
      allowed: true,
      stage: "record",
      authorship: "decidido pela sessão desktop, método browser-session-cookie",
      stamps: { approver: "authorship", approverAccount: "subject" },
    });
  });

  it("does not sign again a decision that was already approved", () => {
    const fields = { status: "Aprovada", why: "Mais detalhes" };
    const current = { id: "d1", p: "p1", status: "Aprovada", approver: "outra sessão" };
    const repeated = authorize({ collection: "decisions", action: "update", fields, current });
    expect(repeated).toMatchObject({ allowed: true, stage: "record" });
    expect(repeated).toHaveProperty("stamps", {});
  });

  it("still signs an act, whose verdict is always a transition", () => {
    const current = { id: "e1", p: "p1", verification: "declared" };
    const fields = { verification: "verified" };
    expect(authorize({ collection: "evidence", action: "verify", fields, current })).toMatchObject({
      stage: "record",
      stamps: { verifiedBy: "authorship", verifiedAt: "now", verifiedAccount: "subject" },
    });
  });

  it("stamps an approver only when the decision is approved", () => {
    expect(
      authorize({
        collection: "decisions",
        action: "update",
        fields: { status: "Em análise" },
        current: { id: "d1", p: "p1", status: "Proposta" },
      }),
    ).toMatchObject({ allowed: true, stamps: {} });
  });
});
