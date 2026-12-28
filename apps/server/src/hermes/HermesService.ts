// oxlint-disable effecttsgo/node-builtin-import -- Request hashes and identifiers are made inside a synchronous transaction.
import * as NodeCrypto from "node:crypto";

import {
  HermesAuthorizationError,
  HermesConflictError,
  HermesLineageError,
  HermesNotFoundError,
  HermesUnavailableError,
  HermesValidationError,
} from "@t3tools/contracts/hermesDomain";
import {
  HERMES_PARSE_OPTIONS,
  HERMES_WS_METHODS,
  HermesWsRpcDefinitions,
} from "@t3tools/contracts/hermesRpc";
import {
  BriefingRefusedError,
  compileGovernedBriefing,
  type GovernedBriefing,
} from "@t3tools/hermes-core/briefing";
import {
  canonicalizeJson,
  deliveryContentHash,
  deliveryRevision,
} from "@t3tools/hermes-core/canonical";
import {
  DELIVERY_APPROVAL,
  addEvidence,
  checkpoint,
  createApproval,
  createDecision,
  decideApproval,
  invalidateAcceptance,
  isSubmittedEvidence,
  logEvent,
  updateNode,
  verifyEvidence,
  type NodePatch,
} from "@t3tools/hermes-core/ops";
import type {
  ClockPort,
  DigestPort,
  DomainDeps,
  EntityRepository,
  IdempotencyKey,
  IdPort,
  ProjectScope,
  Versioned,
  WriteResult,
} from "@t3tools/hermes-core/ports";
import { ancestors, childIndex, nodeIndex, progressOf } from "@t3tools/hermes-core/progress";
import {
  computeReapprovalFatigue,
  handoffEvidence,
  linkEvidence,
  reconcileObservations,
  type T3Observations,
} from "@t3tools/hermes-core/reconciliation";
import {
  findResidualSecrets,
  findResidualSecretsDeep,
  redact,
  redactDeep,
} from "@t3tools/hermes-core/redact";
import {
  applySourceReading,
  countSourceItems,
  isSafeLabel,
  isSafeName,
  normalizeSourceScope,
  servedObservation,
  type SourceReading,
} from "@t3tools/hermes-core/sources";
import { assertRecord, assertSafe } from "@t3tools/hermes-core/store";
import type {
  BriefingManifest,
  Decision,
  Dependency,
  HandoffCheckpoint,
  HermesEvent,
  HermesNode,
  HermesState,
  MemorySource,
  Milestone,
  Project,
  T3Link,
  GitEvidence,
  CiEvidence,
  TerminalEvidence,
  RuntimePolicy,
  ProviderCapability,
} from "@t3tools/hermes-core/types";
import { validate } from "@t3tools/hermes-core/validate";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  authorizeHermesOperation,
  isRecordAuthorization,
  type HermesRecordAuthorization,
  type HermesSession,
} from "./authorize.ts";
import type {
  HermesRepository,
  HermesStoreTransaction,
  PendingDispatch,
  RecordCollection,
  StoredProject,
} from "./HermesRepository.ts";
import {
  HermesBackupNotFoundError,
  HermesInvalidBackupError,
  type HermesDatabase,
  type ReconcileLinks,
} from "./HermesSqlite.ts";
import { NOTHING_SEEN, type BriefingReceipt, type ObserveT3 } from "./hermesT3Observer.ts";
import {
  EMPTY_T4_CAPTURE,
  decisionRuntimeAllowed,
  sensitiveOperationAllowed,
  type ObserveT4,
  type T4Capture,
} from "./hermesT4Observer.ts";
import type { ReadMemorySource } from "./hermesSourceReader.ts";
import { HermesThreadDispatchError, type DispatchToThread } from "./hermesThreadDispatch.ts";
import type { HermesCollection } from "./permissionTable.ts";

type HermesMethod = keyof typeof HERMES_WS_METHODS;
type HermesRpc<Method extends HermesMethod> = Extract<
  (typeof HermesWsRpcDefinitions)[number],
  { readonly _tag: (typeof HERMES_WS_METHODS)[Method] }
>;

/** What a method needs from T3. Every other method reaches nothing outside Hermes. */
type T3Port<Method extends HermesMethod> = Method extends "contextSend"
  ? DispatchToThread
  : Method extends "linksReconcile"
    ? ObserveT3
    : undefined;

/** Hermes projects, reached only through authorized sessions. */
export class HermesService extends Context.Service<
  HermesService,
  {
    readonly [Method in HermesMethod]: (
      session: HermesSession,
      input: Rpc.Payload<HermesRpc<Method>>,
      /** A send without it can only export, and a reconciliation without it sees nothing. */
      port?: T3Port<Method>,
      observeT4?: ObserveT4,
    ) => Effect.Effect<Rpc.Success<HermesRpc<Method>>, Rpc.Error<HermesRpc<Method>>>;
  }
>()("t3/hermes/HermesService") {}

const decoders = new Map(
  HermesWsRpcDefinitions.map(
    (rpc) =>
      [
        rpc._tag,
        Schema.decodeUnknownOption(Schema.toType(rpc.payloadSchema), HERMES_PARSE_OPTIONS),
      ] as const,
  ),
);

const field = (input: unknown, key: string): unknown =>
  input !== null && typeof input === "object" && Object.hasOwn(input, key)
    ? Reflect.get(input, key)
    : undefined;
const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === "object" ? { ...value } : undefined;

const VERDICT_STATUS: Readonly<Record<string, string>> = {
  Aprovar: "Aprovada",
  Rejeitar: "Rejeitada",
  "Solicitar revisão": "Revisão solicitada",
};

interface Operation {
  readonly collection: HermesCollection;
  readonly action: string;
  /** What the call writes, in the terms of the permission table. */
  readonly fields?: (input: unknown) => Readonly<Record<string, unknown>> | undefined;
}

const data = (input: unknown) => record(field(input, "data"));
const patch = (input: unknown) => record(field(input, "patch"));

const OPERATIONS: Record<HermesMethod, Operation> = {
  projectsList: { collection: "projects", action: "list" },
  projectsGet: { collection: "projects", action: "read" },
  roadmapGet: { collection: "nodes", action: "read" },
  nodesGet: { collection: "nodes", action: "read" },
  eventsList: { collection: "events", action: "read" },
  snapshotsList: { collection: "snapshots", action: "read" },
  backupVerify: { collection: "projects", action: "read" },
  contextPreview: { collection: "projects", action: "read" },
  contextManifests: { collection: "briefingManifests", action: "read" },
  linksList: { collection: "t3Links", action: "read" },
  handoffsList: { collection: "handoffCheckpoints", action: "read" },
  fatigueGet: { collection: "nodes", action: "read" },
  gitEvidenceList: { collection: "gitEvidence", action: "read" },
  ciEvidenceList: { collection: "ciEvidence", action: "read" },
  terminalEvidenceList: { collection: "terminalEvidence", action: "read" },
  runtimePolicyGet: { collection: "runtimePolicies", action: "read" },
  capabilitiesList: { collection: "providerCapabilities", action: "read" },
  interruptedApprovalsList: { collection: "interruptedApprovals", action: "read" },
  memorySourcesList: { collection: "memorySources", action: "read" },
  projectsCreate: { collection: "projects", action: "create", fields: data },
  projectsUpdate: { collection: "projects", action: "update", fields: patch },
  projectsDelete: { collection: "projects", action: "delete" },
  nodesCreate: { collection: "nodes", action: "create", fields: data },
  nodesUpdate: { collection: "nodes", action: "update", fields: patch },
  nodesDelete: { collection: "nodes", action: "delete" },
  dependenciesCreate: {
    collection: "dependencies",
    action: "create",
    fields: (input) => ({ from: field(input, "from"), to: field(input, "to") }),
  },
  dependenciesDelete: { collection: "dependencies", action: "delete" },
  milestonesCreate: { collection: "milestones", action: "create", fields: data },
  milestonesUpdate: { collection: "milestones", action: "update", fields: patch },
  milestonesDelete: { collection: "milestones", action: "delete" },
  approvalsCreate: { collection: "approvals", action: "create", fields: data },
  approvalsDecide: {
    collection: "approvals",
    action: "decide",
    fields: (input) => ({
      status: VERDICT_STATUS[String(field(input, "verdict"))],
      reason: field(input, "reason"),
    }),
  },
  decisionsCreate: { collection: "decisions", action: "create", fields: data },
  decisionsUpdate: { collection: "decisions", action: "update", fields: patch },
  evidenceCreate: { collection: "evidence", action: "create", fields: data },
  evidenceVerify: {
    collection: "evidence",
    action: "verify",
    fields: () => ({ verification: "verified" }),
  },
  evidenceDelete: { collection: "evidence", action: "delete" },
  snapshotsCreate: { collection: "snapshots", action: "create", fields: data },
  backupCreate: { collection: "projects", action: "backup" },
  backupRestore: { collection: "projects", action: "restore" },
  contextSend: { collection: "projects", action: "brief" },
  linksCreate: { collection: "t3Links", action: "create", fields: data },
  linksDelete: { collection: "t3Links", action: "delete" },
  linksReconcile: { collection: "projects", action: "reconcile" },
  // What it writes is evidence, so the rules of evidence decide.
  linksCaptureEvidence: {
    collection: "evidence",
    action: "create",
    fields: (input) => ({ node: field(input, "node") }),
  },
  handoffsCreate: { collection: "handoffCheckpoints", action: "create", fields: data },
  memorySourcesAuthorize: { collection: "memorySources", action: "create", fields: data },
  memorySourcesRevoke: {
    collection: "memorySources",
    action: "revoke",
    fields: () => ({ state: "revoked" }),
  },
  memorySourcesObserve: { collection: "memorySources", action: "observe" },
};

/** What must hold before any implementation of a method runs. */
const authorizeCall = Effect.fn("HermesService.authorizeCall")(function* (
  method: HermesMethod,
  session: HermesSession,
  input: unknown,
) {
  const { collection, action, fields } = OPERATIONS[method];
  const projectId = field(input, "projectId");
  const authorization = authorizeHermesOperation({
    session,
    collection,
    action,
    projectId: typeof projectId === "string" ? projectId : undefined,
    fields: fields?.(input),
  });
  if (!authorization.allowed) {
    const { reason, path } = authorization;
    return yield* new HermesAuthorizationError({
      reason,
      collection,
      action,
      // The name of an unknown field comes from the client, so it may hold anything.
      ...(path === undefined ? {} : { path: redact(path) }),
    });
  }
  const operation = HERMES_WS_METHODS[method];
  const decoded = decoders.get(operation)?.(input) ?? Option.none();
  if (Option.isNone(decoded)) return yield* new HermesValidationError({ operation });
  return authorization;
});

/** Names a failure for the log. Codes come first, because file errors repeat local paths. */
export function describeHermesFailure(cause: unknown): string {
  if (!(cause instanceof Error)) return "unknown";
  if (cause.name.startsWith("Hermes")) return redact(cause.message);
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  return code === undefined || code === "ERR_SQLITE_ERROR"
    ? redact(`${cause.name}: ${cause.message}`)
    : code;
}

const isThreadDispatchError = Schema.is(HermesThreadDispatchError);

/** Only the name of the error, because its message may repeat the text that was sent. */
function failureTag(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (isThreadDispatchError(error)) return error.tag;
  const tag = field(error, "_tag");
  if (typeof tag === "string") return tag;
  return error instanceof Error ? error.name : "unknown";
}

/** Refuses exactly what the live service refuses, then reports that it has no storage. */
function makeUnavailable(reason: string | undefined): HermesService["Service"] {
  const unavailable = (method: HermesMethod) => (session: HermesSession, input: unknown) =>
    authorizeCall(method, session, input).pipe(
      Effect.andThen(
        Effect.fail(
          new HermesUnavailableError({
            operation: HERMES_WS_METHODS[method],
            ...(reason === undefined ? {} : { reason }),
          }),
        ),
      ),
    );
  return HermesService.of({
    projectsList: unavailable("projectsList"),
    projectsGet: unavailable("projectsGet"),
    roadmapGet: unavailable("roadmapGet"),
    nodesGet: unavailable("nodesGet"),
    eventsList: unavailable("eventsList"),
    snapshotsList: unavailable("snapshotsList"),
    backupVerify: unavailable("backupVerify"),
    contextPreview: unavailable("contextPreview"),
    contextManifests: unavailable("contextManifests"),
    linksList: unavailable("linksList"),
    handoffsList: unavailable("handoffsList"),
    fatigueGet: unavailable("fatigueGet"),
    gitEvidenceList: unavailable("gitEvidenceList"),
    ciEvidenceList: unavailable("ciEvidenceList"),
    terminalEvidenceList: unavailable("terminalEvidenceList"),
    runtimePolicyGet: unavailable("runtimePolicyGet"),
    capabilitiesList: unavailable("capabilitiesList"),
    interruptedApprovalsList: unavailable("interruptedApprovalsList"),
    memorySourcesList: unavailable("memorySourcesList"),
    projectsCreate: unavailable("projectsCreate"),
    projectsUpdate: unavailable("projectsUpdate"),
    projectsDelete: unavailable("projectsDelete"),
    nodesCreate: unavailable("nodesCreate"),
    nodesUpdate: unavailable("nodesUpdate"),
    nodesDelete: unavailable("nodesDelete"),
    dependenciesCreate: unavailable("dependenciesCreate"),
    dependenciesDelete: unavailable("dependenciesDelete"),
    milestonesCreate: unavailable("milestonesCreate"),
    milestonesUpdate: unavailable("milestonesUpdate"),
    milestonesDelete: unavailable("milestonesDelete"),
    approvalsCreate: unavailable("approvalsCreate"),
    approvalsDecide: unavailable("approvalsDecide"),
    decisionsCreate: unavailable("decisionsCreate"),
    decisionsUpdate: unavailable("decisionsUpdate"),
    evidenceCreate: unavailable("evidenceCreate"),
    evidenceVerify: unavailable("evidenceVerify"),
    evidenceDelete: unavailable("evidenceDelete"),
    snapshotsCreate: unavailable("snapshotsCreate"),
    backupCreate: unavailable("backupCreate"),
    backupRestore: unavailable("backupRestore"),
    contextSend: unavailable("contextSend"),
    linksCreate: unavailable("linksCreate"),
    linksDelete: unavailable("linksDelete"),
    linksReconcile: unavailable("linksReconcile"),
    linksCaptureEvidence: unavailable("linksCaptureEvidence"),
    handoffsCreate: unavailable("handoffsCreate"),
    memorySourcesAuthorize: unavailable("memorySourcesAuthorize"),
    memorySourcesRevoke: unavailable("memorySourcesRevoke"),
    memorySourcesObserve: unavailable("memorySourcesObserve"),
  });
}

