import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  EnvironmentRpcUnavailableError,
} from "@t3tools/client-runtime/rpc";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HermesAuthorizationError,
  HermesConflictError,
  HermesLineageError,
  HermesNotFoundError,
  HermesUnavailableError,
  HermesValidationError,
} from "@t3tools/contracts/hermesDomain";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";

type HermesMethod = keyof typeof HERMES_WS_METHODS;
type HermesTag = (typeof HERMES_WS_METHODS)[HermesMethod];

const bind = <TTag extends HermesTag>(tag: TTag) => ({
  tag,
  command: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: `environment-data:${tag}`,
    tag,
  }),
});

const HERMES_BINDINGS = {
  projectsList: bind(HERMES_WS_METHODS.projectsList),
  projectsGet: bind(HERMES_WS_METHODS.projectsGet),
  roadmapGet: bind(HERMES_WS_METHODS.roadmapGet),
  nodesGet: bind(HERMES_WS_METHODS.nodesGet),
  eventsList: bind(HERMES_WS_METHODS.eventsList),
  snapshotsList: bind(HERMES_WS_METHODS.snapshotsList),
  backupVerify: bind(HERMES_WS_METHODS.backupVerify),
  contextPreview: bind(HERMES_WS_METHODS.contextPreview),
  contextManifests: bind(HERMES_WS_METHODS.contextManifests),
  linksList: bind(HERMES_WS_METHODS.linksList),
  handoffsList: bind(HERMES_WS_METHODS.handoffsList),
  fatigueGet: bind(HERMES_WS_METHODS.fatigueGet),
  gitEvidenceList: bind(HERMES_WS_METHODS.gitEvidenceList),
  ciEvidenceList: bind(HERMES_WS_METHODS.ciEvidenceList),
  terminalEvidenceList: bind(HERMES_WS_METHODS.terminalEvidenceList),
  runtimePolicyGet: bind(HERMES_WS_METHODS.runtimePolicyGet),
  capabilitiesList: bind(HERMES_WS_METHODS.capabilitiesList),
  interruptedApprovalsList: bind(HERMES_WS_METHODS.interruptedApprovalsList),
  memorySourcesList: bind(HERMES_WS_METHODS.memorySourcesList),

  projectsCreate: bind(HERMES_WS_METHODS.projectsCreate),
  projectsUpdate: bind(HERMES_WS_METHODS.projectsUpdate),
  projectsDelete: bind(HERMES_WS_METHODS.projectsDelete),
  nodesCreate: bind(HERMES_WS_METHODS.nodesCreate),
  nodesUpdate: bind(HERMES_WS_METHODS.nodesUpdate),
  nodesDelete: bind(HERMES_WS_METHODS.nodesDelete),
  dependenciesCreate: bind(HERMES_WS_METHODS.dependenciesCreate),
  dependenciesDelete: bind(HERMES_WS_METHODS.dependenciesDelete),
  milestonesCreate: bind(HERMES_WS_METHODS.milestonesCreate),
  milestonesUpdate: bind(HERMES_WS_METHODS.milestonesUpdate),
  milestonesDelete: bind(HERMES_WS_METHODS.milestonesDelete),
  approvalsCreate: bind(HERMES_WS_METHODS.approvalsCreate),
  approvalsDecide: bind(HERMES_WS_METHODS.approvalsDecide),
  decisionsCreate: bind(HERMES_WS_METHODS.decisionsCreate),
  decisionsUpdate: bind(HERMES_WS_METHODS.decisionsUpdate),
  evidenceCreate: bind(HERMES_WS_METHODS.evidenceCreate),
  evidenceVerify: bind(HERMES_WS_METHODS.evidenceVerify),
  evidenceDelete: bind(HERMES_WS_METHODS.evidenceDelete),
  snapshotsCreate: bind(HERMES_WS_METHODS.snapshotsCreate),
  backupCreate: bind(HERMES_WS_METHODS.backupCreate),
  backupRestore: bind(HERMES_WS_METHODS.backupRestore),
  contextSend: bind(HERMES_WS_METHODS.contextSend),
  linksCreate: bind(HERMES_WS_METHODS.linksCreate),
  linksDelete: bind(HERMES_WS_METHODS.linksDelete),
  linksReconcile: bind(HERMES_WS_METHODS.linksReconcile),
  linksCaptureEvidence: bind(HERMES_WS_METHODS.linksCaptureEvidence),
  handoffsCreate: bind(HERMES_WS_METHODS.handoffsCreate),
  memorySourcesAuthorize: bind(HERMES_WS_METHODS.memorySourcesAuthorize),
  memorySourcesRevoke: bind(HERMES_WS_METHODS.memorySourcesRevoke),
  memorySourcesObserve: bind(HERMES_WS_METHODS.memorySourcesObserve),
};

