import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  BRIEFING_CATEGORIES,
  BRIEFING_MAX_CHARS,
  compileGovernedBriefing,
  type BriefingCategory,
} from "../src/briefing.ts";
import {
  SOURCE_REFERENCES_SHOWN,
  applySourceReading,
  isSafeLabel,
  isSafeRelativePath,
  isSafeSegment,
  normalizeSourceScope,
  servedObservations,
  sourceReferences,
  type SourceReading,
} from "../src/sources.ts";
import type { HermesState, MemorySource, SourceObservation } from "../src/types.ts";
import { seed } from "./support/seed.ts";
import { must } from "./support/must.ts";
import { FIXED_ISO, createNodeSha256Digest } from "./support/testPorts.ts";

const digest = createNodeSha256Digest();
const HASH = digest.sha256Hex("a");
const OTHER_HASH = digest.sha256Hex("b");
const LATER = "2026-12-02T12:00:00.000Z";
const ALL = Object.keys(BRIEFING_CATEGORIES) as Array<BriefingCategory>;

const source = (change: Partial<MemorySource> = {}): MemorySource => ({
  id: "src-1",
  p: "p1",
  label: "Notas",
  kind: "vault",
  vault: "Vault",
  scope: ["Notas"],
  state: "authorized",
  availability: "unchecked",
  at: FIXED_ISO,
  by: "sessão",
  account: "conta",
  ...change,
});
const read = (
  known: ReadonlyArray<SourceObservation>,
  reading: SourceReading,
  now = FIXED_ISO,
  of = source(),
) => {
  let next = known.length;
  return applySourceReading(of, known, reading, { now, nextId: () => `obs-${(next += 1)}` });
};
const available = (
  files: ReadonlyArray<string>,
  omissions: ReadonlyArray<readonly [string, string]> = [],
  sha256 = HASH,
): SourceReading => ({
  status: "available",
  files: files.map((path) => ({ path, sha256, bytes: 1 })),
  omissions: omissions.map(([path, reason]) => ({ path, reason })),
});
const summary = (observations: ReadonlyArray<SourceObservation>) =>
  observations.map(({ path, state, reason, observedAt }) => [path, state, reason, observedAt]);

describe("the names a source may hold", () => {
  it("accepts ordinary names", () => {
    for (const name of ["Notas", "03 - Decisões", "a.b.md", "É.md"]) {
      NodeAssert.equal(isSafeSegment(name), true, name);
    }
    NodeAssert.equal(isSafeRelativePath("Notas/03 - Decisões/a.md"), true);
  });

  it("refuses every name that leaves its folder or means something else", () => {
    const names = ["", ".", "..", "a/b", "a\\b", "C:", "a:b", "nul", "NUL.md", "com1", "a.", "a "];
    for (const name of [...names, " a", "a\nb", "a\u202eb", "a`b", "a\u200bb", "a\u2028b", "a|b"]) {
      NodeAssert.equal(isSafeSegment(name), false, JSON.stringify(name));
    }
  });

  it("refuses paths that climb, are absolute, or enter a hidden folder", () => {
    for (const path of ["/a", "a/", "a//b", "a/../b", "../a", "./a", ".obsidian/a", "a/.git/b"]) {
      NodeAssert.equal(isSafeRelativePath(path), false, path);
    }
    NodeAssert.equal(isSafeRelativePath("a/".repeat(250) + "b"), false);
  });

  it("refuses a label that could forge a line", () => {
    NodeAssert.equal(isSafeLabel("Notas do projeto"), true);
    for (const label of ["", "a\n## b", "a`b", "x".repeat(121)]) {
      NodeAssert.equal(isSafeLabel(label), false);
    }
  });

  it("keeps the smallest scope that covers every entry", () => {
    NodeAssert.deepEqual(normalizeSourceScope(["b", "a/c", "a", "b", "ab"]), ["a", "ab", "b"]);
    NodeAssert.equal(normalizeSourceScope([]), null);
    NodeAssert.equal(normalizeSourceScope(["a", "../b"]), null);
  });
});

