import type { Collection } from "./changes.ts";
import { NATURE, RUN_STATES, VERIFICATION } from "./ops.ts";
import { APPROVAL, EXECUTION, REVIEW } from "./states.ts";

export type EnumValue = string | boolean;

/** `map` is open: free keys, written only by the server. */
export type FieldSpec =
  | { readonly type: "value" }
  | { readonly type: "map"; readonly scalar?: boolean; readonly list?: boolean }
  | { readonly type: "object"; readonly shape: Readonly<Record<string, FieldSpec>> }
  | { readonly type: "array"; readonly items: FieldSpec }
  | { readonly type: "enum"; readonly values: ReadonlyArray<EnumValue> };

type Fields = Readonly<Record<string, FieldSpec>>;

const v: FieldSpec = { type: "value" };
const map: FieldSpec = { type: "map" };
const mapOrText: FieldSpec = { type: "map", scalar: true };
const mapOrList: FieldSpec = { type: "map", list: true };
const obj = (shape: Fields): FieldSpec => ({ type: "object", shape });
const arr = (items: FieldSpec): FieldSpec => ({ type: "array", items });
const en = (values: ReadonlyArray<EnumValue>): FieldSpec => ({ type: "enum", values });
const scalars = arr(v);
const values = (...names: ReadonlyArray<string>): Fields =>
  Object.fromEntries(names.map((name) => [name, v]));

const criterion = obj(values("id", "text", "met", "required"));
const blocked = obj(values("reason", "source"));

export const STATE_VALUES = {
  execution: Object.keys(EXECUTION),
  review: Object.keys(REVIEW),
  approval: Object.keys(APPROVAL),
  approvalStatus: ["Aguardando aprovação", "Revisão solicitada", "Aprovada", "Rejeitada"],
  decisionStatus: ["Proposta", "Em análise", "Aprovada", "Rejeitada", "Substituída"],
  verification: Object.keys(VERIFICATION),
  nature: Object.keys(NATURE),
  runState: Object.keys(RUN_STATES),
  supervisionKind: ["guidance", "intervention", "curation", "technical_validation"],
  curation: ["candidate"],
  t3TargetKind: ["thread", "run", "child_run", "worktree"],
  t3LinkRole: ["primary", "additional"],
  t3LinkState: ["active", "orphan", "unavailable"],
  governance: ["governed"],
  flag: [true, false],
  runtimeMode: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  capabilityStatus: ["unknown", "absent", "homologated"],
  interruptedApprovalState: ["interrupted", "revalidated"],
  memorySourceKind: ["vault"],
  memorySourceState: ["authorized", "revoked"],
  memorySourceAvailability: ["unchecked", "available", "unavailable"],
  sourceObservationStatus: ["available", "unavailable"],
  sourceItemState: ["observed", "omitted"],
};

const snapshotNode = obj({
  ...values("id", "p", "parent", "title", "weight", "execution", "review", "approval"),
  blocked,
  ...values("progress", "requiresReview"),
  criteria: arr(criterion),
});

/**
 * Every collection, field, nested field, and state value. Authorization is Default Deny over
 * this list, so a field missing here cannot be classified and is refused.
 */
