export type Execution = "not_started" | "in_progress" | "executed" | "cancelled";
export type Review = "not_requested" | "awaiting" | "in_review" | "approved" | "changes_requested";
export type Approval = "not_required" | "awaiting" | "approved" | "rejected";
export type ApprovalStatus =
  | "Aguardando aprovação"
  | "Revisão solicitada"
  | "Aprovada"
  | "Rejeitada";
export type DecisionStatus = "Proposta" | "Em análise" | "Aprovada" | "Rejeitada" | "Substituída";
export type Verification = "declared" | "imported" | "verified";
export type Nature =
  | "fact"
  | "agent_claim"
  | "ai_suggestion"
  | "human_decision"
  | "sync"
  | "evidence_import"
  | "operation"
  | "external_change";
export type RunState =
  | "started"
  | "awaiting_approval"
  | "awaiting_supervision"
  | "paused"
  | "interrupted"
  | "finished";

type Maybe<T> = T | null | undefined;

/** A demo catalog index, or the persistent `usr-…` identity of an agent account. */
export type AgentReference = number | string | null;

export interface Criterion {
  id: string;
  text: string;
  met: boolean;
  required?: boolean | undefined;
}

export interface Blocked {
  reason?: string | undefined;
  source?: string | undefined;
}

export interface AcceptanceRecord {
  at: string;
  reason: string;
  review: Review;
  approval: Approval;
  execution: Execution;
}

export interface ReviewStale {
  at: string;
  reason: string;
  invalidated: boolean;
}

export interface PreviousIdentity {
  nodeId: string;
  repository: string | null;
  issueNumber: number | null;
  until: string;
}

export interface NodeExternal {
  connectionId?: string | undefined;
  createdAt?: Maybe<string>;
  fingerprint?: string | undefined;
  githubProjectId?: string | undefined;
  issueId?: Maybe<number | string>;
  issueNumber?: Maybe<number>;
  mappedExecution?: Execution | undefined;
  mappedReview?: Review | null | undefined;
  milestoneId?: Maybe<string>;
  nodeId?: string | undefined;
  ownedFields?: Array<string> | undefined;
  parentIssueId?: Maybe<string>;
  projectId?: string | undefined;
  projectItemId?: Maybe<string>;
  repository?: Maybe<string>;
  repositoryId?: Maybe<string>;
  state?: Maybe<string>;
  stateReason?: Maybe<string>;
  status?: Maybe<FieldValue>;
  subIssuesTotal?: number | undefined;
  type?: string | undefined;
  updatedAt?: Maybe<string>;
  url?: Maybe<string>;
  previousIdentities?: Array<PreviousIdentity> | undefined;
}

export interface NodeSync {
  state: string;
  reason?: string | undefined;
  lastSeen?: Maybe<string>;
}

export type FieldValue = string | number | boolean;

export interface ExternalField {
  fieldId?: Maybe<string>;
  name: string;
  type: string;
  value: FieldValue | null;
  optionId?: Maybe<string>;
  iterationId?: Maybe<string>;
  startDate?: Maybe<string>;
  duration?: Maybe<number>;
}

/** The current list format, or the older name-to-value map. */
export type ExternalFields = Array<ExternalField> | Record<string, FieldValue | null>;

export interface Label {
  name: string;
  color: string;
}

export interface PullRequestReference {
  id?: string | undefined;
  number: number;
  title: string;
  url: string | null;
  state: string;
  isDraft?: boolean | undefined;
  mergedAt?: Maybe<string>;
}

export interface CommitReference {
  oid: string;
  url: string | null;
  message: string;
  relation: string;
  date?: Maybe<string>;
}

export interface OutsideParent {
  ref: string | null;
  title: string | null;
  url: string | null;
  state: string | null;
  hidden?: boolean | undefined;
}

export interface HermesNode {
  id: string;
  p: string;
  parent: string;
  title: string;
  weight: number;
  execution: Execution;
  /** `null` means unknown, which is not the same as zero. */
  progress: number | null;
  review: Review;
  approval: Approval;
  blocked: Blocked | null;
  requiresReview?: boolean | undefined;
  criteria?: Array<Criterion> | undefined;
  priority?: number | undefined;
  description?: string | undefined;
  descriptionTruncated?: boolean | undefined;
  kind?: string | undefined;
  due?: Maybe<string>;
  estimate?: Maybe<FieldValue>;
  agent?: AgentReference | undefined;
  requires?: Array<string> | undefined;
  reviewStale?: ReviewStale | null | undefined;
  acceptanceHistory?: Array<AcceptanceRecord> | undefined;
  external?: NodeExternal | undefined;
  fields?: ExternalFields | undefined;
  labels?: Array<Label> | undefined;
  assignees?: Array<string> | undefined;
  pullRequests?: Array<PullRequestReference> | undefined;
  commits?: Array<CommitReference> | undefined;
  sync?: NodeSync | undefined;
  preliminary?: boolean | undefined;
  parentOutside?: OutsideParent | null | undefined;
  childrenOutside?: number | undefined;
}

