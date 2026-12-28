import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";

const maybe = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));
const Text = Schema.optional(Schema.String);
const Flag = Schema.optional(Schema.Boolean);
const Texts = Schema.Array(Schema.String);
const OpenMap = Schema.Record(Schema.String, Schema.Unknown);

/** Caps every identifier and retry key that a client may send. */
export const HermesId = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
export const HermesSha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const HermesExecution = Schema.Literals([
  "not_started",
  "in_progress",
  "executed",
  "cancelled",
]);
export const HermesReview = Schema.Literals([
  "not_requested",
  "awaiting",
  "in_review",
  "approved",
  "changes_requested",
]);
export const HermesApproval = Schema.Literals(["not_required", "awaiting", "approved", "rejected"]);
export const HermesFormalState = Schema.Literals([
  "empty",
  "cancelled",
  "open",
  "awaiting_approval",
  "rejected",
  "complete",
]);
/** Whether the T3 project behind a Hermes project still exists and can be reached. */
export const HermesLinkState = Schema.Literals(["active", "orphan", "unavailable"]);
export const HermesDecisionStatus = Schema.Literals([
  "Proposta",
  "Em análise",
  "Aprovada",
  "Rejeitada",
  "Substituída",
]);

export const HermesCriterion = Schema.Struct({
  id: HermesId,
  text: Schema.String,
  met: Schema.Boolean,
  required: Flag,
});

export const HermesProject = Schema.Struct({
  id: HermesId,
  name: Schema.String,
  type: Schema.String,
  description: Schema.String,
  color: Schema.String,
  code: Schema.String,
  team: Schema.Array(Schema.Number),
  origin: Schema.String,
  url: maybe(Schema.String),
  closed: Flag,
});

export const HermesNode = Schema.Struct({
  id: HermesId,
  p: HermesId,
  parent: HermesId,
  title: Schema.String,
  weight: Schema.Number,
  execution: HermesExecution,
  /** `null` means unknown, which is not the same as zero. */
  progress: Schema.NullOr(Schema.Number),
  review: HermesReview,
  approval: HermesApproval,
  blocked: Schema.NullOr(Schema.Struct({ reason: Text, source: Text })),
  requiresReview: Flag,
  criteria: Schema.optional(Schema.Array(HermesCriterion)),
  priority: Schema.optional(Schema.Number),
  description: Text,
  descriptionTruncated: Flag,
  kind: Text,
  due: maybe(Schema.String),
  estimate: maybe(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  agent: maybe(Schema.Union([Schema.String, Schema.Number])),
  reviewStale: maybe(
    Schema.Struct({ at: IsoDateTime, reason: Schema.String, invalidated: Schema.Boolean }),
  ),
  acceptanceHistory: Schema.optional(
    Schema.Array(
      Schema.Struct({
        at: IsoDateTime,
        reason: Schema.String,
        review: HermesReview,
        approval: HermesApproval,
        execution: HermesExecution,
      }),
    ),
  ),
  external: Schema.optional(OpenMap),
  fields: Schema.optional(Schema.Union([Schema.Array(OpenMap), OpenMap])),
  labels: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, color: Schema.String })),
  ),
  assignees: Schema.optional(Texts),
  pullRequests: Schema.optional(Schema.Array(OpenMap)),
  commits: Schema.optional(Schema.Array(OpenMap)),
  sync: Schema.optional(
    Schema.Struct({ state: Schema.String, reason: Text, lastSeen: maybe(IsoDateTime) }),
  ),
  preliminary: Flag,
  parentOutside: maybe(OpenMap),
  childrenOutside: Schema.optional(Schema.Number),
});

export const HermesDependency = Schema.Struct({
  from: HermesId,
  to: HermesId,
  p: Schema.optional(HermesId),
  source: Text,
  external: Flag,
  resolution: Text,
  resolved: Flag,
  title: maybe(Schema.String),
  url: maybe(Schema.String),
  state: maybe(Schema.String),
  stateReason: maybe(Schema.String),
  updatedAt: maybe(IsoDateTime),
  checkedAt: Schema.optional(IsoDateTime),
});