export const makeUnavailableLayer = (reason?: string) =>
  Layer.succeed(HermesService, makeUnavailable(reason));

export const layerUnavailable = makeUnavailableLayer();

type Input<Method extends HermesMethod> = Rpc.Payload<HermesRpc<Method>>;
type Output<Method extends HermesMethod> = Rpc.Success<HermesRpc<Method>>;
type Values = Readonly<Record<string, unknown>>;
type ReadMethod =
  | "projectsList"
  | "projectsGet"
  | "roadmapGet"
  | "nodesGet"
  | "eventsList"
  | "snapshotsList"
  | "backupVerify"
  | "contextPreview"
  | "contextManifests"
  | "linksList"
  | "handoffsList"
  | "fatigueGet"
  | "gitEvidenceList"
  | "ciEvidenceList"
  | "terminalEvidenceList"
  | "runtimePolicyGet"
  | "capabilitiesList"
  | "interruptedApprovalsList"
  | "memorySourcesList";
type WriteMethod = Exclude<HermesMethod, ReadMethod>;
/** Every write except the first one names the revision and the lineage it was based on. */
type ExistingWrite = Exclude<WriteMethod, "projectsCreate">;

const HermesReadFailure = Schema.Union([
  HermesAuthorizationError,
  HermesValidationError,
  HermesUnavailableError,
  HermesNotFoundError,
]);
const HermesWriteFailure = Schema.Union([
  HermesReadFailure,
  HermesConflictError,
  HermesLineageError,
]);
const isMissingBackup = Schema.is(HermesBackupNotFoundError);
const isInvalidBackup = Schema.is(HermesInvalidBackupError);
const isReadFailure = Schema.is(HermesReadFailure);
const isWriteFailure = Schema.is(HermesWriteFailure);

const encoders = new Map(
  HermesWsRpcDefinitions.map(
    (rpc) => [rpc._tag, Schema.decodeUnknownSync(Schema.toType(rpc.successSchema))] as const,
  ),
);
/** Stored JSON is checked against the contract before it leaves the server. */
const output = <Method extends HermesMethod>(method: Method, value: unknown): Output<Method> =>
  encoders.get(HERMES_WS_METHODS[method])?.(value) as Output<Method>;

const digest: DigestPort = {
  sha256Hex: (text) => NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex"),
};
const ids: IdPort = {
  nextId: (prefix) => `${prefix}-${NodeCrypto.randomBytes(12).toString("hex")}`,
};

const RECORDS = [
  "nodes",
  "milestones",
  "approvals",
  "decisions",
  "evidence",
  "snapshots",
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
] as const satisfies ReadonlyArray<RecordCollection>;

const emptyState = (project: Project): HermesState => ({
  projects: [project],
  nodes: [],
  docs: [],
  decisions: [],
  events: [],
  approvals: [],
  dependencies: [],
  evidence: [],
  integrations: [],
  milestones: [],
  agentRuns: [],
  snapshots: [],
  links: [],
  syncRuns: [],
  connections: [],
  presets: [],
  supervision: [],
  learningLog: [],
});

/** The latest read of each source. Earlier ones are never edited, so nothing has to load them. */
const latestObservations = (tx: HermesStoreTransaction, projectId: string) =>
  tx.memorySources.list({ projectId }).flatMap(({ record: source }) => {
    const { observation: id } = source;
    const stored = id === undefined ? null : tx.sourceObservations.get({ projectId, id });
    return stored === null ? [] : [stored];
  });

/** Earlier snapshots are never edited, so a write does not have to load them. */
function loadState(tx: HermesStoreTransaction, project: Project): HermesState {
  const scope = { projectId: project.id };
  const records = <T>(repository: { list(of: ProjectScope): ReadonlyArray<Versioned<T>> }) =>
    repository.list(scope).map(({ record: stored }) => stored);
  return {
    ...emptyState(project),
    nodes: records(tx.nodes),
    dependencies: records(tx.dependencies),
    milestones: records(tx.milestones),
    approvals: records(tx.approvals),
    decisions: records(tx.decisions),
    evidence: records(tx.evidence),
    t3Links: records(tx.t3Links),
    handoffCheckpoints: records(tx.handoffCheckpoints),
    gitEvidence: records(tx.gitEvidence),
    ciEvidence: records(tx.ciEvidence),
    terminalEvidence: records(tx.terminalEvidence),
    runtimePolicies: records(tx.runtimePolicies),
    providerCapabilities: records(tx.providerCapabilities),
    interruptedApprovals: records(tx.interruptedApprovals),
    memorySources: records(tx.memorySources),
    sourceObservations: latestObservations(tx, project.id).map(({ record: stored }) => stored),
  };
}

/** Loads the events only when the history can go into the briefing, because they are many. */
function loadBriefingState(tx: HermesStoreTransaction, project: Project, withHistory: boolean) {
  const cursor = { projectId: project.id, afterSequence: 0, limit: Number.MAX_SAFE_INTEGER };
  const events = withHistory ? tx.events.list(cursor).map(({ event }) => event) : [];
  return { ...loadState(tx, project), events };
}

interface Call {
  readonly method: WriteMethod;
  readonly session: HermesSession;
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  /** One instant for the whole write, so its records and events agree. */
  readonly deps: DomainDeps;
  readonly now: string;
}

interface WriteContext extends Call {
  readonly tx: HermesStoreTransaction;
  readonly state: HermesState;
  readonly authorization: HermesRecordAuthorization;
  /** What an observation of a source read, before this transaction began. */
  readonly reading?: SourceReading | undefined;
}

interface Operating {
  readonly method: HermesMethod;
}
const operationOf = (call: Operating) => HERMES_WS_METHODS[call.method];
const notFound = (collection: string, id: string) =>
  new HermesNotFoundError({ collection, id: redact(id) });
const invalid = (call: Operating) => new HermesValidationError({ operation: operationOf(call) });

const IDENTIFIER_FIELDS: ReadonlyArray<string> = [
  "agent",
  "backupId",
  "criterion",
  "decision",
  "doc",
  "docs",
  "environment",
  "externalId",
  "from",
  "fromThreadId",
  "id",
  "idempotencyKey",
  "ids",
  "lineageId",
  "manifestId",
  "members",
  "node",
  "parent",
  "parentRunId",
  "parentThreadId",
  "projectId",
  "replaces",
  "scope",
  "target",
  "threadId",
  "to",
  "toThreadId",
  "vault",
  "worktreePath",
];

/** Every identifier that a request names, at any depth. The items of a list share its name. */
function identifiersIn(value: unknown, name = ""): ReadonlyArray<string> {
  if (typeof value === "string") return IDENTIFIER_FIELDS.includes(name) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => identifiersIn(item, name));
  return Object.entries(record(value) ?? {}).flatMap(([key, item]) => identifiersIn(item, key));
}

/** Names the patterns that matched, and never the text that they matched in. */
function refuseSecrets(call: Operating, names: ReadonlyArray<string>): void {
  if (names.length === 0) return;
  const reason = `residual_secret: ${[...new Set(names)].toSorted().join(", ")}`;
  throw new HermesValidationError({ operation: operationOf(call), reason });
}

/** For a text that has to stay exactly as it came, or not come in at all. */
function assertClean(call: Operating, identifiers: ReadonlyArray<string>): void {
  refuseSecrets(
    call,
    identifiers.flatMap((id) => findResidualSecrets(id)),
  );
  if (identifiers.some((id) => redact(id) !== id)) throw invalid(call);
}

/** Hiding a secret inside an identifier would merge different records, or break a reference. */
const assertCleanIdentifiers = (call: Operating, input: unknown): void =>
  assertClean(call, identifiersIn(input));

/** The domain refuses with plain errors, whose text may repeat what the client sent. */
function domain<T>(call: Operating, work: () => T): T {
  try {
    return work();
  } catch {
    // The cause would carry the rejected text to the client.
    throw invalid(call);
  }
}

function authorizeRecord(
  { method, session, projectId }: Call,
  input: unknown,
  current: Values | undefined,
): HermesRecordAuthorization {
  const { collection, action, fields } = OPERATIONS[method];
  const authorization = authorizeHermesOperation({
    session,
    collection,
    action,
    projectId,
    fields: fields?.(input),
    current,
  });
  if (isRecordAuthorization(authorization)) return authorization;
  const reason = authorization.allowed ? "project_required" : authorization.reason;
  const path = authorization.allowed ? undefined : authorization.path;
  throw new HermesAuthorizationError({
    reason,
    collection,
    action,
    ...(path === undefined ? {} : { path: redact(path) }),
  });
}

/**
 * `list` holds the records of one project. One that belongs to another project gets the same
 * answer as one that does not exist, so nobody can find out here what other projects hold.
 */
function requireRecord<T extends { readonly id: string }>(
  collection: RecordCollection,
  list: ReadonlyArray<T>,
  id: string,
): T {
  const found = list.find((item) => item.id === id);
  if (found === undefined) throw notFound(collection, id);
  return found;
}

function requireParent({ projectId, state }: WriteContext, parent: string): void {
  if (parent !== projectId) requireRecord("nodes", state.nodes, parent);
}

/** Hermes stores no documents yet, so a reference to one could only be broken. */
function refuseDocuments(documents: ReadonlyArray<string | null | undefined>): void {
  const document = documents.find((id) => id !== null && id !== undefined);
  if (document !== undefined) throw notFound("docs", document);
}

/** The scope of every group above `node` changed, so none of them keeps its acceptance. */
function invalidateGroups(context: WriteContext, node: HermesNode, reason: string): void {
  for (const group of ancestors(context.state, node.id)) {
    if (group.id === node.id) continue;
    const { review, approval, execution } = group;
    const text = `Escopo alterado em ${node.title}: ${reason}`;
    invalidateAcceptance(context.state, group, { review, approval, execution }, text, context.deps);
  }
}

const log = (
  { state, projectId, deps }: WriteContext,
  title: string,
  detail: Partial<HermesEvent> = {},
) => logEvent(state, { p: projectId, title, ...detail }, deps);

const MARK_FIELD = /^history\[\]\.(\w+)$/;

/** Fills in who acted and when. These values come from the session, never from the input. */
function stamp(target: object, { authorization, session, now }: WriteContext): void {
  const values = { authorship: authorization.authorship, subject: session.subject, now };
  const history = field(target, "history");
  const entry: unknown = Array.isArray(history) ? history.at(-1) : undefined;
  for (const [path, kind] of Object.entries(authorization.stamps)) {
    const nested = MARK_FIELD.exec(path)?.[1];
    if (nested === undefined) Reflect.set(target, path, values[kind]);
    else if (entry !== null && typeof entry === "object") Reflect.set(entry, nested, values[kind]);
  }
}

const copy = <T>(value: unknown): T => structuredClone(value) as T;
const texts = (list: ReadonlyArray<string> | undefined): Array<string> =>
  (list ?? []).map((item) => item.trim()).filter(Boolean);

/** Signs a decision that was just approved, or takes the signature back when it no longer holds. */
function applyDecisionApprovalStamps(
  decision: Decision,
  { state, authorization, session, now }: WriteContext,
): void {
  if (decision.status === "Substituída") return;
  if (decision.status !== "Aprovada") {
    // The earlier approval stays in the history and in the events.
    decision.approver = null;
    decision.effective = null;
    Reflect.deleteProperty(decision, "approverAccount");
    return;
  }
  decision.approver = authorization.authorship;
  Reflect.set(decision, "approverAccount", session.subject);
  decision.effective = now.slice(0, 10);
  const replaced = state.decisions.find((item) => item.id === decision.replaces);
  if (replaced && !replaced.supersededBy) {
    replaced.status = "Substituída";
    replaced.supersededBy = decision.id;
  }
}