/** The v1 shape: one `status` text in place of the four separate dimensions. */
export interface LegacyNode {
  id: string;
  p: string;
  parent: string;
  title: string;
  weight: number;
  progress: number;
  status: string;
  execution?: undefined;
}

export interface Project {
  id: string;
  name: string;
  type: string;
  description: string;
  color: string;
  code: string;
  team: Array<number>;
  origin: string;
  url?: Maybe<string>;
  closed?: boolean | undefined;
}

export interface HermesDocument {
  id: string;
  p: string;
  title: string;
  category: string;
  cat?: string | undefined;
  source: string;
  version: string;
  status: string;
  author: number | string;
  available?: boolean | undefined;
  stale?: boolean | undefined;
  content?: string | undefined;
  created?: string | undefined;
  updated: string;
  origin?: string | undefined;
  summary?: string | undefined;
  ref?: { notionPageId?: Maybe<string>; url?: Maybe<string> } | undefined;
  refs?: Array<string> | undefined;
  nodes: Array<string>;
  revisions?: Array<{ version: string; date: string; note: string }> | undefined;
}

export interface DecisionRelation {
  type: string;
  target: string;
}

export interface Decision {
  id: string;
  p: string;
  title: string;
  status: DecisionStatus;
  category: string;
  node: string;
  nodes: Array<string>;
  doc?: Maybe<string>;
  date: string;
  context: string;
  problem: string;
  alternatives: Array<string>;
  rejected: Array<string>;
  why: string;
  consequence: string;
  risks: Array<string>;
  proposer: string;
  approver: string | null;
  effective: string | null;
  evidence: Array<string>;
  replaces?: Maybe<string>;
  relations: Array<DecisionRelation>;
  supersededBy?: string | undefined;
  reason?: string | undefined;
}

export interface HermesEvent {
  id: string;
  p: string;
  node?: string | undefined;
  title: string;
  date: string;
  by: string;
  source: string;
  nature: Nature;
  ai: boolean;
  demo?: boolean | undefined;
  entity?: string | undefined;
  before?: string | undefined;
  after?: string | undefined;
  reason?: string | undefined;
}

export interface ApprovalHistoryEntry {
  at: string;
  by: string;
  from: ApprovalStatus;
  to: ApprovalStatus;
  reason: string;
  /** The delivery that this verdict is about. */
  deliveryRevision?: Maybe<string>;
}

export interface ApprovalRequest {
  id: string;
  p: string;
  node: string;
  kind: string;
  title: string;
  decision: string | null;
  status: ApprovalStatus;
  reason: string;
  gate: boolean;
  priority: string;
  impact: string;
  created: string;
  proposal: string;
  justification: string;
  alternatives: Array<string>;
  consequences: string;
  evidenceIds: Array<string>;
  docs: Array<string>;
  history?: Array<ApprovalHistoryEntry> | undefined;
  /** Only on a delivery approval: the content that was submitted, and the one it holds for. */
  deliveryContentHash?: Maybe<string>;
  deliveryRevision?: Maybe<string>;
}

export interface Dependency {
  from: string;
  to: string;
  p?: string | undefined;
  source?: string | undefined;
  external?: boolean | undefined;
  resolution?: string | undefined;
  resolved?: boolean | undefined;
  title?: Maybe<string>;
  url?: Maybe<string>;
  state?: Maybe<string>;
  stateReason?: Maybe<string>;
  updatedAt?: Maybe<string>;
  checkedAt?: string | undefined;
}

export interface Evidence {
  id: string;
  p: string;
  node: string;
  criterion: string | null;
  doc: string | null;
  type: string;
  title: string;
  ref: string;
  origin: string;
  author: string;
  date: string | null;
  verification: Verification;
  verifiedBy?: string | undefined;
  verifiedAt?: string | undefined;
  externalState?: string | undefined;
  linked?: boolean | undefined;
  ci?: boolean | undefined;
  commit?: string | undefined;
  repository?: string | undefined;
  pullRequest?: Maybe<number>;
  submitted?: boolean | undefined;
}

