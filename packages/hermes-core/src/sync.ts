import { normalizeText } from "./canonical.ts";
import type { Change } from "./changes.ts";
import { invalidateAcceptance, logEvent } from "./ops.ts";
import type { DomainDeps } from "./ports.ts";
import { ancestors, nodeIndex } from "./progress.ts";
import { isActive, setExecution } from "./states.ts";
import type { DomainIssue } from "./supervision.ts";
import type {
  Connection,
  Dependency,
  Evidence,
  Execution,
  ExternalField,
  ExternalFields,
  FieldMapping,
  FieldValue,
  HermesNode,
  HermesState,
  Label,
  Milestone,
  NodeExternal,
  PreviousIdentity,
  Project,
  Review,
  SuggestedMapping,
} from "./types.ts";
import { validate } from "./validate.ts";

type Maybe<T> = T | null | undefined;

export interface SnapshotReference {
  nodeId: string;
  ref?: Maybe<string>;
  title?: Maybe<string>;
  url?: Maybe<string>;
  state?: Maybe<string>;
  stateReason?: Maybe<string>;
  updatedAt?: Maybe<string>;
}

export interface SnapshotMilestone {
  id: string;
  title: string;
  description?: Maybe<string>;
  dueOn?: Maybe<string>;
  url?: Maybe<string>;
  state?: Maybe<string>;
  closedAt?: Maybe<string>;
  progressPercentage?: Maybe<number>;
}

export interface SnapshotPullRequest {
  id?: string;
  number: number;
  title: string;
  url?: Maybe<string>;
  state: string;
  isDraft?: boolean;
  mergedAt?: Maybe<string>;
}

export interface SnapshotCommit {
  oid: string;
  url?: Maybe<string>;
  message: string;
  relation: string;
  date?: Maybe<string>;
}

export interface SnapshotItem {
  type: string;
  nodeId?: Maybe<string>;
  itemId?: Maybe<string>;
  title?: Maybe<string>;
  body?: Maybe<string>;
  state?: Maybe<string>;
  stateReason?: Maybe<string>;
  fields?: ExternalFields;
  /** Names of the lists that the origin cut short. */
  truncated?: Array<string>;
  relationsComplete?: boolean;
  archived?: boolean;
  outOfScope?: boolean;
  repository?: Maybe<string>;
  repositoryId?: Maybe<string>;
  databaseId?: Maybe<number | string>;
  number?: Maybe<number>;
  url?: Maybe<string>;
  createdAt?: Maybe<string>;
  updatedAt?: Maybe<string>;
  parentNodeId?: Maybe<string>;
  parent?: Maybe<Partial<SnapshotReference>>;
  parentHidden?: boolean;
  subIssuesTotal?: number;
  milestone?: Maybe<SnapshotMilestone>;
  labels?: Array<Label>;
  assignees?: Array<string>;
  pullRequests?: Array<SnapshotPullRequest>;
  commits?: Array<SnapshotCommit>;
  blockedBy?: Array<SnapshotReference>;
  hiddenBlockers?: number;
}

export interface GitHubSnapshot {
  origin?: string;
  project: { nodeId: string; title: string; url?: Maybe<string>; closed?: boolean };
  items: Array<SnapshotItem>;
  complete?: boolean;
  errors?: Array<string>;
  fetchedAt?: string;
}

export type MappingInput = Partial<Omit<FieldMapping, "fields">> & {
  fields?: Partial<FieldMapping["fields"]>;
};

type VisibleItem = SnapshotItem & { nodeId: string };
type ImportedNode = HermesNode & { external: NodeExternal };

const isVisible = (item: SnapshotItem): item is VisibleItem =>
  item.type !== "REDACTED" && !!item.nodeId;
const isImported = (node: HermesNode): node is ImportedNode => !!node.external;

export const BODY_LIMIT = 20000;
/** Never cuts a valid UTF-16 surrogate pair in half, so stored text stays RFC 8785 canonical. */
function truncateBody(body: string, limit: number): string {
  if (body.length <= limit) return body;
  const last = body.charCodeAt(limit - 1);
  const next = body.charCodeAt(limit);
  const end =
    last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? limit - 1 : limit;
  return body.slice(0, end);
}
export const DEFAULT_MAPPING: FieldMapping = {
  statusField: "Status",
  statuses: {
    todo: "not_started",
    backlog: "not_started",
    "in progress": "in_progress",
    "in review": "in_review",
    done: "executed",
    blocked: "blocked",
  },
  fields: { priority: null, due: null, progress: null, estimate: null },
  progressScale: 100,
  priorities: {
    p0: 1,
    p1: 2,
    p2: 3,
    p3: 4,
    urgente: 1,
    urgent: 1,
    alta: 2,
    high: 2,
    média: 3,
    medium: 3,
    baixa: 4,
    low: 4,
  },
};
export const TARGETS: Record<string, string> = {
  not_started: "Não iniciada",
  in_progress: "Em andamento",
  in_review: "Aguardando revisão",
  executed: "Executada",
  blocked: "Bloqueada",
  cancelled: "Cancelada",
};
/** External field types accepted by each internal field. Nothing is mapped by name alone. */
export const FIELD_TARGETS = {
  priority: { label: "Prioridade", types: ["single_select", "number", "text"] },
  due: { label: "Prazo", types: ["date", "iteration"] },
  progress: { label: "Percentual de progresso", types: ["number"] },
  estimate: { label: "Estimativa", types: ["number"] },
};

