import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  HermesApproval,
  HermesApprovalRequest,
  HermesAuthorizationError,
  HermesBackupManifest,
  HermesBriefingCategory,
  HermesBriefingManifest,
  HermesBriefingMaxChars,
  HermesBriefingPreview,
  HermesBriefingProfile,
  HermesBriefingScope,
  HermesBriefingTarget,
  HermesConflictError,
  HermesCriterion,
  HermesDecision,
  HermesDecisionRelation,
  HermesDecisionStatus,
  HermesDependency,
  HermesEvent,
  HermesEvidence,
  HermesExecution,
  HermesCiEvidence,
  HermesGitEvidence,
  HermesHandoffCheckpoint,
  HermesId,
  HermesInterruptedApproval,
  HermesProviderCapability,
  HermesRuntimePolicy,
  HermesTerminalEvidence,
  HermesLineageError,
  HermesLinkState,
  HermesMemorySource,
  HermesMilestone,
  HermesNode,
  HermesNotFoundError,
  HermesProgress,
  HermesProject,
  HermesReapprovalFatigue,
  HermesReconciliationReport,
  HermesRestoreReport,
  HermesReview,
  HermesRoadmapSummary,
  HermesSha256,
  HermesSnapshot,
  HermesSourceLabel,
  HermesSourceObservation,
  HermesSourcePath,
  HermesT3Link,
  HermesT3LinkRole,
  HermesT3TargetKind,
  HermesUnavailableError,
  HermesValidationError,
  HermesVaultName,
  HermesWorktreePath,
} from "./hermesDomain.ts";

export const HERMES_WS_METHODS = {
  projectsList: "hermes.projects.list",
  projectsGet: "hermes.projects.get",
  roadmapGet: "hermes.roadmap.get",
  nodesGet: "hermes.nodes.get",
  eventsList: "hermes.events.list",
  snapshotsList: "hermes.snapshots.list",
  backupVerify: "hermes.backup.verify",
  contextPreview: "hermes.context.preview",
  contextManifests: "hermes.context.manifests",
  linksList: "hermes.links.list",
  handoffsList: "hermes.handoffs.list",
  fatigueGet: "hermes.metrics.fatigue",
  gitEvidenceList: "hermes.evidence.git.list",
  ciEvidenceList: "hermes.evidence.ci.list",
  terminalEvidenceList: "hermes.evidence.terminal.list",
  runtimePolicyGet: "hermes.policy.runtime.get",
  capabilitiesList: "hermes.capabilities.list",
  interruptedApprovalsList: "hermes.approvals.interrupted.list",
  memorySourcesList: "hermes.memory.sources.list",

  projectsCreate: "hermes.projects.create",
  projectsUpdate: "hermes.projects.update",
  projectsDelete: "hermes.projects.delete",
  nodesCreate: "hermes.nodes.create",
  nodesUpdate: "hermes.nodes.update",
  nodesDelete: "hermes.nodes.delete",
  dependenciesCreate: "hermes.dependencies.create",
  dependenciesDelete: "hermes.dependencies.delete",
  milestonesCreate: "hermes.milestones.create",
  milestonesUpdate: "hermes.milestones.update",
  milestonesDelete: "hermes.milestones.delete",
  approvalsCreate: "hermes.approvals.create",
  approvalsDecide: "hermes.approvals.decide",
  decisionsCreate: "hermes.decisions.create",
  decisionsUpdate: "hermes.decisions.update",
  evidenceCreate: "hermes.evidence.create",
  evidenceVerify: "hermes.evidence.verify",
  evidenceDelete: "hermes.evidence.delete",
  snapshotsCreate: "hermes.snapshots.create",
  backupCreate: "hermes.backup.create",
  backupRestore: "hermes.backup.restore",
  contextSend: "hermes.context.send",
  linksCreate: "hermes.links.create",
  linksDelete: "hermes.links.delete",
  linksReconcile: "hermes.links.reconcile",
  linksCaptureEvidence: "hermes.links.captureEvidence",
  handoffsCreate: "hermes.handoffs.create",
  memorySourcesAuthorize: "hermes.memory.sources.authorize",
  memorySourcesRevoke: "hermes.memory.sources.revoke",
  memorySourcesObserve: "hermes.memory.sources.observe",
} as const;

/**
 * Refuses unknown keys at every depth. By default Effect drops them, which would hide an attempt
 * to write an undeclared field.
 */
