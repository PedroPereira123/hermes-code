import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  VOLATILE_FIELDS,
  canonicalizeJson,
  deliveryContentHash,
  deliveryRevision,
  normalizeDeliveryPayload,
  normalizeText,
  type DeliveryPayload,
} from "../src/canonical.ts";
import { must } from "./support/must.ts";
import { createNodeSha256Digest } from "./support/testPorts.ts";

const digest = createNodeSha256Digest();
const hash = (payload: DeliveryPayload) => deliveryContentHash(payload, digest);

const PAYLOAD: DeliveryPayload = {
  title: "Entrega",
  description: "Linha 1\nLinha 2",
  criteria: [
    { id: "c2", text: "Segundo", required: false },
    { id: "c1", text: "Primeiro" },
  ],
  evidenceIds: ["evd-1", "evd-2"],
};

describe("canonicalizeJson", () => {
  it("orders keys by UTF-16 code unit, not by code point or locale", () => {
    const wave = "\uFF5E";
    const smile = "\u{1F600}";
    NodeAssert.ok(must(wave.codePointAt(0)) < must(smile.codePointAt(0)));
    NodeAssert.equal(
      canonicalizeJson({ [wave]: 1, [smile]: 2 }),
      `{${JSON.stringify(smile)}:2,${JSON.stringify(wave)}:1}`,
    );
    NodeAssert.equal(
      canonicalizeJson({ a: 1, B: 2, "10": 3, "9": 4 }),
      '{"10":3,"9":4,"B":2,"a":1}',
    );
  });

  it("matches the property order of RFC 8785, section 3.2.3", () => {
    const value = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };
    const names = Object.values(JSON.parse(canonicalizeJson(value)) as Record<string, string>);
    // JSON.parse moves the integer key to the front, so the text is checked as well.
    NodeAssert.equal(names.length, 7);
    const text = canonicalizeJson(value);
    const positions = [
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ].map((name) => text.indexOf(name));
    NodeAssert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
  });

  it("writes the numbers and escapes of RFC 8785, section 3.2.2", () => {
    NodeAssert.equal(
      canonicalizeJson([Number("333333333.33333329"), 1e30, 4.5, 2e-3, 1e-27, -0]),
      "[333333333.3333333,1e+30,4.5,0.002,1e-27,0]",
    );
    NodeAssert.equal(
      canonicalizeJson("\u20ac$\u000f\nA'B\"\\/"),
      '"\u20ac$\\u000f\\nA\'B\\"\\\\/"',
    );
  });

  it("omits an undefined property and keeps null", () => {
    NodeAssert.equal(canonicalizeJson({ b: undefined, a: null }), '{"a":null}');
  });

  it("refuses what has no canonical form", () => {
    NodeAssert.throws(() => canonicalizeJson({ "\ud800": 1 }), /surrogate/);
    NodeAssert.throws(() => canonicalizeJson({ a: "\udc00" }), /surrogate/);
    NodeAssert.throws(() => canonicalizeJson(Number.NaN), /finito/);
    NodeAssert.throws(() => canonicalizeJson(Number.POSITIVE_INFINITY), /finito/);
    NodeAssert.throws(() => canonicalizeJson([undefined]), TypeError);
    NodeAssert.throws(() => canonicalizeJson(1n), TypeError);
    // oxlint-disable-next-line effecttsgo/global-date -- Verifies Date instances are rejected.
    NodeAssert.throws(() => canonicalizeJson(new Date(0)), TypeError);
  });
});