/** Whether the session of an environment may send briefings. The server decides again on each send. */
export const hermesContextSendPermissionAtom = (environmentId: EnvironmentId | null) =>
  HERMES_BINDINGS.contextSend.command.permissionAtom(environmentId);

/** The RPC tags this panel can call, read from the bindings themselves. */
export const HERMES_RPC_METHOD_LIST: ReadonlyArray<HermesTag> = Object.values(HERMES_BINDINGS).map(
  ({ tag }) => tag,
);

export type HermesInput<M extends HermesMethod> = EnvironmentRpcInput<
  (typeof HERMES_WS_METHODS)[M]
>;
export type HermesOutput<M extends HermesMethod> = EnvironmentRpcSuccess<
  (typeof HERMES_WS_METHODS)[M]
>;

/** Every Hermes method of one environment. A refused or failed call rejects with its error. */
export type HermesClient = {
  readonly [M in HermesMethod]: (input: HermesInput<M>) => Promise<HermesOutput<M>>;
};

export function createLiveHermesClient(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): HermesClient {
  const call =
    <Input, A, E>({
      command,
    }: {
      readonly command: AtomCommand<
        { readonly environmentId: EnvironmentId; readonly input: Input },
        A,
        E
      >;
    }) =>
    async (input: Input): Promise<A> => {
      const result = await runAtomCommand(
        registry,
        command,
        { environmentId, input },
        { reportFailure: false },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    };
  return {
    projectsList: call(HERMES_BINDINGS.projectsList),
    projectsGet: call(HERMES_BINDINGS.projectsGet),
    roadmapGet: call(HERMES_BINDINGS.roadmapGet),
    nodesGet: call(HERMES_BINDINGS.nodesGet),
    eventsList: call(HERMES_BINDINGS.eventsList),
    snapshotsList: call(HERMES_BINDINGS.snapshotsList),
    backupVerify: call(HERMES_BINDINGS.backupVerify),
    contextPreview: call(HERMES_BINDINGS.contextPreview),
    contextManifests: call(HERMES_BINDINGS.contextManifests),
    linksList: call(HERMES_BINDINGS.linksList),
    handoffsList: call(HERMES_BINDINGS.handoffsList),
    fatigueGet: call(HERMES_BINDINGS.fatigueGet),
    gitEvidenceList: call(HERMES_BINDINGS.gitEvidenceList),
    ciEvidenceList: call(HERMES_BINDINGS.ciEvidenceList),
    terminalEvidenceList: call(HERMES_BINDINGS.terminalEvidenceList),
    runtimePolicyGet: call(HERMES_BINDINGS.runtimePolicyGet),
    capabilitiesList: call(HERMES_BINDINGS.capabilitiesList),
    interruptedApprovalsList: call(HERMES_BINDINGS.interruptedApprovalsList),
    memorySourcesList: call(HERMES_BINDINGS.memorySourcesList),

    projectsCreate: call(HERMES_BINDINGS.projectsCreate),
    projectsUpdate: call(HERMES_BINDINGS.projectsUpdate),
    projectsDelete: call(HERMES_BINDINGS.projectsDelete),
    nodesCreate: call(HERMES_BINDINGS.nodesCreate),
    nodesUpdate: call(HERMES_BINDINGS.nodesUpdate),
    nodesDelete: call(HERMES_BINDINGS.nodesDelete),
    dependenciesCreate: call(HERMES_BINDINGS.dependenciesCreate),
    dependenciesDelete: call(HERMES_BINDINGS.dependenciesDelete),
    milestonesCreate: call(HERMES_BINDINGS.milestonesCreate),
    milestonesUpdate: call(HERMES_BINDINGS.milestonesUpdate),
    milestonesDelete: call(HERMES_BINDINGS.milestonesDelete),
    approvalsCreate: call(HERMES_BINDINGS.approvalsCreate),
    approvalsDecide: call(HERMES_BINDINGS.approvalsDecide),
    decisionsCreate: call(HERMES_BINDINGS.decisionsCreate),
    decisionsUpdate: call(HERMES_BINDINGS.decisionsUpdate),
    evidenceCreate: call(HERMES_BINDINGS.evidenceCreate),
    evidenceVerify: call(HERMES_BINDINGS.evidenceVerify),
    evidenceDelete: call(HERMES_BINDINGS.evidenceDelete),
    snapshotsCreate: call(HERMES_BINDINGS.snapshotsCreate),
    backupCreate: call(HERMES_BINDINGS.backupCreate),
    backupRestore: call(HERMES_BINDINGS.backupRestore),
    contextSend: call(HERMES_BINDINGS.contextSend),
    linksCreate: call(HERMES_BINDINGS.linksCreate),
    linksDelete: call(HERMES_BINDINGS.linksDelete),
    linksReconcile: call(HERMES_BINDINGS.linksReconcile),
    linksCaptureEvidence: call(HERMES_BINDINGS.linksCaptureEvidence),
    handoffsCreate: call(HERMES_BINDINGS.handoffsCreate),
    memorySourcesAuthorize: call(HERMES_BINDINGS.memorySourcesAuthorize),
    memorySourcesRevoke: call(HERMES_BINDINGS.memorySourcesRevoke),
    memorySourcesObserve: call(HERMES_BINDINGS.memorySourcesObserve),
  };
}

export type HermesUiError =
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "conflict";
      readonly collection: string;
      readonly id: string;
      readonly expectedRevision: number | null;
      readonly currentRevision: number | null;
    }
  | {
      readonly kind: "lineage";
      readonly projectId: string;
      readonly expectedLineageId: string;
      readonly currentLineageId: string;
    }
  | { readonly kind: "authorization" }
  | {
      readonly kind: "validation";
      /** Why a briefing was refused, when the reason is one that the person can act on. */
      readonly refusal?: "limit_too_small" | "residual_secret";
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "unknown" };