export const HERMES_PARSE_OPTIONS = { onExcessProperty: "error" } as const;

const Text = Schema.optionalKey(Schema.String);
const Texts = Schema.optionalKey(Schema.Array(Schema.String));
const Weight = Schema.Number.check(Schema.isGreaterThan(0));

const project = { projectId: HermesId };
/** Only a project that does not exist yet has no revision or lineage to name. */
const initialProjectCreate = {
  ...project,
  idempotencyKey: HermesId,
  lineageId: Schema.optionalKey(HermesId),
};
/** Every write to an existing project names the revision and the lineage it was based on. */
const projectWrite = {
  ...project,
  idempotencyKey: HermesId,
  expectedRevision: NonNegativeInt,
  lineageId: HermesId,
};
const existing = { ...projectWrite, id: HermesId };

const projectFields = {
  type: Text,
  description: Text,
  color: Text,
  code: Text,
  team: Schema.optionalKey(Schema.Array(Schema.Number)),
};
const nodeFields = {
  description: Text,
  weight: Schema.optionalKey(Weight),
  priority: Schema.optionalKey(Schema.Number),
  due: Schema.optionalKey(Schema.NullOr(Schema.String)),
  estimate: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  ),
  agent: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  requiresReview: Schema.optionalKey(Schema.Boolean),
  criteria: Schema.optionalKey(Schema.Array(HermesCriterion)),
};
const milestoneFields = {
  node: Schema.optionalKey(Schema.NullOr(HermesId)),
  members: Texts,
  description: Text,
  due: Schema.optionalKey(Schema.NullOr(Schema.String)),
  approval: Schema.optionalKey(HermesApproval),
};
const decisionFields = {
  category: Text,
  doc: Schema.optionalKey(Schema.NullOr(HermesId)),
  context: Text,
  problem: Text,
  alternatives: Texts,
  rejected: Texts,
  why: Text,
  consequence: Text,
  risks: Texts,
  replaces: Schema.optionalKey(Schema.NullOr(HermesId)),
  relations: Schema.optionalKey(Schema.Array(HermesDecisionRelation)),
};
/** What a briefing is compiled from. A send repeats it, and the server compiles it again. */
const briefingSelection = {
  profile: HermesBriefingProfile,
  scope: HermesBriefingScope,
  allowedCategories: Schema.Array(HermesBriefingCategory),
  maxChars: HermesBriefingMaxChars,
};