function slug(text: string): string {
  let hash = 0x811c9dc5;
  // One step per code point, using only its first code unit: identifiers depend on it.
  for (const character of text) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0;
  }
  const readable = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return readable.slice(-12) + hash.toString(36);
}

export const safeUrl = (url: Maybe<string>): string | null =>
  url && /^https:\/\/github\.com\//.test(url) ? url : null;

export const fieldList = (fields: ExternalFields | undefined): Array<ExternalField> =>
  Array.isArray(fields)
    ? fields
    : Object.entries(fields ?? {}).map(([name, value]) => ({
        fieldId: null,
        name,
        type: "text",
        value,
      }));
const fieldOf = (item: SnapshotItem, name: string | null): ExternalField | undefined =>
  name ? fieldList(item.fields).find((field) => field.name === name) : undefined;
const statusOf = (item: SnapshotItem, mapping: FieldMapping): FieldValue | null =>
  fieldOf(item, mapping.statusField)?.value ?? null;

function withDefaults(mapping: MappingInput): FieldMapping {
  const result = {
    ...structuredClone(DEFAULT_MAPPING),
    ...structuredClone(mapping),
    fields: { ...DEFAULT_MAPPING.fields, ...mapping.fields },
  };
  delete (result as Partial<SuggestedMapping>).available;
  return result;
}

/** Lists the available fields by type; it never chooses one. */
export function suggestMapping(snap: Pick<GitHubSnapshot, "items">): SuggestedMapping {
  const available: Record<string, Array<string>> = {};
  for (const item of snap.items) {
    for (const field of fieldList(item.fields)) {
      const names = (available[field.type] ??= []);
      if (!names.includes(field.name)) names.push(field.name);
    }
  }
  return { ...structuredClone(DEFAULT_MAPPING), available };
}

interface MappedState {
  execution: Execution | undefined;
  blocked: boolean;
  review?: Review;
  unknown?: boolean;
}

const notDelivered = (stateReason: Maybe<string>): boolean =>
  ["NOT_PLANNED", "DUPLICATE"].includes(stateReason ?? "");

const targetOf = (
  status: Maybe<FieldValue>,
  mapping: FieldMapping | undefined,
): string | undefined => (status ? mapping?.statuses[String(status).toLowerCase()] : undefined);

/** The review that a status asks for under a mapping, if any. */
const mappedReviewFor = (
  status: Maybe<FieldValue>,
  mapping: FieldMapping | undefined,
): Review | undefined => (targetOf(status, mapping) === "in_review" ? "awaiting" : undefined);

function mapState(item: SnapshotItem, mapping: FieldMapping): MappedState {
  const target = targetOf(statusOf(item, mapping), mapping);
  // A merged pull request finishes the work; one closed without merging does not deliver it.
  if (item.type === "PULL_REQUEST" && item.state === "MERGED") {
    return { execution: "executed", blocked: false };
  }
  if (item.type === "PULL_REQUEST" && item.state === "CLOSED") {
    return { execution: "cancelled", blocked: false };
  }
  if (item.state === "CLOSED") {
    return { execution: notDelivered(item.stateReason) ? "cancelled" : "executed", blocked: false };
  }
  if (target === "blocked") return { execution: "in_progress", blocked: true };
  if (target === "in_review") return { execution: "executed", blocked: false, review: "awaiting" };
  // `setExecution` refuses a mapping target that is not an execution state.
  const execution = (target || "not_started") as Execution;
  return { execution, blocked: false, unknown: !target };
}

