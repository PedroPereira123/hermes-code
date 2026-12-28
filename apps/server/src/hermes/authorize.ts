import type { HermesDenialReason } from "@t3tools/contracts/hermesDomain";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { undeclaredPaths, valuePaths, type EnumValue } from "@t3tools/hermes-core/schema";

import { isProtectedMode } from "./HermesBackupProtection.ts";
import {
  HERMES_PERMISSIONS,
  type HermesCollection,
  type HermesFieldRule,
  type HermesLockCondition,
  type HermesStamp,
} from "./permissionTable.ts";

type Values = Readonly<Record<string, unknown>>;

export interface HermesSession {
  readonly subject: string;
  readonly method: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export interface HermesOperation {
  readonly session: HermesSession;
  readonly collection: string;
  readonly action: string;
  readonly projectId?: string | undefined;
  /** The top-level fields that this operation writes. */
  readonly fields?: Values | undefined;
  /** The stored record. Without it, no rule about its project, state, or origin can be decided. */
  readonly current?: Values | undefined;
}

/** The call may go on to load the stored record. It does not authorize a write. */
export interface HermesRequestAuthorization {
  readonly allowed: true;
  readonly stage: "request";
  /** Names the session and its method. It never claims that a person was present. */
  readonly authorship: string;
  readonly stamps: Readonly<Record<string, never>>;
}

/** Decided against the record itself. A writer must obtain this one. */
export interface HermesRecordAuthorization {
  readonly allowed: true;
  readonly stage: "record";
  /** Names the session and its method. It never claims that a person was present. */
  readonly authorship: string;
  readonly stamps: Readonly<Record<string, HermesStamp>>;
}

export type HermesAuthorization =
  | HermesRequestAuthorization
  | HermesRecordAuthorization
  | { readonly allowed: false; readonly reason: HermesDenialReason; readonly path?: string };

export const isRecordAuthorization = (
  authorization: HermesAuthorization,
): authorization is HermesRecordAuthorization =>
  authorization.allowed && authorization.stage === "record";

const MCP_CLIENT_SUBJECT = "mcp-client";
/** The window of the desktop app. Its token starts inside the app and no pairing can receive it. */
const LOCAL_WINDOW_SUBJECT = "desktop-bootstrap";
const PROTOTYPE_KEYS: ReadonlyArray<PropertyKey> = ["__proto__", "constructor", "prototype"];
const IMPORTED_ORIGINS: ReadonlyArray<unknown> = ["GitHub", "GitHub Actions"];

const deny = (reason: HermesDenialReason, path?: string): HermesAuthorization => ({
  allowed: false,
  reason,
  ...(path === undefined ? {} : { path }),
});

const isCollection = (name: string): name is HermesCollection =>
  Object.hasOwn(HERMES_PERMISSIONS, name);
const lookup = <Value>(from: Readonly<Record<string, Value>>, key: string): Value | undefined =>
  Object.hasOwn(from, key) ? from[key] : undefined;

function prototypeKey(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  for (const key of Reflect.ownKeys(value)) {
    if (PROTOTYPE_KEYS.includes(key)) return String(key);
    const nested = prototypeKey(Reflect.get(value, key));
    if (nested !== undefined) return nested;
  }
  return undefined;
}

const property = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

const LOCKS: Record<HermesLockCondition, (record: Values, fields: Values) => boolean> = {
  githubProject: (record) => {
    const origin = property(record, "origin");
    return typeof origin === "string" && origin.startsWith("github");
  },
  githubItem: (record) => Boolean(property(property(record, "external"), "connectionId")),
  // On an imported item, a local block may be lifted, but none may be added.
  githubBlockChange: (record, fields) =>
    Boolean(property(property(record, "external"), "connectionId")) &&
    (Boolean(property(fields, "blocked")) ||
      property(property(record, "blocked"), "source") === "github"),
  githubMilestone: (record) => Boolean(property(record, "externalId")),
  githubDependency: (record) => property(record, "source") === "github",
  evidenceImported: (record) => IMPORTED_ORIGINS.includes(property(record, "origin")),
};

const isState = (
  rule: HermesFieldRule | undefined,
): rule is Extract<HermesFieldRule, { readonly transitions: unknown }> => typeof rule === "object";

function fieldDenial(
  rule: HermesFieldRule | undefined,
  action: string,
): HermesDenialReason | undefined {
  if (rule === undefined) return "undeclared_field";
  if (rule === "server") return "server_field";
  if (rule === "stamp") return "stamp_field";
  if (rule === "key") return "key_field";
  if (rule === "denied") return "denied_field";
  return rule === "fixed" && action !== "create" ? "fixed_field" : undefined;
}

/** The one place that decides whether a session may act on Hermes data. Default Deny. */
export function authorizeHermesOperation(operation: HermesOperation): HermesAuthorization {
  const { session, collection, action, projectId, fields = {}, current } = operation;
  if (session.subject === MCP_CLIENT_SUBJECT) return deny("mcp_client");
  // ADR-HC-002, item 10: a paired device, a tunnel, and the command line are all other subjects.
  if (isProtectedMode() && session.subject !== LOCAL_WINDOW_SUBJECT) return deny("remote_session");

  if (!isCollection(collection)) return deny("undeclared_collection");
  const policy = HERMES_PERMISSIONS[collection];
  const act = lookup(policy.acts, action);
  const basic =
    action === "read" || action === "create" || action === "update" || action === "delete"
      ? action
      : undefined;
  if (act === undefined && basic === undefined) return deny("undeclared_action");
  const polluted = prototypeKey(fields);
  if (polluted !== undefined) return deny("prototype_key", polluted);
  const [undeclared] = undeclaredPaths(collection, fields);
  if (undeclared !== undefined) return deny("undeclared_field", undeclared);
  const moves = Object.entries(fields).flatMap(([field, to]) => {
    const rule = lookup(policy.fields, field);
    return isState(rule) ? [{ field, to, transitions: rule.transitions }] : [];
  });
  const unknownMove = moves.find((move) => !move.transitions.some(([, to]) => to === move.to));
  if (unknownMove) return deny("undeclared_transition", unknownMove.field);

  const reads = act ? act.access === "read" : action === "read";
  const scope = reads ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope;
  if (!session.scopes.includes(scope)) return deny("missing_scope");

  if (policy.rpcAccess === "denied") return deny("denied_collection");
  if (policy.rpcAccess === "read_only" && !reads) return deny("read_only_collection");
  if (basic !== undefined && !policy[basic]) return deny("action_not_allowed");

  const writesFields = action === "create" || action === "update";
  for (const path of valuePaths(collection, fields)) {
    const [field = path] = path.split(/[.[]/, 1);
    if (!writesFields && !act?.fields.includes(field)) return deny("field_outside_act", path);
    const reason = fieldDenial(lookup(policy.fields, path), action);
    if (reason !== undefined) return deny(reason, path);
  }

  if (!act?.allProjects) {
    if (!projectId?.trim()) return deny("project_required");
    const owner = current && property(current, collection === "projects" ? "id" : "p");
    if (current && owner !== projectId) return deny("cross_project");
  }

  const stored = action === "create" ? {} : current;
  for (const { field, to, transitions } of moves) {
    const from = stored && ((property(stored, field) ?? null) as EnumValue | null);
    // Repeating a value changes nothing, except in an act, where it would repeat a verdict.
    if (from === to && !act) continue;
    const permitted = transitions.some(
      ([source, target, allowed]) =>
        allowed && target === to && (from === undefined || source === from),
    );
    if (!permitted) return deny("forbidden_transition", field);
  }

  const record = action === "create" ? fields : current;
  for (const lock of record ? policy.locks : []) {
    if (!record || !lock.actions.includes(action) || !LOCKS[lock.when](record, fields)) continue;
    const owned = lock.ownedFields ? property(property(record, "external"), "ownedFields") : [];
    const locked = [...(lock.fields ?? []), ...(Array.isArray(owned) ? owned : [])];
    const field = Object.keys(fields).find((key) => locked.includes(key));
    if (lock.fields === undefined || field !== undefined) return deny("locked_by_origin", field);
  }

  const authorship = `decidido pela sessão ${session.subject}, método ${session.method}`;
  if (stored === undefined && !act?.allProjects) {
    return { allowed: true, stage: "request", authorship, stamps: {} };
  }
  // Repeating the stored value is not a transition, so it must not sign the record again.
  const effectiveMoves = moves.filter(
    ({ field, to }) => stored !== undefined && (property(stored, field) ?? null) !== to,
  );
  return {
    allowed: true,
    stage: "record",
    authorship,
    stamps: Object.fromEntries(
      policy.stamps
        .filter((rule) => rule.action === action)
        .filter(
          (rule) => rule.to === undefined || effectiveMoves.some((move) => move.to === rule.to),
        )
        .flatMap((rule) => Object.entries(rule.set)),
    ),
  };
}
