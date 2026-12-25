import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  HERMES_PARSE_OPTIONS,
  HERMES_WS_METHODS,
  HermesWsRpcDefinitions,
} from "@t3tools/contracts/hermesRpc";
import { RpcScopeAuthorization, WsRpcGroup } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as HermesService from "./HermesService.ts";
import { makeHermesRpcHandlers } from "./hermesRpcHandlers.ts";

type HermesRpc = (typeof HermesWsRpcDefinitions)[number];
type Tag = HermesRpc["_tag"];
type UntypedCall = (input: unknown) => Effect.Effect<unknown, Rpc.Error<HermesRpc>>;

const project = { projectId: "p1" };
const create = { ...project, idempotencyKey: "k1", lineageId: "l1" };
const change = { ...create, expectedRevision: 3 };
const existing = { ...change, id: "r1" };
const criteria = [{ id: "c1", text: "Conferido", met: false, required: true }];
const nodeData = {
  title: "Etapa",
  parent: "n0",
  description: "",
  weight: 2,
  priority: 1,
  due: null,

  estimate: "3d",
  agent: null,
  requiresReview: true,
  criteria,
};
const milestoneData = {
  title: "Marco",
  node: "n1",
  members: ["n1"],
  description: "",
  due: null,
  approval: "awaiting",
};
const decisionData = {
  title: "Decisão",
  node: "n1",
  category: "",
  doc: null,
  context: "",
  problem: "",

  alternatives: ["A"],
  rejected: ["B"],
  why: "",
  consequence: "",
  risks: [],
  replaces: null,
  relations: [{ type: "relaciona", target: "d2" }],
};
const projectData = {
  name: "Projeto",
  type: "",
  description: "",
  color: "",
  code: "",
  team: [1],
};

const reads: Array<[Tag, unknown]> = [
  [HERMES_WS_METHODS.projectsList, {}],
  [HERMES_WS_METHODS.projectsGet, project],
  [HERMES_WS_METHODS.roadmapGet, project],
  [HERMES_WS_METHODS.nodesGet, { ...project, id: "n1" }],
  [HERMES_WS_METHODS.eventsList, { ...project, cursor: "e1", limit: 50 }],
  [HERMES_WS_METHODS.snapshotsList, project],
  [HERMES_WS_METHODS.backupVerify, { ...project, backupId: "b1" }],
];
// Each input fills in every field of its contract, so a field the table refuses would show.
const writes: Array<[Tag, unknown]> = [
  [HERMES_WS_METHODS.projectsCreate, { ...create, data: projectData }],
  [HERMES_WS_METHODS.projectsUpdate, { ...change, patch: projectData }],
  [HERMES_WS_METHODS.projectsDelete, change],
  [HERMES_WS_METHODS.nodesCreate, { ...create, data: nodeData }],
  [
    HERMES_WS_METHODS.nodesUpdate,
    {
      ...existing,
      patch: {
        ...nodeData,
        execution: "in_progress",
        progress: 40,
        review: "awaiting",

        approval: "awaiting",
        blocked: { reason: "Falta acesso" },
      },
    },
  ],
  [HERMES_WS_METHODS.nodesDelete, existing],
  [HERMES_WS_METHODS.dependenciesCreate, { ...create, from: "n1", to: "n2" }],
  [HERMES_WS_METHODS.dependenciesDelete, { ...change, from: "n1", to: "n2" }],
  [HERMES_WS_METHODS.milestonesCreate, { ...create, data: milestoneData }],
  [HERMES_WS_METHODS.milestonesUpdate, { ...existing, patch: milestoneData }],
  [HERMES_WS_METHODS.milestonesDelete, existing],
  [
    HERMES_WS_METHODS.approvalsCreate,
    {
      ...create,
      data: {
        node: "n1",
        kind: "Entrega",
        title: "Entrega",
        justification: "Pronta",

        decision: "d1",
        gate: true,
        priority: "Alta",
        impact: "",
        proposal: "",

        alternatives: [],
        consequences: "",
        docs: ["doc1"],
      },
    },
  ],
  [HERMES_WS_METHODS.approvalsDecide, { ...existing, verdict: "Aprovar", reason: "Conferida" }],
  [HERMES_WS_METHODS.decisionsCreate, { ...create, data: decisionData }],
  [
    HERMES_WS_METHODS.decisionsUpdate,
    { ...existing, patch: { ...decisionData, status: "Em análise", reason: "" } },
  ],
  [
    HERMES_WS_METHODS.evidenceCreate,
    {
      ...create,
      data: {
        node: "n1",
        type: "Teste",
        title: "Suíte",
        author: "Equipe",
        ref: "",

        criterion: "c1",
        doc: null,
        submitted: true,
      },
    },
  ],
  [HERMES_WS_METHODS.evidenceVerify, existing],
  [HERMES_WS_METHODS.evidenceDelete, existing],
  [HERMES_WS_METHODS.snapshotsCreate, { ...create, data: { label: "Marco 1" } }],
  [HERMES_WS_METHODS.backupCreate, create],
  [HERMES_WS_METHODS.backupRestore, { ...change, backupId: "b1" }],
];

const bothScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const group = RpcGroup.make(...HermesWsRpcDefinitions).middleware(RpcScopeAuthorization);

const decoders = new Map(
  HermesWsRpcDefinitions.map(
    (rpc) => [rpc._tag, Schema.decodeUnknownExit(Schema.toCodecJson(rpc.payloadSchema))] as const,
  ),
);

