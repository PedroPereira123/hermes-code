import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads the suites that the map names.
import * as NodeFS from "node:fs";
import { describe, it } from "vite-plus/test";

import golden from "./golden-parity-map.json" with { type: "json" };

const CASES = {
  "domain.test.ts": 23,
  "operations-v021.test.ts": 12,
  "sync-v021.test.ts": 26,
  "v03-context.test.ts": 3,
};

describe("golden parity map", () => {
  it("maps each standalone case to a different case of the port", () => {
    NodeAssert.equal(golden.length, 64);
    NodeAssert.equal(new Set(golden.map((entry) => entry.oldFile + entry.oldName)).size, 64);
    NodeAssert.equal(new Set(golden.map((entry) => entry.newFile + entry.newName)).size, 64);
    NodeAssert.ok(golden.every((entry) => entry.category === "PRES"));
  });

  it("names cases that exist, and covers every case of the golden suites", () => {
    for (const [file, count] of Object.entries(CASES)) {
      const text = NodeFS.readFileSync(new URL(file, import.meta.url), "utf8");
      const written = [...text.matchAll(/^ {2}it\("([^"]+)"/gm)].map((match) => match[1]);
      const mapped = golden
        .filter((entry) => entry.newFile.endsWith(`/${file}`))
        .map((entry) => entry.newName);
      NodeAssert.equal(mapped.length, count, file);
      NodeAssert.deepEqual(written, mapped, file);
    }
  });
});
