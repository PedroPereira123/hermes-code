import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { HermesBriefingManifest } from "./hermesDomain.ts";
import { HERMES_PARSE_OPTIONS, HERMES_WS_METHODS, HermesWsRpcDefinitions } from "./hermesRpc.ts";

const send = HermesWsRpcDefinitions.find(({ _tag }) => _tag === HERMES_WS_METHODS.contextSend);
if (send === undefined) throw new Error("contextSend has no definition");
const decode = Schema.decodeUnknownOption(Schema.toType(send.payloadSchema), HERMES_PARSE_OPTIONS);
const accepts = (payload: unknown) => Option.isSome(decode(payload));

const BRIEFING = {
  projectId: "p1",
  idempotencyKey: "key-1",
  expectedRevision: 1,
  lineageId: "lineage-1",
  profile: "briefing",
  scope: { type: "project" },
  allowedCategories: ["overview"],
  maxChars: 120_000,
  target: { kind: "governed_export" },
  consent: true,
  consentSha256: "a".repeat(64),
};

describe("hermes.context.send", () => {
  it("accepts a briefing with consent to its digest", () => {
    expect(accepts(BRIEFING)).toBe(true);
    expect(accepts({ ...BRIEFING, target: { kind: "t3_thread", threadId: "thread-1" } })).toBe(
      true,
    );
  });

  it.each([
    ["refused consent", { consent: false }],
    ["no consent", { consent: undefined }],
    ["consent as text", { consent: "true" }],
    ["a digest that is not one", { consentSha256: "A".repeat(64) }],
    ["more characters than one turn carries", { maxChars: 120_001 }],
    ["a category that does not exist", { allowedCategories: ["everything"] }],
    ["a node scope that names no node", { scope: { type: "node", ids: [] } }],
    ["a thread target without a thread", { target: { kind: "t3_thread" } }],
    ["a field of the server", { receivedStatus: "unverified" }],
  ])("refuses %s", (_name, change) => {
    expect(accepts({ ...BRIEFING, ...change })).toBe(false);
  });
});

describe("the manifest of a briefing", () => {
  const digest = "a".repeat(64);
  const manifest = {
    id: "briefing-1",
    p: "p1",
    at: "2026-01-02T03:04:05.000Z",
    by: "Ana",
    account: "session",
    target: { kind: "governed_export" },
    profile: "briefing",
    scope: { type: "project" },
    allowedCategories: ["overview"],
    includedSections: ["overview"],
    omittedCategories: [],
    omittedItems: [],
    warnings: [],
    manifestEntries: [],
    redactionCount: 0,
    maxChars: 5000,
    constructedChars: 10,
    presentedChars: 10,
    constructedSha256: digest,
    presentedSha256: digest,
    authorizedSha256: digest,
    sentSha256: digest,
    receivedStatus: "unverified",
  };
  const isManifest = Schema.is(Schema.toType(HermesBriefingManifest));

  it("never claims that a briefing arrived", () => {
    expect(isManifest(manifest)).toBe(true);
    expect(isManifest({ ...manifest, receivedStatus: "received" })).toBe(false);
  });
});