function checkMilestone(
  context: WriteContext,
  value: { readonly node?: string | null; readonly members?: ReadonlyArray<string> },
): void {
  for (const id of [value.node, ...(value.members ?? [])]) {
    if (id !== null && id !== undefined) requireRecord("nodes", context.state.nodes, id);
  }
}

function checkDecision(
  context: WriteContext,
  value: Pick<Input<"decisionsUpdate">["patch"], "node" | "doc" | "replaces" | "relations">,
): void {
  const { state } = context;
  if (value.node !== undefined) requireRecord("nodes", state.nodes, value.node);
  refuseDocuments([value.doc]);
  for (const id of [value.replaces, ...(value.relations ?? []).map(({ target }) => target)]) {
    if (id !== null && id !== undefined) {
      requireRecord("decisions", state.decisions, id);
    }
  }
}

function removeFrom<T>(list: Array<T>, item: T): void {
  list.splice(list.indexOf(item), 1);
}

interface WriteHandler<Method extends ExistingWrite> {
  /** The stored record that the write acts on, or nothing when it creates one. */
  readonly current?: (context: Omit<WriteContext, "authorization">, input: Input<Method>) => object;
  /** Changes the loaded state, and returns the record to answer with unless it was deleted. */
  readonly apply: (context: WriteContext, input: Input<Method>) => object | undefined;
}

const currentProject = ({ state }: Pick<WriteContext, "state">): Project => {
  const [project] = state.projects;
  if (project === undefined) throw notFound("projects", "");
  return project;
};
const t3Links = ({ state }: Pick<WriteContext, "state">): Array<T3Link> => (state.t3Links ??= []);
const checkpoints = ({ state }: Pick<WriteContext, "state">): Array<HandoffCheckpoint> =>
  (state.handoffCheckpoints ??= []);

/** Nothing here is submitted, so no acceptance, review, or execution moves because of it. */
function evidenceOf(context: WriteContext, { kind, id }: Input<"linksCaptureEvidence">["source"]) {
  return kind === "link"
    ? linkEvidence(requireRecord("t3Links", t3Links(context), id), digest)
    : handoffEvidence(requireRecord("handoffCheckpoints", checkpoints(context), id), digest);
}

const memorySources = ({ state }: Pick<WriteContext, "state">): Array<MemorySource> =>
  (state.memorySources ??= []);

function requireAuthorizedSource(call: Operating, source: MemorySource): void {
  if (source.state === "authorized") return;
  throw new HermesValidationError({ operation: operationOf(call), reason: "source_revoked" });
}

const findDependency = (
  { state }: Pick<WriteContext, "state">,
  { from, to }: { readonly from: string; readonly to: string },
): Dependency => {
  const matches = state.dependencies.filter((item) => item.from === from && item.to === to);
  const found = matches.find((item) => item.source !== "github") ?? matches[0];
  if (found === undefined) throw notFound("dependencies", `${from}>${to}`);
  return found;
};

const HANDLERS: {
  readonly [
    Method in Exclude<
      ExistingWrite,
      "backupCreate" | "backupRestore" | "contextSend" | "linksReconcile"
    >
  ]: WriteHandler<Method>;
} = {
  projectsUpdate: {
    current: currentProject,
    apply(context, { patch: changes }) {
      const project = Object.assign(currentProject(context), copy<Partial<Project>>(changes));
      log(context, `Projeto atualizado · ${project.name}`);
      return project;
    },
  },
  projectsDelete: {
    current: currentProject,
    apply(context) {
      log(context, `Projeto excluído · ${currentProject(context).name}`);
      context.state.projects = [];
      return undefined;
    },
  },
  nodesCreate: {
    apply(context, { data: values }) {
      requireParent(context, values.parent);
      const node: HermesNode = {
        weight: 1,
        criteria: [],
        requiresReview: false,
        description: "",
        ...copy<Pick<HermesNode, "title" | "parent">>(values),
        id: ids.nextId("node"),
        p: context.projectId,
        execution: "not_started",
        progress: 0,
        review: "not_requested",
        approval: "not_required",
        blocked: null,
      };
      context.state.nodes.push(node);
      log(context, `Etapa criada · ${node.title}`, { node: node.id, entity: node.id });
      invalidateGroups(context, node, "Etapa acrescentada");
      return node;
    },
  },
  nodesUpdate: {
    current: (context, { id }) => requireRecord("nodes", context.state.nodes, id),
    apply(context, { id, patch: changes }) {
      const { state } = context;
      const node = requireRecord("nodes", state.nodes, id);
      const moved = changes.parent !== undefined && changes.parent !== node.parent;
      if (changes.parent !== undefined) requireParent(context, changes.parent);
      if (moved) invalidateGroups(context, node, "Etapa movida para outro grupo");
      domain(context, () => updateNode(state, id, copy<NodePatch>(changes), context.deps));
      if (moved) invalidateGroups(context, node, "Etapa recebida de outro grupo");
      return node;
    },
  },
  nodesDelete: {
    current: (context, { id }) => requireRecord("nodes", context.state.nodes, id),
    apply(context, { id }) {
      const { state } = context;
      const node = requireRecord("nodes", state.nodes, id);
      const used =
        state.nodes.some((item) => item.parent === id) ||
        state.evidence.some((item) => item.node === id) ||
        state.approvals.some((item) => item.node === id) ||
        state.decisions.some((item) => item.node === id || item.nodes.includes(id)) ||
        state.milestones.some((item) => item.node === id || item.members?.includes(id)) ||
        state.t3Links?.some((item) => item.node === id) ||
        state.handoffCheckpoints?.some((item) => item.node === id);
      // Deleting it would leave broken references, or erase a history that must stay.
      if (used) throw invalid(context);
      invalidateGroups(context, node, "Etapa excluída");
      state.dependencies = state.dependencies.filter((item) => item.from !== id && item.to !== id);
      removeFrom(state.nodes, node);
      log(context, `Etapa excluída · ${node.title}`, { node: id, entity: id });
      return undefined;
    },
  },
  dependenciesCreate: {
    apply(context, { from, to }) {
      const { state, projectId } = context;
      for (const id of [from, to]) requireRecord("nodes", state.nodes, id);
      const known = state.dependencies.some(
        (item) => item.from === from && item.to === to && item.source !== "github",
      );
      if (known) {
        throw new HermesConflictError({
          collection: "dependencies",
          id: `${from}>${to}`,
          expectedRevision: null,
          currentRevision: null,
        });
      }
      const dependency: Dependency = { from, to, p: projectId, source: "local" };
      state.dependencies.push(dependency);
      log(context, "Dependência criada", { node: to, entity: `${from}>${to}` });
      return dependency;
    },
  },
  dependenciesDelete: {
    current: findDependency,
    apply(context, input) {
      removeFrom(context.state.dependencies, findDependency(context, input));
      log(context, "Dependência excluída", {
        node: input.to,
        entity: `${input.from}>${input.to}`,
      });
      return undefined;
    },
  },
  milestonesCreate: {
    apply(context, { data: values }) {
      checkMilestone(context, values);
      const milestone: Milestone = {
        node: null,
        members: [],
        approval: "not_required",
        ...copy<Pick<Milestone, "title">>(values),
        id: ids.nextId("ms"),
        p: context.projectId,
      };
      context.state.milestones.push(milestone);
      log(context, `Marco criado · ${milestone.title}`, { entity: milestone.id });
      return milestone;
    },
  },
  milestonesUpdate: {
    current: (context, { id }) => requireRecord("milestones", context.state.milestones, id),
    apply(context, { id, patch: changes }) {
      checkMilestone(context, changes);
      const milestone = requireRecord("milestones", context.state.milestones, id);
      const before = milestone.approval;
      Object.assign(milestone, copy<Partial<Milestone>>(changes));
      const moved = milestone.approval !== before;
      log(context, `Marco atualizado · ${milestone.title}`, {
        entity: id,
        ...(moved
          ? { nature: "human_decision", before, after: milestone.approval }
          : { nature: "operation" }),
      });
      return milestone;
    },
  },
  milestonesDelete: {
    current: (context, { id }) => requireRecord("milestones", context.state.milestones, id),
    apply(context, { id }) {
      const milestone = requireRecord("milestones", context.state.milestones, id);
      removeFrom(context.state.milestones, milestone);
      log(context, `Marco excluído · ${milestone.title}`, { entity: id });
      return undefined;
    },
  },
  approvalsCreate: {
    apply(context, { data: values }) {
      const { state, projectId, deps } = context;
      requireRecord("nodes", state.nodes, values.node);
      if (values.decision !== undefined) {
        requireRecord("decisions", state.decisions, values.decision);
      }
      const { alternatives, docs = [], ...rest } = values;
      refuseDocuments(docs);
      const approval = domain(context, () =>
        createApproval(state, { ...rest, p: projectId }, deps),
      );
      approval.alternatives = texts(alternatives);
      approval.evidenceIds = state.evidence
        .filter((item) => item.node === approval.node && isSubmittedEvidence(item))
        .map((item) => item.id);
      if (approval.kind === DELIVERY_APPROVAL) {
        const delivery = submittedDelivery(context, approval.node);
        approval.deliveryContentHash = delivery.deliveryContentHash;
        approval.deliveryRevision = delivery.deliveryRevision;
      }
      stamp(approval, context);
      return approval;
    },
  },
  approvalsDecide: {
    current: (context, { id }) => requireRecord("approvals", context.state.approvals, id),
    apply(context, { id, verdict, reason }) {
      const { state, deps, tx } = context;
      const request = requireRecord("approvals", state.approvals, id);
      const interrupted = (state.interruptedApprovals ?? []).find(
        (item) => item.approvalId === id && item.state === "interrupted",
      );
      if (interrupted !== undefined) {
        const approvalRevision = tx.approvals
          .list({ projectId: context.projectId })
          .find((item) => item.record.id === id)?.revision;
        if (approvalRevision !== interrupted.revision) {
          throw new HermesUnavailableError({
            operation: HERMES_WS_METHODS.approvalsDecide,
            reason: "interrupted_revalidation_required",
          });
        }
        state.interruptedApprovals = (state.interruptedApprovals ?? []).map((item) =>
          item.id === interrupted.id ? { ...item, state: "revalidated" as const } : item,
        );
      }
      const currentDeliveryRevision =
        request.kind === DELIVERY_APPROVAL
          ? submittedDelivery(context, request.node).deliveryRevision
          : undefined;
      // The verdict would be about content that nobody submitted with this request.
      if (currentDeliveryRevision && request.deliveryRevision !== currentDeliveryRevision) {
        throw conflicted("approvals", id, null, tx.project()?.revision ?? null);
      }
      const options = { requireEligible: true, currentDeliveryRevision };
      const approval = domain(context, () =>
        decideApproval(state, id, verdict, reason, deps, options),
      );
      stamp(approval, context);
      const decision = state.decisions.find((item) => item.id === approval.decision);
      if (decision) applyDecisionApprovalStamps(decision, context);
      return approval;
    },
  },
  decisionsCreate: {
    apply(context, { data: values }) {
      checkDecision(context, values);
      const {
        alternatives,
        rejected,
        risks,
        relations = [],
        doc: _doc,
        replaces,
        ...rest
      } = values;
      const decision = domain(context, () =>
        createDecision(context.state, { ...rest, p: context.projectId }, context.deps),
      );
      decision.alternatives = texts(alternatives);
      decision.rejected = texts(rejected);
      decision.risks = texts(risks);
      decision.relations = relations.map((relation) => ({ ...relation }));
      decision.replaces = replaces ?? null;
      stamp(decision, context);
      return decision;
    },
  },
  decisionsUpdate: {
    current: (context, { id }) => requireRecord("decisions", context.state.decisions, id),
    apply(context, { id, patch: changes }) {
      checkDecision(context, changes);
      const decision = requireRecord("decisions", context.state.decisions, id);
      if (changes.replaces === id) throw invalid(context);
      const before = decision.status;
      Object.assign(decision, copy<Partial<Decision>>(changes));
      if (changes.node !== undefined) {
        decision.nodes = [...new Set([changes.node, ...decision.nodes])];
      }
      const moved = decision.status !== before;
      if (moved) {
        decision.date = context.now.slice(0, 10);
        applyDecisionApprovalStamps(decision, context);
      }
      log(context, `Decisão atualizada · ${decision.title}`, {
        node: decision.node,
        entity: id,
        ...(moved ? { nature: "human_decision", before, after: decision.status } : {}),
        ...(changes.reason === undefined ? {} : { reason: changes.reason }),
      });
      return decision;
    },
  },
  evidenceCreate: {
    apply(context, { data: values }) {
      const { state, projectId, deps } = context;
      const node = requireRecord("nodes", state.nodes, values.node);
      refuseDocuments([values.doc]);
      const { criterion = null } = values;
      if (criterion !== null && !node.criteria?.some((item) => item.id === criterion)) {
        const elsewhere = state.nodes.some((item) =>
          item.criteria?.some((candidate) => candidate.id === criterion),
        );
        // Criteria live inside their step, so one from another step is just as foreign.
        throw elsewhere ? invalid(context) : notFound("criteria", criterion);
      }
      const evidence = domain(context, () =>
        addEvidence(state, { ...values, criterion, p: projectId }, deps),
      );
      stamp(evidence, context);
      return evidence;
    },
  },
  evidenceVerify: {
    current: (context, { id }) => requireRecord("evidence", context.state.evidence, id),
    apply(context, { id }) {
      const { state, deps, authorization } = context;
      const evidence = domain(context, () =>
        verifyEvidence(state, id, deps, authorization.authorship),
      );
      stamp(evidence, context);
      return evidence;
    },
  },
  evidenceDelete: {
    current: (context, { id }) => requireRecord("evidence", context.state.evidence, id),
    apply(context, { id }) {
      const { state, deps } = context;
      const evidence = requireRecord("evidence", state.evidence, id);
      removeFrom(state.evidence, evidence);
      log(context, `Evidência excluída · ${evidence.title}`, { node: evidence.node, entity: id });
      const node = state.nodes.find((item) => item.id === evidence.node);
      if (node && isSubmittedEvidence(evidence)) {
        const { review, approval, execution } = node;
        const reason = "Evidência excluída";
        invalidateAcceptance(state, node, { review, approval, execution }, reason, deps);
        invalidateGroups(context, node, reason);
      }
      return undefined;
    },
  },
  snapshotsCreate: {
    apply(context, { data: { label } }) {
      const snapshot = checkpoint(context.state, context.projectId, label, context.deps);
      log(context, `Marco de memória registrado · ${label}`, { entity: snapshot.id });
      return snapshot;
    },
  },
  linksCreate: {
    apply(context, { data: values }) {
      const { node, environment, targetKind, externalId, role } = values;
      requireRecord("nodes", context.state.nodes, node);
      const links = t3Links(context);
      const siblings = links.filter((item) => item.node === node && item.targetKind === targetKind);
      const known = siblings.find(
        (item) => item.environment === environment && item.externalId === externalId,
      );
      if (known !== undefined) throw conflicted("t3Links", known.id, null, null);
      // A node has one principal reference of each kind, and as many additional ones as it needs.
      for (const item of role === "primary" ? siblings : []) {
        if (item.role !== "primary") continue;
        item.role = "additional";
        log(context, `Vínculo T3 passou a adicional · ${item.externalId}`, {
          node,
          entity: item.id,
          before: "primary",
          after: "additional",
        });
      }
      const link: T3Link = {
        ...copy<typeof values>(values),
        id: ids.nextId("lnk"),
        p: context.projectId,
        provenance: "Declarado no Hermes",
        state: "active",
        createdAt: context.now,
        by: "",
        account: "",
      };
      stamp(link, context);
      links.push(link);
      log(context, `Vínculo T3 criado · ${externalId}`, { node, entity: link.id });
      return link;
    },
  },
  linksDelete: {
    current: (context, { id }) => requireRecord("t3Links", t3Links(context), id),
    apply(context, { id }) {
      const link = requireRecord("t3Links", t3Links(context), id);
      removeFrom(t3Links(context), link);
      log(context, `Vínculo T3 excluído · ${link.externalId}`, { node: link.node, entity: id });
      return undefined;
    },
  },
  linksCaptureEvidence: {
    apply(context, { node, source }) {
      const { state, projectId, deps } = context;
      requireRecord("nodes", state.nodes, node);
      const facts = evidenceOf(context, source);
      const known = state.evidence.find((item) => item.node === node && item.ref === facts.ref);
      if (known !== undefined) throw conflicted("evidence", known.id, null, null);
      const evidence = domain(context, () =>
        addEvidence(state, { ...facts, p: projectId, node }, deps),
      );
      stamp(evidence, context);
      return evidence;
    },
  },
  handoffsCreate: {
    apply(context, { data: values }) {
      const { tx, projectId, now } = context;
      requireRecord("nodes", context.state.nodes, values.node);
      const manifest = tx.briefingManifests.get({ projectId, id: values.manifestId });
      if (manifest === null) throw notFound("briefingManifests", values.manifestId);
      // Another agent will act on this text, so a secret in it is refused and not only hidden.
      assertClean(context, [values.summary]);
      const checkpointRecord: HandoffCheckpoint = {
        ...copy<typeof values>(values),
        id: ids.nextId("hof"),
        p: projectId,
        manifestSha256: manifest.record.sentSha256,
        deliveryRevision: submittedDelivery(context, values.node).deliveryRevision,
        governance: "governed",
        provenance: "Registrado no Hermes",
        at: now,
        by: "",
        account: "",
      };
      stamp(checkpointRecord, context);
      checkpoints(context).push(checkpointRecord);
      log(context, `Handoff governado registrado · ${checkpointRecord.id}`, {
        node: values.node,
        entity: checkpointRecord.id,
        after: `SHA-256 ${checkpointRecord.manifestSha256}`,
      });
      return checkpointRecord;
    },
  },
  memorySourcesAuthorize: {
    apply(context, { data: { label, vault, scope } }) {
      const normalized = normalizeSourceScope(scope);
      if (!isSafeLabel(label) || !isSafeName(vault) || normalized === null) {
        throw new HermesValidationError({
          operation: operationOf(context),
          reason: "unsafe_source",
        });
      }
      const sources = memorySources(context);
      const known = sources.find(
        (item) =>
          item.state === "authorized" &&
          item.vault === vault &&
          canonicalizeJson(item.scope) === canonicalizeJson(normalized),
      );
      if (known !== undefined) throw conflicted("memorySources", known.id, null, null);
      const source: MemorySource = {
        id: ids.nextId("src"),
        p: context.projectId,
        label,
        kind: "vault",
        vault,
        scope: normalized,
        state: "authorized",
        availability: "unchecked",
        at: context.now,
        by: "",
        account: "",
      };
      stamp(source, context);
      sources.push(source);
      log(context, `Fonte autorizada · ${label}`, {
        nature: "human_decision",
        entity: source.id,
        // A name can hold a comma, and the event may outlive the source.
        after: `${normalized.map((path) => `"${path}"`).join(", ")} (${vault})`,
      });
      return source;
    },
  },
  memorySourcesRevoke: {
    current: (context, { id }) => requireRecord("memorySources", memorySources(context), id),
    apply(context, { id }) {
      const source = requireRecord("memorySources", memorySources(context), id);
      // Why its last read failed is not why it is no longer served.
      const { reason: _reason, ...rest } = source;
      const revoked: MemorySource = { ...rest, state: "revoked" };
      stamp(revoked, context);
      context.state.memorySources = memorySources(context).map((item) =>
        item.id === id ? revoked : item,
      );
      log(context, `Fonte revogada · ${source.label}`, {
        nature: "human_decision",
        entity: id,
        before: "authorized",
        after: "revoked",
      });
      return revoked;
    },
  },
  memorySourcesObserve: {
    current: (context, { id }) => requireRecord("memorySources", memorySources(context), id),
    apply(context, { id }) {
      const { state, reading, now, authorization, session } = context;
      const source = requireRecord("memorySources", memorySources(context), id);
      requireAuthorizedSource(context, source);
      if (reading === undefined) throw invalid(context);
      const known = (state.sourceObservations ??= []);
      const { source: after, observation } = applySourceReading(
        source,
        servedObservation(source, known),
        reading,
        { id: ids.nextId("obs"), now },
      );
      state.memorySources = memorySources(context).map((item) => (item.id === id ? after : item));
      known.push({ ...observation, by: authorization.authorship, account: session.subject });
      const { observed, omitted } = countSourceItems(observation.items);
      log(context, `Fonte observada · ${source.label}`, {
        entity: id,
        // The event names the read, which stays as it was when later ones follow.
        after: `${observation.id}: ${observed} observado(s), ${omitted} omitido(s)`,
        ...(after.reason === undefined ? {} : { reason: after.reason }),
      });
      return after;
    },
  },
};

