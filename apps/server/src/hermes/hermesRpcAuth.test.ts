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
type UntypedCall = (input: unknown) => Effect.Effect<Rpc.Success<HermesRpc>, Rpc.Error<HermesRpc>>;

const project = { projectId: "p1" };
const projectWrite = {
  ...project,
  idempotencyKey: "k1",
  expectedRevision: 3,
  lineageId: "l1",
};
const existing = { ...projectWrite, id: "r1" };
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

const briefing = {
  profile: "execution",
  scope: { type: "node", ids: ["n1"] },
  allowedCategories: ["overview", "progress"],
  maxChars: 120_000,
};
const briefingSend = {
  ...briefing,
  target: { kind: "t3_thread", threadId: "t1" },
  consent: true,
  consentSha256: "a".repeat(64),
};

const linkData = {
  node: "n1",
  environment: "local",
  targetKind: "child_run",
  externalId: "run-1",
  role: "primary",
  parentRunId: "run-0",
  parentThreadId: "thread-1",
  worktreePath: "C:/projetos/etapa",
};
const handoffData = {
  node: "n1",
  environment: "local",
  fromThreadId: "thread-1",
  toThreadId: "thread-2",
  manifestId: "brf-1",
  summary: "O que falta fazer",
};

const reads: Array<[Tag, unknown]> = [
  [HERMES_WS_METHODS.projectsList, {}],
  [HERMES_WS_METHODS.projectsGet, project],
  [HERMES_WS_METHODS.roadmapGet, project],
  [HERMES_WS_METHODS.nodesGet, { ...project, id: "n1" }],
  [HERMES_WS_METHODS.eventsList, { ...project, cursor: "e1", limit: 50 }],
  [HERMES_WS_METHODS.snapshotsList, project],
  [HERMES_WS_METHODS.backupVerify, { ...project, backupId: "b1" }],
  [HERMES_WS_METHODS.contextPreview, { ...project, ...briefing }],
  [HERMES_WS_METHODS.contextManifests, project],
  [HERMES_WS_METHODS.linksList, project],
  [HERMES_WS_METHODS.handoffsList, project],
  [HERMES_WS_METHODS.fatigueGet, project],
  [HERMES_WS_METHODS.gitEvidenceList, project],
  [HERMES_WS_METHODS.ciEvidenceList, project],
  [HERMES_WS_METHODS.terminalEvidenceList, project],
  [HERMES_WS_METHODS.runtimePolicyGet, project],
  [HERMES_WS_METHODS.capabilitiesList, project],
  [HERMES_WS_METHODS.interruptedApprovalsList, project],
  [HERMES_WS_METHODS.memorySourcesList, project],
];
// Each input fills in every field of its contract, so a field the table refuses would show.
const writes: Array<[Tag, unknown]> = [
  [
    HERMES_WS_METHODS.projectsCreate,
    { ...project, idempotencyKey: "k1", lineageId: "l1", data: projectData },
  ],
  [HERMES_WS_METHODS.projectsUpdate, { ...projectWrite, patch: projectData }],
  [HERMES_WS_METHODS.projectsDelete, projectWrite],
  [HERMES_WS_METHODS.nodesCreate, { ...projectWrite, data: nodeData }],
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
  [HERMES_WS_METHODS.dependenciesCreate, { ...projectWrite, from: "n1", to: "n2" }],
  [HERMES_WS_METHODS.dependenciesDelete, { ...projectWrite, from: "n1", to: "n2" }],
  [HERMES_WS_METHODS.milestonesCreate, { ...projectWrite, data: milestoneData }],
  [HERMES_WS_METHODS.milestonesUpdate, { ...existing, patch: milestoneData }],
  [HERMES_WS_METHODS.milestonesDelete, existing],
  [
    HERMES_WS_METHODS.approvalsCreate,
    {
      ...projectWrite,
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
  [HERMES_WS_METHODS.decisionsCreate, { ...projectWrite, data: decisionData }],
  [
    HERMES_WS_METHODS.decisionsUpdate,
    { ...existing, patch: { ...decisionData, status: "Em análise", reason: "" } },
  ],
  [
    HERMES_WS_METHODS.evidenceCreate,
    {
      ...projectWrite,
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
  [HERMES_WS_METHODS.snapshotsCreate, { ...projectWrite, data: { label: "Marco 1" } }],
  [HERMES_WS_METHODS.backupCreate, projectWrite],
  [HERMES_WS_METHODS.backupRestore, { ...projectWrite, backupId: "b1" }],
  [HERMES_WS_METHODS.contextSend, { ...projectWrite, ...briefingSend }],
  [HERMES_WS_METHODS.linksCreate, { ...projectWrite, data: linkData }],
  [HERMES_WS_METHODS.linksDelete, existing],
  [HERMES_WS_METHODS.linksReconcile, projectWrite],
  [
    HERMES_WS_METHODS.linksCaptureEvidence,
    { ...projectWrite, node: "n1", source: { kind: "link", id: "lnk-1" } },
  ],
  [HERMES_WS_METHODS.handoffsCreate, { ...projectWrite, data: handoffData }],
  [
    HERMES_WS_METHODS.memorySourcesAuthorize,
    { ...projectWrite, data: { label: "Notas", vault: "Vault", scope: ["Notas"] } },
  ],
  [HERMES_WS_METHODS.memorySourcesRevoke, existing],
  [HERMES_WS_METHODS.memorySourcesObserve, existing],
];

const existingProjectWrites = writes.filter(([tag]) => tag !== HERMES_WS_METHODS.projectsCreate);

const without = (input: unknown, omitted: string) =>
  Object.fromEntries(Object.entries(input as object).filter(([key]) => key !== omitted));

const bothScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const group = RpcGroup.make(...HermesWsRpcDefinitions).middleware(RpcScopeAuthorization);

const decoders = new Map(
  HermesWsRpcDefinitions.map(
    (rpc) => [rpc._tag, Schema.decodeUnknownExit(Schema.toCodecJson(rpc.payloadSchema))] as const,
  ),
);

/** The error of a call that must fail. An unexpected success fails the test instead. */
const failureOf = (tag: Tag, result: ReturnType<UntypedCall>) =>
  result.pipe(
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => expect.unreachable(`Expected ${tag} to fail`),
    }),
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
  return yield* failureOf(tag, methods[tag](input));
}, Effect.scoped);

/** Skips the client, which would drop an unknown key before it reached the service. */
const callService = Effect.fn("callHermesService")(function* (tag: Tag, input: unknown) {
  const session = { subject: "desktop", scopes: bothScopes, method: "bearer-access-token" };
  const handlers = makeHermesRpcHandlers(yield* HermesService.HermesService, session);
  const methods = handlers as unknown as Record<Tag, UntypedCall>;
  return yield* failureOf(tag, methods[tag](input));
}, Effect.provide(HermesService.layerUnavailable));

const decodes = (tag: Tag, input: unknown) => {
  // The server decodes with the options of the registered RPC, so these must be the strict ones.
  const registered = WsRpcGroup.requests.get(tag);
  const options = registered && Context.get(registered.annotations, Rpc.ParseOptions);
  expect(options).toEqual(HERMES_PARSE_OPTIONS);
  return decoders.get(tag)?.(input, options)._tag;
};

describe("Hermes RPC authorization", () => {
  it("covers all 49 methods: 19 reads and 30 writes", () => {
    expect(reads).toHaveLength(19);
    expect(writes).toHaveLength(30);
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
        message: "Hermes persistence is unavailable.",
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
    expect(decodes(HERMES_WS_METHODS.nodesCreate, { ...projectWrite, data })).toBe("Failure");
  });

  it.effect.each(["approved", "rejected"])("a change of a step cannot set %s", (approval) =>
    Effect.gen(function* () {
      const input = { ...existing, patch: { approval } };
      expect(decodes(HERMES_WS_METHODS.nodesUpdate, input)).toBe("Failure");
      expect(yield* callService(HERMES_WS_METHODS.nodesUpdate, input)).toMatchObject({
        _tag: "HermesAuthorizationError",
        reason: "forbidden_transition",
        path: "approval",
      });
    }),
  );

  it.effect.each([
    { consent: false },
    { consent: undefined },
    { consentSha256: undefined },
    { consentSha256: "A".repeat(64) },
    { maxChars: 120_001 },
    { maxChars: 0 },
    { maxChars: 10.5 },
    { profile: "tudo" },
    { allowedCategories: ["segredos"] },
    { allowedCategories: undefined },
    { scope: { type: "node", ids: [] } },
    { scope: { type: "project", ids: ["n1"] } },
    { target: { kind: "t3_thread" } },
    { target: { kind: "email" } },
    { presentedMarkdown: "texto do cliente" },
  ])("refuses a briefing with %j", (change) =>
    Effect.gen(function* () {
      const input = { ...projectWrite, ...briefingSend, ...change };
      expect(decodes(HERMES_WS_METHODS.contextSend, input)).toBe("Failure");
      expect(yield* callService(HERMES_WS_METHODS.contextSend, input)).toMatchObject({
        _tag: "HermesValidationError",
      });
    }),
  );

  it.each([
    { transcript: "conversa" },
    { messages: [] },
    { state: "active" },
    { provenance: "cliente" },
    { targetKind: "message" },
    { role: "outro" },
    { externalId: "" },
  ])("refuses a link with %j", (change) => {
    const input = { ...projectWrite, data: { ...linkData, ...change } };
    expect(decodes(HERMES_WS_METHODS.linksCreate, input)).toBe("Failure");
  });

  it.each([
    { governance: "ungoverned" },
    { manifestSha256: "a".repeat(64) },
    { deliveryRevision: 2 },
    { manifestId: undefined },
    { observedHandoffId: "h-1" },
    { transcript: "conversa" },
  ])("refuses a handoff with %j", (change) => {
    const input = { ...projectWrite, data: { ...handoffData, ...change } };
    expect(decodes(HERMES_WS_METHODS.handoffsCreate, input)).toBe("Failure");
  });

  it("creates a project without a revision or a lineage, which it does not have yet", () => {
    const input = { ...project, idempotencyKey: "k1", data: projectData };
    expect(decodes(HERMES_WS_METHODS.projectsCreate, input)).toBe("Success");
    expect(decodes(HERMES_WS_METHODS.projectsCreate, { ...input, expectedRevision: 0 })).toBe(
      "Failure",
    );
  });

  it("covers all 29 writes to an existing project", () => {
    expect(existingProjectWrites).toHaveLength(29);
  });

  it.effect.each(existingProjectWrites)(
    "%s requires the revision and the lineage that it was based on",
    ([tag, input]) =>
      Effect.gen(function* () {
        for (const omitted of ["expectedRevision", "lineageId"]) {
          const incomplete = without(input, omitted);
          expect(decodes(tag, incomplete)).toBe("Failure");
          expect(yield* callService(tag, incomplete)).toMatchObject({
            _tag: "HermesValidationError",
            operation: tag,
          });
        }
      }),
  );

  it.effect("the service creates a project without a revision or a lineage", () =>
    Effect.gen(function* () {
      const input = { ...project, idempotencyKey: "k1", data: projectData };
      expect(yield* callService(HERMES_WS_METHODS.projectsCreate, input)).toMatchObject({
        _tag: "HermesUnavailableError",
      });
    }),
  );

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
      expect(
        yield* callService(HERMES_WS_METHODS.nodesCreate, { ...projectWrite, data }),
      ).toMatchObject({
        _tag: "HermesAuthorizationError",
        reason: "undeclared_field",
        path: "unexpected",
      });
    }),
  );
});
