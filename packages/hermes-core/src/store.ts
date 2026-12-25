import type { DomainDeps } from "./ports.ts";
import { normalizeNode } from "./states.ts";
import type { Evidence, HermesEvent, HermesNode, HermesState, LegacyNode } from "./types.ts";
import { validate } from "./validate.ts";

export const VERSION = 3;
export const KEY = "atlas-v2";
export const LEGACY_KEY = "atlas-v1";
export const CORRUPT_KEY = "atlas-corrupt-backup";

const REQUIRED = [
  "nodes",
  "docs",
  "decisions",
  "events",
  "approvals",
  "dependencies",
  "evidence",
  "integrations",
] as const;
const EXTRA = [
  "projects",
  "milestones",
  "agentRuns",
  "snapshots",
  "links",
  "syncRuns",
  "connections",
  "presets",
  "supervision",
  "learningLog",
] as const;

type PersistedState = Pick<HermesState, (typeof REQUIRED)[number]> & Partial<HermesState>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isNodeShape = (value: unknown): boolean =>
  isObject(value) && ["id", "p", "parent", "title"].every((key) => typeof value[key] === "string");

function isPersistedState(value: unknown): value is PersistedState {
  if (!isObject(value) || !REQUIRED.every((key) => Array.isArray(value[key]))) return false;
  return Array.isArray(value.nodes) && value.nodes.every(isNodeShape);
}

const withCollections = (s: PersistedState): HermesState => ({
  ...s,
  projects: s.projects ?? [],
  milestones: s.milestones ?? [],
  agentRuns: s.agentRuns ?? [],
  snapshots: s.snapshots ?? [],
  links: s.links ?? [],
  syncRuns: s.syncRuns ?? [],
  connections: s.connections ?? [],
  presets: s.presets ?? [],
  supervision: s.supervision ?? [],
  learningLog: s.learningLog ?? [],
});

/** The user's records come first; the seed only adds what they do not have. */
function completeWith<T extends { readonly id: string }>(
  current: ReadonlyArray<T>,
  seed: ReadonlyArray<T>,
): Array<T> {
  const known = new Set(current.map((record) => record.id));
  return [
    ...current.map((record) => ({ ...seed.find((base) => base.id === record.id), ...record })),
    ...seed.filter((base) => !known.has(base.id)),
  ];
}

function upgradeNode(raw: HermesNode | LegacyNode): HermesNode {
  const node = { ...normalizeNode(raw) };
  delete (node as { status?: string }).status;
  return node;
}

const EVIDENCE_DEFAULTS = {
  type: "Documento",
  origin: "Local",
  author: "Diretor",
  date: null,
  ref: "",
  criterion: null,
  verification: "declared",
};

function upgradeEvidence(evidence: Evidence, index: number): Evidence {
  const defaults = { id: `evd-v1-${index}`, ...EVIDENCE_DEFAULTS };
  return { ...defaults, ...evidence };
}

function upgradeEvent(event: HermesEvent, index: number): HermesEvent {
  const defaults = { id: `ev-v1-${index}`, nature: event.ai ? "ai_suggestion" : "fact" };
  return { ...defaults, ...event };
}

/** Versions 1 and 2 to 3. User edits win; version 2 only gains the new collections, empty. */
export function migrate(input: unknown, seed?: () => HermesState): HermesState {
  if (!isPersistedState(input)) throw new Error("Estrutura de estado irreconhecível");
  if (input.version === VERSION) return input as HermesState;
  if (input.version !== undefined && input.version > VERSION) {
    throw new Error("Estado criado por uma versão mais nova");
  }
  const s = withCollections(structuredClone(input));
  s.version = VERSION;
  if (input.version === 2) return s;
  s.nodes = s.nodes.map(upgradeNode);
  s.evidence = s.evidence.map(upgradeEvidence);
  s.events = s.events.map(upgradeEvent);
  if (!seed) return s;
  const base = seed();
  s.docs = completeWith(s.docs, base.docs);
  s.decisions = completeWith(s.decisions, base.decisions);
  if (s.projects.length === 0) s.projects = base.projects;
  if (s.milestones.length === 0) s.milestones = base.milestones;
  if (s.agentRuns.length === 0) s.agentRuns = base.agentRuns;
  if (s.links.length === 0) s.links = base.links;
  return s;
}

