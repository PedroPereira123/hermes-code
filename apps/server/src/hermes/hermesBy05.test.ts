// oxlint-disable effecttsgo/node-builtin-import -- BY-05 inventories the MCP sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const MCP_DIR = NodePath.join(import.meta.dirname, "..", "mcp");

describe("BY-05 Hermes MCP inventory", () => {
  it("finds no Hermes tool in apps/server/src/mcp", () => {
    const files = NodeFS.readdirSync(MCP_DIR).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const hits = files.filter((name) =>
      /hermes/i.test(NodeFS.readFileSync(NodePath.join(MCP_DIR, name), "utf8")),
    );
    expect(hits).toEqual([]);
  });
});
