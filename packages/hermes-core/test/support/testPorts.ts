// oxlint-disable-next-line effecttsgo/node-builtin-import -- An independent digest to test the port against.
import * as NodeCrypto from "node:crypto";

import type { ClockPort, DigestPort, DomainDeps, IdPort } from "../../src/ports.ts";

export const FIXED_ISO = "2026-12-01T12:00:00.000Z";

export function createFixedClock(iso = FIXED_ISO): ClockPort {
  const instant = Date.parse(iso);
  return { nowIso: () => new Date(instant).toISOString(), nowMs: () => instant };
}

export function createSequentialIds(): IdPort {
  let sequence = 0;
  return {
    nextId(prefix) {
      sequence += 1;
      return `${prefix}-${String(sequence).padStart(6, "0")}`;
    },
  };
}

export const createNodeSha256Digest = (): DigestPort => ({
  sha256Hex: (utf8Text) => NodeCrypto.createHash("sha256").update(utf8Text, "utf8").digest("hex"),
});

export const createTestDeps = (): DomainDeps => ({
  clock: createFixedClock(),
  ids: createSequentialIds(),
});
