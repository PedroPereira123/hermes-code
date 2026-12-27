import type { HermesState } from "./types.ts";

export const COLLECTIONS = [
  "projects",
  "nodes",
  "docs",
  "decisions",
  "events",
  "approvals",
  "dependencies",
  "evidence",
  "integrations",
  "milestones",
  "agentRuns",
  "snapshots",
  "links",
  "syncRuns",
  "connections",
  "presets",
  "supervision",
  "learningLog",
  "briefingManifests",
  "t3Links",
  "handoffCheckpoints",
  "gitEvidence",
  "ciEvidence",
  "terminalEvidence",
  "runtimePolicies",
  "providerCapabilities",
  "interruptedApprovals",
  "memorySources",
  "sourceObservations",
] as const;
export type Collection = (typeof COLLECTIONS)[number];

/** History only grows; these lists keep the newest entry first. */
export const APPEND_ONLY: ReadonlyArray<Collection> = ["events"];
export const PREPENDED: ReadonlyArray<Collection> = ["events"];

/**
 * Fields that only make sense together: a concurrent change to one conflicts with the rest, so
 * an acceptance or a decision never applies to content its author did not see.
 */
export const COUPLED: Partial<Record<Collection, ReadonlyArray<string>>> = {
  nodes: [
    "title",
    "description",
    "execution",
    "progress",
    "review",
    "approval",
    "requiresReview",
    "criteria",
    "blocked",
    "reviewStale",
    "acceptanceHistory",
  ],
  approvals: [
    "title",
    "proposal",
    "justification",
    "node",
    "decision",
    "status",
    "reason",
    "history",
  ],
  decisions: ["title", "why", "status", "reason", "date", "approver", "effective", "supersededBy"],
  evidence: ["title", "ref", "criterion", "verification", "verifiedBy", "verifiedAt"],
};

export type StoredRecord = Record<string, unknown>;

export interface FieldChange {
  before: unknown;
  after: unknown;
}

export interface CreateChange {
  type: "create";
  collection: Collection;
  project: string;
  key: string;
  record: StoredRecord;
}

export interface UpdateChange {
  type: "update";
  collection: Collection;
  project: string;
  key: string;
  base: number;
  fields: Record<string, FieldChange>;
}

export interface DeleteChange {
  type: "delete";
  collection: Collection;
  project: string;
  key: string;
  base: number;
  record: StoredRecord;
}

export type Change = CreateChange | UpdateChange | DeleteChange;

export interface FlatRecord {
  collection: Collection;
  project: string;
  key: string;
  record: StoredRecord;
}

export function keyOf(collection: Collection, record: StoredRecord): string {
  if (collection === "dependencies") {
    return [record.from, record.to, record.source || "local"].join("|");
  }
  if (collection === "integrations") return `${String(record.p)}|${String(record.source)}`;
  return String(record.id);
}

export const recordId = (collection: Collection, project: string, key: string): string =>
  `${collection}\n${project}\n${key}`;

/** Ignores key order, and treats `undefined` as an absent field. */
export function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const fields = Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, field]) => `${JSON.stringify(key)}:${stable(field)}`);
  return `{${fields.join(",")}}`;
}

export const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);

export function flatten(state: Partial<HermesState>): Map<string, FlatRecord> {
  const result = new Map<string, FlatRecord>();
  const nodes = new Map((state.nodes ?? []).map((node) => [node.id, node]));
  for (const collection of COLLECTIONS) {
    for (const item of state[collection] ?? []) {
      const record: StoredRecord = { ...item };
      // Older dependencies do not store the project, so it comes from the target node.
      const owner = record.p ?? nodes.get(String(record.to))?.p ?? "";
      const project = String(collection === "projects" ? record.id : owner);
      const base = keyOf(collection, record);
      let key = base;
      for (let copy = 2; result.has(recordId(collection, project, key)); copy += 1) {
        key = `${base}#${copy}`;
      }
      result.set(recordId(collection, project, key), { collection, project, key, record });
    }
  }
  return result;
}

export function diffStates(
  base: Partial<HermesState>,
  next: Partial<HermesState>,
  versions: Readonly<Record<string, number>> = {},
): Array<Change> {
  const before = flatten(base);
  const after = flatten(next);
  const changes: Array<Change> = [];
  const prepended: Array<Change> = [];
  for (const [id, { collection, project, key, record }] of after) {
    const old = before.get(id);
    if (!old) {
      const target = PREPENDED.includes(collection) ? prepended : changes;
      target.push({ type: "create", collection, project, key, record: structuredClone(record) });
      continue;
    }
    const names = new Set([...Object.keys(old.record), ...Object.keys(record)]);
    const fields = [...names]
      .filter((name) => !same(old.record[name], record[name]))
      .map((name): [string, FieldChange] => [
        name,
        {
          before: structuredClone(old.record[name]),
          after: structuredClone(record[name]),
        },
      ]);
    if (fields.length === 0) continue;
    changes.push({
      type: "update",
      collection,
      project,
      key,
      base: versions[id] ?? 0,
      fields: Object.fromEntries(fields),
    });
  }
  for (const [id, { collection, project, key, record }] of before) {
    if (after.has(id)) continue;
    changes.push({
      type: "delete",
      collection,
      project,
      key,
      base: versions[id] ?? 0,
      record: structuredClone(record),
    });
  }
  // The oldest is written first, so a read returns the same order.
  return [...changes, ...prepended.reverse()];
}

export interface MergeResult {
  record: StoredRecord;
  changed: Array<string>;
  conflicts: Array<string>;
}

/** `concurrent` names the fields that other writes changed after the version the author read. */
export function mergeRecord(
  collection: Collection,
  current: StoredRecord,
  fields: Readonly<Record<string, FieldChange>>,
  concurrent: ReadonlyArray<string> = [],
): MergeResult {
  const record = structuredClone(current);
  const changed: Array<string> = [];
  const conflicts: Array<string> = [];
  const pending: Array<[name: string, after: unknown]> = [];
  const group = COUPLED[collection] ?? [];
  for (const [name, { before, after }] of Object.entries(fields)) {
    if (same(current[name], after)) continue;
    if (same(current[name], before)) pending.push([name, after]);
    else conflicts.push(name);
  }
  const groupMoved = concurrent.some((name) => {
    const own = fields[name];
    return group.includes(name) && !(own && same(current[name], own.after));
  });
  for (const [name, after] of pending) {
    if (groupMoved && group.includes(name)) {
      conflicts.push(name);
      continue;
    }
    if (after === undefined) delete record[name];
    else record[name] = structuredClone(after);
    changed.push(name);
  }
  return { record, changed, conflicts };
}