export const HermesMilestone = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: Schema.NullOr(HermesId),
  title: Schema.String,
  approval: HermesApproval,
  members: Schema.optional(Texts),
  availability: Text,
  checkedAt: Schema.optional(IsoDateTime),
  closedAt: maybe(IsoDateTime),
  description: Text,
  due: maybe(Schema.String),
  externalId: Text,
  externalProgress: maybe(Schema.Number),
  externalState: maybe(Schema.String),
  url: maybe(Schema.String),
});

const HermesApprovalStatus = Schema.Literals([
  "Aguardando aprovação",
  "Revisão solicitada",
  "Aprovada",
  "Rejeitada",
]);

export const HermesApprovalRequest = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  kind: Schema.String,
  title: Schema.String,
  decision: Schema.NullOr(HermesId),
  status: HermesApprovalStatus,
  reason: Schema.String,
  gate: Schema.Boolean,
  priority: Schema.String,
  impact: Schema.String,
  created: Schema.String,
  proposal: Schema.String,
  justification: Schema.String,
  alternatives: Texts,
  consequences: Schema.String,
  evidenceIds: Texts,
  docs: Texts,
  history: Schema.optional(
    Schema.Array(
      Schema.Struct({
        at: IsoDateTime,
        by: Schema.String,
        from: HermesApprovalStatus,
        to: HermesApprovalStatus,
        reason: Schema.String,
        account: Text,
        deliveryRevision: maybe(Schema.String),
      }),
    ),
  ),
  account: Text,
  /** Only on a delivery approval. The verdict holds for this revision of the delivery alone. */
  deliveryContentHash: maybe(Schema.String),
  deliveryRevision: maybe(Schema.String),
});

export const HermesDecisionRelation = Schema.Struct({ type: Schema.String, target: HermesId });

export const HermesDecision = Schema.Struct({
  id: HermesId,
  p: HermesId,
  title: Schema.String,
  status: HermesDecisionStatus,
  category: Schema.String,
  node: HermesId,
  nodes: Texts,
  doc: maybe(Schema.String),
  date: Schema.String,
  context: Schema.String,
  problem: Schema.String,
  alternatives: Texts,
  rejected: Texts,
  why: Schema.String,
  consequence: Schema.String,
  risks: Texts,
  proposer: Schema.String,
  approver: Schema.NullOr(Schema.String),
  effective: Schema.NullOr(Schema.String),
  evidence: Texts,
  replaces: maybe(Schema.String),
  relations: Schema.Array(HermesDecisionRelation),
  supersededBy: Text,
  reason: Text,
  account: Text,
  approverAccount: Text,
});

export const HermesEvidence = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  criterion: Schema.NullOr(Schema.String),
  doc: Schema.NullOr(Schema.String),
  type: Schema.String,
  title: Schema.String,
  ref: Schema.String,
  origin: Schema.String,
  author: Schema.String,
  date: Schema.NullOr(IsoDateTime),
  verification: Schema.Literals(["declared", "imported", "verified"]),
  verifiedBy: Text,
  verifiedAt: Schema.optional(IsoDateTime),
  verifiedAccount: Text,
  account: Text,
  externalState: Text,
  linked: Flag,
  ci: Flag,
  commit: Text,
  repository: Text,
  pullRequest: maybe(Schema.Number),
  submitted: Flag,
});

export const HermesSnapshot = Schema.Struct({
  id: HermesId,
  p: HermesId,
  label: Schema.String,
  date: IsoDateTime,
  kind: Schema.String,
  metrics: Schema.Struct({
    execution: Schema.Number,
    completion: Schema.Number,
    done: NonNegativeInt,
    count: NonNegativeInt,
    blocked: NonNegativeInt,
  }),
  nodes: Schema.Array(
    HermesNode.mapFields((fields) => ({
      id: fields.id,
      p: fields.p,
      parent: fields.parent,
      title: fields.title,
      weight: fields.weight,
      execution: fields.execution,
      review: fields.review,
      approval: fields.approval,
      blocked: fields.blocked,
      progress: fields.progress,
      requiresReview: fields.requiresReview,
      criteria: fields.criteria,
    })),
  ),
});