/** Calls a method as a client would, past the types that keep a real client to its contract. */
const call = Effect.fn("callHermes")(function* (
  tag: Tag,
  input: unknown,
  { subject = "desktop", scopes = bothScopes as ReadonlyArray<AuthEnvironmentScope> } = {},
) {
  const session = { subject, scopes, method: "browser-session-cookie" };
  const client = yield* RpcTest.makeClient(group).pipe(
    Effect.provide(
      Layer.merge(
        group.toLayer(
          Effect.map(HermesService.HermesService, (hermes) =>
            makeHermesRpcHandlers(hermes, session),
          ),
        ),
        RpcAuthorization.layer(scopes),
      ).pipe(Layer.provide(HermesService.layerUnavailable)),
    ),
  );
  const methods = client as unknown as Record<Tag, UntypedCall>;
  return yield* methods[tag](input).pipe(Effect.flip);
}, Effect.scoped);

/** Skips the client, which would drop an unknown key before it reached the service. */
const callService = Effect.fn("callHermesService")(function* (tag: Tag, input: unknown) {
  const session = { subject: "desktop", scopes: bothScopes, method: "bearer-access-token" };
  const handlers = makeHermesRpcHandlers(yield* HermesService.HermesService, session);
  const methods = handlers as unknown as Record<Tag, UntypedCall>;
  return yield* methods[tag](input).pipe(Effect.flip);
}, Effect.provide(HermesService.layerUnavailable));

const decodes = (tag: Tag, input: unknown) => {
  // The server decodes with the options of the registered RPC, so these must be the strict ones.
  const registered = WsRpcGroup.requests.get(tag);
  const options = registered && Context.get(registered.annotations, Rpc.ParseOptions);
  expect(options).toEqual(HERMES_PARSE_OPTIONS);
  return decoders.get(tag)?.(input, options)._tag;
};

describe("Hermes RPC authorization", () => {
  it("covers all 28 methods: 7 reads and 21 writes", () => {
    expect(reads).toHaveLength(7);
    expect(writes).toHaveLength(21);
    expect([...reads, ...writes].map(([tag]) => tag).sort()).toEqual(
      Object.values(HERMES_WS_METHODS).sort(),
    );
  });

  it.effect.each(reads)("%s needs orchestration:read", ([tag, input]) =>
    Effect.gen(function* () {
      const scopes = [AuthOrchestrationOperateScope];
      expect(yield* call(tag, input, { scopes })).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationReadScope,
      });
    }),
  );

  it.effect.each(writes)("%s needs orchestration:operate", ([tag, input]) =>
    Effect.gen(function* () {
      const scopes = [AuthOrchestrationReadScope];
      expect(yield* call(tag, input, { scopes })).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }),
  );

  it.effect.each([...reads, ...writes])(
    "%s refuses an MCP client with both scopes",
    ([tag, input]) =>
      Effect.gen(function* () {
        expect(yield* call(tag, input, { subject: "mcp-client" })).toMatchObject({
          _tag: "HermesAuthorizationError",
          reason: "mcp_client",
        });
      }),
  );

  it.effect.each([...reads, ...writes])("%s reaches the missing storage", ([tag, input]) =>
    Effect.gen(function* () {
      expect(yield* call(tag, input)).toMatchObject({
        _tag: "HermesUnavailableError",
        message: "Hermes persistence is not initialized in Wave 2",
        operation: tag,
      });
    }),
  );
});

describe("Hermes RPC inputs are strict", () => {
  it.each([...reads, ...writes])(
    "%s decodes its input and refuses an unknown key",
    (tag, input) => {
      expect(decodes(tag, input)).toBe("Success");
      expect(decodes(tag, { ...(input as object), unexpected: true })).toBe("Failure");
    },
  );

  it.each(writes)("%s requires a project and a retry key", (tag, input) => {
    expect(decodes(tag, { ...(input as object), projectId: undefined })).toBe("Failure");
    expect(decodes(tag, { ...(input as object), projectId: " " })).toBe("Failure");
    expect(decodes(tag, { ...(input as object), idempotencyKey: "" })).toBe("Failure");
  });

  it("refuses an unknown key nested in a list", () => {
    const data = { ...nodeData, criteria: [{ ...criteria[0], unexpected: true }] };
    expect(decodes(HERMES_WS_METHODS.nodesCreate, { ...create, data })).toBe("Failure");
  });

  it("requires the revision that a change was based on", () => {
    const { expectedRevision: _, ...unversioned } = existing;
    expect(decodes(HERMES_WS_METHODS.nodesDelete, unversioned)).toBe("Failure");
    expect(decodes(HERMES_WS_METHODS.evidenceVerify, unversioned)).toBe("Failure");
  });

  it.effect.each([...reads, ...writes])(
    "the service itself refuses an unknown key in %s",
    ([tag, input]) =>
      Effect.gen(function* () {
        expect(yield* callService(tag, { ...(input as object), unexpected: true })).toMatchObject({
          _tag: "HermesValidationError",
          operation: tag,
        });
      }),
  );

  it.effect("the service refuses an undeclared field of a record", () =>
    Effect.gen(function* () {
      const data = { ...nodeData, unexpected: true };
      expect(yield* callService(HERMES_WS_METHODS.nodesCreate, { ...create, data })).toMatchObject({
        _tag: "HermesAuthorizationError",
        reason: "undeclared_field",
        path: "unexpected",
      });
    }),
  );
});