// Identifiers reach attributes and routes, so only inert characters are accepted.
const SAFE_ID = /^(?:ext:[\w.:#/?-]{1,200}|[\w.:#/-]{1,200})$/;
const REFERENCES = [
  "id",
  "p",
  "parent",
  "node",
  "doc",
  "decision",
  "from",
  "to",
  "target",
  "replaces",
  "supersededBy",
];
const REFERENCE_LISTS = ["nodes", "members", "evidenceIds", "docs", "refs"];
const RECORD_LISTS = ["criteria", "relations"];

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** Checks the model's own identifiers; external metadata is free text, escaped when shown. */
export function assertRecord(record: unknown): void {
  if (!isObject(record)) return;
  for (const key of REFERENCES) {
    const value = record[key];
    if (typeof value === "string" && value && !SAFE_ID.test(value)) {
      throw new Error(`Identificador inseguro em ${key}`);
    }
  }
  for (const key of REFERENCE_LISTS) {
    for (const value of listOf(record[key])) {
      if (typeof value !== "string") assertRecord(value);
      else if (!SAFE_ID.test(value)) throw new Error(`Identificador inseguro em ${key}`);
    }
  }
  for (const key of RECORD_LISTS) for (const value of listOf(record[key])) assertRecord(value);
}

export function assertSafe(state: Partial<HermesState>): void {
  for (const key of [...REQUIRED, ...EXTRA]) {
    for (const record of listOf(state[key])) assertRecord(record);
  }
}

export interface StoragePort {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type LoadResult =
  | { state: HermesState; status: "new" | "loaded" | "migrated" }
  | { state: HermesState; status: "recovered"; backupSaved: boolean; error: string };

export interface HermesStore {
  /** Unreadable content whose copy could not be saved; saving is refused while it exists. */
  unrecovered(): string | null;
  discardUnrecovered(): void;
  load(): LoadResult;
  save(state: HermesState): void;
  reset(): HermesState;
  exportBackup(state: HermesState): string;
  importBackup(text: string): HermesState;
}

const FATAL = ["duplicate-id", "hierarchy-cycle", "cross-project"];

export function createStore(
  storage: StoragePort,
  seed: () => HermesState,
  deps: DomainDeps,
): HermesStore {
  let held: string | null = null;

  const accept = (input: unknown): HermesState => {
    const state = migrate(input, seed);
    assertSafe(state);
    const projectIds = state.projects.map((project) => project.id);
    const fatal = validate(state, projectIds).find((issue) => FATAL.includes(issue.code));
    if (projectIds.length > 0 && fatal) throw new Error(`Estado inconsistente: ${fatal.message}`);
    return state;
  };
  // A new epoch lets callers discard answers that were requested for the replaced state.
  const replacing = (state: HermesState): HermesState => ({
    ...state,
    epoch: `${deps.clock.nowMs().toString(36)}-${deps.ids.nextId("epoch")}`,
  });
  const save = (state: HermesState): void => {
    if (held !== null) {
      throw Object.assign(new Error("Gravação suspensa para preservar o estado original"), {
        code: "unrecovered",
      });
    }
    storage.setItem(KEY, JSON.stringify(state));
  };
  const preserve = (text: string): void => {
    try {
      storage.setItem(CORRUPT_KEY, text);
      held = null;
    } catch {
      held = text;
    }
  };

  return {
    unrecovered: () => held,
    discardUnrecovered() {
      held = null;
    },
    load() {
      const current = storage.getItem(KEY);
      const text = current ?? storage.getItem(LEGACY_KEY);
      if (text === null) {
        held = null;
        return { state: seed(), status: "new" };
      }
      try {
        const state = accept(JSON.parse(text));
        held = null;
        return { state, status: current === null ? "migrated" : "loaded" };
      } catch (error) {
        preserve(text);
        return {
          state: seed(),
          status: "recovered",
          backupSaved: held === null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    save,
    reset() {
      held = null;
      const state = replacing(seed());
      save(state);
      return state;
    },
    exportBackup(state) {
      const exportedAt = deps.clock.nowIso();
      return JSON.stringify(
        { format: "atlas-backup", version: VERSION, exportedAt, state },
        null,
        2,
      );
    },
    importBackup(text) {
      const data: unknown = JSON.parse(text);
      if (!isObject(data) || data.format !== "atlas-backup") {
        throw new Error("Arquivo não é um backup do Atlas");
      }
      return replacing(accept(data.state));
    },
  };
}
