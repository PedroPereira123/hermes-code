import type * as NodeSqlite from "node:sqlite";

import { canonicalizeJson } from "@t3tools/hermes-core/canonical";
import type {
  ClockPort,
  DependencyRepository,
  EntityRepository,
  EventRepository,
  HermesRepositoryPort,
  HermesTransaction,
  IdempotencyKey,
  IdempotencyRecord,
  LineageRepository,
  ProjectScope,
  Versioned,
  WriteResult,
} from "@t3tools/hermes-core/ports";
import { redactDeep } from "@t3tools/hermes-core/redact";
import type { Dependency, HermesEvent, Link, Project } from "@t3tools/hermes-core/types";
import * as Schema from "effect/Schema";

import { isRecordAuthorization, type HermesRecordAuthorization } from "./authorize.ts";
import {
  newLineageId,
  reconcileHermesLinks,
  refreshProjectLinkState,
  type HermesDatabase,
  type HermesLinkState,
  type ReconcileLinks,
} from "./HermesSqlite.ts";

export class HermesUnauthorizedWriteError extends Schema.TaggedError<HermesUnauthorizedWriteError>()(
  "HermesUnauthorizedWriteError",
  {},
) {
  override get message(): string {
    return "A Hermes write needs an authorization that was decided against the stored record.";
  }
}

type Row = Record<string, NodeSqlite.SQLOutputValue>;

export interface StoredProject extends Versioned<Project> {
  readonly lineageId: string;
  readonly linkState: HermesLinkState;
}

interface StoredIdempotencyRecord extends IdempotencyRecord {
  readonly lineageId: string;
}

/** A briefing that may already be with its thread, while nothing records yet that it was sent. */
export interface PendingDispatch extends IdempotencyKey {
  readonly requestHash: string;
  /** What T3 knows the message by, so a send that is resumed never becomes a second message. */
  readonly dispatchKey: string;
  readonly lineageId: string;
  readonly createdAt: string;
}

const RECORD_TABLES = {
  nodes: "hermes_nodes",
  milestones: "hermes_milestones",
  approvals: "hermes_approvals",
  decisions: "hermes_decisions",
  evidence: "hermes_evidence",
  snapshots: "hermes_snapshots",
  t3Links: "hermes_t3_links",
  handoffCheckpoints: "hermes_handoff_checkpoints",
  gitEvidence: "hermes_git_evidence",
  ciEvidence: "hermes_ci_evidence",
  terminalEvidence: "hermes_terminal_evidence",
  runtimePolicies: "hermes_runtime_policies",
  providerCapabilities: "hermes_provider_capabilities",
  interruptedApprovals: "hermes_interrupted_approvals",
  memorySources: "hermes_memory_sources",
  sourceObservations: "hermes_source_observations",
} as const;
export type RecordCollection = keyof typeof RECORD_TABLES;
// Apart from the records above, because no patch or generic write can reach a manifest.
const BRIEFING_MANIFESTS_TABLE = "hermes_briefing_manifests";

export interface HermesStoreTransaction extends HermesTransaction {
  /** Every write below is refused until this receives a decision made on the stored record. */
  authorize(authorization: HermesRecordAuthorization): void;
  project(): StoredProject | null;
  /** The revision this transaction gives to everything it writes. */
  nextRevision(): number;
  /** Derives the link state of the project again, after its links changed. */
  refreshLinkState(): void;
  readonly idempotency: {
    find(key: IdempotencyKey): StoredIdempotencyRecord | null;
    record(entry: IdempotencyRecord): void;
  };
  readonly briefingDispatches: {
    find(key: IdempotencyKey): PendingDispatch | null;
    list(): ReadonlyArray<PendingDispatch>;
    hasAny(): boolean;
    reserve(entry: PendingDispatch): void;
    release(key: IdempotencyKey): void;
  };
}

interface SyntheticEvent {
  readonly sequence: number;
  readonly event: HermesEvent;
}