export const HermesEvent = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: Text,
  title: Schema.String,
  date: IsoDateTime,
  by: Schema.String,
  source: Schema.String,
  nature: Schema.Literals([
    "fact",
    "agent_claim",
    "ai_suggestion",
    "human_decision",
    "sync",
    "evidence_import",
    "operation",
    "external_change",
  ]),
  ai: Schema.Boolean,
  demo: Flag,
  entity: Text,
  before: Text,
  after: Text,
  reason: Text,
  account: Text,
});

/** Derived on the server from the tree on every read, and never stored. */
export const HermesProgress = Schema.Struct({
  execution: Schema.Number,
  completion: Schema.Number,
  count: NonNegativeInt,
  done: NonNegativeInt,
  blocked: NonNegativeInt,
  cancelled: NonNegativeInt,
  unknown: NonNegativeInt,
  inactive: NonNegativeInt,
  invalidWeights: NonNegativeInt,
  state: Schema.Literals(["empty", "active", "cancelled"]),
  formalState: HermesFormalState,
  complete: Schema.Boolean,
});

const versioned = <S extends Schema.Top>(record: S) =>
  Schema.Array(Schema.Struct({ record, revision: NonNegativeInt }));

export const HermesRoadmapSummary = Schema.Struct({
  projectId: HermesId,
  lineageId: HermesId,
  revision: NonNegativeInt,
  linkState: HermesLinkState,
  project: HermesProject,
  progress: HermesProgress,
  nodes: Schema.Array(
    Schema.Struct({ record: HermesNode, revision: NonNegativeInt, progress: HermesProgress }),
  ),
  dependencies: versioned(HermesDependency),
  milestones: versioned(HermesMilestone),
  approvals: versioned(HermesApprovalRequest),
  decisions: versioned(HermesDecision),
  evidence: versioned(HermesEvidence),
});

export const HermesBackupManifest = Schema.Struct({
  backupId: HermesId,
  projectId: HermesId,
  lineageId: HermesId,
  revision: NonNegativeInt,
  schemaVersion: NonNegativeInt,
  createdAt: IsoDateTime,
  sha256: HermesSha256,
  records: Schema.Record(Schema.String, NonNegativeInt),
});

export const HermesRestoreReport = Schema.Struct({
  backupId: HermesId,
  projectId: HermesId,
  /** A restore starts a new lineage, so writes prepared against the old one are refused. */
  lineageId: HermesId,
  previousLineageId: HermesId,
  revision: NonNegativeInt,
  restoredAt: IsoDateTime,
  records: Schema.Record(Schema.String, NonNegativeInt),
  /**
   * How many links the restored project has in each state. A link whose target could not be asked
   * is never an orphan: it counts as `unavailable`, or in the state in which it was last seen.
   */
  linkReport: Schema.optionalKey(
    Schema.Struct({ active: NonNegativeInt, orphan: NonNegativeInt, unavailable: NonNegativeInt }),
  ),
});

export const HermesBriefingProfile = Schema.Literals(["briefing", "execution", "audit", "full"]);
/** What a session may let into a briefing. A category that is not named stays out. */
export const HermesBriefingCategory = Schema.Literals([
  "overview",
  "progress",
  "requirements",
  "decisions",
  "evidence",
  "content",
  "history",
]);
export const HermesBriefingScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("project") }),
  Schema.Struct({ type: Schema.Literal("node"), ids: Schema.NonEmptyArray(HermesId) }),
]);
export const HermesBriefingTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("governed_export") }),
  Schema.Struct({ kind: Schema.Literal("t3_thread"), threadId: HermesId }),
]);
/** The text of one briefing is one turn, so it has the same limit. */
export const HermesBriefingMaxChars = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: PROVIDER_SEND_TURN_MAX_INPUT_CHARS }),
);

const briefingMetadata = {
  profile: HermesBriefingProfile,
  scope: HermesBriefingScope,
  allowedCategories: Schema.Array(HermesBriefingCategory),
  includedSections: Texts,
  omittedCategories: Schema.Array(HermesBriefingCategory),
  omittedItems: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, reason: Schema.String }),
  ),
  warnings: Texts,
  manifestEntries: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      source: Schema.String,
      version: Schema.String,
      updated: Schema.String,
      status: Schema.String,
      url: Schema.NullOr(Schema.String),
      relation: Schema.String,
      origin: Schema.String,
    }),
  ),
  redactionCount: NonNegativeInt,
  maxChars: HermesBriefingMaxChars,
  constructedChars: NonNegativeInt,
  presentedChars: NonNegativeInt,
  /** Digest of the text before redaction. The text itself never leaves the server. */
  constructedSha256: HermesSha256,
  presentedSha256: HermesSha256,
};