const STRUCTURAL = [
  "duplicate-id",
  "missing-ref",
  "cross-project",
  "hierarchy-cycle",
  "dependency-cycle",
  "invalid-weight",
];

function checkState(context: WriteContext): void {
  const { state, projectId } = context;
  const ids = [projectId];
  const broken = validate(state, ids).some((issue) => STRUCTURAL.includes(issue.code));
  if (broken) throw invalid(context);
  domain(context, () => assertSafe(state));
}

function contentHash(state: HermesState, node: HermesNode): string {
  const children = state.nodes.filter((item) => item.parent === node.id);
  return deliveryContentHash(
    {
      title: node.title,
      description: node.description,
      criteria: (node.criteria ?? []).map(({ id, text, required }) => ({ id, text, required })),
      evidenceIds: state.evidence
        .filter((item) => item.node === node.id && isSubmittedEvidence(item))
        .map((item) => item.id),
      ...(children.length === 0
        ? {}
        : {
            children: children.map((child) => ({
              id: child.id,
              deliveryContentHash: contentHash(state, child),
            })),
          }),
    },
    digest,
  );
}

const isSubmitted = (state: HermesState, node: HermesNode): boolean =>
  node.execution === "executed" ||
  node.review !== "not_requested" ||
  node.approval !== "not_required" ||
  state.approvals.some((a) => a.node === node.id && a.kind === DELIVERY_APPROVAL);

/** What `node` delivers now: the last recorded revision, or the next one if its content changed. */
function currentDelivery({ tx, state, projectId, now }: WriteContext, node: HermesNode) {
  const hash = contentHash(state, node);
  const latest = tx.lineage.latest({ projectId }, node.id);
  if (latest?.deliveryContentHash === hash) return { delivery: latest, isNew: false };
  const entry = {
    projectId,
    nodeId: node.id,
    sequence: (latest?.sequence ?? 0) + 1,
    deliveryContentHash: hash,
  };
  const revision = deliveryRevision(entry, digest);
  return { delivery: { ...entry, deliveryRevision: revision, recordedAt: now }, isNew: true };
}

/** The delivery that a request is about, computed from the content exactly as it is stored. */
function submittedDelivery(context: WriteContext, nodeId: string) {
  const stored = { ...context, state: withoutSecrets(context.state) };
  return currentDelivery(stored, requireRecord("nodes", stored.state.nodes, nodeId)).delivery;
}

/**
 * A submitted node gets a new delivery revision only when the content it delivers changed. One that
 * was submitted before keeps its sequence going, even while nothing about it is submitted now.
 */
function recordDeliveries(context: WriteContext, touched: ReadonlySet<string>): void {
  const { tx, state, projectId } = context;
  const affected = new Map(
    [...touched].flatMap((id) => ancestors(state, id)).map((node) => [node.id, node]),
  );
  for (const node of affected.values()) {
    const hasLineage = tx.lineage.latest({ projectId }, node.id) !== null;
    if (!hasLineage && !isSubmitted(state, node)) continue;
    const { delivery, isNew } = currentDelivery(context, node);
    if (isNew) tx.lineage.append(delivery);
  }
}

const conflicted = (
  collection: string,
  id: string,
  expectedRevision: number | null,
  currentRevision: number | null,
) => new HermesConflictError({ collection, id: redact(id), expectedRevision, currentRevision });

function expectWritten(collection: string, id: string, result: WriteResult): void {
  if (result.status === "conflict") {
    throw conflicted(collection, id, null, result.currentRevision);
  }
}

interface Stored {
  readonly revision: number;
  readonly json: string;
}
type Baseline = Readonly<Record<RecordCollection, ReadonlyMap<string, Stored>>>;

const dependencyKey = ({ from, to, source = "local" }: Dependency) =>
  canonicalizeJson([from, to, source]);

function baselineOf(tx: HermesStoreTransaction, projectId: string): Baseline {
  const of = (collection: RecordCollection) => {
    const loaded: ReadonlyArray<Versioned<{ readonly id: string }>> =
      collection === "sourceObservations"
        ? latestObservations(tx, projectId)
        : collection === "snapshots"
          ? []
          : tx[collection].list({ projectId });
    return new Map(
      loaded.map(({ record: stored, revision }) => [
        stored.id,
        { revision, json: canonicalizeJson(stored) },
      ]),
    );
  };
  return {
    nodes: of("nodes"),
    milestones: of("milestones"),
    approvals: of("approvals"),
    decisions: of("decisions"),
    evidence: of("evidence"),
    snapshots: of("snapshots"),
    t3Links: of("t3Links"),
    handoffCheckpoints: of("handoffCheckpoints"),
    gitEvidence: of("gitEvidence"),
    ciEvidence: of("ciEvidence"),
    terminalEvidence: of("terminalEvidence"),
    runtimePolicies: of("runtimePolicies"),
    providerCapabilities: of("providerCapabilities"),
    interruptedApprovals: of("interruptedApprovals"),
    memorySources: of("memorySources"),
    sourceObservations: of("sourceObservations"),
  };
}

/** Everything that leaves this function was cleared of secrets, whatever field it came from. */
const withoutSecrets = <T>(value: T): T => redactDeep(value);

/**
 * Writes the difference between the loaded state and the changed one, and nothing else. The state
 * must already be free of secrets, so that what was checked and hashed is what gets stored.
 */
