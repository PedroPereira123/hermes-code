import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  HermesAuthorizationError,
  HermesConflictError,
  HermesLineageError,
  HermesNotFoundError,
  HermesUnavailableError,
  HermesValidationError,
} from "@t3tools/contracts/hermesDomain";
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import { describe, expect, it, vi } from "vite-plus/test";

import { shownCompletion, shownPercent } from "./hermesForm";
import { classifyHermesError, createIdempotencyKey, HERMES_RPC_METHOD_LIST } from "./hermesRpc";

const READS = [
  "hermes.projects.list",
  "hermes.projects.get",
  "hermes.roadmap.get",
  "hermes.nodes.get",
  "hermes.events.list",
  "hermes.snapshots.list",
  "hermes.backup.verify",
  "hermes.context.preview",
  "hermes.context.manifests",
  "hermes.links.list",
  "hermes.handoffs.list",
  "hermes.metrics.fatigue",
  "hermes.evidence.git.list",
  "hermes.evidence.ci.list",
  "hermes.evidence.terminal.list",
  "hermes.policy.runtime.get",
  "hermes.capabilities.list",
  "hermes.approvals.interrupted.list",
  "hermes.memory.sources.list",
];

describe("Hermes RPC bindings", () => {
  it("binds every contract method exactly once: 19 reads and 30 writes", () => {
    expect(HERMES_RPC_METHOD_LIST.toSorted()).toEqual(Object.values(HERMES_WS_METHODS).toSorted());
    expect(HERMES_RPC_METHOD_LIST).toHaveLength(49);
    const writes = HERMES_RPC_METHOD_LIST.filter((tag) => !READS.includes(tag));
    expect(writes).toHaveLength(30);
  });
});

describe("classifyHermesError", () => {
  it.each([
    ["Hermes itself", new HermesUnavailableError({ operation: "projects.list" })],
    [
      "the connection to the server",
      new EnvironmentRpcUnavailableError({ environmentId: "local", message: "offline" }),
    ],
    ["an environment that is gone", { _tag: "EnvironmentNotRegisteredError" }],
    ["a lost transport", { _tag: "RpcClientError" }],
  ])("reports %s as unavailable", (_name, error) => {
    expect(classifyHermesError(error)).toEqual({ kind: "unavailable" });
  });

  it("keeps both revisions of a conflict", () => {
    const error = new HermesConflictError({
      collection: "projects",
      id: "p-1",
      expectedRevision: 4,
      currentRevision: 7,
    });
    expect(classifyHermesError(error)).toEqual({
      kind: "conflict",
      collection: "projects",
      id: "p-1",
      expectedRevision: 4,
      currentRevision: 7,
    });
  });

  it("keeps both lineages of a restored project", () => {
    const error = new HermesLineageError({
      projectId: "p-1",
      expectedLineageId: "before",
      currentLineageId: "after",
    });
    expect(classifyHermesError(error)).toEqual({
      kind: "lineage",
      projectId: "p-1",
      expectedLineageId: "before",
      currentLineageId: "after",
    });
  });

  it.each([
    [
      "authorization",
      new HermesAuthorizationError({
        reason: "forbidden_transition",
        collection: "nodes",
        action: "update",
      }),
    ],
    [
      "authorization",
      new EnvironmentAuthorizationError({
        message: "missing scope",
        requiredScope: AuthOrchestrationReadScope,
      }),
    ],
    ["validation", new HermesValidationError({ operation: "nodes.create" })],
    ["not_found", new HermesNotFoundError({ collection: "nodes", id: "n-1" })],
  ])("reports a refusal as %s", (kind, error) => {
    expect(classifyHermesError(error)).toEqual({ kind });
  });

  it.each([
    ["limit_too_small", "limit_too_small"],
    ["residual_secret: provider_token, hermes_grant", "residual_secret"],
  ])("keeps only the code of the briefing refusal %s", (reason, refusal) => {
    const error = new HermesValidationError({ operation: "context.preview", reason });
    expect(classifyHermesError(error)).toStrictEqual({ kind: "validation", refusal });
  });

  it("does not repeat a refusal it does not know", () => {
    const error = new HermesValidationError({ operation: "context.preview", reason: "C:/secret" });
    expect(classifyHermesError(error)).toStrictEqual({ kind: "validation" });
  });

  it.each([
    ["an unexpected error", new Error("password=hunter2 at C:/server/secret.ts:12")],
    ["a bare string", "sk-secret"],
    ["nothing", undefined],
    ["an unknown tag", { _tag: "SomethingElse", detail: "internal" }],
  ])("says nothing about %s beyond its kind", (_name, error) => {
    expect(classifyHermesError(error)).toEqual({ kind: "unknown" });
  });
});

/** Replaces the platform's crypto until the end of the test. */
const withCrypto = (value: unknown): Disposable => {
  vi.stubGlobal("crypto", value);
  return { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
};

/** How many keys were made before this one, which its middle segment counts. */
const countOf = (key: string) => Number(/-(\d+)-/u.exec(key)?.[1]);

const twoKeys = () => [createIdempotencyKey("node-create"), createIdempotencyKey("node-create")];

describe("createIdempotencyKey", () => {
  it("starts with the operation and never repeats", () => {
    const keys = twoKeys();
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^node-create-\d+-[0-9a-f-]{36}$/u);
    const [first, second] = keys.map(countOf);
    expect(second).toBeGreaterThan(first ?? Number.NaN);
  });

  // `randomUUID` is missing on a page served over plain HTTP from another machine.
  it("stays random where the browser withholds randomUUID", () => {
    const { crypto } = globalThis;
    using _crypto = withCrypto({
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes),
    });
    const keys = twoKeys();
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^node-create-\d+-[0-9a-f-]{36}$/u);
  });

  // A count alone starts over after a reload, so such a key could answer for an earlier write.
  it("makes no key without any crypto", () => {
    using _crypto = withCrypto(undefined);
    expect(() => createIdempotencyKey("node-create")).toThrow(
      new HermesUnavailableError({ operation: "node-create", reason: "crypto_unavailable" }),
    );
  });
});

describe("shownPercent", () => {
  it.each([
    [0, 0],
    [25, 25],
    [24.999999999999996, 25],
    [99.96, 99.9],
    [99.99999995, 99.9],
    [(2_000_000 / (2_000_000 + 0.001)) * 100, 99.9],
    [99.99999999999999, 100],
    [100, 100],
  ])("shows %d as %d", (value, shown) => {
    expect(shownPercent(value)).toBe(shown);
  });

  it.each([100, 99.99999999999999, 99.96])("never shows %d as 100 while work is left", (value) => {
    expect(shownPercent(value, false)).toBe(99.9);
  });
});

describe("shownCompletion", () => {
  /** What the server averages for two activities, of which only the first one is complete. */
  const half = (done: number, left: number) => ({
    completion: (100 * done) / (done + left),
    done: 1,
    count: 2,
  });

  it.each([
    // The weight left is lighter than a float can tell from nothing, and it is still left.
    [half(200_000_000_000, 0.001), 99.9],
    [half(1e17, 1), 99.9],
    [half(3, 1), 75],
    [{ completion: 99.99999999999999, done: 3, count: 3 }, 100],
    [{ completion: 100, done: 2, count: 2 }, 100],
    [{ completion: 0, done: 0, count: 0 }, 0],
  ])("shows %j as %d", (progress, shown) => {
    expect(shownCompletion(progress)).toBe(shown);
  });
});