const HermesRpcInputs = {
  // An empty struct accepts every object, so an empty record is what refuses unknown keys.
  projectsList: Schema.Record(Schema.String, Schema.Never),
  projectsGet: Schema.Struct(project),
  roadmapGet: Schema.Struct(project),
  nodesGet: Schema.Struct({ ...project, id: HermesId }),
  eventsList: Schema.Struct({
    ...project,
    cursor: Schema.optionalKey(HermesId),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  snapshotsList: Schema.Struct(project),
  backupVerify: Schema.Struct({ ...project, backupId: HermesId }),
  contextPreview: Schema.Struct({ ...project, ...briefingSelection }),
  contextManifests: Schema.Struct(project),
  linksList: Schema.Struct(project),
  handoffsList: Schema.Struct(project),
  fatigueGet: Schema.Struct(project),
  gitEvidenceList: Schema.Struct(project),
  ciEvidenceList: Schema.Struct(project),
  terminalEvidenceList: Schema.Struct(project),
  runtimePolicyGet: Schema.Struct(project),
  capabilitiesList: Schema.Struct(project),
  interruptedApprovalsList: Schema.Struct(project),
  /** Without `observation`, the answer holds the latest read of each source. */
  memorySourcesList: Schema.Struct({ ...project, observation: Schema.optional(HermesId) }),

  projectsCreate: Schema.Struct({
    ...initialProjectCreate,
    data: Schema.Struct({ ...projectFields, name: TrimmedNonEmptyString }),
  }),
  projectsUpdate: Schema.Struct({
    ...projectWrite,
    patch: Schema.Struct({ ...projectFields, name: Schema.optionalKey(TrimmedNonEmptyString) }),
  }),
  projectsDelete: Schema.Struct(projectWrite),
  nodesCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({ ...nodeFields, title: TrimmedNonEmptyString, parent: HermesId }),
  }),
  nodesUpdate: Schema.Struct({
    ...existing,
    patch: Schema.Struct({
      ...nodeFields,
      title: Schema.optionalKey(TrimmedNonEmptyString),
      parent: Schema.optionalKey(HermesId),
      progress: Schema.optionalKey(
        Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
      ),
      execution: Schema.optionalKey(HermesExecution),
      review: Schema.optionalKey(HermesReview),
      // Only a verdict on a request approves or rejects a delivery.
      approval: Schema.optionalKey(Schema.Literals(["not_required", "awaiting"])),
      blocked: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: TrimmedNonEmptyString }))),
    }),
  }),
  nodesDelete: Schema.Struct(existing),
  dependenciesCreate: Schema.Struct({ ...projectWrite, from: HermesId, to: HermesId }),
  dependenciesDelete: Schema.Struct({ ...projectWrite, from: HermesId, to: HermesId }),
  milestonesCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({ ...milestoneFields, title: TrimmedNonEmptyString }),
  }),
  milestonesUpdate: Schema.Struct({
    ...existing,
    patch: Schema.Struct({ ...milestoneFields, title: Schema.optionalKey(TrimmedNonEmptyString) }),
  }),
  milestonesDelete: Schema.Struct(existing),
  approvalsCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({
      node: HermesId,
      kind: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString,
      justification: TrimmedNonEmptyString,
      decision: Schema.optionalKey(HermesId),
      gate: Schema.optionalKey(Schema.Boolean),
      priority: Text,
      impact: Text,
      proposal: Text,
      alternatives: Texts,
      consequences: Text,
      docs: Texts,
    }),
  }),
  approvalsDecide: Schema.Struct({
    ...existing,
    verdict: Schema.Literals(["Aprovar", "Rejeitar", "Solicitar revisão"]),
    reason: TrimmedNonEmptyString,
  }),
  decisionsCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({ ...decisionFields, node: HermesId, title: TrimmedNonEmptyString }),
  }),
  decisionsUpdate: Schema.Struct({
    ...existing,
    patch: Schema.Struct({
      ...decisionFields,
      node: Schema.optionalKey(HermesId),
      title: Schema.optionalKey(TrimmedNonEmptyString),
      status: Schema.optionalKey(HermesDecisionStatus),
      reason: Text,
    }),
  }),
  evidenceCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({
      node: HermesId,
      type: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString,
      author: TrimmedNonEmptyString,
      ref: Text,
      criterion: Schema.optionalKey(Schema.NullOr(HermesId)),
      doc: Schema.optionalKey(Schema.NullOr(HermesId)),
      submitted: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  evidenceVerify: Schema.Struct(existing),
  evidenceDelete: Schema.Struct(existing),
  snapshotsCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({ label: TrimmedNonEmptyString }),
  }),
  backupCreate: Schema.Struct(projectWrite),
  backupRestore: Schema.Struct({ ...projectWrite, backupId: HermesId }),
  contextSend: Schema.Struct({
    ...projectWrite,
    ...briefingSelection,
    target: HermesBriefingTarget,
    consent: Schema.Literal(true),
    /** The digest of the preview that the person read. Any other text is refused. */
    consentSha256: HermesSha256,
  }),
  linksCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({
      node: HermesId,
      environment: HermesId,
      targetKind: HermesT3TargetKind,
      externalId: HermesId,
      role: HermesT3LinkRole,
      parentRunId: Schema.optionalKey(HermesId),
      parentThreadId: Schema.optionalKey(HermesId),
      worktreePath: Schema.optionalKey(HermesWorktreePath),
    }),
  }),
  linksDelete: Schema.Struct(existing),
  linksReconcile: Schema.Struct(projectWrite),
  linksCaptureEvidence: Schema.Struct({
    ...projectWrite,
    node: HermesId,
    source: Schema.Struct({ kind: Schema.Literals(["link", "handoff"]), id: HermesId }),
  }),
  handoffsCreate: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({
      node: HermesId,
      environment: HermesId,
      fromThreadId: HermesId,
      toThreadId: HermesId,
      manifestId: HermesId,
      summary: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
    }),
  }),
  memorySourcesAuthorize: Schema.Struct({
    ...projectWrite,
    data: Schema.Struct({
      label: HermesSourceLabel,
      vault: HermesVaultName,
      scope: Schema.Array(HermesSourcePath).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    }),
  }),
  memorySourcesRevoke: Schema.Struct(existing),
  memorySourcesObserve: Schema.Struct(existing),
};

