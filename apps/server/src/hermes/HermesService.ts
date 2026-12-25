import {
  HermesAuthorizationError,
  HermesUnavailableError,
  HermesValidationError,
} from "@t3tools/contracts/hermesDomain";
import {
  HERMES_PARSE_OPTIONS,
  HERMES_WS_METHODS,
  HermesWsRpcDefinitions,
} from "@t3tools/contracts/hermesRpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { authorizeHermesOperation, type HermesSession } from "./authorize.ts";
import type { HermesCollection } from "./permissionTable.ts";

type HermesMethod = keyof typeof HERMES_WS_METHODS;
type HermesRpc<Method extends HermesMethod> = Extract<
  (typeof HermesWsRpcDefinitions)[number],
  { readonly _tag: (typeof HERMES_WS_METHODS)[Method] }
>;

/** Hermes projects, reached only through authorized sessions. */
export class HermesService extends Context.Service<
  HermesService,
  {
    readonly [Method in HermesMethod]: (
      session: HermesSession,
      input: Rpc.Payload<HermesRpc<Method>>,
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
      ...(path === undefined ? {} : { path }),
    });
  }
  const operation = HERMES_WS_METHODS[method];
  const decoded = decoders.get(operation)?.(input) ?? Option.none();
  if (Option.isNone(decoded)) return yield* new HermesValidationError({ operation });
  return authorization;
});

const unavailable = (method: HermesMethod) => (session: HermesSession, input: unknown) =>
  authorizeCall(method, session, input).pipe(
    Effect.andThen(
      Effect.fail(new HermesUnavailableError({ operation: HERMES_WS_METHODS[method] })),
    ),
  );

/** Refuses exactly what the real service will refuse, then reports that it has no storage. */
export const layerUnavailable = Layer.succeed(
  HermesService,
  HermesService.of({
    projectsList: unavailable("projectsList"),
    projectsGet: unavailable("projectsGet"),
    roadmapGet: unavailable("roadmapGet"),
    nodesGet: unavailable("nodesGet"),
    eventsList: unavailable("eventsList"),
    snapshotsList: unavailable("snapshotsList"),
    backupVerify: unavailable("backupVerify"),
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
  }),
);