export const SCHEMA: Readonly<Record<Collection, Fields>> = {
  projects: {
    ...values("id", "name", "type", "description", "color", "code", "origin", "url", "closed"),
    team: scalars,
  },
  nodes: {
    ...values("id", "p", "parent", "title", "description", "descriptionTruncated", "kind"),
    ...values("weight", "priority", "due", "estimate", "agent", "progress"),
    ...values("preliminary", "parentOutside", "childrenOutside"),
    execution: en(STATE_VALUES.execution),
    review: en(STATE_VALUES.review),
    approval: en(STATE_VALUES.approval),
    requiresReview: en(STATE_VALUES.flag),
    blocked,
    criteria: arr(criterion),
    reviewStale: obj(values("at", "reason", "invalidated")),
    acceptanceHistory: arr(obj(values("at", "reason", "review", "approval", "execution"))),
    external: obj({
      ...values("connectionId", "createdAt", "fingerprint", "githubProjectId", "issueId"),
      ...values("issueNumber", "mappedExecution", "mappedReview", "milestoneId", "nodeId"),
      ...values("parentIssueId"),
      ...values("projectId", "projectItemId", "repository", "repositoryId", "state"),
      ...values("stateReason", "status", "subIssuesTotal", "type", "updatedAt", "url"),
      ownedFields: scalars,
      previousIdentities: arr(map),
    }),
    fields: mapOrList,
    labels: arr(obj(values("name", "color"))),
    assignees: scalars,
    pullRequests: arr(map),
    commits: arr(map),
    sync: obj(values("state", "reason", "lastSeen")),
  },
  docs: {
    ...values("id", "p", "title", "category", "cat", "source", "version", "status", "author"),
    ...values("available", "stale", "content", "created", "updated", "origin", "summary"),
    ref: obj(values("notionPageId", "url")),
    refs: scalars,
    nodes: scalars,
    revisions: arr(obj(values("version", "date", "note"))),
  },
  decisions: {
    ...values("id", "p", "title", "category", "node", "doc", "date", "context", "problem"),
    ...values("why", "consequence", "proposer", "approver", "effective", "replaces"),
    ...values("supersededBy", "reason", "account", "approverAccount"),
    status: en(STATE_VALUES.decisionStatus),
    nodes: scalars,
    alternatives: scalars,
    rejected: scalars,
    risks: scalars,
    evidence: scalars,
    relations: arr(obj(values("type", "target"))),
  },
  events: {
    ...values("id", "p", "node", "title", "date", "by", "source", "ai", "demo", "entity"),
    ...values("before", "after", "reason", "account"),
    nature: en(STATE_VALUES.nature),
  },
  approvals: {
    ...values("id", "p", "node", "kind", "title", "decision", "reason", "gate", "priority"),
    ...values("impact", "created", "proposal", "justification", "consequences", "account"),
    ...values("deliveryContentHash", "deliveryRevision"),
    status: en(STATE_VALUES.approvalStatus),
    alternatives: scalars,
    evidenceIds: scalars,
    docs: scalars,
    history: arr(obj(values("at", "by", "from", "to", "reason", "account", "deliveryRevision"))),
  },
  dependencies: values(
    "from",
    "to",
    "p",
    "source",
    "external",
    "resolution",
    "resolved",
    "title",
    "url",
    "state",
    "stateReason",
    "updatedAt",
    "checkedAt",
  ),
  evidence: {
    ...values("id", "p", "node", "criterion", "doc", "type", "title", "ref", "origin", "author"),
    ...values("date", "verifiedBy", "verifiedAt", "externalState", "linked", "ci", "commit"),
    ...values("repository", "pullRequest", "account", "verifiedAccount", "submitted"),
    verification: en(STATE_VALUES.verification),
  },
  integrations: values("p", "source", "time"),
  milestones: {
    ...values("id", "p", "node", "title", "availability", "checkedAt", "closedAt"),
    ...values("description", "due", "externalId", "externalProgress", "externalState", "url"),
    approval: en(STATE_VALUES.approval),
    members: scalars,
  },
  agentRuns: {
    ...values("id", "p", "agent", "node", "start", "end", "objective", "handoff", "demo"),
    ...values("ownerAccount", "predecessor", "lastSignal", "declaredAt"),
    state: en(STATE_VALUES.runState),
    context: scalars,
    actions: scalars,
    artifacts: scalars,
    errors: scalars,
    evidence: scalars,
  },
  snapshots: {
    ...values("id", "p", "label", "date", "kind"),
    metrics: obj(values("execution", "completion", "done", "count", "blocked")),
    nodes: arr(snapshotNode),
  },
  links: values(
    "id",
    "p",
    "node",
    "githubRef",
    "notionRef",
    "notionContent",
    "doc",
    "decision",
    "evidence",
    "url",
    "note",
    "createdAt",
    "createdBy",
    "removedAt",
    "demo",
    "account",
  ),
  syncRuns: {
    ...values("id", "p", "at", "complete", "added", "updated", "redacted", "changed", "summary"),
    errors: scalars,
    changes: scalars,
  },
  connections: {
    ...values("id", "p", "provider", "mode", "status", "externalProjectId", "scope", "failure"),
    ...values("lastAttempt", "lastObservedAt", "lastSuccess", "projectClosed"),
    mapping: map,
    available: map,
    counts: obj(values("dependencies", "hierarchyOutside", "items", "outOfScope", "redacted")),
    errors: arr(mapOrText),
  },
  // No flow writes presets: the collection stays empty and denied until it is declared.
  presets: values("id", "p"),
  supervision: {
    ...values("id", "p", "targetAgent", "targetRun", "reason", "scope", "result", "at"),
    ...values("account"),
    kind: en(STATE_VALUES.supervisionKind),
  },
  learningLog: {
    ...values("id", "p", "run", "problem", "context", "attempt", "result", "solution", "at"),
    ...values("account"),
    refs: scalars,
    curation: en(STATE_VALUES.curation),
  },
  briefingManifests: {
    ...values("id", "p", "at", "by", "account", "profile", "redactionCount", "maxChars"),
    ...values("constructedChars", "presentedChars", "constructedSha256", "presentedSha256"),
    ...values("authorizedSha256", "sentSha256", "receivedStatus"),
    scope: obj({ ...values("type"), ids: scalars }),
    target: obj(values("kind", "threadId")),
    allowedCategories: scalars,
    includedSections: scalars,
    omittedCategories: scalars,
    omittedItems: arr(obj(values("id", "title", "reason"))),
    warnings: scalars,
    manifestEntries: arr(
      obj({
        ...values("id", "title", "source", "version", "updated", "status", "url"),
        ...values("relation", "origin"),
      }),
    ),
  },
  t3Links: {
    ...values("id", "p", "node", "environment", "externalId", "provenance", "parentRunId"),
    ...values("parentThreadId", "worktreePath", "lastObservedAt", "lastObservedStatus"),
    ...values("createdAt", "by", "account"),
    targetKind: en(STATE_VALUES.t3TargetKind),
    role: en(STATE_VALUES.t3LinkRole),
    state: en(STATE_VALUES.t3LinkState),
  },
  handoffCheckpoints: {
    ...values("id", "p", "node", "environment", "fromThreadId", "toThreadId", "manifestId"),
    ...values("manifestSha256", "deliveryRevision", "summary", "provenance", "observedHandoffId"),
    ...values("at", "by", "account"),
    governance: en(STATE_VALUES.governance),
  },
  gitEvidence: {
    ...values("id", "p", "node", "environment", "worktreePath", "headSha", "treeOid", "blobOid"),
    ...values("filesDigest", "artifactSha256", "sourceRef", "observedAt", "readable"),
    ...values("by", "account"),
    verification: en(STATE_VALUES.verification),
  },
  ciEvidence: {
    ...values("id", "p", "node", "runId", "artifactSha256", "sourceRef", "observedAt", "readable"),
    ...values("by", "account"),
    verification: en(STATE_VALUES.verification),
  },
  terminalEvidence: {
    ...values(
      "id",
      "p",
      "node",
      "threadId",
      "terminalId",
      "cwd",
      "worktreePath",
      "status",
      "exitCode",
    ),
    ...values("hasRunningSubprocess", "observedAt", "readable", "by", "account"),
    verification: en(STATE_VALUES.verification),
  },
  runtimePolicies: {
    ...values("id", "p", "threadId", "observedMode", "alertFullAccess", "at", "by", "account"),
    ceiling: en(STATE_VALUES.runtimeMode),
  },
  providerCapabilities: {
    ...values("id", "p", "provider", "capability", "observedAt", "by", "account"),
    status: en(STATE_VALUES.capabilityStatus),
  },
  interruptedApprovals: {
    ...values("id", "p", "approvalId", "node", "revision", "interruptedAt", "by", "account"),
    state: en(STATE_VALUES.interruptedApprovalState),
  },
  memorySources: {
    ...values("id", "p", "label", "vault", "reason", "checkedAt", "at", "by", "account"),
    ...values("observation", "revokedAt", "revokedBy", "revokedAccount"),
    scope: scalars,
    kind: en(STATE_VALUES.memorySourceKind),
    state: en(STATE_VALUES.memorySourceState),
    availability: en(STATE_VALUES.memorySourceAvailability),
  },
  sourceObservations: {
    ...values("id", "p", "source", "previous", "reason", "checkedAt", "by", "account"),
    status: en(STATE_VALUES.sourceObservationStatus),
    items: arr(
      obj({
        ...values("path", "sha256", "bytes", "observedAt", "reason", "count"),
        state: en(STATE_VALUES.sourceItemState),
      }),
    ),
  },
};