interface IngestionOptions {
  /** Runs inside the open transaction, after the insert and before the commit. */
  readonly pauseAfterInsert?: ((checkpoint: number) => void) | undefined;
}

interface IngestionResult {
  readonly inserted: number;
  readonly duplicates: number;
  readonly lastSequence: number;
}

export interface HermesRepository extends HermesRepositoryPort {
  withTransaction<T>(scope: ProjectScope, work: (transaction: HermesStoreTransaction) => T): T;
  /** Works inside the transaction that a restore already holds open, and commits with it. */
  joinTransaction<T>(scope: ProjectScope, work: (transaction: HermesStoreTransaction) => T): T;
  /** Reads one snapshot without a write lock. The transaction it hands over refuses every write. */
  read<T>(scope: ProjectScope, work: (transaction: HermesStoreTransaction) => T): T;
  listProjects(): ReadonlyArray<StoredProject>;
  /** Returns how many links changed. Repeating it with the same answers changes none. */
  reconcileLinks(reconcile: ReconcileLinks): number;
  ingestSyntheticEvents(
    streamId: string,
    events: ReadonlyArray<SyntheticEvent>,
    options?: IngestionOptions,
  ): IngestionResult;
}

const parse = <T>(value: NodeSqlite.SQLOutputValue | undefined): T => JSON.parse(String(value));
const versioned = <T>(row: Row): Versioned<T> => ({
  record: parse<T>(row.data_json),
  revision: Number(row.revision),
});
const storedProject = (row: Row): StoredProject => ({
  ...versioned<Project>(row),
  lineageId: String(row.lineage_id),
  linkState: String(row.link_state) as HermesLinkState,
});