describe("applySourceReading", () => {
  it("records the path, the digest, the size, and the date, and never a content", () => {
    const { source: after, observations } = read([], available(["Notas/a.md"]));
    NodeAssert.equal(after.availability, "available");
    NodeAssert.equal(after.checkedAt, FIXED_ISO);
    NodeAssert.deepEqual(observations, [
      {
        id: "obs-1",
        p: "p1",
        source: "src-1",
        path: "Notas/a.md",
        state: "observed",
        sha256: HASH,
        bytes: 1,
        observedAt: FIXED_ISO,
        checkedAt: FIXED_ISO,
        by: "",
        account: "",
      },
    ]);
  });

  it("declares a file that is gone, and keeps its last digest and date", () => {
    const first = read([], available(["Notas/a.md", "Notas/b.md"])).observations;
    const second = read(first, available(["Notas/a.md"], [], OTHER_HASH), LATER).observations;
    NodeAssert.deepEqual(summary(second), [
      ["Notas/a.md", "observed", undefined, LATER],
      ["Notas/b.md", "omitted", "not_found", FIXED_ISO],
    ]);
    NodeAssert.deepEqual(
      second.map(({ id, sha256 }) => [id, sha256]),
      [
        ["obs-1", OTHER_HASH],
        ["obs-2", HASH],
      ],
    );
  });

  it("declares every item when the source is unavailable", () => {
    const first = read([], available(["Notas/a.md"], [["Notas/x.png", "unsupported_type"]]));
    const gone = read(first.observations, { status: "unavailable", reason: "not_found" }, LATER);
    NodeAssert.equal(gone.source.availability, "unavailable");
    NodeAssert.equal(gone.source.reason, "not_found");
    NodeAssert.deepEqual(summary(gone.observations), [
      ["Notas/a.md", "omitted", "not_found", FIXED_ISO],
    ]);
  });

  it("recovers an omitted item, and drops the old reason", () => {
    const first = read([], { status: "unavailable", reason: "not_found" });
    const back = read(first.observations, available(["Notas/a.md"]), LATER, first.source);
    NodeAssert.equal("reason" in back.source, false);
    NodeAssert.deepEqual(summary(back.observations), [
      ["Notas/a.md", "observed", undefined, LATER],
    ]);
  });

  it("does not say that a file is gone when nobody looked at its folder", () => {
    const first = read([], available(["Notas/x/a.md"])).observations;
    const cut = read(first, available([], [["Notas", "limit_files"]]), LATER).observations;
    NodeAssert.deepEqual(summary(cut), [
      ["Notas", "omitted", "limit_files", undefined],
      ["Notas/x/a.md", "omitted", "limit_files", FIXED_ISO],
    ]);
  });

  it("leaves the items of other sources as they are", () => {
    const other = read([], available(["Notas/a.md"]), FIXED_ISO, source({ id: "src-2" }));
    const { observations } = read(other.observations, available(["Notas/b.md"]), LATER);
    NodeAssert.deepEqual(observations[0], other.observations[0]);
    NodeAssert.equal(observations.length, 2);
  });
});

