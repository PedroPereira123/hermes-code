// oxlint-disable effecttsgo/node-builtin-import -- Reads the real catalogs and the real sources.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { refusedPaths } from "./protected-paths.ts";

const ROOT = NodePath.join(import.meta.dirname, "..", "..");
interface Mutation {
  readonly id: string;
  readonly target: string;
  readonly find: string;
  readonly replace: string;
}
interface Catalog {
  readonly suites: unknown;
  readonly mutations: ReadonlyArray<Mutation>;
}
const catalog = (name: string): Catalog =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(ROOT, "scripts/hermes", `${name}.json`), "utf8"));

describe("the mutation catalogs of T5", () => {
  it("runs every mutation of T4, and changes only the number that the schema now has", () => {
    const approved = catalog("t4-mutations");
    const moved = catalog("t4-mutations-on-v6");
    expect(moved.mutations).toHaveLength(14);
    const raise = "export const CURRENT_SCHEMA_VERSION = ";
    expect(moved).toEqual({
      ...approved,
      mutations: approved.mutations.map((mutation) =>
        mutation.id === "t4-a1-raise-schema-to-6"
          ? { ...mutation, find: `${raise}6;`, replace: `${raise}7;` }
          : mutation,
      ),
    });
  });

  it.each([
    ["t2-mutations", 22],
    ["t3-mutations", 49],
    ["t4-mutations-on-v6", 14],
    ["t5-mutations", 55],
  ] as const)("finds the text of each mutation of %s exactly once", (name, total) => {
    const { mutations } = catalog(name);
    expect(mutations).toHaveLength(total);
    const matches = mutations.map(({ id, target, find }) => {
      const source = NodeFS.readFileSync(NodePath.join(ROOT, target), "utf8");
      return [id, source.split(find).length - 1];
    });
    expect(matches.filter(([, count]) => count !== 1)).toEqual([]);
  });
});

describe("the protected paths of T5", () => {
  it.each([
    "apps/server/src/orchestration-v2/runtimeLayer.ts",
    "apps/server/src/auth/RpcAuthorization.ts",
    "apps/server/src/mcp/server.ts",
    "apps/server/src/persistence/Migrations.ts",
    "apps/server/src/persistence/Migrations/001_OrchestrationEvents.ts",
    "apps/server/src/persistence/AuthSessions.ts",
    "apps/server/src/persistence/Sqlite.ts",
    "apps/mobile/package.json",
    "apps/desktop/src/main.ts",
    ".github/workflows/t4-validation.yml",
    ".github/actions/setup-ci-deps/action.yml",
    "scripts/hermes/t4-mutations.json",
    "scripts/hermes/mutation-runner.mjs",
    "packages/hermes-core/test/sync-v021.test.ts",
    "server/index.mjs",
    "pnpm-lock.yaml",
  ])("refuses %s", (path) => {
    expect(refusedPaths([path])).toHaveLength(1);
  });

  it("lets the files of T5 through", () => {
    const paths = [
      "apps/server/src/hermes/hermesSourceReader.ts",
      "packages/hermes-core/src/sources.ts",
      ".github/workflows/t5-validation.yml",
      "scripts/hermes/t4-mutations-on-v6.json",
      "scripts/hermes/t5-mutations.json",
    ];
    expect(refusedPaths(paths)).toEqual([]);
  });
});