function persistRecords(context: WriteContext, baseline: Baseline): Set<string> {
  const { tx, state, projectId } = context;
  const touched = new Set<string>();
  let linksMoved = false;
  for (const collection of RECORDS) {
    const delivers =
      collection !== "t3Links" &&
      collection !== "handoffCheckpoints" &&
      collection !== "gitEvidence" &&
      collection !== "ciEvidence" &&
      collection !== "terminalEvidence" &&
      collection !== "runtimePolicies" &&
      collection !== "providerCapabilities" &&
      collection !== "interruptedApprovals" &&
      collection !== "memorySources" &&
      collection !== "sourceObservations";
    const known = new Map(baseline[collection]);
    const repository: EntityRepository<{ readonly id: string }> = tx[collection];
    for (const item of state[collection] ?? []) {
      const before = known.get(item.id);
      known.delete(item.id);
      if (before?.json === canonicalizeJson(item)) continue;
      // A reference to a session is not part of what a node delivers.
      if (delivers) touched.add("node" in item && item.node !== null ? item.node : item.id);
      linksMoved ||= collection === "t3Links";
      if (collection === "nodes" && before !== undefined) {
        const previousParent = field(JSON.parse(before.json), "parent");
        if (typeof previousParent === "string" && previousParent !== field(item, "parent")) {
          touched.add(previousParent);
        }
      }
      const written = repository.put({
        projectId,
        record: item,
        expectedRevision: before?.revision ?? null,
      });
      expectWritten(collection, item.id, written);
    }
    for (const [id, { revision, json }] of known) {
      const owner = field(JSON.parse(json), collection === "nodes" ? "parent" : "node");
      if (delivers && typeof owner === "string") touched.add(owner);
      linksMoved ||= collection === "t3Links";
      expectWritten(collection, id, repository.remove({ projectId, id }, revision));
    }
  }
  const edges = new Map(
    tx.dependencies.list({ projectId }).map((item) => [dependencyKey(item.record), item]),
  );
  for (const dependency of state.dependencies) {
    if (edges.delete(dependencyKey(dependency))) continue;
    const { from, to } = dependency;
    const written = tx.dependencies.put({ projectId, record: dependency, expectedRevision: null });
    expectWritten("dependencies", `${from}>${to}`, written);
  }
  for (const { record: gone, revision } of edges.values()) {
    const { from, to, source = "local" } = gone;
    const removed = tx.dependencies.remove({ projectId, from, to, source }, revision);
    expectWritten("dependencies", `${from}>${to}`, removed);
  }
  if (linksMoved) tx.refreshLinkState();
  return touched;
}

/** Every event of a write carries the session that made it, whatever the domain wrote there. */
function appendEvents(context: WriteContext): void {
  const { tx, state, projectId, authorization, session } = context;
  for (const event of state.events.toReversed()) {
    const signed = { ...event, by: authorization.authorship, account: session.subject };
    tx.events.append({ projectId }, withoutSecrets(signed));
  }
}

function remember({ tx, session, now, ...call }: WriteContext, response: unknown): void {
  tx.idempotency.record({
    projectId: call.projectId,
    subject: session.subject,
    operation: operationOf(call),
    key: call.idempotencyKey,
    requestHash: call.requestHash,
    result: canonicalizeJson(response),
    recordedAt: now,
  });
}

const keyOf = (call: Call): IdempotencyKey => ({
  projectId: call.projectId,
  subject: call.session.subject,
  operation: operationOf(call),
  key: call.idempotencyKey,
});

const keyTaken = (tx: HermesStoreTransaction, { idempotencyKey }: Call) =>
  conflicted("idempotency", idempotencyKey, null, tx.project()?.revision ?? null);

/**
 * Marks the retry record of a message that T3 accepted and that Hermes could not record in time.
 * There is no answer to repeat, and sending again would put a second message in the thread.
 */
const RECONCILED_ACCEPTED = "__hermesReconciledAccepted";

function replayOf(
  tx: HermesStoreTransaction,
  call: Call,
): { readonly response: unknown; readonly lineageId: string } | undefined {
  const known = tx.idempotency.find(keyOf(call));
  if (known === null) return undefined;
  if (known.requestHash !== call.requestHash) throw keyTaken(tx, call);
  const response: unknown = JSON.parse(known.result);
  if (field(response, RECONCILED_ACCEPTED) === true) throw keyTaken(tx, call);
  return { response, lineageId: known.lineageId };
}

interface ExistingInput {
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly lineageId: string;
  readonly expectedRevision: number;
}

/**
 * Admits a write to an existing project, or returns the answer it already received. A replay is
 * found before the record is checked, because a repeated verdict or deletion no longer has the
 * record state it was first allowed on.
 */
function admit(tx: HermesStoreTransaction, call: Call, input: ExistingInput) {
  const { projectId, method } = call;
  const project = tx.project();
  if (project === null) {
    const replay = method === "projectsDelete" ? replayOf(tx, call) : undefined;
    if (replay?.lineageId === input.lineageId) return { replay: replay.response };
    throw notFound("projects", projectId);
  }
  if (input.lineageId !== project.lineageId) {
    throw new HermesLineageError({
      projectId,
      expectedLineageId: redact(input.lineageId),
      currentLineageId: project.lineageId,
    });
  }
  const replay = replayOf(tx, call);
  if (replay !== undefined) return { replay: replay.response };
  if (input.expectedRevision !== project.revision) {
    throw conflicted("projects", projectId, input.expectedRevision, project.revision);
  }
  return { project };
}

const project = (stored: StoredProject) => ({
  revision: stored.revision,
  record: stored.record,
  lineageId: stored.lineageId,
  linkState: stored.linkState,
});

const EVENTS_PAGE = 100;

type BriefingSelection = Pick<
  Input<"contextPreview">,
  "profile" | "scope" | "allowedCategories" | "maxChars"
>;

/** Compiles from what is stored now. No caller can hand in a text. */
function compileBriefing(
  call: Operating,
  tx: HermesStoreTransaction,
  { record: stored }: StoredProject,
  { profile, scope, allowedCategories, maxChars }: BriefingSelection,
  nowMs: number,
): GovernedBriefing {
  const state = loadBriefingState(tx, stored, allowedCategories.includes("history"));
  const nodes = scope.type === "node" ? [...scope.ids] : [];
  for (const id of nodes) requireRecord("nodes", state.nodes, id);
  try {
    return compileGovernedBriefing(state, {
      p: stored.id,
      scope: scope.type === "node" ? { type: "node", ids: nodes } : { type: "project" },
      now: nowMs,
      profile,
      allowedCategories,
      maxChars,
      sha256: digest.sha256Hex,
    });
  } catch (cause) {
    if (!(cause instanceof BriefingRefusedError)) throw invalid(call);
    throw new HermesValidationError({ operation: operationOf(call), reason: cause.reason });
  }
}

type Reconciled = ReturnType<typeof reconcileObservations>;

interface LiveHermesOptions {
  /** Only for tests: runs inside a restore, right before its event and its retry record. */
  readonly onBeforeRestoreAudit?: (() => void) | undefined;
  /** Reads an authorized source. Without it, every source is unavailable. */
  readonly readSource?: ReadMemorySource | undefined;
  /** Checks the links of a restored project against their targets. */
  readonly reconcileLinks?: ReconcileLinks | undefined;
}

const noSourceReader: ReadMemorySource = () => ({
  status: "unavailable",
  reason: "source_reader_missing",
});

/** Nothing here can ask a target, so every link keeps the state in which it was last seen. */
const keepLinkState: ReconcileLinks = (link) => link.state;