const readErrors = [
  EnvironmentAuthorizationError,
  HermesAuthorizationError,
  HermesValidationError,
  HermesUnavailableError,
  HermesNotFoundError,
] as const;
const HermesReadError = Schema.Union(readErrors);
const HermesWriteError = Schema.Union([...readErrors, HermesConflictError, HermesLineageError]);

const revision = { revision: NonNegativeInt };
const written = <S extends Schema.Top>(record: S) =>
  Schema.Struct({ ...revision, projectId: HermesId, lineageId: HermesId, record });
const HermesDeleted = Schema.Struct({ ...revision, projectId: HermesId, lineageId: HermesId });

const ProjectEntry = Schema.Struct({
  ...revision,
  record: HermesProject,
  lineageId: HermesId,
  linkState: HermesLinkState,
});
const SnapshotEntry = Schema.Struct({ ...revision, record: HermesSnapshot });
const ManifestEntry = Schema.Struct({ ...revision, record: HermesBriefingManifest });
const LinkEntry = Schema.Struct({ ...revision, record: HermesT3Link });
const HandoffEntry = Schema.Struct({ ...revision, record: HermesHandoffCheckpoint });
const GitEvidenceEntry = Schema.Struct({ ...revision, record: HermesGitEvidence });
const CiEvidenceEntry = Schema.Struct({ ...revision, record: HermesCiEvidence });
const TerminalEvidenceEntry = Schema.Struct({ ...revision, record: HermesTerminalEvidence });
const RuntimePolicyEntry = Schema.Struct({ ...revision, record: HermesRuntimePolicy });
const CapabilityEntry = Schema.Struct({ ...revision, record: HermesProviderCapability });
const InterruptedApprovalEntry = Schema.Struct({
  ...revision,
  record: HermesInterruptedApproval,
});
const MemorySourceEntry = Schema.Struct({ ...revision, record: HermesMemorySource });
const SourceObservationEntry = Schema.Struct({ ...revision, record: HermesSourceObservation });