const own = (object: object, key: string): boolean => Object.hasOwn(object, key);
const isCollection = (name: string): name is Collection => own(SCHEMA, name);
const fieldsOf = (collection: string): Fields =>
  isCollection(collection) ? SCHEMA[collection] : {};

export function fieldSpec(collection: string, field: string): FieldSpec | null {
  const fields = fieldsOf(collection);
  return own(fields, field) ? (fields[field] ?? null) : null;
}

export function stateFields(
  collection: string,
): Array<[field: string, values: ReadonlyArray<EnumValue>]> {
  return Object.entries(fieldsOf(collection)).flatMap(([field, spec]) =>
    spec.type === "enum" ? [[field, spec.values]] : [],
  );
}

/** Nested paths look like `criteria[].text`; an open map ends at its own field. */
export function declaredPaths(collection: string): Set<string> {
  const out = new Set<string>();
  const walk = (spec: FieldSpec, path: string) => {
    out.add(path);
    if (spec.type === "object") {
      for (const [key, inner] of Object.entries(spec.shape)) walk(inner, `${path}.${key}`);
    }
    if (spec.type === "array" && spec.items.type !== "value") walk(spec.items, `${path}[]`);
  };
  for (const [field, spec] of Object.entries(fieldsOf(collection))) walk(spec, field);
  return out;
}