/** The Hermes project service over its own database. */
export function makeLiveHermesService(
  database: HermesDatabase,
  repository: HermesRepository,
  clock: ClockPort,
  {
    reconcileLinks = keepLinkState,
    readSource = noSourceReader,
    onBeforeRestoreAudit,
  }: LiveHermesOptions = {},
): HermesService["Service"] {
  const beginCall = (
    method: WriteMethod,
    session: HermesSession,
    input: { readonly projectId: string; readonly idempotencyKey: string },
  ): Call => {
    const { projectId, idempotencyKey } = input;
    assertCleanIdentifiers({ method }, input);
    const now = clock.nowIso();
    const nowMs = clock.nowMs();
    return {
      method,
      session,
      projectId,
      idempotencyKey,
      requestHash: domain({ method }, () => {
        assertRecord({ id: projectId });
        return digest.sha256Hex(canonicalizeJson(input));
      }),
      deps: { ids, clock: { nowIso: () => now, nowMs: () => nowMs } },
      now,
    };
  };

  /** The sends on their way, by key, with their project. A stored one without a key outlived a crash. */
  const inFlightDispatches = new Map<string, string>();
  const flightKey = ({ projectId, subject, operation, key }: IdempotencyKey) =>
    canonicalizeJson({ projectId, subject, operation, key });
  const flightOf = (call: Call) => flightKey(keyOf(call));
  /** Number of active reconciliations observing T3; `dispatchGeneration` is retained only while > 0. */
  let activeReconciliations = 0;
  let nextDispatchGeneration = 0;
  /** Grows whenever a send starts or ends during an active reconciliation, so stale answers are recognized. */
  const dispatchGeneration = new Map<string, number>();
  const generationOf = (fKey: string) => dispatchGeneration.get(fKey) ?? 0;
  const bumpDispatchGeneration = (fKey: string): void => {
    if (activeReconciliations > 0) {
      nextDispatchGeneration += 1;
      dispatchGeneration.set(fKey, nextDispatchGeneration);
    } else {
      dispatchGeneration.delete(fKey);
    }
  };

  /** Without its project, a message that was sent could no longer be recorded. */
  const refuseWhileDispatching = (
    tx: HermesStoreTransaction,
    { projectId, expectedRevision }: ExistingInput,
  ): void => {
    const active = [...inFlightDispatches.values()].includes(projectId);
    if (!active && !tx.briefingDispatches.hasAny()) return;
    throw conflicted("projects", projectId, expectedRevision, tx.project()?.revision ?? null);
  };

  const createProject = (session: HermesSession, input: Input<"projectsCreate">): unknown => {
    const call = beginCall("projectsCreate", session, input);
    const { projectId, now } = call;
    return repository.withTransaction({ projectId }, (tx) => {
      const authorization = authorizeRecord(call, input, undefined);
      const replay = replayOf(tx, call);
      if (replay !== undefined) return replay.response;
      const existing = tx.project();
      if (existing !== null) throw conflicted("projects", projectId, null, existing.revision);
      const record: Project = {
        type: "Projeto",
        description: "",
        color: "#64748b",
        code: "",
        team: [],
        ...copy<Pick<Project, "name">>(input.data),
        id: projectId,
        origin: "local",
      };
      const context: WriteContext = { ...call, tx, state: emptyState(record), authorization };
      tx.authorize(authorization);
      const written = tx.projects.put({
        projectId,
        record: withoutSecrets(record),
        expectedRevision: null,
      });
      expectWritten("projects", projectId, written);
      const created = tx.project();
      if (created === null) throw notFound("projects", projectId);
      if (input.lineageId !== undefined && input.lineageId !== created.lineageId) {
        throw new HermesLineageError({
          projectId,
          expectedLineageId: redact(input.lineageId),
          currentLineageId: created.lineageId,
        });
      }
      const capability = {
        id: ids.nextId("cap"),
        p: projectId,
        provider: "local",
        capability: "thread_dispatch",
        status: "homologated" as const,
        observedAt: now,
        by: authorization.authorship,
        account: session.subject,
      };
      expectWritten(
        "providerCapabilities",
        capability.id,
        tx.providerCapabilities.put({
          projectId,
          record: capability,
          expectedRevision: null,
        }),
      );
      log(context, `Projeto criado · ${record.name}`, { date: now });
      appendEvents(context);
      const { revision, lineageId } = created;
      const response = { revision, projectId, lineageId, record: created.record };
      remember(context, response);
      return response;
    });
  };

  const writeExisting = <Method extends keyof typeof HANDLERS>(
    method: Method,
    session: HermesSession,
    input: Input<Method> & ExistingInput,
    capture?: T4Capture,
    reading?: SourceReading,
  ): unknown => {
    const call = beginCall(method, session, input);
    const { projectId } = call;
    const handler = HANDLERS[method] as unknown as WriteHandler<Method>;
    return repository.withTransaction({ projectId }, (tx) => {
      const admitted = admit(tx, call, input);
      if (admitted.project === undefined) return admitted.replay;
      if (method === "projectsDelete") refuseWhileDispatching(tx, input);
      const { record: stored, lineageId } = admitted.project;
      const baseline = baselineOf(tx, projectId);
      const state = loadState(tx, stored);
      const current = handler.current?.({ ...call, tx, state }, input);
      const authorization = authorizeRecord(call, input, current && { ...current });
      const loaded: WriteContext = { ...call, tx, state, authorization, reading };
      tx.authorize(authorization);
      if (capture !== undefined) applyT4Capture(loaded, capture);
      const answer = handler.apply(loaded, input);
      // Everything below checks, hashes, and stores this one copy, which holds no secrets.
      const context: WriteContext = { ...loaded, state: withoutSecrets(state) };
      const [changed] = context.state.projects;
      if (changed !== undefined) checkState(context);

      const revision = tx.nextRevision();
      if (changed !== undefined) {
        expectWritten(
          "projects",
          projectId,
          tx.projects.put({ projectId, record: changed, expectedRevision: revision }),
        );
        recordDeliveries(context, persistRecords(context, baseline));
      }
      appendEvents(context);
      const response = {
        revision,
        projectId,
        lineageId,
        ...(answer === undefined ? {} : { record: withoutSecrets(answer) }),
      };
      remember(context, response);
      if (changed === undefined) {
        const removed = tx.projects.remove({ projectId, id: projectId }, revision);
        expectWritten("projects", projectId, removed);
      }
      return response;
    });
  };

  /** Reads the files before the write begins, and only after the session and the source allow it. */
  const observeSource = (session: HermesSession, input: Input<"memorySourcesObserve">): unknown => {
    const call = beginCall("memorySourcesObserve", session, input);
    const { projectId } = call;
    const asked = repository.read({ projectId }, (tx) => {
      if (admit(tx, call, input).project === undefined) return undefined;
      const stored = tx.memorySources.get({ projectId, id: input.id });
      if (stored === null) throw notFound("memorySources", input.id);
      authorizeRecord(call, input, { ...stored.record });
      requireAuthorizedSource(call, stored.record);
      const { vault, scope, observation } = stored.record;
      const last =
        observation === undefined
          ? null
          : tx.sourceObservations.get({ projectId, id: observation });
      return { vault, scope, known: last?.record.items.map(({ path }) => path) ?? [] };
    });
    const reading = asked && readSource(asked);
    return writeExisting("memorySourcesObserve", session, input, undefined, reading);
  };

  /** Writes the event and the retry record of a backup or a restore, in the given transaction. */
  const recordBackupAct = <T>(
    tx: HermesStoreTransaction,
    call: Call,
    input: unknown,
    title: string,
    respond: (revision: number) => T,
  ): T => {
    const stored = tx.project();
    if (stored === null) throw notFound("projects", call.projectId);
    const authorization = authorizeRecord(call, input, { ...stored.record });
    tx.authorize(authorization);
    const context: WriteContext = {
      ...call,
      tx,
      state: emptyState(stored.record),
      authorization,
    };
    log(context, title);
    const response = respond(tx.nextRevision());
    appendEvents(context);
    remember(context, response);
    return response;
  };

  const admitBackupAct = (call: Call, input: ExistingInput) =>
    repository.withTransaction({ projectId: call.projectId }, (tx) => {
      const admitted = admit(tx, call, input);
      if (admitted.project !== undefined) {
        if (call.method === "backupRestore") refuseWhileDispatching(tx, input);
        authorizeRecord(call, input, { ...admitted.project.record });
      }
      return admitted;
    });

  const backupRefused = (call: Call, problems: ReadonlyArray<string>) =>
    new HermesUnavailableError({
      operation: operationOf(call),
      reason: `backup_refused: ${problems.join(", ")}`,
    });

  /** The operator has to know that a passphrase is missing, so a refusal keeps its reason. */
  const refusingBackup = <T>(call: Call, work: () => T): T => {
    try {
      return work();
    } catch (cause) {
      throw isInvalidBackup(cause) ? backupRefused(call, cause.problems) : cause;
    }
  };

  const createBackup = (session: HermesSession, input: Input<"backupCreate">): unknown => {
    const call = beginCall("backupCreate", session, input);
    const admitted = admitBackupAct(call, input);
    if (admitted.project === undefined) return admitted.replay;
    const manifest = refusingBackup(call, () =>
      database.createBackup(call.projectId, ids.nextId("bkp"), call.now),
    );
    const title = `Backup criado · ${manifest.backupId}`;
    // A copy of the file cannot be made inside a transaction, so it is recorded once it exists.
    return repository.withTransaction({ projectId: call.projectId }, (tx) =>
      recordBackupAct(tx, call, input, title, () => manifest),
    );
  };

  const verifiedBackup = (projectId: string, backupId: string) => {
    let verification: ReturnType<HermesDatabase["verifyBackup"]>;
    try {
      verification = database.verifyBackup(projectId, backupId);
    } catch (cause) {
      throw isMissingBackup(cause) ? notFound("backups", backupId) : cause;
    }
    // The same answer as for one that does not exist.
    if (verification.manifest.projectId !== projectId) throw notFound("backups", backupId);
    return verification;
  };

  const restoreBackup = (session: HermesSession, input: Input<"backupRestore">): unknown => {
    const call = beginCall("backupRestore", session, input);
    const { projectId, now } = call;
    const { backupId } = input;
    const admitted = admitBackupAct(call, input);
    if (admitted.project === undefined) return admitted.replay;
    const { valid, problems } = verifiedBackup(projectId, backupId);
    if (!valid) throw backupRefused(call, problems);
    const title = `Backup restaurado · ${backupId}`;
    const audit: Parameters<HermesDatabase["restoreBackupInPlace"]>[4] = {
      onBeforeAudit: onBeforeRestoreAudit,
      // The restored project has a new lineage and no retry keys, so this entry starts them again.
      record: (report) =>
        repository.joinTransaction({ projectId }, (tx) =>
          recordBackupAct(tx, call, input, title, (revision) => ({
            ...report,
            revision,
            records: { ...report.records, events: (report.records.events ?? 0) + 1 },
          })),
        ),
    };
    return refusingBackup(call, () =>
      database.restoreBackupInPlace(projectId, backupId, now, reconcileLinks, audit),
    );
  };

  type SendInput = Input<"contextSend">;
  /** A send that nothing refuses any more, with everything that will be recorded about it. */
  interface DraftedSend {
    readonly context: WriteContext;
    readonly manifest: BriefingManifest;
    readonly text: string;
  }

  const sendContext = (
    tx: HermesStoreTransaction,
    call: Call,
    input: SendInput,
    { record: stored }: StoredProject,
  ): WriteContext => {
    const authorization = authorizeRecord(call, input, { ...stored });
    return { ...call, tx, state: emptyState(stored), authorization };
  };

  /** Finds the answer, or the unfinished send, that this request already has. */
  const admitSend = (tx: HermesStoreTransaction, call: Call, input: SendInput) => {
    const pending = tx.briefingDispatches.find(keyOf(call));
    const stored = tx.project();
    if (pending === null || stored === null) return admit(tx, call, input);
    if (pending.requestHash !== call.requestHash) throw keyTaken(tx, call);
    if (inFlightDispatches.has(flightOf(call))) throw keyTaken(tx, call);
    // It was admitted before the crash, and the project may have moved on since.
    return { project: stored, pending };
  };

  /** Everything that can refuse a send, before anything leaves the server. */
  const draftSend = (
    context: WriteContext,
    input: SendInput,
    stored: StoredProject,
    at: string,
  ): DraftedSend => {
    const { tx, projectId, session, now, authorization } = context;
    const briefing = compileBriefing(context, tx, stored, input, Date.parse(at));
    // The person consented to one text. Any other one needs a new preview and a new consent.
    if (briefing.presentedSha256 !== input.consentSha256) {
      throw conflicted("briefing", projectId, input.expectedRevision, stored.revision);
    }
    const { presentedMarkdown, notices: _notices, candidates: _candidates, ...facts } = briefing;
    const { target } = input;
    const manifest = withoutSecrets<BriefingManifest>({
      ...facts,
      id: ids.nextId("brf"),
      p: projectId,
      at: now,
      by: authorization.authorship,
      account: session.subject,
      target,
      authorizedSha256: input.consentSha256,
      sentSha256: digest.sha256Hex(presentedMarkdown),
      receivedStatus: "unverified",
    });
    const destination = target.kind === "t3_thread" ? `Conversa ${target.threadId}` : "Exportação";
    log(context, `Briefing enviado · ${manifest.id}`, {
      entity: manifest.id,
      after: `SHA-256 ${manifest.sentSha256}`,
      reason: `${destination}, recebimento não verificado`,
    });
    // Checked before the dispatch, because a message that was sent must never go unrecorded.
    const { events } = context.state;
    refuseSecrets(context, findResidualSecretsDeep({ manifest, events }));
    return { context, manifest, text: presentedMarkdown };
  };

  /** Records a send: its manifest, its event, and its retry answer, or nothing. */
  const recordSend = (tx: HermesStoreTransaction, draft: DraftedSend): unknown => {
    const { manifest } = draft;
    const context: WriteContext = { ...draft.context, tx };
    const { projectId, authorization } = context;
    const stored = tx.project();
    if (stored === null) throw notFound("projects", projectId);
    tx.authorize(authorization);
    const revision = tx.nextRevision();
    // The lineage may have changed during the dispatch, and the message was sent all the same.
    const response = { revision, projectId, lineageId: stored.lineageId, record: manifest };
    const { events } = context.state;
    refuseSecrets(context, findResidualSecretsDeep({ manifest, events, response }));
    const written = tx.briefingManifests.put({
      projectId,
      record: manifest,
      expectedRevision: null,
    });
    expectWritten("briefingManifests", manifest.id, written);
    appendEvents(context);
    remember(context, response);
    return response;
  };

  /** One transaction, so nothing can change between the consent and the record. */
  const exportBriefing = (session: HermesSession, input: SendInput): unknown => {
    const call = beginCall("contextSend", session, input);
    return repository.withTransaction({ projectId: call.projectId }, (tx) => {
      const admitted = admitSend(tx, call, input);
      if (admitted.project === undefined) return admitted.replay;
      const context = sendContext(tx, call, input, admitted.project);
      return recordSend(tx, draftSend(context, input, admitted.project, call.now));
    });
  };

  /** Records that a resumed send can no longer compile; its reservation stays for reconciliation. */
  const recordUnconfirmedSend = (context: WriteContext, { consentSha256 }: SendInput): void => {
    const { tx, authorization } = context;
    tx.authorize(authorization);
    context.state.events = [];
    log(context, "Briefing sem confirmação de envio", {
      after: `SHA-256 ${consentSha256}`,
      reason: "O projeto mudou antes que o envio interrompido fosse confirmado",
    });
    tx.nextRevision();
    appendEvents(context);
  };

  /** Stores that a message is about to leave, so not even a crash can hide that it may have. */
  const reserveSend = (session: HermesSession, input: SendInput) => {
    const call = beginCall("contextSend", session, input);
    const { projectId, requestHash, now, idempotencyKey } = call;
    const reserved = repository.withTransaction({ projectId }, (tx) => {
      const admitted = admitSend(tx, call, input);
      if (admitted.project === undefined) return { replay: admitted.replay };
      const { project: stored } = admitted;
      const pending = "pending" in admitted ? admitted.pending : undefined;
      const context = sendContext(tx, call, input, stored);
      let draft: DraftedSend;
      try {
        // The next actions depend on the date, so a resumed send compiles for its first one.
        draft = draftSend(context, input, stored, pending?.createdAt ?? now);
      } catch (cause) {
        if (pending === undefined || !isWriteFailure(cause)) throw cause;
        recordUnconfirmedSend(context, input);
        return { refusal: cause };
      }
      if (pending !== undefined) return { draft, dispatchKey: pending.dispatchKey, resumed: true };
      const { lineageId } = input;
      const { sentSha256 } = draft.manifest;
      const dispatchKey = digest.sha256Hex(
        canonicalizeJson([
          projectId,
          lineageId,
          session.subject,
          idempotencyKey,
          requestHash,
          sentSha256,
        ]),
      );
      tx.authorize(context.authorization);
      tx.briefingDispatches.reserve({
        ...keyOf(call),
        requestHash,
        dispatchKey,
        lineageId,
        createdAt: now,
      });
      return { draft, dispatchKey, resumed: false };
    });
    // Thrown out here, so that what the refusal recorded is not rolled back.
    if (reserved.refusal !== undefined) throw reserved.refusal;
    if (reserved.draft !== undefined) {
      bumpDispatchGeneration(flightOf(call));
      inFlightDispatches.set(flightOf(call), projectId);
    }
    return reserved;
  };

  /** Ends a send that was reserved, together with whatever `work` records about it. */
  const settleSend = <T>({ context }: DraftedSend, work: (tx: HermesStoreTransaction) => T): T =>
    repository.withTransaction({ projectId: context.projectId }, (tx) => {
      const result = work(tx);
      tx.authorize(context.authorization);
      tx.briefingDispatches.release(keyOf(context));
      return result;
    });

  const readProject = <T>(
    projectId: string,
    work: (tx: HermesStoreTransaction, stored: StoredProject) => T,
  ): T =>
    repository.read({ projectId }, (tx) => {
      const stored = tx.project();
      if (stored === null) throw notFound("projects", projectId);
      return work(tx, stored);
    });

  /** Fails with what the contract declares. Anything else is logged and reported as storage. */
  const attempt = <Value, Failure>(
    method: HermesMethod,
    isExpected: (cause: unknown) => cause is Failure,
    work: () => Value,
  ): Effect.Effect<Value, Failure | HermesUnavailableError> =>
    Effect.suspend((): Effect.Effect<Value, Failure | HermesUnavailableError> => {
      try {
        return Effect.succeed(work());
      } catch (cause) {
        if (isExpected(cause)) return Effect.fail(cause);
        const operation = HERMES_WS_METHODS[method];
        return Effect.logError("A Hermes operation failed in storage", {
          operation,
          error: describeHermesFailure(cause),
        }).pipe(
          Effect.andThen(
            Effect.fail(new HermesUnavailableError({ operation, reason: "storage_failed" })),
          ),
        );
      }
    });

  const read =
    <Method extends ReadMethod>(method: Method, work: (input: Input<Method>) => unknown) =>
    (session: HermesSession, input: Input<Method>) =>
      authorizeCall(method, session, input).pipe(
        Effect.andThen(
          attempt(method, isReadFailure, () => {
            assertCleanIdentifiers({ method }, input);
            return output(method, work(input));
          }),
        ),
      );
  const write =
    <Method extends WriteMethod>(
      method: Method,
      work: (session: HermesSession, input: Input<Method>) => unknown,
    ) =>
    (session: HermesSession, input: Input<Method>) =>
      authorizeCall(method, session, input).pipe(
        Effect.andThen(attempt(method, isWriteFailure, () => output(method, work(session, input)))),
      );
  const existing = <Method extends keyof typeof HANDLERS>(method: Method) =>
    write(method, (session, input) =>
      writeExisting(method, session, input as Input<Method> & ExistingInput),
    );

  const sendToThread = Effect.fn("HermesService.sendToThread")(function* (
    session: HermesSession,
    input: SendInput,
    threadId: string,
    dispatchToThread: DispatchToThread,
  ) {
    const operation = HERMES_WS_METHODS.contextSend;
    const reserved = yield* attempt("contextSend", isWriteFailure, () =>
      reserveSend(session, input),
    );
    if (reserved.draft === undefined) return output("contextSend", reserved.replay);
    const { draft, dispatchKey, resumed } = reserved;
    // A fresh send that failed before leaving can be released; a resumed one stays until reconciled.
    const release = resumed
      ? Effect.void
      : attempt("contextSend", isWriteFailure, () => settleSend(draft, () => undefined));
    const record = attempt("contextSend", isWriteFailure, () =>
      output(
        "contextSend",
        settleSend(draft, (tx) => recordSend(tx, draft)),
      ),
    );
    return yield* Effect.suspend(() =>
      dispatchToThread({ threadId, dispatchKey, text: draft.text }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("A Hermes briefing did not reach its thread", {
          operation,
          error: failureTag(cause),
        }).pipe(
          Effect.andThen(release),
          Effect.andThen(
            Effect.fail(
              new HermesUnavailableError({ operation, reason: "thread_dispatch_failed" }),
            ),
          ),
        ),
      ),
      Effect.andThen(record),
      Effect.ensuring(
        Effect.sync(() => {
          const fKey = flightOf(draft.context);
          bumpDispatchGeneration(fKey);
          inFlightDispatches.delete(fKey);
        }),
      ),
    );
  });

  const contextSend: HermesService["Service"]["contextSend"] = Effect.fn(
    "HermesService.contextSend",
  )(function* (session, input, dispatchToThread, observeT4) {
    const operation = HERMES_WS_METHODS.contextSend;
    yield* authorizeCall("contextSend", session, input);
    const { target } = input;
    if (target.kind === "governed_export") {
      return yield* attempt("contextSend", isWriteFailure, () =>
        output("contextSend", exportBriefing(session, input)),
      );
    }
    if (dispatchToThread === undefined) {
      return yield* new HermesUnavailableError({ operation, reason: "thread_dispatch_missing" });
    }
    if (observeT4 === undefined) {
      return yield* new HermesUnavailableError({ operation, reason: "capability_not_homologated" });
    }
    const facts = yield* observeT4.thread(target.threadId);
    if (facts === null || !facts.available) {
      return yield* new HermesUnavailableError({ operation, reason: "thread_unavailable" });
    }
    if (!decisionRuntimeAllowed(facts.runtimeMode, observeT4.managedCeiling)) {
      return yield* new HermesUnavailableError({ operation, reason: "runtime_mode_refused" });
    }
    const allowed = yield* attempt("contextSend", isWriteFailure, () =>
      repository.read({ projectId: input.projectId }, (tx) =>
        sensitiveOperationAllowed(
          tx.providerCapabilities.list({ projectId: input.projectId }).map(({ record }) => record),
          "thread_dispatch",
          facts.provider ?? "unknown",
        ),
      ),
    );
    if (!allowed) {
      return yield* new HermesUnavailableError({ operation, reason: "capability_not_homologated" });
    }
    // A client that leaves halfway must not hide a message that was already sent.
    return yield* Effect.uninterruptible(
      sendToThread(session, input, target.threadId, dispatchToThread),
    );
  });

  type ReconcileInput = Input<"linksReconcile">;
  interface OpenDispatch {
    readonly pending: PendingDispatch;
    /** The generation of its send when it was read, before T3 was asked. */
    readonly generation: number;
  }
  interface AskedDispatch extends OpenDispatch {
    readonly outcome: BriefingReceipt;
  }

  /** What has to be asked, read before anything is asked: T3 may take long to answer. */
  const beginReconciliation = (session: HermesSession, input: ReconcileInput) => {
    const call = beginCall("linksReconcile", session, input);
    const { projectId } = call;
    return repository.read({ projectId }, (tx) => {
      const admitted = admit(tx, call, input);
      if (admitted.project === undefined) return { replay: admitted.replay };
      return {
        call,
        links: tx.t3Links.list({ projectId }).map(({ record: stored }) => stored),
        dispatches: tx.briefingDispatches
          .list()
          .filter((pending) => !inFlightDispatches.has(flightKey(pending)))
          .map((pending): OpenDispatch => ({
            pending,
            generation: generationOf(flightKey(pending)),
          })),
      };
    });
  };

  /** Ends the reservations that T3 decided about. Without an answer, a reservation stays. */
  const settleDispatches = (
    context: WriteContext,
    asked: ReadonlyArray<AskedDispatch>,
  ): ReadonlyArray<AskedDispatch> => {
    const { briefingDispatches, idempotency } = context.tx;
    // It may have been resumed, or even finished, while T3 was asked. The answer is stale then.
    const stillPending = asked.filter(
      ({ pending }) => briefingDispatches.find(pending)?.dispatchKey === pending.dispatchKey,
    );
    const isCurrent = ({ pending, generation }: OpenDispatch): boolean => {
      const fKey = flightKey(pending);
      return !inFlightDispatches.has(fKey) && generationOf(fKey) === generation;
    };
    const settled = stillPending.map((item): AskedDispatch =>
      isCurrent(item) ? item : { ...item, outcome: "unavailable" },
    );
    for (const { pending, outcome } of settled) {
      if (outcome === "unavailable") continue;
      const shown = pending.dispatchKey.slice(0, 12);
      if (outcome === "accepted") {
        log(context, `Briefing reconciliado com recibo do orquestrador · ${shown}`, {
          reason: "O T3 aceitou a mensagem, e o recebimento não foi verificado",
        });
        // The message is in the thread, so its key must never send another one.
        const { projectId, subject, operation, key, requestHash, dispatchKey } = pending;
        idempotency.record({
          projectId,
          subject,
          operation,
          key,
          requestHash,
          recordedAt: context.now,
          result: canonicalizeJson({
            [RECONCILED_ACCEPTED]: true,
            dispatchKey,
            reconciledAt: context.now,
            receivedStatus: "unverified",
          }),
        });
      } else {
        log(context, `Reserva de briefing interrompido liberada · ${shown}`, {
          reason: "O T3 não tem recibo desta mensagem",
        });
      }
      briefingDispatches.release(pending);
    }
    return settled;
  };

  const recordFindings = (
    context: WriteContext,
    { changedLinks, newExternalChildRuns, newUngovernedHandoffs }: Reconciled,
  ): void => {
    for (const { link, previousState } of changedLinks) {
      if (link.state === previousState) continue;
      log(context, `Vínculo T3 reconciliado · ${link.externalId}`, {
        nature: "external_change",
        source: "T3 Code",
        node: link.node,
        entity: link.id,
        before: previousState,
        after: link.state,
      });
    }
    for (const { key, runId, parentThreadId } of newExternalChildRuns) {
      log(context, `Execução filha externa detectada · ${runId}`, {
        nature: "external_change",
        source: "T3 Code",
        entity: key,
        reason: `Iniciada na conversa ${parentThreadId}, sem vínculo no Hermes`,
      });
    }
    for (const { key, fromThreadId, toThreadId } of newUngovernedHandoffs) {
      log(context, `Handoff não governado detectado · ${fromThreadId}`, {
        nature: "external_change",
        source: "T3 Code",
        entity: key,
        reason: `O contexto foi para ${toThreadId} sem registro no Hermes`,
      });
    }
  };

  const stampObserved = <T extends { by: string; account: string }>(
    record: T,
    context: WriteContext,
  ): T => ({
    ...record,
    by: context.authorization.authorship,
    account: context.session.subject,
  });

  const mergeObserved = <T extends { id: string; by: string; account: string }>(
    current: Array<T> | undefined,
    incoming: ReadonlyArray<Omit<T, "id" | "p" | "by" | "account">>,
    match: (left: T, right: Omit<T, "id" | "p" | "by" | "account">) => boolean,
    prefix: string,
    context: WriteContext,
  ): Array<T> => {
    const next = [...(current ?? [])];
    const observationFacts = (value: object) => {
      const {
        id: _id,
        p: _p,
        by: _by,
        account: _account,
        observedAt: _observedAt,
        at: _at,
        ...facts
      } = value as Record<string, unknown>;
      return canonicalizeJson(facts);
    };
    for (const item of incoming) {
      const index = next.findIndex((known) => match(known, item));
      if (
        index >= 0 &&
        observationFacts(next[index]!) === observationFacts({ ...next[index], ...item })
      ) {
        continue;
      }
      const record = stampObserved(
        {
          ...(index >= 0 ? next[index] : {}),
          ...item,
          id: index >= 0 ? next[index]!.id : ids.nextId(prefix),
          p: context.projectId,
          by: "",
          account: "",
        } as unknown as T,
        context,
      );
      if (index >= 0) next[index] = record;
      else next.push(record);
    }
    return next;
  };

  const applyT4Capture = (context: WriteContext, capture: T4Capture): boolean => {
    const before = canonicalizeJson({
      git: context.state.gitEvidence ?? [],
      ci: context.state.ciEvidence ?? [],
      terminals: context.state.terminalEvidence ?? [],
      policies: context.state.runtimePolicies ?? [],
      capabilities: context.state.providerCapabilities ?? [],
    });
    const previousGit = context.state.gitEvidence ?? [];
    context.state.gitEvidence = mergeObserved<GitEvidence>(
      context.state.gitEvidence,
      capture.git.map((item) => {
        const known = previousGit.find(
          (entry) => entry.worktreePath === item.worktreePath && entry.node === item.node,
        );
        if (known !== undefined && item.readable === false) {
          return {
            ...item,
            ...(known.headSha === undefined ? {} : { headSha: known.headSha }),
            sourceRef: known.sourceRef,
            verification: known.verification,
          };
        }
        if (
          known?.headSha !== undefined &&
          item.headSha !== undefined &&
          known.headSha !== item.headSha
        ) {
          return { ...item, sourceRef: "git-sha-diverged", verification: "declared" as const };
        }
        return item;
      }),
      (left, right) => left.worktreePath === right.worktreePath && left.node === right.node,
      "gev",
      context,
    );
    context.state.ciEvidence = mergeObserved<CiEvidence>(
      context.state.ciEvidence,
      capture.ci,
      (left, right) =>
        left.runId === right.runId &&
        left.node === right.node &&
        left.sourceRef === right.sourceRef,
      "cev",
      context,
    );
    context.state.terminalEvidence = mergeObserved<TerminalEvidence>(
      context.state.terminalEvidence,
      capture.terminals,
      (left, right) =>
        left.terminalId === right.terminalId &&
        (left.threadId !== undefined && right.threadId !== undefined
          ? left.threadId === right.threadId
          : left.node === right.node),
      "tev",
      context,
    );
    context.state.runtimePolicies = mergeObserved<RuntimePolicy>(
      context.state.runtimePolicies,
      capture.policies,
      (left, right) => left.threadId === right.threadId,
      "rtp",
      context,
    );
    const kept = (context.state.providerCapabilities ?? []).filter(
      (item) => item.provider === "local" && item.capability === "thread_dispatch",
    );
    context.state.providerCapabilities = [
      ...kept,
      ...mergeObserved<ProviderCapability>(
        (context.state.providerCapabilities ?? []).filter(
          (item) => !(item.provider === "local" && item.capability === "thread_dispatch"),
        ),
        capture.capabilities,
        (left, right) => left.provider === right.provider && left.capability === right.capability,
        "cap",
        context,
      ),
    ];
    const after = canonicalizeJson({
      git: context.state.gitEvidence ?? [],
      ci: context.state.ciEvidence ?? [],
      terminals: context.state.terminalEvidence ?? [],
      policies: context.state.runtimePolicies ?? [],
      capabilities: context.state.providerCapabilities ?? [],
    });
    return before !== after;
  };

  /**
   * Writes only links, events, settled reservations, and which handoff each checkpoint governs.
   * Nothing moves when nothing changed.
   */
  const finishReconciliation = (
    call: Call,
    input: ReconcileInput,
    observations: T3Observations,
    asked: ReadonlyArray<AskedDispatch>,
    capture: T4Capture,
  ): unknown => {
    const { projectId, now } = call;
    return repository.withTransaction({ projectId }, (tx) => {
      const admitted = admit(tx, call, input);
      if (admitted.project === undefined) return admitted.replay;
      const { record: stored, lineageId } = admitted.project;
      const authorization = authorizeRecord(call, input, { ...stored });
      tx.authorize(authorization);
      const baseline = baselineOf(tx, projectId);
      const context: WriteContext = { ...call, tx, state: loadState(tx, stored), authorization };
      const cursor = { projectId, afterSequence: 0, limit: Number.MAX_SAFE_INTEGER };
      const found = reconcileObservations({
        links: t3Links(context),
        checkpoints: checkpoints(context),
        observations,
        knownKeys: new Set(tx.events.list(cursor).flatMap(({ event }) => event.entity ?? [])),
        now,
      });
      context.state.t3Links = [...found.links];
      context.state.handoffCheckpoints = [...found.checkpoints];
      recordFindings(context, found);
      const captured = applyT4Capture(context, capture);
      const dispatches = settleDispatches(context, asked);
      const settled = dispatches.some(({ outcome }) => outcome !== "unavailable");
      const hasChanges = found.hasChanges || settled || captured;
      if (hasChanges) {
        const clean: WriteContext = { ...context, state: withoutSecrets(context.state) };
        checkState(clean);
        tx.nextRevision();
        persistRecords(clean, baseline);
        appendEvents(clean);
      }
      const current = tx.project();
      if (current === null) throw notFound("projects", projectId);
      const response = withoutSecrets({
        projectId,
        lineageId,
        revision: current.revision,
        linkState: current.linkState,
        hasChanges,
        changedLinks: found.changedLinks.map(({ link, previousState }) => ({
          record: link,
          previousState,
        })),
        externalChildRuns: found.externalChildRuns.map(({ key: _key, ...run }) => run),
        ungovernedHandoffs: found.ungovernedHandoffs.map(({ key: _key, ...handoff }) => handoff),
        dispatches: dispatches.map(({ pending, outcome }) => ({
          dispatchKey: pending.dispatchKey.slice(0, 12),
          outcome,
        })),
        graph: capture.graph,
      });
      remember(context, response);
      return response;
    });
  };

  const linksReconcile: HermesService["Service"]["linksReconcile"] = Effect.fn(
    "HermesService.linksReconcile",
  )(function* (session, input, observeT3, observeT4) {
    yield* authorizeCall("linksReconcile", session, input);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        activeReconciliations += 1;
      }),
      () =>
        Effect.gen(function* () {
          const begun = yield* attempt("linksReconcile", isWriteFailure, () =>
            beginReconciliation(session, input),
          );
          if (begun.call === undefined) return output("linksReconcile", begun.replay);
          const { call, links, dispatches } = begun;
          const observations =
            observeT3 === undefined ? NOTHING_SEEN : yield* observeT3.observe(links);
          const capture =
            observeT4 === undefined ? EMPTY_T4_CAPTURE : yield* observeT4.capture(links);
          const asked = yield* Effect.forEach(dispatches, ({ pending, generation }) =>
            (
              observeT3?.briefingReceipt(pending.dispatchKey) ??
              Effect.succeed<BriefingReceipt>("unavailable")
            ).pipe(Effect.map((outcome): AskedDispatch => ({ pending, generation, outcome }))),
          );
          return yield* attempt("linksReconcile", isWriteFailure, () =>
            output(
              "linksReconcile",
              finishReconciliation(call, input, observations, asked, capture),
            ),
          );
        }),
      () =>
        Effect.sync(() => {
          activeReconciliations -= 1;
          if (activeReconciliations === 0) dispatchGeneration.clear();
        }),
    );
  });

  return HermesService.of({
    projectsList: read("projectsList", () => ({
      projects: repository.listProjects().map(project),
    })),
    projectsGet: read("projectsGet", ({ projectId }) =>
      readProject(projectId, (_tx, stored) => project(stored)),
    ),
    roadmapGet: read("roadmapGet", ({ projectId }) =>
      readProject(projectId, (tx, stored) => {
        const scope = { projectId };
        const nodes = tx.nodes.list(scope);
        const state = { nodes: nodes.map(({ record: node }) => node) };
        const children = childIndex(state.nodes);
        const byId = nodeIndex(state.nodes);
        return {
          projectId,
          lineageId: stored.lineageId,
          revision: stored.revision,
          linkState: stored.linkState,
          project: stored.record,
          progress: progressOf(state, projectId, children, byId),
          nodes: nodes.map((node) => ({
            ...node,
            progress: progressOf(state, node.record.id, children, byId),
          })),
          dependencies: tx.dependencies.list(scope),
          milestones: tx.milestones.list(scope),
          approvals: tx.approvals.list(scope),
          decisions: tx.decisions.list(scope),
          evidence: tx.evidence.list(scope),
        };
      }),
    ),
    nodesGet: read("nodesGet", ({ projectId, id }) =>
      readProject(projectId, (tx) => {
        const node = tx.nodes.get({ projectId, id });
        if (node === null) throw notFound("nodes", id);
        const nodes = tx.nodes.list({ projectId }).map(({ record: item }) => item);
        return { ...node, progress: progressOf({ nodes }, id) };
      }),
    ),
    eventsList: read("eventsList", ({ projectId, cursor = "0", limit = EVENTS_PAGE }) =>
      readProject(projectId, (tx) => {
        const afterSequence = Number(cursor);
        if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(afterSequence)) {
          throw invalid({ method: "eventsList" });
        }
        const page = tx.events.list({ projectId, afterSequence, limit: limit + 1 });
        const shown = page.slice(0, limit);
        return {
          events: shown.map(({ event }) => event),
          nextCursor: page.length > limit ? String(shown.at(-1)?.sequence) : null,
        };
      }),
    ),
    snapshotsList: read("snapshotsList", ({ projectId }) =>
      readProject(projectId, (tx) => ({ snapshots: tx.snapshots.list({ projectId }) })),
    ),
    backupVerify: read("backupVerify", ({ projectId, backupId }) =>
      readProject(projectId, () => verifiedBackup(projectId, backupId)),
    ),
    contextPreview: read("contextPreview", ({ projectId, ...selection }) =>
      readProject(projectId, (tx, stored) => ({
        ...compileBriefing({ method: "contextPreview" }, tx, stored, selection, clock.nowMs()),
        projectId,
        lineageId: stored.lineageId,
        revision: stored.revision,
      })),
    ),
    contextManifests: read("contextManifests", ({ projectId }) =>
      readProject(projectId, (tx) => ({
        manifests: tx.briefingManifests.list({ projectId }).toReversed(),
      })),
    ),
    linksList: read("linksList", ({ projectId }) =>
      readProject(projectId, (tx) => ({ links: tx.t3Links.list({ projectId }) })),
    ),
    handoffsList: read("handoffsList", ({ projectId }) =>
      readProject(projectId, (tx) => ({
        handoffs: tx.handoffCheckpoints.list({ projectId }).toReversed(),
      })),
    ),
    fatigueGet: read("fatigueGet", ({ projectId }) =>
      readProject(projectId, (tx) => {
        const nodes = tx.nodes.list({ projectId }).map(({ record: node }) => node);
        const deliveries = nodes.map(
          ({ id }) => [id, tx.lineage.list({ projectId }, id).length] as const,
        );
        return computeReapprovalFatigue({ nodes }, new Map(deliveries));
      }),
    ),
    gitEvidenceList: read("gitEvidenceList", ({ projectId }) =>
      readProject(projectId, (tx) => ({ evidence: tx.gitEvidence.list({ projectId }) })),
    ),
    ciEvidenceList: read("ciEvidenceList", ({ projectId }) =>
      readProject(projectId, (tx) => ({ evidence: tx.ciEvidence.list({ projectId }) })),
    ),
    terminalEvidenceList: read("terminalEvidenceList", ({ projectId }) =>
      readProject(projectId, (tx) => ({ evidence: tx.terminalEvidence.list({ projectId }) })),
    ),
    runtimePolicyGet: read("runtimePolicyGet", ({ projectId }) =>
      readProject(projectId, (tx) => ({ policies: tx.runtimePolicies.list({ projectId }) })),
    ),
    capabilitiesList: read("capabilitiesList", ({ projectId }) =>
      readProject(projectId, (tx) => ({
        capabilities: tx.providerCapabilities.list({ projectId }),
      })),
    ),
    interruptedApprovalsList: read("interruptedApprovalsList", ({ projectId }) =>
      readProject(projectId, (tx) => ({
        approvals: tx.interruptedApprovals.list({ projectId }),
      })),
    ),
    memorySourcesList: read("memorySourcesList", ({ projectId, observation: id }) =>
      readProject(projectId, (tx) => {
        const sources = tx.memorySources.list({ projectId });
        const authorized = new Set(
          sources.flatMap(({ record: item }) => (item.state === "authorized" ? [item.id] : [])),
        );
        const asked = id === undefined ? undefined : tx.sourceObservations.get({ projectId, id });
        const observations = (
          asked === undefined ? latestObservations(tx, projectId) : asked === null ? [] : [asked]
        ).filter(({ record: item }) => authorized.has(item.source));
        // One of a revoked source gets the same answer as one that does not exist.
        if (id !== undefined && observations.length === 0) {
          throw notFound("sourceObservations", id);
        }
        return { sources, observations };
      }),
    ),
    projectsCreate: write("projectsCreate", createProject),
    projectsUpdate: existing("projectsUpdate"),
    projectsDelete: existing("projectsDelete"),
    nodesCreate: existing("nodesCreate"),
    nodesUpdate: existing("nodesUpdate"),
    nodesDelete: existing("nodesDelete"),
    dependenciesCreate: existing("dependenciesCreate"),
    dependenciesDelete: existing("dependenciesDelete"),
    milestonesCreate: existing("milestonesCreate"),
    milestonesUpdate: existing("milestonesUpdate"),
    milestonesDelete: existing("milestonesDelete"),
    approvalsCreate: existing("approvalsCreate"),
    approvalsDecide: Effect.fn("HermesService.approvalsDecide")(
      function* (session, input, _port, observeT4) {
        yield* authorizeCall("approvalsDecide", session, input);
        let capture: T4Capture | undefined;
        if (observeT4 !== undefined) {
          const links = repository.read({ projectId: input.projectId }, (tx) =>
            tx.t3Links.list({ projectId: input.projectId }).map(({ record }) => record),
          );
          capture = yield* observeT4.capture(links);
          for (const policy of capture.policies) {
            if (!decisionRuntimeAllowed(policy.observedMode, observeT4.managedCeiling)) {
              return yield* new HermesUnavailableError({
                operation: HERMES_WS_METHODS.approvalsDecide,
                reason: "runtime_mode_refused",
              });
            }
          }
        }
        return yield* attempt("approvalsDecide", isWriteFailure, () =>
          output(
            "approvalsDecide",
            writeExisting(
              "approvalsDecide",
              session,
              input as Input<"approvalsDecide"> & ExistingInput,
              capture,
            ),
          ),
        );
      },
    ),
    decisionsCreate: Effect.fn("HermesService.decisionsCreate")(
      function* (session, input, _port, observeT4) {
        yield* authorizeCall("decisionsCreate", session, input);
        let capture: T4Capture | undefined;
        if (observeT4 !== undefined) {
          const links = repository.read({ projectId: input.projectId }, (tx) =>
            tx.t3Links.list({ projectId: input.projectId }).map(({ record }) => record),
          );
          capture = yield* observeT4.capture(links);
          for (const policy of capture.policies) {
            if (!decisionRuntimeAllowed(policy.observedMode, observeT4.managedCeiling)) {
              return yield* new HermesUnavailableError({
                operation: HERMES_WS_METHODS.decisionsCreate,
                reason: "runtime_mode_refused",
              });
            }
          }
        }
        return yield* attempt("decisionsCreate", isWriteFailure, () =>
          output(
            "decisionsCreate",
            writeExisting(
              "decisionsCreate",
              session,
              input as Input<"decisionsCreate"> & ExistingInput,
              capture,
            ),
          ),
        );
      },
    ),
    decisionsUpdate: Effect.fn("HermesService.decisionsUpdate")(
      function* (session, input, _port, observeT4) {
        yield* authorizeCall("decisionsUpdate", session, input);
        let capture: T4Capture | undefined;
        if (observeT4 !== undefined) {
          const links = repository.read({ projectId: input.projectId }, (tx) =>
            tx.t3Links.list({ projectId: input.projectId }).map(({ record }) => record),
          );
          capture = yield* observeT4.capture(links);
          for (const policy of capture.policies) {
            if (!decisionRuntimeAllowed(policy.observedMode, observeT4.managedCeiling)) {
              return yield* new HermesUnavailableError({
                operation: HERMES_WS_METHODS.decisionsUpdate,
                reason: "runtime_mode_refused",
              });
            }
          }
        }
        return yield* attempt("decisionsUpdate", isWriteFailure, () =>
          output(
            "decisionsUpdate",
            writeExisting(
              "decisionsUpdate",
              session,
              input as Input<"decisionsUpdate"> & ExistingInput,
              capture,
            ),
          ),
        );
      },
    ),
    evidenceCreate: existing("evidenceCreate"),
    evidenceVerify: existing("evidenceVerify"),
    evidenceDelete: existing("evidenceDelete"),
    snapshotsCreate: existing("snapshotsCreate"),
    backupCreate: write("backupCreate", createBackup),
    backupRestore: write("backupRestore", restoreBackup),
    contextSend,
    linksCreate: existing("linksCreate"),
    linksDelete: existing("linksDelete"),
    linksReconcile,
    linksCaptureEvidence: existing("linksCaptureEvidence"),
    handoffsCreate: existing("handoffsCreate"),
    memorySourcesAuthorize: existing("memorySourcesAuthorize"),
    memorySourcesRevoke: existing("memorySourcesRevoke"),
    memorySourcesObserve: write("memorySourcesObserve", observeSource),
  });
}
