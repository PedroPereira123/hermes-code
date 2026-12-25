import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-hermes-core-runtime-imports");

describe("t3code/no-hermes-core-runtime-imports", () => {
  rule.valid("allows the package's own modules", 'import { redact } from "./redact.ts";');
  rule.valid("allows type imports from its ports", 'import type { ClockPort } from "./ports.ts";');
  rule.valid("allows re-exports of its own modules", 'export { validate } from "./validate.ts";');
  rule.valid(
    "allows packages and modules with similar names",
    'import "reactive"; import "effective"; import "./events.ts"; import "../apps/server-notes.ts";',
  );
  rule.invalid("rejects React", 'import React from "react";');
  rule.invalid("rejects Effect", 'import { Effect } from "effect";');
  rule.invalid("rejects Effect modules", 'import * as Effect from "effect/Effect";');
  rule.invalid("rejects Effect packages", 'import { NodeRuntime } from "@effect/platform-node";');
  rule.invalid("rejects prefixed Node.js modules", 'import * as crypto from "node:crypto";');
  rule.invalid("rejects bare Node.js modules", 'import * as fs from "fs";');
  rule.invalid("rejects Node.js submodules", 'import { readFile } from "fs/promises";');
  rule.invalid("rejects the SQLite driver", 'import Database from "better-sqlite3";');
  rule.invalid("rejects server code", 'import { ws } from "../../apps/server/src/ws.ts";');
  rule.invalid("rejects provider packages", 'import "@t3tools/provider-core/driver";');
  rule.invalid("rejects secret packages", 'import "@t3tools/secret-provider-core";');
  rule.invalid("rejects type-only imports", 'import type { ReactNode } from "react";');
  rule.invalid("rejects import types", 'export type Program = import("effect").Effect;');
  rule.invalid("rejects dynamic imports", 'const sqlite = import("node:sqlite");');
  rule.invalid("rejects CommonJS imports", 'const effect = require("effect");');
  rule.invalid("rejects import equals require", 'import fs = require("node:fs");');
  rule.invalid("rejects re-exports", 'export { render } from "react-dom";');
  rule.invalid("rejects star re-exports", 'export * from "node:path";');
});