describe("sourceReferences", () => {
  const observed = read([], available(["Notas/a.md"], [["Notas/s.md", "residual_secret: x"]]));

  it("serves a reference with its origin, its digest, and its date", () => {
    const { lines, omitted } = sourceReferences(
      { memorySources: [observed.source], sourceObservations: [...observed.observations] },
      "p1",
    );
    NodeAssert.equal(lines.length, 1);
    for (const part of ["Notas", "Vault", "Notas/a.md", HASH, FIXED_ISO]) {
      NodeAssert.ok(must(lines[0], "line").includes(part), part);
    }
    NodeAssert.deepEqual(omitted, [
      {
        id: "src-1",
        title: "Fonte externa Notas",
        reason: "1 item(ns) omitido(s): contém padrão de credencial",
      },
    ]);
  });

  it("serves nothing of a source that is revoked, unavailable, or was never read", () => {
    const cases: ReadonlyArray<readonly [Partial<MemorySource>, string]> = [
      [{ state: "revoked" }, "autorização revogada, não servida"],
      [
        { state: "revoked", reason: "restored_requires_authorization" },
        "não servida: restaurada de um backup, exige nova autorização",
      ],
      [{ availability: "unchecked" }, "autorizada, ainda não observada"],
      [
        { availability: "unavailable", reason: "not_synthetic" },
        "indisponível: a fonte não está marcada como sintética",
      ],
    ];
    for (const [change, reason] of cases) {
      const found = sourceReferences(
        {
          memorySources: [{ ...observed.source, ...change }],
          sourceObservations: [...observed.observations],
        },
        "p1",
      );
      NodeAssert.deepEqual(found.lines, []);
      NodeAssert.deepEqual(
        found.omitted.map((item) => item.reason),
        [reason],
      );
    }
  });

  it("serves nothing of another project", () => {
    const state = {
      memorySources: [observed.source],
      sourceObservations: [...observed.observations],
    };
    NodeAssert.deepEqual(sourceReferences(state, "p2"), { lines: [], omitted: [] });
  });

  it("declares the references beyond the limit of one source", () => {
    const paths = Array.from({ length: SOURCE_REFERENCES_SHOWN + 3 }, (_, at) => `Notas/${at}.md`);
    const many = read([], available(paths));
    const { lines, omitted } = sourceReferences(
      { memorySources: [many.source], sourceObservations: [...many.observations] },
      "p1",
    );
    NodeAssert.equal(lines.length, SOURCE_REFERENCES_SHOWN);
    NodeAssert.equal(omitted[0]?.reason, "3 referência(s) além do limite por fonte");
  });

  it("filters the observations of a revoked source", () => {
    const revoked = { ...observed.source, state: "revoked" as const };
    NodeAssert.deepEqual(servedObservations([revoked], observed.observations), []);
    NodeAssert.equal(servedObservations([observed.source], observed.observations).length, 2);
  });
});

describe("a briefing with outside sources", () => {
  const compile = (state: HermesState, allowedCategories = ALL) =>
    compileGovernedBriefing(state, {
      p: must(state.projects[0], "project").id,
      scope: { type: "project" },
      now: Date.parse(FIXED_ISO),
      profile: "full",
      allowedCategories,
      maxChars: BRIEFING_MAX_CHARS,
      sha256: digest.sha256Hex,
    });
  const withSource = (change: Partial<MemorySource> = {}): HermesState => {
    const state = seed();
    const p = must(state.projects[0], "project").id;
    const { source: after, observations } = read([], available(["Notas/a.md"]), FIXED_ISO, {
      ...source({ p }),
    });
    return {
      ...state,
      memorySources: [{ ...after, ...change }],
      sourceObservations: [...observations],
    };
  };

  it("is the same text when there is no source", () => {
    const empty = { ...seed(), memorySources: [], sourceObservations: [] };
    NodeAssert.deepEqual(compile(empty), compile(seed()));
  });

  it("lists the reference only while the category of content is allowed", () => {
    NodeAssert.ok(compile(withSource()).presentedMarkdown.includes("Notas/a.md"));
    const denied = compile(
      withSource(),
      ALL.filter((key) => key !== "content"),
    );
    NodeAssert.equal(JSON.stringify(denied).includes("Notas/a.md"), false);
    NodeAssert.equal(JSON.stringify(denied).includes("Fonte externa"), false);
  });

  it("declares a revoked source as omitted, in the text and in the manifest", () => {
    const briefing = compile(withSource({ state: "revoked" }));
    NodeAssert.equal(briefing.presentedMarkdown.includes("Notas/a.md"), false);
    NodeAssert.ok(briefing.presentedMarkdown.includes("autorização revogada, não servida"));
    NodeAssert.ok(briefing.omittedItems.some((item) => item.id === "src-1"));
  });

  it("keeps the events of a source out when the category of content is denied", () => {
    const state = withSource();
    const p = must(state.projects[0], "project").id;
    state.events.unshift({
      ...must(state.events[0], "event"),
      id: "ev-source",
      p,
      node: undefined,
      entity: "src-1",
      title: "Fonte autorizada · Notas secretas",
      date: LATER,
    });
    NodeAssert.ok(compile(state).presentedMarkdown.includes("Notas secretas"));
    const denied = compile(
      state,
      ALL.filter((key) => key !== "content"),
    );
    NodeAssert.equal(denied.presentedMarkdown.includes("Notas secretas"), false);
  });
});