/** The exact text that a send would carry, and the position it was compiled at. */
export const HermesBriefingPreview = Schema.Struct({
  projectId: HermesId,
  lineageId: HermesId,
  revision: NonNegativeInt,
  ...briefingMetadata,
  notices: Texts,
  presentedMarkdown: Schema.String,
  candidates: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, relation: Schema.String }),
  ),
});

/** The record of one briefing that was sent, without its text. */
export const HermesBriefingManifest = Schema.Struct({
  id: HermesId,
  p: HermesId,
  at: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
  target: HermesBriefingTarget,
  ...briefingMetadata,
  /** The digest that the session consented to. */
  authorizedSha256: HermesSha256,
  /** The digest of the text that was handed over. */
  sentSha256: HermesSha256,
  /** Nothing confirms that the text arrived, so no other value exists. */
  receivedStatus: Schema.Literal("unverified"),
});

export const HermesT3TargetKind = Schema.Literals(["thread", "run", "child_run", "worktree"]);
export const HermesT3LinkRole = Schema.Literals(["primary", "additional"]);
/** A path is longer than an identifier. */
export const HermesWorktreePath = TrimmedNonEmptyString.check(Schema.isMaxLength(1000));

/** A reference to a session or a worktree of T3. It has no field for anything that was said. */
export const HermesT3Link = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  environment: HermesId,
  targetKind: HermesT3TargetKind,
  externalId: HermesId,
  provenance: Schema.String,
  role: HermesT3LinkRole,
  /** `unavailable` means that nobody could look, which never makes the target an orphan. */
  state: HermesLinkState,
  parentRunId: Schema.optional(HermesId),
  parentThreadId: Schema.optional(HermesId),
  worktreePath: Schema.optional(HermesWorktreePath),
  lastObservedAt: Schema.optional(IsoDateTime),
  lastObservedStatus: Text,
  createdAt: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
});

/** A handoff that Hermes governs, bound to the briefing that was sent for it. */
export const HermesHandoffCheckpoint = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  environment: HermesId,
  fromThreadId: HermesId,
  toThreadId: HermesId,
  manifestId: HermesId,
  manifestSha256: HermesSha256,
  deliveryRevision: HermesSha256,
  summary: Schema.String,
  governance: Schema.Literal("governed"),
  provenance: Schema.String,
  /** The handoff of T3 that it governs, which only a reconciliation of the server writes. */
  observedHandoffId: Text,
  at: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
});

export const HermesVerification = Schema.Literals(["declared", "imported", "verified"]);
export const HermesRuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export const HermesCapabilityStatus = Schema.Literals(["unknown", "absent", "homologated"]);
export const HermesInterruptedApprovalState = Schema.Literals(["interrupted", "revalidated"]);

/** Observational Git facts. A session may read them and may never write the hash or the grade. */
export const HermesGitEvidence = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  environment: HermesId,
  worktreePath: HermesWorktreePath,
  headSha: Text,
  treeOid: Text,
  blobOid: Text,
  filesDigest: Text,
  artifactSha256: Text,
  sourceRef: Schema.String,
  observedAt: IsoDateTime,
  readable: Schema.Boolean,
  verification: HermesVerification,
  by: Schema.String,
  account: Schema.String,
});

export const HermesCiEvidence = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  runId: Schema.String,
  artifactSha256: HermesSha256,
  sourceRef: Schema.String,
  observedAt: IsoDateTime,
  readable: Schema.Boolean,
  verification: HermesVerification,
  by: Schema.String,
  account: Schema.String,
});

/** Terminal metadata only. There is no field for a transcript, a command, or an environment. */
export const HermesTerminalEvidence = Schema.Struct({
  id: HermesId,
  p: HermesId,
  node: HermesId,
  threadId: Schema.optional(HermesId),
  terminalId: HermesId,
  cwd: Schema.String,
  worktreePath: Schema.String,
  status: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  hasRunningSubprocess: Schema.Boolean,
  observedAt: IsoDateTime,
  readable: Schema.Boolean,
  verification: HermesVerification,
  by: Schema.String,
  account: Schema.String,
});

