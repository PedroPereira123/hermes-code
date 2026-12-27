import type { EnumValue, SCHEMA } from "@t3tools/hermes-core/schema";

export type HermesCollection = keyof typeof SCHEMA;

/** `from` is null when the record, or the field, does not exist yet. */
type Transition = readonly [from: EnumValue | null, to: EnumValue, allowed: boolean];

/**
 * `writable` is ordinary client data and `fixed` is set only on creation. The server alone writes
 * `key` and `server`, and derives `stamp` from the session. `denied` has no writer over RPC.
 */
export type HermesFieldRule =
  | "writable"
  | "key"
  | "fixed"
  | "server"
  | "stamp"
  | "denied"
  | { readonly transitions: ReadonlyArray<Transition> };

export type HermesLockCondition =
  | "githubProject"
  | "githubItem"
  | "githubBlockChange"
  | "githubMilestone"
  | "githubDependency"
  | "evidenceImported";

/** Data that an outside source owns, which no session may change here. */
interface Lock {
  readonly when: HermesLockCondition;
  readonly actions: ReadonlyArray<string>;
  /** The whole action is locked when absent. */
  readonly fields?: ReadonlyArray<string>;
  /** Also locks the fields that the record itself lists as owned by its source. */
  readonly ownedFields?: boolean;
}

/** An action beyond the four basic ones, which may write only the fields it names. */
interface Act {
  readonly access: "read" | "write";
  readonly fields: ReadonlyArray<string>;
  readonly allProjects?: boolean;
}

export type HermesStamp = "authorship" | "subject" | "now";

interface StampRule {
  readonly action: string;
  /** Applies only when a state field moves to this value. */
  readonly to?: string;
  readonly set: Readonly<Record<string, HermesStamp>>;
}

interface CollectionPolicy {
  readonly rpcAccess: "human" | "read_only" | "denied";
  readonly read: boolean;
  readonly create: boolean;
  readonly update: boolean;
  readonly delete: boolean;
  readonly acts: Readonly<Record<string, Act>>;
  readonly fields: Readonly<Record<string, HermesFieldRule>>;
  readonly locks: ReadonlyArray<Lock>;
  readonly stamps: ReadonlyArray<StampRule>;
}

// The domain values are spelled out again here, so a value added to the schema stays
// unclassified, and therefore refused, until someone decides on it.
const EXECUTION = ["not_started", "in_progress", "executed", "cancelled"];
const REVIEW = ["not_requested", "awaiting", "in_review", "approved", "changes_requested"];
const APPROVAL = ["not_required", "awaiting", "approved", "rejected"];
const APPROVAL_STATUS = ["Aguardando aprovação", "Revisão solicitada", "Aprovada", "Rejeitada"];
const DECISION_STATUS = ["Proposta", "Em análise", "Aprovada", "Rejeitada", "Substituída"];
const VERIFICATION = ["declared", "imported", "verified"];
const NATURE = [
  "fact",
  "agent_claim",
  "ai_suggestion",
  "human_decision",
  "sync",
  "evidence_import",
  "operation",
  "external_change",
];
const RUN_STATE = [
  "started",
  "awaiting_approval",
  "awaiting_supervision",
  "paused",
  "interrupted",
  "finished",
];
const SUPERVISION_KIND = ["guidance", "intervention", "curation", "technical_validation"];
const T3_TARGET_KIND = ["thread", "run", "child_run", "worktree"];
const T3_LINK_ROLE = ["primary", "additional"];
const T3_LINK_STATE = ["active", "orphan", "unavailable"];
const RUNTIME_MODE = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const CAPABILITY_STATUS = ["unknown", "absent", "homologated"];
const INTERRUPTED_APPROVAL_STATE = ["interrupted", "revalidated"];
const MEMORY_SOURCE_AVAILABILITY = ["unchecked", "available", "unavailable"];

const transitions = (
  values: ReadonlyArray<EnumValue>,
  allowed: (from: EnumValue | null, to: EnumValue) => boolean,
): HermesFieldRule => ({
  transitions: [null, ...values].flatMap((from) =>
    values.filter((to) => to !== from).map((to): Transition => [from, to, allowed(from, to)]),
  ),
});
const always = () => true;
const never = () => false;
const onCreation = (from: EnumValue | null) => from === null;