/** Every Hermes RPC, nineteen reads and then thirty writes. */
export const HermesWsRpcDefinitions = [
  Rpc.make(HERMES_WS_METHODS.projectsList, {
    payload: HermesRpcInputs.projectsList,
    success: Schema.Struct({ projects: Schema.Array(ProjectEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.projectsGet, {
    payload: HermesRpcInputs.projectsGet,
    success: ProjectEntry,
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.roadmapGet, {
    payload: HermesRpcInputs.roadmapGet,
    success: HermesRoadmapSummary,
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.nodesGet, {
    payload: HermesRpcInputs.nodesGet,
    success: Schema.Struct({ ...revision, record: HermesNode, progress: HermesProgress }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.eventsList, {
    payload: HermesRpcInputs.eventsList,
    success: Schema.Struct({
      events: Schema.Array(HermesEvent),
      nextCursor: Schema.NullOr(HermesId),
    }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.snapshotsList, {
    payload: HermesRpcInputs.snapshotsList,
    success: Schema.Struct({ snapshots: Schema.Array(SnapshotEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.backupVerify, {
    payload: HermesRpcInputs.backupVerify,
    success: Schema.Struct({
      manifest: HermesBackupManifest,
      valid: Schema.Boolean,
      problems: Schema.Array(Schema.String),
    }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.contextPreview, {
    payload: HermesRpcInputs.contextPreview,
    success: HermesBriefingPreview,
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.contextManifests, {
    payload: HermesRpcInputs.contextManifests,
    success: Schema.Struct({ manifests: Schema.Array(ManifestEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.linksList, {
    payload: HermesRpcInputs.linksList,
    success: Schema.Struct({ links: Schema.Array(LinkEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.handoffsList, {
    payload: HermesRpcInputs.handoffsList,
    success: Schema.Struct({ handoffs: Schema.Array(HandoffEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.fatigueGet, {
    payload: HermesRpcInputs.fatigueGet,
    success: HermesReapprovalFatigue,
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.gitEvidenceList, {
    payload: HermesRpcInputs.gitEvidenceList,
    success: Schema.Struct({ evidence: Schema.Array(GitEvidenceEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.ciEvidenceList, {
    payload: HermesRpcInputs.ciEvidenceList,
    success: Schema.Struct({ evidence: Schema.Array(CiEvidenceEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.terminalEvidenceList, {
    payload: HermesRpcInputs.terminalEvidenceList,
    success: Schema.Struct({ evidence: Schema.Array(TerminalEvidenceEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.runtimePolicyGet, {
    payload: HermesRpcInputs.runtimePolicyGet,
    success: Schema.Struct({ policies: Schema.Array(RuntimePolicyEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.capabilitiesList, {
    payload: HermesRpcInputs.capabilitiesList,
    success: Schema.Struct({ capabilities: Schema.Array(CapabilityEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.interruptedApprovalsList, {
    payload: HermesRpcInputs.interruptedApprovalsList,
    success: Schema.Struct({ approvals: Schema.Array(InterruptedApprovalEntry) }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.memorySourcesList, {
    payload: HermesRpcInputs.memorySourcesList,
    // The observations of a revoked source are not in here.
    success: Schema.Struct({
      sources: Schema.Array(MemorySourceEntry),
      observations: Schema.Array(SourceObservationEntry),
    }),
    error: HermesReadError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.projectsCreate, {
    payload: HermesRpcInputs.projectsCreate,
    success: written(HermesProject),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.projectsUpdate, {
    payload: HermesRpcInputs.projectsUpdate,
    success: written(HermesProject),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.projectsDelete, {
    payload: HermesRpcInputs.projectsDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.nodesCreate, {
    payload: HermesRpcInputs.nodesCreate,
    success: written(HermesNode),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.nodesUpdate, {
    payload: HermesRpcInputs.nodesUpdate,
    success: written(HermesNode),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.nodesDelete, {
    payload: HermesRpcInputs.nodesDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.dependenciesCreate, {
    payload: HermesRpcInputs.dependenciesCreate,
    success: written(HermesDependency),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.dependenciesDelete, {
    payload: HermesRpcInputs.dependenciesDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.milestonesCreate, {
    payload: HermesRpcInputs.milestonesCreate,
    success: written(HermesMilestone),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.milestonesUpdate, {
    payload: HermesRpcInputs.milestonesUpdate,
    success: written(HermesMilestone),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.milestonesDelete, {
    payload: HermesRpcInputs.milestonesDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.approvalsCreate, {
    payload: HermesRpcInputs.approvalsCreate,
    success: written(HermesApprovalRequest),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.approvalsDecide, {
    payload: HermesRpcInputs.approvalsDecide,
    success: written(HermesApprovalRequest),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.decisionsCreate, {
    payload: HermesRpcInputs.decisionsCreate,
    success: written(HermesDecision),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.decisionsUpdate, {
    payload: HermesRpcInputs.decisionsUpdate,
    success: written(HermesDecision),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.evidenceCreate, {
    payload: HermesRpcInputs.evidenceCreate,
    success: written(HermesEvidence),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.evidenceVerify, {
    payload: HermesRpcInputs.evidenceVerify,
    success: written(HermesEvidence),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.evidenceDelete, {
    payload: HermesRpcInputs.evidenceDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.snapshotsCreate, {
    payload: HermesRpcInputs.snapshotsCreate,
    success: written(HermesSnapshot),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.backupCreate, {
    payload: HermesRpcInputs.backupCreate,
    success: HermesBackupManifest,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.backupRestore, {
    payload: HermesRpcInputs.backupRestore,
    success: HermesRestoreReport,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.contextSend, {
    payload: HermesRpcInputs.contextSend,
    success: written(HermesBriefingManifest),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.linksCreate, {
    payload: HermesRpcInputs.linksCreate,
    success: written(HermesT3Link),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.linksDelete, {
    payload: HermesRpcInputs.linksDelete,
    success: HermesDeleted,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.linksReconcile, {
    payload: HermesRpcInputs.linksReconcile,
    success: HermesReconciliationReport,
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.linksCaptureEvidence, {
    payload: HermesRpcInputs.linksCaptureEvidence,
    success: written(HermesEvidence),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.handoffsCreate, {
    payload: HermesRpcInputs.handoffsCreate,
    success: written(HermesHandoffCheckpoint),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.memorySourcesAuthorize, {
    payload: HermesRpcInputs.memorySourcesAuthorize,
    success: written(HermesMemorySource),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.memorySourcesRevoke, {
    payload: HermesRpcInputs.memorySourcesRevoke,
    success: written(HermesMemorySource),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
  Rpc.make(HERMES_WS_METHODS.memorySourcesObserve, {
    payload: HermesRpcInputs.memorySourcesObserve,
    success: written(HermesMemorySource),
    error: HermesWriteError,
  }).annotate(Rpc.ParseOptions, HERMES_PARSE_OPTIONS),
] as const;