export const HermesRuntimePolicy = Schema.Struct({
  id: HermesId,
  p: HermesId,
  threadId: HermesId,
  observedMode: Schema.String,
  ceiling: HermesRuntimeMode,
  alertFullAccess: Schema.Boolean,
  at: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
});

export const HermesProviderCapability = Schema.Struct({
  id: HermesId,
  p: HermesId,
  provider: Schema.String,
  capability: Schema.String,
  status: HermesCapabilityStatus,
  observedAt: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
});

export const HermesInterruptedApproval = Schema.Struct({
  id: HermesId,
  p: HermesId,
  approvalId: HermesId,
  node: HermesId,
  revision: NonNegativeInt,
  interruptedAt: IsoDateTime,
  state: HermesInterruptedApprovalState,
  by: Schema.String,
  account: Schema.String,
});

export const HermesMemorySourceState = Schema.Literals(["authorized", "revoked"]);
export const HermesMemorySourceAvailability = Schema.Literals([
  "unchecked",
  "available",
  "unavailable",
]);
export const HermesSourceLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
/** The name of a vault folder, and never a path. The server checks every character of it. */
export const HermesVaultName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[^\\/:]+$/),
);
/** A path inside the vault, with `/` between its names. */
export const HermesSourcePath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(400),
  Schema.isPattern(/^[^\\:]+$/),
);

/** An outside vault that a person allowed Hermes to read, and only inside `scope`. */
export const HermesMemorySource = Schema.Struct({
  id: HermesId,
  p: HermesId,
  label: Schema.String,
  kind: Schema.Literal("vault"),
  vault: Schema.String,
  scope: Texts,
  state: HermesMemorySourceState,
  availability: HermesMemorySourceAvailability,
  /** The latest read, which names the one before it. */
  observation: Schema.optional(HermesId),
  reason: Text,
  checkedAt: Schema.optional(IsoDateTime),
  at: IsoDateTime,
  by: Schema.String,
  account: Schema.String,
  revokedAt: Schema.optional(IsoDateTime),
  revokedBy: Text,
  revokedAccount: Text,
});

/** A reference to one path. There is no field for its content, which stays at its origin. */
const SourceItem = Schema.Struct({
  path: Schema.String,
  state: Schema.Literals(["observed", "omitted"]),
  sha256: Schema.optional(HermesSha256),
  bytes: Schema.optional(NonNegativeInt),
  observedAt: Schema.optional(IsoDateTime),
  reason: Text,
  /** How many things the path stands for, when their names cannot be shown. */
  count: Schema.optional(NonNegativeInt),
});

/** One read of a source, which no later read changes. */
export const HermesSourceObservation = Schema.Struct({
  id: HermesId,
  p: HermesId,
  source: HermesId,
  previous: Schema.optional(HermesId),
  status: Schema.Literals(["available", "unavailable"]),
  reason: Text,
  checkedAt: IsoDateTime,
  items: Schema.Array(SourceItem),
  by: Schema.String,
  account: Schema.String,
});

/** What a reconciliation found. None of it says that any work was done or accepted. */
export const HermesReconciliationReport = Schema.Struct({
  projectId: HermesId,
  lineageId: HermesId,
  revision: NonNegativeInt,
  linkState: HermesLinkState,
  hasChanges: Schema.Boolean,
  changedLinks: Schema.Array(
    Schema.Struct({ record: HermesT3Link, previousState: HermesLinkState }),
  ),
  /** Runs that T3 started under a linked thread, and that no link refers to. */
  externalChildRuns: Schema.Array(
    Schema.Struct({
      environment: Schema.String,
      threadId: Schema.String,
      runId: Schema.String,
      parentThreadId: Schema.String,
      status: Text,
    }),
  ),
  /** Handoffs that T3 made on a linked thread without a checkpoint of Hermes. */
  ungovernedHandoffs: Schema.Array(
    Schema.Struct({
      environment: Schema.String,
      handoffId: Schema.String,
      fromThreadId: Schema.String,
      toThreadId: Schema.String,
      at: Text,
      governance: Schema.Literal("ungoverned"),
    }),
  ),
  /** Briefings that a crash left unfinished. An `unavailable` one stays reserved. */
  dispatches: Schema.Array(
    Schema.Struct({
      dispatchKey: Schema.String,
      outcome: Schema.Literals(["accepted", "not_found", "unavailable"]),
    }),
  ),
  graph: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environment: Schema.String,
        id: Schema.String,
        provenance: Schema.String,
        kind: Schema.Literals(["run", "child_run", "worktree", "branch", "sha", "terminal"]),
        state: Schema.Literals(["active", "orphan", "unavailable"]),
        parentId: Schema.optional(Schema.String),
      }),
    ),
  ),
});