export function valuePaths(collection: string, record: object): Set<string> {
  const out = new Set<string>();
  const walk = (spec: FieldSpec | null, value: unknown, path: string) => {
    out.add(path);
    if (!spec || value === null || typeof value !== "object" || spec.type === "map") return;
    if (Array.isArray(value)) {
      const items = spec.type === "array" ? spec.items : null;
      for (const item of value)
        if (item && typeof item === "object") walk(items, item, `${path}[]`);
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      const known = spec.type === "object" && own(spec.shape, key);
      walk(known ? (spec.shape[key] ?? null) : null, inner, `${path}.${key}`);
    }
  };
  for (const [field, value] of Object.entries(record)) {
    walk(fieldSpec(collection, field), value, field);
  }
  return out;
}

/**
 * Checks each key against the shape it sits in. Joined paths cannot tell `{ blocked: { reason } }`
 * from a literal key `"blocked.reason"`, which nothing declares.
 */
export function undeclaredPaths(collection: string, record: object): Array<string> {
  if (!isCollection(collection)) return Object.keys(record);
  const out = new Set<string>();
  const walk = (spec: FieldSpec | null, value: unknown, path: string) => {
    if (!spec) {
      out.add(path);
      return;
    }
    if (value === null || typeof value !== "object" || spec.type === "map") return;
    if (Array.isArray(value)) {
      const items = spec.type === "array" && spec.items.type !== "value" ? spec.items : null;
      for (const item of value)
        if (item && typeof item === "object") walk(items, item, `${path}[]`);
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      const known = spec.type === "object" && own(spec.shape, key);
      walk(known ? (spec.shape[key] ?? null) : null, inner, `${path}.${key}`);
    }
  };
  for (const [field, value] of Object.entries(record)) {
    walk(fieldSpec(collection, field), value, field);
  }
  return [...out];
}

const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown): boolean => ["string", "number", "boolean"].includes(typeof value);

export interface SchemaIssue {
  path: string;
  code: "collection" | "type" | "enum" | "unknown";
  message: string;
}

/**
 * Structural integrity, which even the server's own writes must satisfy. It does not decide
 * permission, and an absent value is accepted: requiredness is a rule of `validate`.
 */
export function schemaIssues(collection: string, record: unknown): Array<SchemaIssue> {
  if (!isCollection(collection)) {
    return [
      { path: "", code: "collection", message: `Coleção desconhecida (${String(collection)}).` },
    ];
  }
  if (!plain(record)) {
    return [
      { path: "", code: "type", message: `O registro precisa ser um objeto (${collection}).` },
    ];
  }
  const issues: Array<SchemaIssue> = [];
  const add = (path: string, code: SchemaIssue["code"], message: string) => {
    issues.push({ path, code, message: `${message} (${collection}.${path})` });
  };
  const walkFields = (fields: Fields, value: object, prefix: string) => {
    for (const [key, inner] of Object.entries(value)) {
      const spec = own(fields, key) ? fields[key] : undefined;
      if (spec) walk(spec, inner, prefix + key);
      else add(prefix + key, "unknown", "Campo não declarado");
    }
  };
  const walk = (spec: FieldSpec, value: unknown, path: string): void => {
    if (value === undefined || value === null) return;
    switch (spec.type) {
      case "value":
        if (!scalar(value)) add(path, "type", "Esperado um valor simples");
        return;
      case "enum":
        if (!spec.values.some((allowed) => allowed === value)) {
          add(path, "enum", "Valor fora do domínio");
        }
        return;
      case "map": {
        const fits =
          plain(value) ||
          (spec.scalar && scalar(value)) ||
          (spec.list && Array.isArray(value) && value.every(plain));
        if (!fits) {
          const expected = spec.list
            ? "Esperado um mapa ou uma lista de mapas"
            : "Esperado um mapa";
          add(path, "type", expected);
        }
        return;
      }
      case "object":
        if (plain(value)) walkFields(spec.shape, value, `${path}.`);
        else add(path, "type", "Esperado um objeto");
        return;
      case "array":
        if (!Array.isArray(value)) {
          add(path, "type", "Esperada uma lista");
          return;
        }
        for (const item of value) {
          if (item === undefined || item === null) add(`${path}[]`, "type", "Item ausente");
          else walk(spec.items, item, `${path}[]`);
        }
    }
  };
  walkFields(SCHEMA[collection], record, "");
  return issues;
}

export const describeIssues = (issues: ReadonlyArray<SchemaIssue>): string =>
  issues[0]?.message ?? "";