export interface Integration {
  p: string;
  source: string;
  time: string;
}

export interface Milestone {
  id: string;
  p: string;
  node: string | null;
  title: string;
  approval: Approval;
  members?: Array<string> | undefined;
  availability?: string | undefined;
  checkedAt?: string | undefined;
  closedAt?: Maybe<string>;
  description?: string | undefined;
  due?: Maybe<string>;
  externalId?: string | undefined;
  externalProgress?: Maybe<number>;
  externalState?: Maybe<string>;
  url?: Maybe<string>;
}

export interface AgentRun {
  id: string;
  p: string;
  agent: AgentReference;
  node: string;
  start: string;
  end: string | null;
  state: RunState;
  objective?: string | undefined;
  context?: Array<string> | undefined;
  actions?: Array<string> | undefined;
  artifacts?: Array<string> | undefined;
  errors?: Array<string> | undefined;
  evidence?: Array<string> | undefined;
  handoff?: string | undefined;
  demo?: boolean | undefined;
  ownerAccount?: Maybe<string>;
  predecessor?: Maybe<string>;
  lastSignal?: Maybe<string>;
  declaredAt?: Maybe<string>;
}

export interface SnapshotNode {
  id: string;
  p: string;
  parent: string;
  title: string;
  weight: number;
  execution: Execution;
  review: Review;
  approval: Approval;
  blocked: Blocked | null;
  progress: number | null;
  requiresReview: boolean | undefined;
  criteria: Array<Criterion> | undefined;
}

export interface Snapshot {
  id: string;
  p: string;
  label: string;
  date: string;
  kind: string;
  metrics: { execution: number; completion: number; done: number; count: number; blocked: number };
  nodes: Array<SnapshotNode>;
}

export interface Link {
  id: string;
  p: string;
  node: string;
  githubRef: string;
  notionRef: string;
  notionContent?: string | undefined;
  doc: string;
  decision: string;
  evidence: string;
  url?: string | undefined;
  note?: string | undefined;
  createdAt?: string | undefined;
  createdBy?: string | undefined;
  removedAt?: string | undefined;
  demo?: boolean | undefined;
}

export interface SyncRun {
  id: string;
  p: string;
  at: string;
  complete: boolean;
  added: number;
  updated: number;
  redacted: number;
  errors: Array<string>;
  changes: Array<string>;
  changed: boolean;
}

export interface FieldMapping {
  statusField: string;
  statuses: Record<string, string>;
  fields: {
    priority: string | null;
    due: string | null;
    progress: string | null;
    estimate: string | null;
  };
  progressScale: number;
  priorities: Record<string, number>;
}

export interface SuggestedMapping extends FieldMapping {
  available: Record<string, Array<string>>;
}

export interface ConnectionCounts {
  items: number;
  redacted: number;
  outOfScope: number;
  dependencies: number;
  hierarchyOutside: number;
}

export interface Connection {
  id: string;
  p: string;
  provider: string;
  externalProjectId: string;
  mode?: string | undefined;
  status?: string | undefined;
  failure?: string | null | undefined;
  lastAttempt?: Maybe<string>;
  lastSuccess?: Maybe<string>;
  lastObservedAt?: Maybe<string>;
  counts?: ConnectionCounts | undefined;
  errors?: Array<string> | undefined;
  mapping?: FieldMapping | undefined;
  available?: Record<string, Array<string>> | undefined;
  scope?: Maybe<string>;
  projectClosed?: boolean | undefined;
}

export interface SupervisionRecord {
  id: string;
  p: string;
  targetAgent?: Maybe<string>;
  targetRun?: Maybe<string>;
  kind: string;
  reason?: string | undefined;
  scope?: string | undefined;
  result?: string | undefined;
  at: string;
}

export interface LearningEntry {
  id: string;
  p: string;
  run?: Maybe<string>;
  problem?: string | undefined;
  context?: string | undefined;
  attempt?: string | undefined;
  result?: string | undefined;
  solution?: string | undefined;
  refs?: Array<string> | undefined;
  curation?: Maybe<string>;
  at: string;
}

export interface Preset {
  id: string;
  p: string;
}