/** How often people had to accept the same work again. */
export const HermesReapprovalFatigue = Schema.Struct({
  invalidationsTotal: NonNegativeInt,
  invalidationsByCause: Schema.Struct({
    material_edit: NonNegativeInt,
    criterion_regression: NonNegativeInt,
    group_scope_change: NonNegativeInt,
    sync_change: NonNegativeInt,
    other: NonNegativeInt,
  }),
  reapprovalCycles: NonNegativeInt,
  nodesWithReapproval: NonNegativeInt,
  staleReviewWarnings: NonNegativeInt,
  maxDeliveriesOnNode: NonNegativeInt,
  avgDeliveriesPerAcceptedNode: Schema.Number,
  perNode: Schema.Array(
    Schema.Struct({
      node: HermesId,
      title: Schema.String,
      invalidations: NonNegativeInt,
      reapprovals: NonNegativeInt,
      deliveries: NonNegativeInt,
      reviewStale: Schema.Boolean,
    }),
  ),
});

const HermesDenialReason = Schema.Literals([
  "mcp_client",
  "remote_session",
  "undeclared_collection",
  "undeclared_action",
  "denied_collection",
  "read_only_collection",
  "action_not_allowed",
  "missing_scope",
  "project_required",
  "cross_project",
  "prototype_key",
  "undeclared_field",
  "server_field",
  "stamp_field",
  "key_field",
  "fixed_field",
  "denied_field",
  "field_outside_act",
  "undeclared_transition",
  "forbidden_transition",
  "locked_by_origin",
]);
export type HermesDenialReason = typeof HermesDenialReason.Type;

export class HermesAuthorizationError extends Schema.TaggedError<HermesAuthorizationError>()(
  "HermesAuthorizationError",
  {
    reason: HermesDenialReason,
    collection: Schema.String,
    action: Schema.String,
    path: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `Hermes refused ${this.action} on ${this.collection}: ${this.reason}.`;
  }
}

/** Carries no cause, because the schema error repeats the rejected payload. */
export class HermesValidationError extends Schema.TaggedError<HermesValidationError>()(
  "HermesValidationError",
  {
    operation: Schema.String,
    /** A fixed code, or the names of the patterns that matched, and never the input. */
    reason: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.reason
      ? `Hermes refused the input of ${this.operation} (${this.reason}).`
      : `The input of ${this.operation} does not match its contract.`;
  }
}

export class HermesUnavailableError extends Schema.TaggedError<HermesUnavailableError>()(
  "HermesUnavailableError",
  { operation: Schema.String, reason: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    return this.reason
      ? `Hermes persistence is unavailable (${this.reason}).`
      : "Hermes persistence is unavailable.";
  }
}

export class HermesNotFoundError extends Schema.TaggedError<HermesNotFoundError>()(
  "HermesNotFoundError",
  { collection: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `No Hermes record ${this.id} exists in ${this.collection}.`;
  }
}

export class HermesConflictError extends Schema.TaggedError<HermesConflictError>()(
  "HermesConflictError",
  {
    collection: Schema.String,
    id: Schema.String,
    expectedRevision: Schema.NullOr(NonNegativeInt),
    currentRevision: Schema.NullOr(NonNegativeInt),
  },
) {
  override get message(): string {
    return `The Hermes record ${this.id} changed since it was read.`;
  }
}

export class HermesLineageError extends Schema.TaggedError<HermesLineageError>()(
  "HermesLineageError",
  { projectId: HermesId, expectedLineageId: HermesId, currentLineageId: HermesId },
) {
  override get message(): string {
    return `The Hermes project ${this.projectId} was restored, so this write no longer applies.`;
  }
}