function isoDateFromEpochMs(ms: number): string {
  const days = Math.floor(ms / 86_400_000) + 719_468;
  const era = Math.floor(days / 146_097);
  const doe = days - era * 146_097;
  const leap = Math.floor(doe / 1460) - Math.floor(doe / 36_524) + Math.floor(doe / 146_096);
  const yoe = Math.floor((doe - leap) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

function dueDate(field: ExternalField): string | null {
  if (field.type === "date") return field.value ? String(field.value) : null;
  if (field.type !== "iteration" || !field.startDate || !field.duration) return null;
  const end = Date.parse(field.startDate) + (field.duration - 1) * 864e5;
  if (!Number.isFinite(end)) return null;
  return isoDateFromEpochMs(end);
}

/** Returns the fields that now belong to GitHub; an empty one stays with the local record. */
function applyFields(
  node: HermesNode,
  item: SnapshotItem,
  mapping: FieldMapping,
  whole: boolean,
): Array<string> {
  const owned: Array<string> = [];
  const priority = fieldOf(item, mapping.fields.priority);
  if (priority) {
    const value =
      priority.type === "number"
        ? priority.value
        : mapping.priorities[String(priority.value).toLowerCase()];
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 4) {
      node.priority = value;
      owned.push("priority");
    }
  }
  const dueField = fieldOf(item, mapping.fields.due);
  const due = dueField ? dueDate(dueField) : null;
  if (due) {
    node.due = due;
    owned.push("due");
  }
  const estimate = fieldOf(item, mapping.fields.estimate);
  node.estimate = estimate?.type === "number" ? estimate.value : null;
  if (node.execution !== "in_progress") return owned;
  // The percentage only comes from the origin, so a complete read drops the previous one.
  if (whole && !item.truncated?.includes("fieldValues")) node.progress = null;
  const progress = fieldOf(item, mapping.fields.progress);
  if (progress?.type === "number") {
    const percent = Number(progress.value) * (mapping.progressScale === 1 ? 100 : 1);
    if (percent >= 0 && percent <= 100) node.progress = Math.min(99, percent);
  }
  return owned;
}

function dependencyState(ref: SnapshotReference): string {
  if (ref.state === "OPEN") return "pending";
  if (ref.state === "CLOSED" && !notDelivered(ref.stateReason)) return "resolved";
  // Cancelled, inaccessible, or stateless: nothing proves that it was satisfied.
  return "unknown";
}

function pullRequestState(pullRequest: SnapshotPullRequest): string {
  if (pullRequest.state === "MERGED") return "mesclado";
  if (pullRequest.state === "CLOSED") return "fechado sem merge";
  return pullRequest.isDraft ? "aberto (rascunho)" : "aberto";
}

function incomingEvidence(item: SnapshotItem) {
  const incoming: Array<Pick<Evidence, "type" | "ref" | "title"> & { externalState: string }> = [];
  for (const pullRequest of item.pullRequests ?? []) {
    const ref = safeUrl(pullRequest.url);
    if (!ref) continue;
    incoming.push({
      type: "Pull Request",
      ref,
      externalState: pullRequestState(pullRequest),
      title: `PR #${pullRequest.number} · ${pullRequest.title}`,
    });
  }
  for (const commit of item.commits ?? []) {
    const ref = safeUrl(commit.url);
    if (!ref) continue;
    incoming.push({
      type: "Commit",
      ref,
      externalState: commit.relation === "closes" ? "encerrou a Issue" : "citou a Issue",
      title: `Commit ${commit.oid.slice(0, 7)} · ${commit.message}`,
    });
  }
  return incoming;
}

function reconcileEvidence(
  s: HermesState,
  node: HermesNode,
  item: SnapshotItem,
  now: string,
  deps: DomainDeps,
): number {
  const incoming = incomingEvidence(item);
  let created = 0;
  for (const data of incoming) {
    const known = s.evidence.find((e) => e.node === node.id && e.ref === data.ref);
    if (known) {
      known.title = data.title;
      known.externalState = data.externalState;
      known.linked = true;
      continue;
    }
    s.evidence.push({
      id: deps.ids.nextId("evd"),
      p: node.p,
      node: node.id,
      criterion: null,
      origin: "GitHub",
      author: "GitHub",
      date: now,
      verification: "imported",
      doc: null,
      linked: true,
      submitted: false,
      ...data,
    });
    created += 1;
  }
  const cut = item.truncated?.some((name) =>
    ["closedByPullRequestsReferences", "timelineItems"].includes(name),
  );
  if (item.relationsComplete === false || cut) return created;
  // The record stays in the history; CI evidence has its own import and is left alone.
  for (const evidence of s.evidence) {
    if (evidence.node !== node.id || evidence.origin !== "GitHub" || evidence.ci) continue;
    if (!incoming.some((data) => data.ref === evidence.ref)) evidence.linked = false;
  }
  return created;
}

const projectIdFor = (s: HermesState, snap: GitHubSnapshot): string =>
  s.connections.find((c) => c.externalProjectId === snap.project.nodeId)?.p ||
  `gh-${slug(snap.project.nodeId)}`;
/** An absent description is not an empty one, here as in the hash of the delivery. */
const canonicalText = (value: string | null | undefined): string | null | undefined =>
  typeof value === "string" ? normalizeText(value) : value;
/**
 * Summarizes the stored texts, read as the hash of the delivery reads them. Unlike `slug`, it takes
 * every UTF-16 code unit, so two emoji that share the first one still differ.
 */
function fingerprint(title: string, description: string | null | undefined): string {
  const text = `${normalizeText(title)}\u0000${canonicalText(description) ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  }
  const readable = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
  // The separator is not part of the length.
  return `${readable.slice(-12)}${hash.toString(36)}:${text.length - 1}`;
}
const tracked = (node: HermesNode): string =>
  JSON.stringify([
    node.title,
    node.parent,
    node.execution,
    node.progress,
    node.blocked,
    node.description,
    node.fields,
    node.labels,
    node.assignees,
    node.pullRequests,
    node.commits,
    node.external,
    node.kind,
    node.parentOutside,
    node.childrenOutside,
    node.priority,
    node.due,
  ]);

/** Connection times that, alone, do not justify a write to the central store. */
export const SYNC_TIMES = ["lastAttempt", "lastSuccess", "lastObservedAt"];

type Checked = Dependency | Milestone;
const withoutTime = (record: Checked): string =>
  JSON.stringify({ ...record, checkedAt: undefined });
/** A record equal to the previous one, apart from the time, keeps the previous time. */
const unchangedSince = <T extends Checked>(old: T | undefined, fresh: T): string | undefined =>
  old?.checkedAt && withoutTime(old) === withoutTime(fresh) ? old.checkedAt : fresh.checkedAt;

const semantic = (s: HermesState): string =>
  JSON.stringify({
    ...s,
    syncRuns: undefined,
    connections: s.connections.map((connection) => ({
      ...connection,
      lastAttempt: null,
      lastSuccess: null,
      lastObservedAt: null,
    })),
  });

export const isSyncBookkeeping = (change: Change): boolean =>
  change.collection === "syncRuns" ||
  (change.collection === "connections" &&
    change.type === "update" &&
    Object.keys(change.fields).every((name) => SYNC_TIMES.includes(name)));

const isObserved = (node: Pick<HermesNode, "sync">): boolean =>
  node.sync?.state === "current" || node.sync?.state === "archived";

/** When the item last came from the origin: the connection's read, or the time stored on loss. */
export function lastObservation(
  node: Pick<HermesNode, "sync">,
  connection: Pick<Connection, "lastObservedAt" | "lastSuccess"> | undefined,
): string | null {
  const stored = node.sync?.lastSeen || null;
  if (!isObserved(node)) return stored;
  return connection?.lastObservedAt || connection?.lastSuccess || stored;
}

export interface ImportResult {
  projectId: string;
  added: number;
  updated: number;
  redacted: number;
  complete: boolean;
  changed: boolean;
}

interface ImportContext {
  readonly s: HermesState;
  readonly snap: GitHubSnapshot;
  readonly mapping: FieldMapping;
  /** The mapping of the previous read. */
  readonly knownMapping: FieldMapping | undefined;
  readonly p: string;
  readonly now: string;
  readonly deps: DomainDeps;
  readonly visible: ReadonlyArray<VisibleItem>;
  /** Everything was read and nothing is hidden, so an absence proves a removal. */
  readonly conclusive: boolean;
  readonly byExternal: Map<string, ImportedNode>;
  readonly transferred: ReadonlyMap<string, PreviousIdentity>;
  readonly ids: ReadonlyMap<string, string>;
}

function importProject(s: HermesState, snap: GitHubSnapshot, p: string): void {
  const demo = snap.origin === "demo";
  const details = {
    name: snap.project.title,
    description: demo
      ? "Importação demonstrativa de um Project fictício."
      : "Project importado do GitHub em somente leitura.",
    url: safeUrl(snap.project.url),
    closed: !!snap.project.closed,
  };
  const known = s.projects.find((project) => project.id === p);
  if (known) {
    Object.assign(known, details);
    return;
  }
  const project: Project = {
    id: p,
    type: "GitHub Project",
    color: "#9fb4c8",
    code: "GH",
    team: [],
    origin: demo ? "github-demo" : "github",
    ...details,
  };
  s.projects.push(project);
}

/**
 * An issue moved between repositories can return with another node ID in the same project item.
 * Its local node, with every record on it, is reused.
 */
function matchTransfers(
  byExternal: Map<string, ImportedNode>,
  visible: ReadonlyArray<VisibleItem>,
  now: string,
): Map<string, PreviousIdentity> {
  const present = new Set(visible.map((item) => item.nodeId));
  const byItem = new Map<string, ImportedNode>();
  for (const [nodeId, node] of byExternal) {
    if (node.external.projectItemId && !present.has(nodeId)) {
      byItem.set(node.external.projectItemId, node);
    }
  }
  const transferred = new Map<string, PreviousIdentity>();
  for (const item of visible) {
    const old = !byExternal.has(item.nodeId) && item.itemId ? byItem.get(item.itemId) : undefined;
    if (!old || !item.itemId) continue;
    const previousId = old.external.nodeId ?? "";
    transferred.set(item.nodeId, {
      nodeId: previousId,
      repository: old.external.repository || null,
      issueNumber: old.external.issueNumber ?? null,
      until: now,
    });
    byExternal.delete(previousId);
    byExternal.set(item.nodeId, old);
    byItem.delete(item.itemId);
  }
  return transferred;
}

const newNode = (id: string, p: string, item: VisibleItem): ImportedNode => ({
  id,
  p,
  parent: p,
  title: item.title ?? "",
  description: "",
  weight: 1,
  priority: 3,
  due: null,
  agent: null,
  execution: "not_started",
  progress: null,
  review: "not_requested",
  approval: "not_required",
  blocked: null,
  requiresReview: true,
  criteria: [],
  external: { nodeId: item.nodeId },
});

const KINDS: Record<string, string> = { DRAFT_ISSUE: "draft", PULL_REQUEST: "pull_request" };

function placeInHierarchy(
  node: HermesNode,
  item: VisibleItem,
  { p, ids }: ImportContext,
  authoritative: boolean,
): void {
  const parentId = item.parentNodeId ? ids.get(item.parentNodeId) : undefined;
  if (parentId) {
    node.parent = parentId;
    node.parentOutside = null;
  } else if (item.parentNodeId) {
    node.parent = p;
    node.parentOutside = {
      ref: item.parent?.ref || null,
      title: item.parent?.title || null,
      url: safeUrl(item.parent?.url),
      state: item.parent?.state || null,
    };
  } else if (item.parentHidden) {
    // The repository is not authorized: record that a parent exists, without identifying it.
    node.parent = p;
    node.parentOutside = { ref: null, title: null, url: null, state: null, hidden: true };
  } else if (authoritative) {
    node.parent = p;
    node.parentOutside = null;
  }
}

const reference = (repository: Maybe<string>, number: Maybe<number>): string =>
  `${repository || "?"}#${number ?? "?"}`;

const FROM_SYNC = { by: "Atlas Connect", source: "GitHub", nature: "sync" } as const;

interface ItemOutcome {
  readonly outcome: "added" | "updated" | null;
  /** Why the content that an acceptance covers is no longer the same. */
  readonly materialReason: string | null;
  /** The review that GitHub asks for in this read, about the content as it is now. */
  readonly requestedReview: Review | null;
}

function importItem(context: ImportContext, item: VisibleItem): ItemOutcome {
  const { s, snap, mapping, knownMapping, p, now, deps, byExternal, transferred, ids } = context;
  const existing = byExternal.get(item.nodeId);
  const fresh = !existing;
  const node = existing ?? newNode(ids.get(item.nodeId) ?? "", p, item);
  if (fresh) {
    s.nodes.push(node);
    byExternal.set(item.nodeId, node);
  }
  // An item with incomplete relations cannot erase what was already known about it.
  const whole = item.relationsComplete ?? snap.complete === true;
  const before = tracked(node);
  const previous = { review: node.review, approval: node.approval, execution: node.execution };
  const old = node.external;
  const previousTitle = node.title;
  const previousDescription = node.description;
  node.title = item.title || "Sem título";
  node.kind = KINDS[item.type] ?? "issue";
  node.preliminary = node.kind === "draft";
  const body = item.body ?? "";
  node.description = truncateBody(body, BODY_LIMIT);
  node.descriptionTruncated = body.length > BODY_LIMIT;

  const status = statusOf(item, mapping);
  // When the fields were cut short, a missing Status says nothing: keep the known state.
  const keepState =
    !fresh &&
    !!item.truncated?.includes("fieldValues") &&
    status === null &&
    !["CLOSED", "MERGED"].includes(item.state ?? "") &&
    (old.state || null) === (item.state || null);
  const state: MappedState = keepState
    ? { execution: old.mappedExecution, blocked: false }
    : mapState(item, mapping);
  const executionChanged = fresh || old.mappedExecution !== state.execution;
  // Two statuses can mean the same execution, and only one of them asks for a review.
  const previousMappedReview =
    old.mappedReview !== undefined
      ? (old.mappedReview ?? undefined)
      : mappedReviewFor(old.status, knownMapping);
  const reviewMappingChanged =
    !keepState && !!state.review && previousMappedReview !== state.review;
  const statusChanged =
    executionChanged || (!keepState && old.status !== status) || reviewMappingChanged;
  const requestedReview = (statusChanged && state.review) || null;
  if (state.execution && executionChanged) setExecution(node, state.execution, null);
  // Applied on every read: a Status can lose its mapping without changing the execution.
  if (!keepState && state.execution === "not_started") node.progress = state.unknown ? null : 0;
  const ownedFields = applyFields(node, item, mapping, whole);
  // A block without the GitHub mark was set elsewhere and is preserved.
  if (!keepState && (!node.blocked || node.blocked.source === "github")) {
    node.blocked = state.blocked
      ? { reason: `Status "${String(status)}" no GitHub`, source: "github" }
      : null;
  }
  placeInHierarchy(node, item, context, whole || fresh);

  const print = fingerprint(node.title, node.description);
  const moved = transferred.get(item.nodeId);
  const identities = [...(old.previousIdentities ?? []), ...(moved ? [moved] : [])];
  node.external = {
    nodeId: item.nodeId,
    projectId: snap.project.nodeId,
    projectItemId: item.itemId,
    repositoryId: item.repositoryId || null,
    repository: item.repository || null,
    issueId: item.databaseId ?? null,
    issueNumber: item.number ?? null,
    milestoneId: item.milestone?.id || null,
    parentIssueId: item.parentNodeId || null,
    url: safeUrl(item.url),
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt,
    connectionId: `conn-${p}`,
    type: item.type,
    state: item.state || null,
    stateReason: item.stateReason || null,
    status: keepState ? old.status : status,
    mappedExecution: state.execution,
    mappedReview: keepState
      ? (old.mappedReview ?? previousMappedReview ?? null)
      : (state.review ?? null),
    ownedFields,
    fingerprint: print,
    subIssuesTotal: item.subIssuesTotal || 0,
  };
  if (identities.length > 0) node.external.previousIdentities = identities;
  if (moved) {
    logEvent(
      s,
      {
        p,
        node: node.id,
        title: `Identidade externa alterada (transferência) · ${node.title}`,
        by: "Atlas Connect",
        source: "GitHub",
        nature: "sync",
        date: now,
        before: reference(moved.repository, moved.issueNumber),
        after: reference(item.repository, item.number),
      },
      deps,
    );
  }
  // An incomplete answer without a milestone does not prove that it was removed.
  if (!whole && !item.milestone) node.external.milestoneId = old.milestoneId || null;
  node.fields = structuredClone(fieldList(item.fields));
  node.labels = structuredClone(item.labels ?? []);
  node.assignees = [...(item.assignees ?? [])];
  node.pullRequests = (item.pullRequests ?? []).map((x) => ({ ...x, url: safeUrl(x.url) }));
  node.commits = (item.commits ?? []).map((x) => ({ ...x, url: safeUrl(x.url) }));
  // A received item follows the connection's time, so an unchanged state writes nothing.
  const observed = item.archived ? "archived" : "current";
  if (node.sync?.state !== observed) node.sync = { state: observed };
  node.reviewStale ??= null;
  const newEvidence = reconcileEvidence(s, node, item, now, deps);
  if (fresh) return { outcome: "added", materialReason: null, requestedReview };

  const reopened = old.state === "CLOSED" && item.state === "OPEN";
  // Compared as stored, as the hash of the delivery does: an old fingerprint may read them otherwise.
  const rewritten =
    normalizeText(previousTitle) !== normalizeText(node.title) ||
    canonicalText(previousDescription) !== canonicalText(node.description);
  let materialReason: string | null = null;
  if (reopened || rewritten) {
    materialReason = reopened
      ? "Issue reaberta no GitHub"
      : "Título ou descrição alterados no GitHub";
    invalidateAcceptance(s, node, previous, materialReason, deps, { ...FROM_SYNC, date: now });
  } else if (previous.execution === "executed" && node.execution !== "executed") {
    const reason = "A execução mudou na origem";
    invalidateAcceptance(s, node, previous, reason, deps, { ...FROM_SYNC, date: now });
  } else if (newEvidence > 0 && (node.review === "approved" || node.approval === "approved")) {
    const reason = "Nova evidência importada depois do aceite";
    node.reviewStale = { at: now, reason, invalidated: false };
  }
  const outcome = before === tracked(node) ? null : "updated";
  return { outcome, materialReason, requestedReview };
}

/** Where a node stood before a read: its parent, whether it counted as work, and its groups. */
interface Placement {
  readonly parent: string;
  readonly active: boolean;
  readonly groups: ReadonlyArray<HermesNode>;
}

/** From the root down to the direct parent. */
const groupsOf = (node: HermesNode, byId: ReadonlyMap<string, HermesNode>): Array<HermesNode> =>
  ancestors({ nodes: [] }, node.id, byId).filter((group) => group.id !== node.id);

function placements(nodes: ReadonlyArray<HermesNode>): Map<string, Placement> {
  const byId = nodeIndex(nodes);
  return new Map(
    nodes.map((node) => [
      node.id,
      { parent: node.parent, active: isActive(node), groups: groupsOf(node, byId) },
    ]),
  );
}

/** What a read changed in one node is a change of scope for every group above it, old or new. */
function invalidateScopes(
  { s, deps, now }: ImportContext,
  byId: ReadonlyMap<string, HermesNode>,
  before: ReadonlyMap<string, Placement>,
  materialReasons: ReadonlyMap<string, string>,
): void {
  for (const node of byId.values()) {
    const invalidate = (groups: Iterable<HermesNode>, change: string) => {
      const reason = `Escopo alterado em ${node.title}: ${change}`;
      for (const group of groups) {
        const { review, approval, execution } = group;
        const accepted = { review, approval, execution };
        invalidateAcceptance(s, group, accepted, reason, deps, { ...FROM_SYNC, date: now });
      }
    };
    const groups = groupsOf(node, byId);
    const old = before.get(node.id);
    if (!old) {
      invalidate(groups, "Etapa acrescentada no GitHub");
      continue;
    }
    if (old.parent !== node.parent) {
      invalidate(old.groups, "Etapa movida para outro grupo no GitHub");
      invalidate(groups, "Etapa recebida de outro grupo no GitHub");
    }
    const either = new Set([...old.groups, ...groups]);
    const material = materialReasons.get(node.id);
    if (material) invalidate(either, material);
    if (old.active !== isActive(node)) invalidate(either, "Disponibilidade alterada no GitHub");
  }
}

/** Breaks cycles that came from the origin without dropping any element. */
function breakHierarchyCycles(
  mine: ReadonlyArray<HermesNode>,
  byId: ReadonlyMap<string, HermesNode>,
  p: string,
): void {
  for (const node of mine) {
    const path = new Set([node.id]);
    for (let x = byId.get(node.parent); x; x = byId.get(x.parent)) {
      if (path.has(x.id)) {
        node.parent = p;
        break;
      }
      path.add(x.id);
    }
  }
}

function markAbsent(
  { visible, conclusive }: ImportContext,
  imported: ReadonlyArray<ImportedNode>,
  known: Connection | undefined,
): void {
  const seen = new Set(visible.map((item) => item.nodeId));
  for (const node of imported) {
    if (seen.has(node.external.nodeId ?? "")) continue;
    // It keeps the last read in which it still came, never the time of this one.
    const lastSeen = lastObservation(node, known);
    if (conclusive) {
      if (node.sync?.state !== "removed") node.sync = { state: "removed", lastSeen };
    } else if (node.sync?.state === "current") {
      node.sync = { state: "stale", reason: "partial", lastSeen };
    }
  }
}

export function applyImport(
  s: HermesState,
  snap: GitHubSnapshot,
  deps: DomainDeps,
  requested: MappingInput = DEFAULT_MAPPING,
): ImportResult {
  s.connections ??= [];
  s.syncRuns ??= [];
  s.milestones ??= [];
  const mapping = withDefaults(requested);
  const p = projectIdFor(s, snap);
  const now = snap.fetchedAt || deps.clock.nowIso();
  const semanticBefore = semantic(s);
  const known = s.connections.find((c) => c.p === p);
  importProject(s, snap, p);

  const visible = snap.items.filter(isVisible);
  const redacted = snap.items.length - visible.length;
  const complete = snap.complete === true;
  const byExternal = new Map<string, ImportedNode>();
  for (const node of s.nodes) {
    if (node.p === p && isImported(node)) byExternal.set(node.external.nodeId ?? "", node);
  }
  const transferred = matchTransfers(byExternal, visible, now);
  const ids = new Map(
    visible.map((item) => [
      item.nodeId,
      byExternal.get(item.nodeId)?.id || `${p}-${slug(item.nodeId)}`,
    ]),
  );
  const context: ImportContext = {
    s,
    snap,
    mapping,
    knownMapping: known?.mapping,
    p,
    now,
    deps,
    visible,
    conclusive: complete && redacted === 0,
    byExternal,
    transferred,
    ids,
  };
  const before = placements(s.nodes.filter((node) => node.p === p));
  const materialReasons = new Map<string, string>();
  const requestedReviews = new Map<string, Review>();
  let added = 0;
  const changes: Array<string> = [];
  for (const item of visible) {
    const id = ids.get(item.nodeId) ?? "";
    const { outcome, materialReason, requestedReview } = importItem(context, item);
    if (outcome === "added") added += 1;
    if (outcome === "updated") changes.push(id);
    if (materialReason) materialReasons.set(id, materialReason);
    if (requestedReview) requestedReviews.set(id, requestedReview);
  }
  const updated = changes.length;

  const mine = s.nodes.filter((node) => node.p === p);
  const imported = mine.filter(isImported);
  const byId = new Map(mine.map((node) => [node.id, node]));
  breakHierarchyCycles(mine, byId, p);
  markAbsent(context, imported, known);
  invalidateScopes(context, byId, before, materialReasons);
  // Only now, because the request is about the new content and must outlive the old review.
  for (const [id, review] of requestedReviews) {
    const node = byId.get(id);
    if (node?.review === "not_requested") node.review = review;
  }
  for (const node of imported) {
    const inside = imported.filter(
      (x) => x.external.parentIssueId === node.external.nodeId && x.sync?.state !== "removed",
    );
    node.childrenOutside = Math.max(0, (node.external.subIssuesTotal || 0) - inside.length);
  }
  reconcileDependencies(context);
  reconcileMilestones(context, byId);

  const connection: Connection = known ?? {
    id: `conn-${p}`,
    p,
    provider: "github",
    externalProjectId: snap.project.nodeId,
  };
  if (!known) s.connections.push(connection);
  const demo = snap.origin === "demo";
  const connected = demo ? "Modo demonstração" : "Conectado";
  const errors = snap.errors ?? [];
  Object.assign(connection, {
    mode: demo ? "demo" : "readonly",
    status: complete ? connected : "Sincronização parcial",
    failure: null,
    lastAttempt: now,
    lastSuccess: complete ? now : connection.lastSuccess || null,
    lastObservedAt: now,
    counts: {
      items: visible.length,
      redacted,
      outOfScope: snap.items.filter((item) => item.outOfScope).length,
      dependencies: s.dependencies.filter((d) => d.p === p && d.source === "github").length,
      hierarchyOutside: mine.filter((n) => n.parentOutside || n.childrenOutside).length,
    },
    errors,
    mapping,
    available: suggestMapping(snap).available,
    scope: safeUrl(snap.project.url),
    projectClosed: !!snap.project.closed,
  } satisfies Partial<Connection>);
  // A read without semantic change stays out of the operational history.
  const changed = semantic(s) !== semanticBefore;
  s.syncRuns.push({
    id: deps.ids.nextId("sync"),
    p,
    at: now,
    complete,
    added,
    updated,
    redacted,
    errors,
    changes,
    changed,
  });
  s.syncRuns = s.syncRuns.slice(-100);
  if (changed) {
    logEvent(
      s,
      {
        p,
        node: p,
        title: `Sincronização ${complete ? "" : "parcial "}· ${added} novos, ${updated} atualizados`,
        by: "Atlas Connect",
        source: "GitHub",
        nature: "sync",
        date: now,
      },
      deps,
    );
  }
  for (const id of changes.slice(0, 20)) {
    logEvent(
      s,
      {
        p,
        node: id,
        title: `Alteração externa detectada · ${byId.get(id)?.title ?? id}`,
        by: "GitHub",
        source: "GitHub",
        nature: "external_change",
        date: now,
      },
      deps,
    );
  }
  return { projectId: p, added, updated, redacted, complete, changed };
}

function incomingDependencies({ visible, ids, p, now }: ImportContext): Array<Dependency> {
  const incoming: Array<Dependency> = [];
  for (const item of visible) {
    const to = ids.get(item.nodeId) ?? "";
    for (const ref of item.blockedBy ?? []) {
      const from = ids.get(ref.nodeId);
      if (from) {
        incoming.push({ from, to, source: "github", p });
        continue;
      }
      const resolution = dependencyState(ref);
      incoming.push({
        from: `ext:${ref.ref || ref.nodeId}`,
        to,
        source: "github",
        p,
        external: true,
        resolution,
        resolved: resolution === "resolved",
        title: ref.title || null,
        url: safeUrl(ref.url),
        state: ref.state || null,
        stateReason: ref.stateReason || null,
        updatedAt: ref.updatedAt || null,
        checkedAt: now,
      });
    }
    if (!item.hiddenBlockers || item.hiddenBlockers < 1) continue;
    incoming.push({
      from: `ext:oculta/${slug(item.nodeId)}`,
      to,
      source: "github",
      p,
      external: true,
      resolution: "unknown",
      resolved: false,
      title: `${item.hiddenBlockers} bloqueador(es) sem acesso`,
      checkedAt: now,
    });
  }
  return incoming;
}

function reconcileDependencies(context: ImportContext): void {
  const { s, snap, p, visible, ids, conclusive } = context;
  const incoming = incomingDependencies(context);
  const fromOrigin = (d: Dependency) => d.source === "github" && d.p === p;
  // Dependencies from different origins coexist, even between the same items.
  const keyOf = (d: Dependency) => [d.from, d.to, d.source, d.p].join("|");
  const previous = new Map(s.dependencies.filter(fromOrigin).map((d) => [keyOf(d), d]));
  for (const dependency of incoming) {
    if (!dependency.checkedAt) continue;
    dependency.checkedAt = unchangedSince(previous.get(keyOf(dependency)), dependency);
  }
  // Only an item read in full has an authoritative list.
  const replace = new Set(
    visible
      .filter((item) => item.relationsComplete ?? snap.complete === true)
      .map((item) => ids.get(item.nodeId)),
  );
  s.dependencies = s.dependencies.filter(
    (d) => !(fromOrigin(d) && (conclusive || replace.has(d.to))),
  );
  for (const dependency of incoming) {
    const key = keyOf(dependency);
    const index = s.dependencies.findIndex((d) => keyOf(d) === key);
    if (index < 0) s.dependencies.push(dependency);
    else s.dependencies[index] = dependency;
  }
}

function reconcileMilestones(
  { s, snap, p, visible, ids, conclusive, now }: ImportContext,
  byId: ReadonlyMap<string, HermesNode>,
): void {
  // The item names its current milestone, so it leaves all of them and joins only that one.
  const seen = new Set(
    visible
      .filter((item) => item.milestone || (item.relationsComplete ?? snap.complete === true))
      .map((item) => ids.get(item.nodeId)),
  );
  for (const milestone of s.milestones) {
    if (milestone.p !== p) continue;
    milestone.members = (milestone.members ?? []).filter((id) => !seen.has(id));
  }
  for (const item of visible) {
    const data = item.milestone;
    if (!data) continue;
    const id = `${p}-ms-${slug(data.id)}`;
    const old = s.milestones.find((m) => m.id === id);
    const milestone: Milestone = old ?? {
      id,
      p,
      approval: "not_required",
      node: null,
      members: [],
      title: data.title,
    };
    if (!old) s.milestones.push(milestone);
    const before = structuredClone(milestone);
    Object.assign(milestone, {
      title: data.title,
      description: data.description || "",
      due: data.dueOn || null,
      url: safeUrl(data.url),
      externalId: data.id,
      externalState: data.state ? data.state.toLowerCase() : null,
      closedAt: data.closedAt || null,
      externalProgress: data.progressPercentage ?? null,
      availability: "available",
      checkedAt: now,
    } satisfies Partial<Milestone>);
    milestone.checkedAt = unchangedSince(before, milestone);
    const member = ids.get(item.nodeId) ?? "";
    const members = (milestone.members ??= []);
    if (!members.includes(member)) members.push(member);
  }
  for (const milestone of s.milestones) {
    if (milestone.p !== p) continue;
    if (conclusive) {
      milestone.members = (milestone.members ?? []).filter(
        (id) => byId.get(id)?.sync?.state !== "removed",
      );
    }
    // No members does not prove deletion: it can exist in the repository without project items.
    if (!milestone.members?.length) milestone.availability = conclusive ? "unlinked" : "unknown";
  }
}

const TEMPORARY = ["temporary", "Erro temporário"] as const;
const FAILURES: Record<string, readonly [failure: string, status: string]> = {
  auth: ["credential", "Credencial expirada ou revogada"],
  permission: ["forbidden", "Sem autorização"],
  not_found: ["not_found", "Não encontrado"],
  rate_limit: TEMPORARY,
  timeout: TEMPORARY,
  unavailable: TEMPORARY,
};

/** An access failure is never treated as a deletion. */
export function markSyncFailure(
  s: HermesState,
  p: string,
  error: { readonly code?: string; readonly message: string },
  deps: DomainDeps,
): void {
  const connection = s.connections.find((c) => c.p === p);
  if (!connection) return;
  const [failure, status] = FAILURES[error.code ?? ""] ?? ["error", "Erro"];
  const repeated = connection.failure === failure;
  for (const node of s.nodes) {
    if (node.p !== p || !node.sync || ["removed", "archived"].includes(node.sync.state)) continue;
    if (node.sync.state === "stale" && node.sync.reason === failure) continue;
    node.sync = { state: "stale", reason: failure, lastSeen: lastObservation(node, connection) };
  }
  connection.status = status;
  connection.failure = failure;
  connection.lastAttempt = deps.clock.nowIso();
  connection.errors = [error.message];
  // Automatic retries must not fill the history with the same failure.
  if (repeated) return;
  logEvent(
    s,
    {
      p,
      node: p,
      title: `Falha de sincronização · ${status}`,
      by: "Atlas Connect",
      source: "GitHub",
      nature: "sync",
    },
    deps,
  );
}

export interface ImportPreview extends ImportResult {
  nodes: number;
  roots: number;
  statuses: Array<FieldValue>;
  repositories: Array<string>;
  available: Record<string, Array<string>>;
  hierarchyOutside: number;
  drafts: number;
  pullRequestItems: number;
  errors: Array<string>;
  issues: Array<DomainIssue>;
}

export function previewImport(
  s: HermesState,
  snap: GitHubSnapshot,
  deps: DomainDeps,
  mapping: MappingInput = DEFAULT_MAPPING,
): ImportPreview {
  const copy = structuredClone(s);
  const result = applyImport(copy, snap, deps, mapping);
  const complete = withDefaults(mapping);
  const nodes = copy.nodes.filter((node) => node.p === result.projectId);
  const projectIds = copy.projects.map((project) => project.id);
  return {
    ...result,
    nodes: nodes.length,
    roots: nodes.filter((node) => node.parent === result.projectId).length,
    statuses: [...new Set(snap.items.flatMap((item) => statusOf(item, complete) || []))],
    repositories: [...new Set(snap.items.flatMap((item) => item.repository || []))],
    available: suggestMapping(snap).available,
    hierarchyOutside: nodes.filter((node) => node.parentOutside || node.childrenOutside).length,
    drafts: snap.items.filter((item) => item.type === "DRAFT_ISSUE").length,
    pullRequestItems: snap.items.filter((item) => item.type === "PULL_REQUEST").length,
    errors: snap.errors ?? [],
    issues: validate(copy, projectIds).filter((issue) => issue.id.startsWith(result.projectId)),
  };
}