function makeTransaction(
  db: NodeSqlite.DatabaseSync,
  { projectId }: ProjectScope,
  clock: ClockPort,
) {
  let authorized = false;
  let revision: number | undefined;

  const requireAuthorization = (scope: ProjectScope) => {
    if (!authorized || scope.projectId !== projectId) throw new HermesUnauthorizedWriteError();
  };
  const project = (): StoredProject | null => {
    const row = db.prepare("SELECT * FROM hermes_projects WHERE id = ?").get(projectId);
    return row === undefined ? null : storedProject(row);
  };
  const nextRevision = (): number => {
    requireAuthorization({ projectId });
    revision ??= Number(
      db
        .prepare(
          "UPDATE hermes_projects SET revision = revision + 1, updated_at = ? WHERE id = ? RETURNING revision",
        )
        .get(clock.nowIso(), projectId)?.revision,
    );
    return revision;
  };
  const conflict = (currentRevision: number | null): WriteResult => ({
    status: "conflict",
    currentRevision,
  });

  const entities = <T extends { readonly id: string }>(table: string): EntityRepository<T> => {
    const get = (id: string) => {
      const row = db
        .prepare(`SELECT revision, data_json FROM ${table} WHERE project_id = ? AND id = ?`)
        .get(projectId, id);
      return row === undefined ? null : versioned<T>(row);
    };
    return {
      get: (key) => (key.projectId === projectId ? get(key.id) : null),
      list: (scope) =>
        scope.projectId === projectId
          ? db
              .prepare(
                `SELECT revision, data_json FROM ${table} WHERE project_id = ? ORDER BY rowid`,
              )
              .all(projectId)
              .map((row) => versioned<T>(row))
          : [],
      put(write) {
        requireAuthorization(write);
        const current = get(write.record.id)?.revision ?? null;
        if (current !== write.expectedRevision) return conflict(current);
        const next = nextRevision();
        db.prepare(
          `INSERT INTO ${table} (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id, id) DO UPDATE SET revision = excluded.revision, data_json = excluded.data_json`,
        ).run(projectId, write.record.id, next, JSON.stringify(write.record));
        return { status: "written", revision: next };
      },
      remove(key, expectedRevision) {
        requireAuthorization(key);
        const current = get(key.id)?.revision ?? null;
        if (current !== expectedRevision) return conflict(current);
        db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND id = ?`).run(projectId, key.id);
        return { status: "written", revision: nextRevision() };
      },
    };
  };

  const projects: EntityRepository<Project> = {
    get: (key) => (key.projectId === projectId && key.id === projectId ? project() : null),
    list: (scope) => (scope.projectId === projectId ? [project()].filter((row) => !!row) : []),
    put({ record, expectedRevision, ...scope }) {
      requireAuthorization(scope);
      const current = project()?.revision ?? null;
      if (record.id !== projectId || current !== expectedRevision) return conflict(current);
      if (expectedRevision === null) {
        // A reused identifier starts a lineage of its own, so writes meant for the deleted
        // project cannot reach the new one.
        const reused = db
          .prepare("SELECT 1 FROM hermes_events WHERE project_id = ?")
          .get(projectId);
        const lineage = db.prepare("SELECT value FROM hermes_meta WHERE key = 'lineage_id'").get();
        const now = clock.nowIso();
        db.prepare(
          `INSERT INTO hermes_projects (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
           VALUES (?, ?, 1, 'active', ?, ?, ?)`,
        ).run(
          projectId,
          reused ? newLineageId() : String(lineage?.value),
          JSON.stringify(record),
          now,
          now,
        );
        revision = 1;
        return { status: "written", revision };
      }
      const next = nextRevision();
      db.prepare("UPDATE hermes_projects SET data_json = ? WHERE id = ?").run(
        JSON.stringify(record),
        projectId,
      );
      return { status: "written", revision: next };
    },
    remove(key, expectedRevision) {
      requireAuthorization(key);
      const current = project()?.revision ?? null;
      if (key.id !== projectId || current !== expectedRevision) return conflict(current);
      const next = nextRevision();
      db.prepare("DELETE FROM hermes_projects WHERE id = ?").run(projectId);
      return { status: "written", revision: next };
    },
  };

  const dependencyRevision = (from: string, to: string, source: string) => {
    const row = db
      .prepare(
        "SELECT revision FROM hermes_dependencies WHERE project_id = ? AND from_id = ? AND to_id = ? AND source = ?",
      )
      .get(projectId, from, to, source);
    return row === undefined ? null : Number(row.revision);
  };
  const dependencies: DependencyRepository = {
    list: (scope) =>
      scope.projectId === projectId
        ? db
            .prepare(
              "SELECT revision, data_json FROM hermes_dependencies WHERE project_id = ? ORDER BY rowid",
            )
            .all(projectId)
            .map((row) => versioned<Dependency>(row))
        : [],
    put(write) {
      requireAuthorization(write);
      const { from, to, source = "local" } = write.record;
      const current = dependencyRevision(from, to, source);
      if (current !== write.expectedRevision) return conflict(current);
      const next = nextRevision();
      db.prepare(
        `INSERT INTO hermes_dependencies (project_id, from_id, to_id, source, revision, data_json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, from_id, to_id, source) DO UPDATE SET revision = excluded.revision, data_json = excluded.data_json`,
      ).run(projectId, from, to, source, next, JSON.stringify(write.record));
      return { status: "written", revision: next };
    },
    remove(key, expectedRevision) {
      requireAuthorization(key);
      const current = dependencyRevision(key.from, key.to, key.source);
      if (current !== expectedRevision) return conflict(current);
      db.prepare(
        "DELETE FROM hermes_dependencies WHERE project_id = ? AND from_id = ? AND to_id = ? AND source = ?",
      ).run(projectId, key.from, key.to, key.source);
      return { status: "written", revision: nextRevision() };
    },
  };

  const linkOf = (row: Row): Versioned<Link> => ({
    record: parse<Link>(row.last_known_json),
    revision: Number(row.revision),
  });
  const getLink = (id: string) =>
    db.prepare("SELECT * FROM hermes_links WHERE project_id = ? AND id = ?").get(projectId, id);
  const links: EntityRepository<Link> = {
    get(key) {
      const row = key.projectId === projectId ? getLink(key.id) : undefined;
      return row === undefined ? null : linkOf(row);
    },
    list: (scope) =>
      scope.projectId === projectId
        ? db
            .prepare("SELECT * FROM hermes_links WHERE project_id = ? ORDER BY rowid")
            .all(projectId)
            .map(linkOf)
        : [],
    put(write) {
      requireAuthorization(write);
      const { record } = write;
      const stored = getLink(record.id);
      const current = stored === undefined ? null : Number(stored.revision);
      if (current !== write.expectedRevision) return conflict(current);
      const target = [
        { environment: "github", externalId: record.githubRef },
        { environment: "notion", externalId: record.notionRef },
        { environment: "web", externalId: record.url },
      ].find(({ externalId }) => externalId);
      const next = nextRevision();
      // Editing a link says nothing about its target, so the last observed state stays.
      db.prepare(
        `INSERT INTO hermes_links (project_id, id, environment, external_id, provenance, state, last_known_json, revision, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
         ON CONFLICT (project_id, id) DO UPDATE SET environment = excluded.environment, external_id = excluded.external_id,
           last_known_json = excluded.last_known_json, revision = excluded.revision, updated_at = excluded.updated_at`,
      ).run(
        projectId,
        record.id,
        target?.environment ?? "hermes",
        target?.externalId ?? (record.doc || record.decision || record.evidence || record.id),
        record.createdBy ?? "local",
        JSON.stringify(record),
        next,
        clock.nowIso(),
      );
      return { status: "written", revision: next };
    },
    remove(key, expectedRevision) {
      requireAuthorization(key);
      const stored = getLink(key.id);
      const current = stored === undefined ? null : Number(stored.revision);
      if (current !== expectedRevision) return conflict(current);
      db.prepare("DELETE FROM hermes_links WHERE project_id = ? AND id = ?").run(projectId, key.id);
      return { status: "written", revision: nextRevision() };
    },
  };

  const events: EventRepository = {
    append(scope, event) {
      requireAuthorization(scope);
      const { lastInsertRowid } = db
        .prepare("INSERT INTO hermes_events (project_id, id, data_json) VALUES (?, ?, ?)")
        .run(projectId, event.id, JSON.stringify(event));
      return { sequence: Number(lastInsertRowid), event };
    },
    list: (cursor) =>
      cursor.projectId === projectId
        ? db
            .prepare(
              "SELECT seq, data_json FROM hermes_events WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?",
            )
            .all(projectId, cursor.afterSequence, cursor.limit)
            .map((row) => ({ sequence: Number(row.seq), event: parse<HermesEvent>(row.data_json) }))
        : [],
  };

  const idempotency: HermesStoreTransaction["idempotency"] = {
    find(key) {
      if (key.projectId !== projectId) return null;
      const row = db
        .prepare(
          "SELECT * FROM hermes_idempotency WHERE project_id = ? AND subject = ? AND operation = ? AND idempotency_key = ?",
        )
        .get(projectId, key.subject, key.operation, key.key);
      if (row === undefined) return null;
      const lineageId = String(row.lineage_id);
      const current = project();
      if (current !== null && current.lineageId !== lineageId) return null;
      return {
        ...key,
        requestHash: String(row.request_hash),
        result: String(row.response_json),
        recordedAt: String(row.recorded_at),
        lineageId,
      };
    },
    record(entry) {
      requireAuthorization(entry);
      const lineageId = project()?.lineageId;
      if (lineageId === undefined) throw new HermesUnauthorizedWriteError();
      // Only an entry of another lineage can already be here, because `find` hides those.
      db.prepare(
        `INSERT OR REPLACE INTO hermes_idempotency
         (project_id, subject, operation, idempotency_key, request_hash, response_json, lineage_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        entry.subject,
        entry.operation,
        entry.key,
        entry.requestHash,
        entry.result,
        lineageId,
        entry.recordedAt,
      );
    },
  };

  const pendingDispatch = (row: Row): PendingDispatch => ({
    projectId,
    subject: String(row.subject),
    operation: String(row.operation),
    key: String(row.idempotency_key),
    requestHash: String(row.request_hash),
    dispatchKey: String(row.dispatch_key),
    lineageId: String(row.lineage_id),
    createdAt: String(row.created_at),
  });
  const briefingDispatches: HermesStoreTransaction["briefingDispatches"] = {
    find(key) {
      if (key.projectId !== projectId) return null;
      const row = db
        .prepare(
          "SELECT * FROM hermes_briefing_dispatches WHERE project_id = ? AND subject = ? AND operation = ? AND idempotency_key = ?",
        )
        .get(projectId, key.subject, key.operation, key.key);
      return row === undefined ? null : pendingDispatch(row);
    },
    list: () =>
      db
        .prepare("SELECT * FROM hermes_briefing_dispatches WHERE project_id = ? ORDER BY rowid")
        .all(projectId)
        .map(pendingDispatch),
    hasAny: () =>
      db.prepare("SELECT 1 FROM hermes_briefing_dispatches WHERE project_id = ?").get(projectId) !==
      undefined,
    reserve(entry) {
      requireAuthorization(entry);
      db.prepare(
        `INSERT INTO hermes_briefing_dispatches
         (project_id, subject, operation, idempotency_key, request_hash, dispatch_key, lineage_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        entry.subject,
        entry.operation,
        entry.key,
        entry.requestHash,
        entry.dispatchKey,
        entry.lineageId,
        entry.createdAt,
      );
    },
    release(key) {
      requireAuthorization(key);
      db.prepare(
        "DELETE FROM hermes_briefing_dispatches WHERE project_id = ? AND subject = ? AND operation = ? AND idempotency_key = ?",
      ).run(projectId, key.subject, key.operation, key.key);
    },
  };

  const deliveries = (nodeId: string) =>
    db
      .prepare(
        "SELECT * FROM hermes_delivery_lineage WHERE project_id = ? AND node_id = ? ORDER BY sequence",
      )
      .all(projectId, nodeId)
      .map((row) => ({
        projectId,
        nodeId,
        sequence: Number(row.sequence),
        deliveryContentHash: String(row.delivery_content_hash),
        deliveryRevision: String(row.delivery_revision),
        recordedAt: String(row.recorded_at),
      }));
  const lineage: LineageRepository = {
    latest: (scope, nodeId) =>
      scope.projectId === projectId ? (deliveries(nodeId).at(-1) ?? null) : null,
    list: (scope, nodeId) => (scope.projectId === projectId ? deliveries(nodeId) : []),
    append(entry) {
      requireAuthorization(entry);
      db.prepare(
        `INSERT INTO hermes_delivery_lineage
         (project_id, node_id, sequence, delivery_content_hash, delivery_revision, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        entry.nodeId,
        entry.sequence,
        entry.deliveryContentHash,
        entry.deliveryRevision,
        entry.recordedAt,
      );
    },
  };

  const transaction: HermesStoreTransaction = {
    authorize(authorization) {
      if (!isRecordAuthorization(authorization)) throw new HermesUnauthorizedWriteError();
      authorized = true;
    },
    project,
    nextRevision,
    refreshLinkState() {
      requireAuthorization({ projectId });
      refreshProjectLinkState(db, projectId);
    },
    projects,
    nodes: entities(RECORD_TABLES.nodes),
    dependencies,
    milestones: entities(RECORD_TABLES.milestones),
    approvals: entities(RECORD_TABLES.approvals),
    decisions: entities(RECORD_TABLES.decisions),
    evidence: entities(RECORD_TABLES.evidence),
    snapshots: entities(RECORD_TABLES.snapshots),
    briefingManifests: entities(BRIEFING_MANIFESTS_TABLE),
    t3Links: entities(RECORD_TABLES.t3Links),
    handoffCheckpoints: entities(RECORD_TABLES.handoffCheckpoints),
    gitEvidence: entities(RECORD_TABLES.gitEvidence),
    ciEvidence: entities(RECORD_TABLES.ciEvidence),
    terminalEvidence: entities(RECORD_TABLES.terminalEvidence),
    runtimePolicies: entities(RECORD_TABLES.runtimePolicies),
    providerCapabilities: entities(RECORD_TABLES.providerCapabilities),
    interruptedApprovals: entities(RECORD_TABLES.interruptedApprovals),
    memorySources: entities(RECORD_TABLES.memorySources),
    sourceObservations: entities(RECORD_TABLES.sourceObservations),
    links,
    events,
    idempotency,
    briefingDispatches,
    lineage,
  };
  return {
    transaction,
    // A reference kept after the end must not write outside the transaction that allowed it.
    end() {
      authorized = false;
    },
  };
}

export function makeHermesRepository(database: HermesDatabase, clock: ClockPort): HermesRepository {
  const inScope = <T>(
    db: NodeSqlite.DatabaseSync,
    scope: ProjectScope,
    work: (transaction: HermesStoreTransaction) => T,
  ): T => {
    const { transaction, end } = makeTransaction(db, scope, clock);
    try {
      return work(transaction);
    } finally {
      end();
    }
  };

  const atomically = <T>(work: (db: NodeSqlite.DatabaseSync) => T): T => {
    const { db } = database;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work(db);
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw cause;
    }
  };

  /** Every query of `work` sees the same commit, even if another connection writes meanwhile. */
  const inSnapshot = <T>(work: (db: NodeSqlite.DatabaseSync) => T): T => {
    const { db } = database;
    if (db.isTransaction) return work(db);
    db.exec("BEGIN");
    try {
      return work(db);
    } finally {
      if (db.isTransaction) db.exec("COMMIT");
    }
  };

  const ingest = (
    db: NodeSqlite.DatabaseSync,
    streamId: string,
    { sequence, event }: SyntheticEvent,
    options: IngestionOptions | undefined,
  ) => {
    const safe = redactDeep(event);
    const { changes } = db
      .prepare("INSERT OR IGNORE INTO hermes_events (project_id, id, data_json) VALUES (?, ?, ?)")
      .run(safe.p, safe.id, canonicalizeJson(safe));
    const last = db
      .prepare("SELECT last_sequence FROM hermes_ingestion_checkpoints WHERE stream_id = ?")
      .get(streamId);
    const previous = Number(last?.last_sequence ?? 0);
    // The cursor stops before a gap, so a source that resumes from it sends the late event again.
    const checkpoint = sequence === previous + 1 ? sequence : previous;
    db.prepare(
      "INSERT OR REPLACE INTO hermes_ingestion_checkpoints (stream_id, last_sequence, updated_at) VALUES (?, ?, ?)",
    ).run(streamId, checkpoint, clock.nowIso());
    options?.pauseAfterInsert?.(checkpoint);
    return { inserted: Number(changes) > 0, checkpoint };
  };

  return {
    withTransaction: (scope, work) => atomically((db) => inScope(db, scope, work)),
    joinTransaction(scope, work) {
      const { db } = database;
      // Outside a transaction, each statement would commit on its own.
      if (!db.isTransaction) throw new HermesUnauthorizedWriteError();
      return inScope(db, scope, work);
    },
    read: (scope, work) => inSnapshot((db) => inScope(db, scope, work)),
    listProjects: () =>
      inSnapshot((db) =>
        db.prepare("SELECT * FROM hermes_projects ORDER BY rowid").all().map(storedProject),
      ),
    reconcileLinks: (reconcile) => reconcileHermesLinks(database.db, reconcile, clock.nowIso()),
    // It writes only events and the cursor. No ingested event can move execution, review, or
    // approval, because nothing here touches those records.
    ingestSyntheticEvents(streamId, events, options) {
      let inserted = 0;
      let lastSequence = 0;
      for (const item of events.toSorted((a, b) => a.sequence - b.sequence)) {
        const result = atomically((db) => ingest(db, streamId, item, options));
        if (result.inserted) inserted += 1;
        lastSequence = result.checkpoint;
      }
      return { inserted, duplicates: events.length - inserted, lastSequence };
    },
  };
}
