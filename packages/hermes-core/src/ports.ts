import type {
  ApprovalRequest,
  BriefingManifest,
  Decision,
  Dependency,
  CiEvidence,
  Evidence,
  GitEvidence,
  HandoffCheckpoint,
  HermesEvent,
  HermesNode,
  InterruptedApproval,
  MemorySource,
  SourceObservation,
  Link,
  Milestone,
  Project,
  ProviderCapability,
  RuntimePolicy,
  Snapshot,
  T3Link,
  TerminalEvidence,
} from "./types.ts";

export interface ClockPort {
  nowIso(): string;
  nowMs(): number;
}

export interface IdPort {
  /** Returns a new unique identifier that starts with `prefix` and a hyphen. */
  nextId(prefix: string): string;
}

export interface DigestPort {
  /** Lowercase hexadecimal SHA-256 of the UTF-8 encoding of `utf8Text`. */
  sha256Hex(utf8Text: string): string;
}

/** The clock and identifiers that every state-changing operation receives from its caller. */
export interface DomainDeps {
  readonly clock: ClockPort;
  readonly ids: IdPort;
}

export interface ProjectScope {
  readonly projectId: string;
}

/** `id` is unique only inside its project, so a lookup always carries both. */
export interface EntityKey extends ProjectScope {
  readonly id: string;
}

export interface Versioned<T> {
  readonly record: T;
  readonly revision: number;
}

/** `expectedRevision` is `null` when creating; a stale value rejects the write. */
export interface VersionedWrite<T> extends ProjectScope {
  readonly record: T;
  readonly expectedRevision: number | null;
}

export type WriteResult =
  | { readonly status: "written"; readonly revision: number }
  | { readonly status: "conflict"; readonly currentRevision: number | null };

export interface EntityRepository<T> {
  get(key: EntityKey): Versioned<T> | null;
  list(scope: ProjectScope): ReadonlyArray<Versioned<T>>;
  put(write: VersionedWrite<T>): WriteResult;
  remove(key: EntityKey, expectedRevision: number): WriteResult;
}

export interface DependencyKey extends ProjectScope {
  readonly from: string;
  readonly to: string;
  readonly source: string;
}

export interface DependencyRepository {
  list(scope: ProjectScope): ReadonlyArray<Versioned<Dependency>>;
  put(write: VersionedWrite<Dependency>): WriteResult;
  remove(key: DependencyKey, expectedRevision: number): WriteResult;
}

export interface EventCursor extends ProjectScope {
  readonly afterSequence: number;
  readonly limit: number;
}

export interface SequencedEvent {
  readonly sequence: number;
  readonly event: HermesEvent;
}

/** Append-only: history is never edited or removed. */
export interface EventRepository {
  append(scope: ProjectScope, event: HermesEvent): SequencedEvent;
  list(cursor: EventCursor): ReadonlyArray<SequencedEvent>;
}

export interface IdempotencyKey extends ProjectScope {
  readonly subject: string;
  readonly operation: string;
  readonly key: string;
}

export interface IdempotencyRecord extends IdempotencyKey {
  /** A replay with the same key and another hash is a divergence, never a duplicate. */
  readonly requestHash: string;
  readonly result: string;
  readonly recordedAt: string;
}

export interface IdempotencyRepository {
  find(key: IdempotencyKey): IdempotencyRecord | null;
  record(entry: IdempotencyRecord): void;
}

export interface DeliveryLineageEntry extends ProjectScope {
  readonly nodeId: string;
  readonly sequence: number;
  readonly deliveryContentHash: string;
  readonly deliveryRevision: string;
  readonly recordedAt: string;
}

export interface LineageRepository {
  latest(scope: ProjectScope, nodeId: string): DeliveryLineageEntry | null;
  list(scope: ProjectScope, nodeId: string): ReadonlyArray<DeliveryLineageEntry>;
  append(entry: DeliveryLineageEntry): void;
}

export interface HermesTransaction {
  readonly projects: EntityRepository<Project>;
  readonly nodes: EntityRepository<HermesNode>;
  readonly dependencies: DependencyRepository;
  readonly milestones: EntityRepository<Milestone>;
  readonly approvals: EntityRepository<ApprovalRequest>;
  readonly decisions: EntityRepository<Decision>;
  readonly evidence: EntityRepository<Evidence>;
  readonly snapshots: EntityRepository<Snapshot>;
  readonly briefingManifests: EntityRepository<BriefingManifest>;
  readonly t3Links: EntityRepository<T3Link>;
  readonly handoffCheckpoints: EntityRepository<HandoffCheckpoint>;
  readonly gitEvidence: EntityRepository<GitEvidence>;
  readonly ciEvidence: EntityRepository<CiEvidence>;
  readonly terminalEvidence: EntityRepository<TerminalEvidence>;
  readonly runtimePolicies: EntityRepository<RuntimePolicy>;
  readonly providerCapabilities: EntityRepository<ProviderCapability>;
  readonly interruptedApprovals: EntityRepository<InterruptedApproval>;
  readonly memorySources: EntityRepository<MemorySource>;
  readonly sourceObservations: EntityRepository<SourceObservation>;
  readonly links: EntityRepository<Link>;
  readonly events: EventRepository;
  readonly idempotency: IdempotencyRepository;
  readonly lineage: LineageRepository;
}

/**
 * Work is synchronous so that no driver can interleave another writer inside a transaction.
 * A thrown error rolls everything back, state and events together.
 */
export interface HermesRepositoryPort {
  withTransaction<T>(scope: ProjectScope, work: (transaction: HermesTransaction) => T): T;
}