const isConflict = Schema.is(HermesConflictError);
const isLineage = Schema.is(HermesLineageError);
const isUnavailable = Schema.is(
  Schema.Union([HermesUnavailableError, EnvironmentRpcUnavailableError]),
);
const isAuthorization = Schema.is(
  Schema.Union([HermesAuthorizationError, EnvironmentAuthorizationError]),
);
const isValidation = Schema.is(HermesValidationError);
const isNotFound = Schema.is(HermesNotFoundError);

/** Failures of the connection itself, which reach a caller when the server cannot be asked. */
const CONNECTION_FAILURE_TAGS: ReadonlySet<unknown> = new Set([
  "ConnectionBlockedError",
  "ConnectionTransientError",
  "EnvironmentNotRegisteredError",
  "RpcClientError",
]);

/** Reads the code alone: what follows it is for the server's own records. */
const refusalOf = (reason: string | undefined) => {
  if (reason === "limit_too_small") return { refusal: "limit_too_small" } as const;
  if (reason?.startsWith("residual_secret")) return { refusal: "residual_secret" } as const;
  return {};
};

/**
 * Reduces a failure to what the panel may show. The original message, stack and payload stay out,
 * so a server detail or a secret in them never reaches the screen.
 */
export function classifyHermesError(error: unknown): HermesUiError {
  if (isConflict(error)) {
    return {
      kind: "conflict",
      collection: error.collection,
      id: error.id,
      expectedRevision: error.expectedRevision,
      currentRevision: error.currentRevision,
    };
  }
  if (isLineage(error)) {
    return {
      kind: "lineage",
      projectId: error.projectId,
      expectedLineageId: error.expectedLineageId,
      currentLineageId: error.currentLineageId,
    };
  }
  if (isUnavailable(error)) return { kind: "unavailable" };
  if (isAuthorization(error)) return { kind: "authorization" };
  if (isValidation(error)) return { kind: "validation", ...refusalOf(error.reason) };
  if (isNotFound(error)) return { kind: "not_found" };
  if (Predicate.hasProperty(error, "_tag") && CONNECTION_FAILURE_TAGS.has(error._tag)) {
    return { kind: "unavailable" };
  }
  return { kind: "unknown" };
}

let issuedKeys = 0;

/**
 * A key no other call has used. The browser offers `randomUUID` only on a secure origin. A count
 * alone would repeat after a reload, when the server still remembers the earlier keys, so without
 * any crypto there is no safe key and the write must not be sent.
 */
export function createIdempotencyKey(prefix: string): string {
  issuedKeys += 1;
  if (globalThis.crypto === undefined) {
    throw new HermesUnavailableError({ operation: prefix, reason: "crypto_unavailable" });
  }
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Keys are made in event handlers, outside any Effect.
  const unique = globalThis.crypto.randomUUID?.() ?? randomUUID();
  return `${prefix}-${issuedKeys}-${unique}`;
}