const all = (rule: HermesFieldRule, ...paths: ReadonlyArray<string>) =>
  Object.fromEntries(paths.map((path) => [path, rule]));
const within = (rule: HermesFieldRule, parent: string, ...keys: ReadonlyArray<string>) =>
  all(rule, parent, ...keys.map((key) => `${parent}.${key}`));
const eachOf = (rule: HermesFieldRule, parent: string, ...keys: ReadonlyArray<string>) => ({
  ...all(rule, parent),
  ...within(rule, `${parent}[]`, ...keys),
});

const denied = (fields: CollectionPolicy["fields"]): CollectionPolicy => ({
  rpcAccess: "denied",
  read: false,
  create: false,
  update: false,
  delete: false,
  acts: {},
  fields,
  locks: [],
  stamps: [],
});

const FROM_GITHUB = ["create", "delete"];

/**
 * What a client session may do to each Hermes collection. Whatever is absent is refused. The
 * server's own writes, such as a sync or a restore, do not come through here.
 */
export const HERMES_PERMISSIONS: Readonly<Record<HermesCollection, CollectionPolicy>> = {
  projects: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: true,
    delete: true,
    acts: {
      list: { access: "read", fields: [], allProjects: true },
      backup: { access: "write", fields: [] },
      restore: { access: "write", fields: [] },
      brief: { access: "write", fields: [] },
      // It names no field, because a session never says what T3 answered.
      reconcile: { access: "write", fields: [] },
    },
    fields: {
      ...all("key", "id"),
      ...all("writable", "name", "description", "type", "color", "code", "team"),
      ...all("fixed", "origin"),
      ...all("server", "url", "closed"),
    },
    locks: [
      { when: "githubProject", actions: FROM_GITHUB },
      { when: "githubProject", actions: ["update"], fields: ["name", "description"] },
    ],
    stamps: [],
  },
  nodes: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: true,
    delete: true,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "parent", "title", "description", "weight", "priority", "due"),
      ...all("writable", "estimate", "agent", "progress"),
      ...eachOf("writable", "criteria", "id", "text", "met", "required"),
      ...within("writable", "blocked", "reason"),
      ...all("server", "blocked.source"),
      execution: transitions(EXECUTION, always),
      review: transitions(REVIEW, always),
      // Only a verdict on a request approves or rejects a delivery, or moves an approved one.
      approval: transitions(APPROVAL, (from, to) =>
        to === "awaiting"
          ? from !== "approved"
          : to === "not_required" && (from === null || from === "not_required"),
      ),
      requiresReview: transitions([true, false], always),
      ...within("server", "reviewStale", "at", "reason", "invalidated"),
      ...eachOf("server", "acceptanceHistory", "at", "reason", "review", "approval", "execution"),
      ...within("server", "external", "connectionId", "createdAt", "fingerprint"),
      ...within("server", "external", "githubProjectId", "issueId", "issueNumber"),
      ...within("server", "external", "mappedExecution", "mappedReview", "milestoneId", "nodeId"),
      ...within("server", "external", "parentIssueId", "projectId", "projectItemId"),
      ...within("server", "external", "repository", "repositoryId", "state", "stateReason"),
      ...within("server", "external", "status", "subIssuesTotal", "type", "updatedAt", "url"),
      ...within("server", "external", "ownedFields", "previousIdentities"),
      ...all("server", "external.previousIdentities[]"),
      ...all("server", "fields", "assignees", "preliminary", "parentOutside"),
      ...all("server", "childrenOutside", "descriptionTruncated", "kind"),
      ...eachOf("server", "labels", "name", "color"),
      ...eachOf("server", "pullRequests"),
      ...eachOf("server", "commits"),
      ...within("server", "sync", "state", "reason", "lastSeen"),
    },
    locks: [
      { when: "githubItem", actions: FROM_GITHUB },
      {
        when: "githubItem",
        actions: ["update"],
        fields: ["title", "description", "execution", "progress", "parent", "estimate"],
        ownedFields: true,
      },
      { when: "githubBlockChange", actions: ["update"], fields: ["blocked"] },
    ],
    stamps: [],
  },
  dependencies: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: true,
    acts: {},
    fields: {
      ...all("key", "p"),
      // The two ends identify a dependency, and its author chooses them when creating it.
      ...all("fixed", "from", "to"),
      ...all("server", "source", "external", "resolution", "resolved", "title", "url"),
      ...all("server", "state", "stateReason", "updatedAt", "checkedAt"),
    },
    locks: [{ when: "githubDependency", actions: FROM_GITHUB }],
    stamps: [],
  },
  milestones: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: true,
    delete: true,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "node", "title", "members", "description", "due"),
      approval: transitions(APPROVAL, always),
      ...all("server", "availability", "checkedAt", "closedAt", "externalId"),
      ...all("server", "externalProgress", "externalState", "url"),
    },
    locks: [
      { when: "githubMilestone", actions: FROM_GITHUB },
      {
        when: "githubMilestone",
        actions: ["update"],
        fields: ["node", "title", "members", "description", "due"],
      },
    ],
    stamps: [],
  },
  approvals: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: false,
    acts: { decide: { access: "write", fields: ["status", "reason"] } },
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "node", "kind", "title", "decision", "reason", "gate", "priority"),
      ...all("writable", "impact", "proposal", "justification", "alternatives"),
      ...all("writable", "consequences", "docs"),
      // A request starts out waiting, and a verdict on it is final.
      status: transitions(APPROVAL_STATUS, (from, to) =>
        from === null
          ? to === "Aguardando aprovação"
          : (from === "Aguardando aprovação" || from === "Revisão solicitada") &&
            to !== "Aguardando aprovação",
      ),
      ...all("server", "created", "evidenceIds", "deliveryContentHash", "deliveryRevision"),
      ...eachOf("server", "history", "from", "to", "reason", "deliveryRevision"),
      ...all("stamp", "history[].at", "history[].by", "history[].account", "account"),
    },
    locks: [],
    stamps: [
      { action: "create", set: { account: "subject" } },
      {
        action: "decide",
        set: {
          "history[].at": "now",
          "history[].by": "authorship",
          "history[].account": "subject",
        },
      },
    ],
  },
  decisions: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: true,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "title", "category", "node", "doc", "context", "problem"),
      ...all("writable", "alternatives", "rejected", "why", "consequence", "risks"),
      ...all("writable", "replaces", "reason"),
      ...eachOf("writable", "relations", "type", "target"),
      // A decision is born as a proposal, never already decided.
      status: transitions(DECISION_STATUS, (from, to) => from !== null || to === "Proposta"),
      ...all("server", "nodes", "date", "effective", "evidence", "supersededBy"),
      ...all("stamp", "proposer", "account", "approver", "approverAccount"),
    },
    locks: [],
    stamps: [
      { action: "create", set: { proposer: "authorship", account: "subject" } },
      {
        action: "update",
        to: "Aprovada",
        set: { approver: "authorship", approverAccount: "subject" },
      },
    ],
  },
  evidence: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: true,
    acts: { verify: { access: "write", fields: ["verification"] } },
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "node", "criterion", "doc", "type", "title", "ref", "author"),
      ...all("fixed", "origin", "submitted"),
      // Whoever registers evidence only declares it, and only the server imports it.
      verification: transitions(VERIFICATION, (from, to) =>
        from === null ? to === "declared" : to === "verified",
      ),
      ...all("server", "date", "externalState", "linked", "ci", "commit", "repository"),
      ...all("server", "pullRequest"),
      ...all("stamp", "account", "verifiedBy", "verifiedAt", "verifiedAccount"),
    },
    locks: [{ when: "evidenceImported", actions: FROM_GITHUB }],
    stamps: [
      { action: "create", set: { account: "subject" } },
      {
        action: "verify",
        set: { verifiedBy: "authorship", verifiedAt: "now", verifiedAccount: "subject" },
      },
    ],
  },
  snapshots: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("writable", "label"),
      ...all("server", "date", "kind"),
      ...within("server", "metrics", "execution", "completion", "done", "count", "blocked"),
      ...eachOf("server", "nodes", "id", "p", "parent", "title", "weight", "execution"),
      ...eachOf("server", "nodes", "review", "approval", "progress", "requiresReview"),
      ...within("server", "nodes[].blocked", "reason", "source"),
      ...eachOf("server", "nodes[].criteria", "id", "text", "met", "required"),
    },
    locks: [],
    stamps: [],
  },
  events: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "node", "title", "date", "source", "ai", "demo", "entity"),
      ...all("server", "before", "after", "reason"),
      nature: transitions(NATURE, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    // The server appends an event for each write, in the name of the session that made it.
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  briefingManifests: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "profile", "allowedCategories", "includedSections", "omittedCategories"),
      ...all("server", "warnings", "redactionCount", "maxChars", "constructedChars"),
      ...all("server", "presentedChars", "constructedSha256", "presentedSha256"),
      ...all("server", "authorizedSha256", "sentSha256", "receivedStatus"),
      ...within("server", "scope", "type", "ids"),
      ...within("server", "target", "kind", "threadId"),
      ...eachOf("server", "omittedItems", "id", "title", "reason"),
      ...eachOf("server", "manifestEntries", "id", "title", "source", "version", "updated"),
      ...eachOf("server", "manifestEntries", "status", "url", "relation", "origin"),
      ...all("stamp", "at", "by", "account"),
    },
    locks: [],
    // Only a governed send appends one, in the name of the session that consented to it.
    stamps: [{ action: "append", set: { at: "now", by: "authorship", account: "subject" } }],
  },
  t3Links: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: true,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("fixed", "node", "environment", "externalId", "parentRunId", "parentThreadId"),
      ...all("fixed", "worktreePath"),
      targetKind: transitions(T3_TARGET_KIND, onCreation),
      role: transitions(T3_LINK_ROLE, onCreation),
      // Only a reconciliation moves it, from what T3 answered to the server.
      state: transitions(T3_LINK_STATE, never),
      ...all("server", "provenance", "lastObservedAt", "lastObservedStatus"),
      ...all("stamp", "createdAt", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "create", set: { createdAt: "now", by: "authorship", account: "subject" } }],
  },
  handoffCheckpoints: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("fixed", "node", "environment", "fromThreadId", "toThreadId", "manifestId"),
      ...all("fixed", "summary"),
      // Copied from the stored manifest and the stored delivery, never from the client.
      ...all("server", "manifestSha256", "deliveryRevision", "provenance"),
      // Only a reconciliation writes it, from what T3 answered to the server.
      ...all("server", "observedHandoffId"),
      governance: transitions(["governed"], never),
      ...all("stamp", "at", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "create", set: { at: "now", by: "authorship", account: "subject" } }],
  },
  gitEvidence: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "node", "environment", "worktreePath", "headSha", "treeOid", "blobOid"),
      ...all("server", "filesDigest", "artifactSha256", "sourceRef", "observedAt", "readable"),
      verification: transitions(VERIFICATION, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  ciEvidence: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "node", "runId", "artifactSha256", "sourceRef", "observedAt", "readable"),
      verification: transitions(VERIFICATION, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  terminalEvidence: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all(
        "server",
        "node",
        "threadId",
        "terminalId",
        "cwd",
        "worktreePath",
        "status",
        "exitCode",
      ),
      ...all("server", "hasRunningSubprocess", "observedAt", "readable"),
      verification: transitions(VERIFICATION, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  runtimePolicies: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "threadId", "observedMode", "alertFullAccess", "at"),
      ceiling: transitions(RUNTIME_MODE, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  providerCapabilities: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "provider", "capability", "observedAt"),
      status: transitions(CAPABILITY_STATUS, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  interruptedApprovals: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "approvalId", "node", "revision", "interruptedAt"),
      state: transitions(INTERRUPTED_APPROVAL_STATE, never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  memorySources: {
    rpcAccess: "human",
    read: true,
    create: true,
    update: false,
    delete: false,
    acts: {
      revoke: { access: "write", fields: ["state"] },
      // It names no field, because a session never says what was read.
      observe: { access: "write", fields: [] },
    },
    fields: {
      ...all("key", "id", "p"),
      ...all("fixed", "label", "vault", "scope"),
      kind: transitions(["vault"], never),
      // A revoked source never comes back. A person authorizes a new one.
      state: transitions(
        ["authorized", "revoked"],
        (from, to) => from === "authorized" && to === "revoked",
      ),
      availability: transitions(MEMORY_SOURCE_AVAILABILITY, never),
      ...all("server", "observation", "reason", "checkedAt"),
      ...all("stamp", "at", "by", "account", "revokedAt", "revokedBy", "revokedAccount"),
    },
    locks: [],
    stamps: [
      { action: "create", set: { at: "now", by: "authorship", account: "subject" } },
      {
        action: "revoke",
        to: "revoked",
        set: { revokedAt: "now", revokedBy: "authorship", revokedAccount: "subject" },
      },
    ],
  },
  sourceObservations: {
    rpcAccess: "read_only",
    read: true,
    create: false,
    update: false,
    delete: false,
    acts: {},
    fields: {
      ...all("key", "id", "p"),
      ...all("server", "source", "previous", "reason", "checkedAt", "items"),
      ...eachOf(
        "server",
        "items",
        "path",
        "state",
        "sha256",
        "bytes",
        "observedAt",
        "reason",
        "count",
      ),
      status: transitions(["available", "unavailable"], never),
      ...all("stamp", "by", "account"),
    },
    locks: [],
    stamps: [{ action: "append", set: { by: "authorship", account: "subject" } }],
  },
  agentRuns: denied({
    ...all("denied", "id", "p", "agent", "node", "start", "end", "objective", "handoff"),
    ...all("denied", "demo", "ownerAccount", "predecessor", "lastSignal", "declaredAt"),
    ...all("denied", "context", "actions", "artifacts", "errors", "evidence"),
    state: transitions(RUN_STATE, never),
  }),
  syncRuns: denied(
    all(
      "denied",
      "id",
      "p",
      "at",
      "complete",
      "added",
      "updated",
      "redacted",
      "changed",
      "summary",
      "errors",
      "changes",
    ),
  ),
  links: denied({
    ...all("denied", "id", "p", "node", "githubRef", "notionRef", "notionContent", "doc"),
    ...all("denied", "decision", "evidence", "url", "note", "createdAt", "createdBy"),
    ...all("denied", "removedAt", "demo", "account"),
  }),
  docs: denied({
    ...all("denied", "id", "p", "title", "category", "cat", "source", "version", "status"),
    ...all("denied", "author", "available", "stale", "content", "created", "updated"),
    ...all("denied", "origin", "summary", "refs", "nodes"),
    ...within("denied", "ref", "notionPageId", "url"),
    ...eachOf("denied", "revisions", "version", "date", "note"),
  }),
  integrations: denied(all("denied", "p", "source", "time")),
  connections: denied({
    ...all("denied", "id", "p", "provider", "mode", "status", "externalProjectId", "scope"),
    ...all("denied", "failure", "lastAttempt", "lastObservedAt", "lastSuccess"),
    ...all("denied", "projectClosed", "mapping", "available"),
    ...within("denied", "counts", "dependencies", "hierarchyOutside", "items", "outOfScope"),
    ...within("denied", "counts", "redacted"),
    ...eachOf("denied", "errors"),
  }),
  presets: denied(all("denied", "id", "p")),
  supervision: denied({
    ...all("denied", "id", "p", "targetAgent", "targetRun", "reason", "scope", "result"),
    ...all("denied", "at", "account"),
    kind: transitions(SUPERVISION_KIND, never),
  }),
  learningLog: denied({
    ...all("denied", "id", "p", "run", "problem", "context", "attempt", "result"),
    ...all("denied", "solution", "at", "account", "refs"),
    curation: transitions(["candidate"], never),
  }),
};