/** Where a briefing goes: out of T3 by hand, or into one thread. */
type BriefingTarget =
  | { readonly kind: "governed_export" }
  | { readonly kind: "t3_thread"; readonly threadId: string };

/** The record of one briefing that was sent. It holds digests and metadata, never the text. */
export interface BriefingManifest {
  readonly id: string;
  readonly p: string;
  readonly at: string;
  readonly by: string;
  readonly account: string;
  readonly profile: string;
  readonly scope: { readonly type: string; readonly ids?: ReadonlyArray<string> | undefined };
  readonly target: BriefingTarget;
  readonly allowedCategories: ReadonlyArray<string>;
  readonly includedSections: ReadonlyArray<string>;
  readonly omittedCategories: ReadonlyArray<string>;
  readonly omittedItems: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly reason: string;
  }>;
  readonly warnings: ReadonlyArray<string>;
  readonly manifestEntries: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly source: string;
    readonly version: string;
    readonly updated: string;
    readonly status: string;
    readonly url: string | null;
    readonly relation: string;
    readonly origin: string;
  }>;
  readonly redactionCount: number;
  readonly maxChars: number;
  readonly constructedChars: number;
  readonly presentedChars: number;
  readonly constructedSha256: string;
  readonly presentedSha256: string;
  /** The digest that the session consented to. */
  readonly authorizedSha256: string;
  /** The digest of the text that was handed over. */
  readonly sentSha256: string;
  /** Nothing confirms that the text arrived, so no other value exists. */
  readonly receivedStatus: "unverified";
}

/**
 * A reference to a session or a worktree of T3, which stays its only owner. It never holds a
 * message, and it never says that the work of its node advanced.
 */
export interface T3Link {
  readonly id: string;
  readonly p: string;
  readonly node: string;
  readonly environment: string;
  readonly targetKind: "thread" | "run" | "child_run" | "worktree";
  readonly externalId: string;
  readonly provenance: string;
  role: "primary" | "additional";
  /** `unavailable` means that nobody could look, which never makes the target an orphan. */
  state: "active" | "orphan" | "unavailable";
  readonly parentRunId?: string | undefined;
  /** For a run, the thread that holds it. For a child run, the thread that started it. */
  readonly parentThreadId?: string | undefined;
  readonly worktreePath?: string | undefined;
  lastObservedAt?: string | undefined;
  lastObservedStatus?: string | undefined;
  readonly createdAt: string;
  readonly by: string;
  readonly account: string;
}

/** A handoff between two threads that Hermes governs. It never accepts the work it hands over. */
export interface HandoffCheckpoint {
  readonly id: string;
  readonly p: string;
  readonly node: string;
  readonly environment: string;
  readonly fromThreadId: string;
  readonly toThreadId: string;
  readonly manifestId: string;
  /** The digest of the briefing that was sent, copied from its manifest. */
  readonly manifestSha256: string;
  readonly deliveryRevision: string;
  readonly summary: string;
  readonly governance: "governed";
  readonly provenance: string;
  /** The handoff of T3 that it governs. Once a reconciliation wrote it, it never changes. */
  readonly observedHandoffId?: string | undefined;
  readonly at: string;
  readonly by: string;
  readonly account: string;
}

export interface HermesState {
  version?: number;
  epoch?: string;
  projects: Array<Project>;
  nodes: Array<HermesNode>;
  docs: Array<HermesDocument>;
  decisions: Array<Decision>;
  events: Array<HermesEvent>;
  approvals: Array<ApprovalRequest>;
  dependencies: Array<Dependency>;
  evidence: Array<Evidence>;
  integrations: Array<Integration>;
  milestones: Array<Milestone>;
  agentRuns: Array<AgentRun>;
  snapshots: Array<Snapshot>;
  links: Array<Link>;
  syncRuns: Array<SyncRun>;
  connections: Array<Connection>;
  presets: Array<Preset>;
  supervision: Array<SupervisionRecord>;
  learningLog: Array<LearningEntry>;
  /** Only the server stores these, so a local state lacks them. */
  briefingManifests?: Array<BriefingManifest>;
  t3Links?: Array<T3Link>;
  handoffCheckpoints?: Array<HandoffCheckpoint>;
  gitEvidence?: Array<GitEvidence>;
  ciEvidence?: Array<CiEvidence>;
  terminalEvidence?: Array<TerminalEvidence>;
  runtimePolicies?: Array<RuntimePolicy>;
  providerCapabilities?: Array<ProviderCapability>;
  interruptedApprovals?: Array<InterruptedApproval>;
  memorySources?: Array<MemorySource>;
  sourceObservations?: Array<SourceObservation>;
}