describe("delivery content", () => {
  it("ignores line-ending style and surrounding space in contract text", () => {
    NodeAssert.equal(normalizeText("  a\r\nb\rc\n "), "a\nb\nc");
    const typed = { ...PAYLOAD, title: "  Entrega ", description: "Linha 1\r\nLinha 2\r\n" };
    NodeAssert.equal(hash(typed), hash(PAYLOAD));
  });

  it("does not normalize Unicode: NFC and NFD are different content", () => {
    const nfc = "Aprova\u00e7\u00e3o";
    const nfd = nfc.normalize("NFD");
    NodeAssert.notEqual(nfc, nfd);
    NodeAssert.notEqual(hash({ ...PAYLOAD, title: nfc }), hash({ ...PAYLOAD, title: nfd }));
  });

  it("separates a missing description from a null and from an empty one", () => {
    const { description: _description, ...missing } = PAYLOAD;
    const hashes = [
      hash(missing),
      hash({ ...PAYLOAD, description: null }),
      hash({ ...PAYLOAD, description: "" }),
    ];
    NodeAssert.equal(new Set(hashes).size, 3);
    NodeAssert.equal(hash({ ...PAYLOAD, description: undefined }), hash(missing));
  });

  it("refuses a lone surrogate instead of hashing its replacement character", () => {
    NodeAssert.throws(() => hash({ ...PAYLOAD, title: "\ud800" }), /surrogate/);
  });

  it("leaves out volatile and planning fields, and refuses unknown ones", () => {
    const volatile = Object.fromEntries(VOLATILE_FIELDS.map((field) => [field, "2026-12-01"]));
    const planning = { weight: 9, dependencies: ["a"], priority: 1, due: null, agent: 2 };
    const state = { execution: "executed", review: "approved", approval: "approved" };
    NodeAssert.equal(hash({ ...PAYLOAD, ...volatile, ...planning, ...state }), hash(PAYLOAD));
    const met = PAYLOAD.criteria?.map((criterion) => ({ ...criterion, met: true })) ?? [];
    NodeAssert.equal(hash({ ...PAYLOAD, criteria: met }), hash(PAYLOAD));
    const unknown = { ...PAYLOAD, budget: 10 };
    NodeAssert.throws(() => hash(unknown), /não classificado.*budget/);
  });

  it("keeps the order of the criteria as content", () => {
    const criteria = [...(PAYLOAD.criteria ?? [])];
    NodeAssert.deepEqual(
      normalizeDeliveryPayload(PAYLOAD).criteria?.map((criterion) => criterion.id),
      ["c2", "c1"],
    );
    NodeAssert.notEqual(hash({ ...PAYLOAD, criteria: criteria.toReversed() }), hash(PAYLOAD));
  });

  it("orders evidence and children by ID, as sets", () => {
    const a = { id: "a", deliveryContentHash: "1".repeat(64) };
    const b = { id: "b", deliveryContentHash: "2".repeat(64) };
    const group = { title: "Grupo", evidenceIds: ["evd-10", "evd-2"], children: [b, a] };
    const normalized = normalizeDeliveryPayload(group);
    NodeAssert.deepEqual(normalized.evidenceIds, ["evd-10", "evd-2"]);
    NodeAssert.deepEqual(normalized.children, [a, b]);
    const reordered = {
      ...group,
      evidenceIds: ["evd-2", "evd-10", "evd-2"],
      children: [a, b],
    };
    NodeAssert.equal(hash(reordered), hash(group));
    NodeAssert.notEqual(hash({ ...group, children: [a] }), hash(group));
    NodeAssert.throws(() => hash({ ...group, children: [a, a] }), /repetido/);
  });

  it("matches fixed SHA-256 vectors over a hand-written canonical text", () => {
    const content =
      '{"criteria":[{"id":"c2","required":false,"text":"Segundo"},{"id":"c1","text":"Primeiro"}],"description":"Linha 1\\nLinha 2","evidenceIds":["evd-1","evd-2"],"title":"Entrega"}';
    const contentHash = "b2ef77038d781d174c0e4e463242d6e80c67e60815b9672498e5264b13ee3b8e";
    NodeAssert.equal(digest.sha256Hex(content), contentHash);
    NodeAssert.equal(hash(PAYLOAD), contentHash);

    const identity = `{"deliveryContentHash":"${contentHash}","nodeId":"atlas-3","projectId":"atlas","sequence":1}`;
    const revision = "28a5912656b197816213fe45e44195fedd50a99a915c43d00128786fad6ec54f";
    const input = {
      projectId: "atlas",
      nodeId: "atlas-3",
      sequence: 1,
      deliveryContentHash: contentHash,
    };
    NodeAssert.equal(digest.sha256Hex(identity), revision);
    NodeAssert.equal(deliveryRevision(input, digest), revision);
    NodeAssert.notEqual(deliveryRevision({ ...input, sequence: 2 }, digest), revision);
    NodeAssert.throws(() => deliveryRevision({ ...input, sequence: 0 }, digest), RangeError);
  });
});
