import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads the package's own sources.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { describe, it } from "vite-plus/test";

import { ambientEffects, importsOf, prohibitedImports } from "./support/boundary.ts";

const SOURCE_DIRECTORY = NodeURL.fileURLToPath(new URL("../src/", import.meta.url));

const sources = NodeFS.readdirSync(SOURCE_DIRECTORY, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => ({ file, text: NodeFS.readFileSync(`${SOURCE_DIRECTORY}/${file}`, "utf8") }));

const BAD_SOURCE = `
import React from "react";
import type { ReactNode } from 'react/jsx-runtime';
import { Effect } from "effect";
import * as Layer from "effect/Layer";
import { NodeRuntime } from "@effect/platform-node";
import "node:crypto";
import * as fs from "fs";
import { readFile } from "fs/promises";
import Database from "better-sqlite3";
import { ws } from "../../apps/server/src/ws.ts";
import { codex } from "@t3tools/provider-codex";
import { read } from "@t3tools/secret-store";
export { render } from "react-dom";
export * from "node:path";
const sqlite = await import("node:sqlite");
const required = require("effect");
import legacy = require("child_process");
`;

const GOOD_SOURCE = `
import type { ClockPort } from "./ports.ts";
import { reactive } from "./reactive.ts";
import { effective } from "@t3tools/effective";
import { events } from "./events.ts";
export { pathOf } from "./path.ts";
`;

describe("hermes-core boundary", () => {
  it("finds the sources that it checks", () => {
    NodeAssert.ok(sources.length >= 18);
    NodeAssert.ok(sources.some(({ text }) => importsOf(text).length > 0));
  });

  it("keeps every source free of runtime and framework imports", () => {
    const found = sources.flatMap(({ file, text }) =>
      prohibitedImports(text).map((specifier) => `${file}: ${specifier}`),
    );
    NodeAssert.deepEqual(found, []);
  });

  it("only imports the package's own modules", () => {
    const outside = sources.flatMap(({ file, text }) =>
      importsOf(text)
        .filter((specifier) => !/^\.\/[A-Za-z]+\.ts$/.test(specifier))
        .map((specifier) => `${file}: ${specifier}`),
    );
    NodeAssert.deepEqual(outside, []);
  });

  it("takes time, randomness, and timers from its ports only", () => {
    const found = sources.flatMap(({ file, text }) =>
      ambientEffects(text).map((use) => `${file}: ${use}`),
    );
    NodeAssert.deepEqual(found, []);
  });

  it("detects each prohibited form in a synthetic source", () => {
    NodeAssert.deepEqual(prohibitedImports(BAD_SOURCE), [
      "react",
      "react/jsx-runtime",
      "effect",
      "effect/Layer",
      "@effect/platform-node",
      "node:crypto",
      "fs",
      "fs/promises",
      "better-sqlite3",
      "../../apps/server/src/ws.ts",
      "@t3tools/provider-codex",
      "@t3tools/secret-store",
      "react-dom",
      "node:path",
      "node:sqlite",
      "effect",
      "child_process",
    ]);
    const ambient = "new Date(); Date.now(); Math.random(); crypto.randomUUID(); setTimeout(f);";
    NodeAssert.equal(ambientEffects(ambient).length, 5);
  });

  it("accepts names that only resemble the prohibited ones", () => {
    NodeAssert.equal(importsOf(GOOD_SOURCE).length, 5);
    NodeAssert.deepEqual(prohibitedImports(GOOD_SOURCE), []);
    NodeAssert.deepEqual(ambientEffects("new Date(clock.nowMs())"), []);
  });
});