/** Observational Git facts. The client never supplies the hash or the verification grade. */
export interface GitEvidence {
  readonly id: string;
  readonly p: string;
  readonly node: string;
  readonly environment: string;
  readonly worktreePath: string;
  readonly headSha?: string | undefined;
  readonly treeOid?: string | undefined;
  readonly blobOid?: string | undefined;
  readonly filesDigest?: string | undefined;
  readonly artifactSha256?: string | undefined;
  readonly sourceRef: string;
  readonly observedAt: string;
  readonly readable: boolean;
  readonly verification: "declared" | "imported" | "verified";
  readonly by: string;
  readonly account: string;
}

export interface CiEvidence {
  readonly id: string;
  readonly p: string;
  readonly node: string;
  readonly runId: string;
  readonly artifactSha256: string;
  readonly sourceRef: string;
  readonly observedAt: string;
  readonly readable: boolean;
  readonly verification: "declared" | "imported" | "verified";
  readonly by: string;
  readonly account: string;
}

/** Terminal metadata only. Transcripts, commands, and environment never enter this record. */
export interface TerminalEvidence {
  readonly id: string;
  readonly p: string;
  readonly node: string;
  readonly threadId?: string | undefined;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly status: string;
  readonly exitCode: number | null;
  readonly hasRunningSubprocess: boolean;
  readonly observedAt: string;
  readonly readable: boolean;
  readonly verification: "declared" | "imported" | "verified";
  readonly by: string;
  readonly account: string;
}

export interface RuntimePolicy {
  readonly id: string;
  readonly p: string;
  readonly threadId: string;
  readonly observedMode: string;
  readonly ceiling: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly alertFullAccess: boolean;
  readonly at: string;
  readonly by: string;
  readonly account: string;
}

export interface ProviderCapability {
  readonly id: string;
  readonly p: string;
  readonly provider: string;
  readonly capability: string;
  readonly status: "unknown" | "absent" | "homologated";
  readonly observedAt: string;
  readonly by: string;
  readonly account: string;
}

export interface InterruptedApproval {
  readonly id: string;
  readonly p: string;
  readonly approvalId: string;
  readonly node: string;
  readonly revision: number;
  readonly interruptedAt: string;
  readonly state: "interrupted" | "revalidated";
  readonly by: string;
  readonly account: string;
}

/** An outside vault that a person allowed Hermes to read, and only inside `scope`. */
export interface MemorySource {
  readonly id: string;
  readonly p: string;
  readonly label: string;
  readonly kind: "vault";
  /** The name of the folder under the root of the server, never a path of this machine. */
  readonly vault: string;
  readonly scope: ReadonlyArray<string>;
  readonly state: "authorized" | "revoked";
  readonly availability: "unchecked" | "available" | "unavailable";
  /** The latest read, which leads to every earlier one. */
  readonly observation?: string | undefined;
  readonly reason?: string | undefined;
  readonly checkedAt?: string | undefined;
  readonly at: string;
  readonly by: string;
  readonly account: string;
  readonly revokedAt?: string | undefined;
  readonly revokedBy?: string | undefined;
  readonly revokedAccount?: string | undefined;
}

/** What was seen of one path. The content stays at its origin and has no field here. */
export interface SourceItem {
  readonly path: string;
  readonly state: "observed" | "omitted";
  readonly sha256?: string | undefined;
  readonly bytes?: number | undefined;
  /** The last read that worked. An omitted item keeps it. */
  readonly observedAt?: string | undefined;
  readonly reason?: string | undefined;
  /** How many things this item stands for, when they have no name that can be shown. */
  readonly count?: number | undefined;
}

/** One read of a source. It is never changed or removed, so what each read saw stays known. */
export interface SourceObservation {
  readonly id: string;
  readonly p: string;
  readonly source: string;
  /** The read before this one. */
  readonly previous?: string | undefined;
  readonly status: "available" | "unavailable";
  readonly reason?: string | undefined;
  readonly checkedAt: string;
  readonly items: ReadonlyArray<SourceItem>;
  readonly by: string;
  readonly account: string;
}

/** State where only the collections in `K` must exist; persisted older states lack the rest. */
export type StateView<K extends keyof HermesState> = Pick<HermesState, K> & Partial<HermesState>;
