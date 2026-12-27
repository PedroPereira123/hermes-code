import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  BRIEFING_CATEGORIES,
  BRIEFING_MAX_CHARS,
  compileGovernedBriefing,
  type BriefingCategory,
} from "../src/briefing.ts";
import { findResidualSecrets, redact } from "../src/redact.ts";
import {
  SOURCE_REFERENCES_SHOWN,
  HIDDEN_NAME,
  applySourceReading,
  countSourceItems,
  isSafeLabel,
  isSafeName,
  isSafeRelativePath,
  isSafeSegment,
  normalizeSourceScope,
  servedObservation,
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
  previous: SourceObservation | undefined,
  reading: SourceReading,
  now = FIXED_ISO,
  of = source(),
) =>
  applySourceReading(of, previous, reading, {
    id: previous === undefined ? "obs-1" : `${previous.id}+`,
    now,
  });
const available = (
  files: ReadonlyArray<string>,
  omissions: ReadonlyArray<readonly [string, string]> = [],
  sha256 = HASH,
  gone: ReadonlyArray<string> = [],
): SourceReading => ({
  status: "available",
  files: files.map((path) => ({ path, sha256, bytes: 1 })),
  omissions: omissions.map(([path, reason]) => ({ path, reason })),
  gone,
});
const summary = ({ items }: SourceObservation) =>
  items.map(({ path, state, reason, observedAt }) => [path, state, reason, observedAt]);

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

  it("refuses a label that Markdown would turn into an image, a link, or HTML", () => {
    NodeAssert.equal(isSafeLabel("Notas (2026): *rascunho*"), true);
    const links = ["![x](https://a.test/x)", "[x](y)", "a]", "<img src=x>", "a>b"];
    for (const label of [...links, "https://a.test", "WWW.a.test"]) {
      NodeAssert.equal(isSafeLabel(label), false, label);
    }
  });

  it("refuses a hidden vault, and a name that looks like the mark of a hidden name", () => {
    NodeAssert.equal(isSafeName("Vault"), true);
    for (const name of [".oculto", ".git", HIDDEN_NAME]) {
      NodeAssert.equal(isSafeName(name), false, name);
    }
    NodeAssert.equal(isSafeSegment(HIDDEN_NAME), false);
  });

  it("keeps the smallest scope that covers every entry", () => {
    NodeAssert.deepEqual(normalizeSourceScope(["b", "a/c", "a", "b", "ab"]), ["a", "ab", "b"]);
    NodeAssert.equal(normalizeSourceScope([]), null);
    NodeAssert.equal(normalizeSourceScope(["a", "../b"]), null);
  });
});

describe("applySourceReading", () => {
  it("records the path, the digest, the size, and the date, and never a content", () => {
    const { source: after, observation } = read(undefined, available(["Notas/a.md"]));
    NodeAssert.equal(after.availability, "available");
    NodeAssert.equal(after.checkedAt, FIXED_ISO);
    NodeAssert.equal(after.observation, "obs-1");
    NodeAssert.deepEqual(observation, {
      id: "obs-1",
      p: "p1",
      source: "src-1",
      status: "available",
      checkedAt: FIXED_ISO,
      items: [
        { path: "Notas/a.md", state: "observed", sha256: HASH, bytes: 1, observedAt: FIXED_ISO },
      ],
      by: "",
      account: "",
    });
  });

  it("writes a new record for each read, and leaves the earlier one as it was", () => {
    const first = read(undefined, available(["Notas/a.md"])).observation;
    const copy = structuredClone(first);
    const second = read(first, available(["Notas/a.md"], [], OTHER_HASH), LATER);
    NodeAssert.deepEqual(first, copy);
    NodeAssert.equal(second.observation.id, "obs-1+");
    NodeAssert.equal(second.observation.previous, "obs-1");
    NodeAssert.equal(second.source.observation, "obs-1+");
    NodeAssert.equal(second.observation.items[0]?.sha256, OTHER_HASH);
  });

  it("declares a file that is gone, and keeps its last digest and date", () => {
    const first = read(undefined, available(["Notas/a.md", "Notas/b.md"])).observation;
    const second = read(first, available(["Notas/a.md"], [], OTHER_HASH), LATER).observation;
    NodeAssert.deepEqual(summary(second), [
      ["Notas/a.md", "observed", undefined, LATER],
      ["Notas/b.md", "omitted", "not_found", FIXED_ISO],
    ]);
    NodeAssert.deepEqual(
      second.items.map(({ sha256 }) => sha256),
      [OTHER_HASH, HASH],
    );
    const third = read(second, available(["Notas/a.md"]), LATER).observation;
    NodeAssert.deepEqual(third.items[1], second.items[1]);
  });

  it("declares every item when the source is unavailable", () => {
    const first = read(undefined, available(["Notas/a.md"], [["Notas/x.png", "unsupported_type"]]));
    const gone = read(first.observation, { status: "unavailable", reason: "not_found" }, LATER);
    NodeAssert.equal(gone.source.availability, "unavailable");
    NodeAssert.equal(gone.source.reason, "not_found");
    NodeAssert.equal(gone.observation.status, "unavailable");
    NodeAssert.equal(gone.observation.reason, "not_found");
    NodeAssert.deepEqual(summary(gone.observation), [
      ["Notas/a.md", "omitted", "not_found", FIXED_ISO],
    ]);
  });

  it("recovers an omitted item, and drops the old reason", () => {
    const first = read(undefined, { status: "unavailable", reason: "not_found" });
    const back = read(first.observation, available(["Notas/a.md"]), LATER, first.source);
    NodeAssert.equal("reason" in back.source, false);
    NodeAssert.equal("reason" in back.observation, false);
    NodeAssert.deepEqual(summary(back.observation), [["Notas/a.md", "observed", undefined, LATER]]);
  });

  it("does not say that a file is gone when nobody looked at its folder", () => {
    const first = read(undefined, available(["Notas/x/a.md"])).observation;
    const cut = read(first, available([], [["Notas", "limit_files"]]), LATER).observation;
    NodeAssert.deepEqual(summary(cut), [
      ["Notas", "omitted", "limit_files", undefined],
      ["Notas/x/a.md", "omitted", "limit_files", FIXED_ISO],
    ]);
  });

  it("says that a file is gone when its folder was listed, although a limit was reached", () => {
    const first = read(undefined, available(["Notas/x/a.md", "Notas/x/b.md"])).observation;
    const cut = read(
      first,
      available([], [["Notas", "limit_files"]], HASH, ["Notas/x/a.md"]),
      LATER,
    ).observation;
    NodeAssert.deepEqual(summary(cut).slice(1), [
      ["Notas/x/a.md", "omitted", "not_found", FIXED_ISO],
      ["Notas/x/b.md", "omitted", "limit_files", FIXED_ISO],
    ]);
  });

  it("gives the reason of the nearest folder that was not read", () => {
    const first = read(undefined, available(["Notas/x/a.md"])).observation;
    for (const omissions of [
      [
        ["Notas", "limit_files"],
        ["Notas/x", "read_failed"],
      ],
      [
        ["Notas/x", "read_failed"],
        ["Notas", "limit_files"],
      ],
    ] as const) {
      const cut = read(first, available([], omissions), LATER).observation;
      NodeAssert.equal(cut.items.at(-1)?.reason, "read_failed");
    }
  });

  it("counts everything that a hidden name stands for", () => {
    const { observation } = read(undefined, {
      status: "available",
      files: [{ path: "Notas/a.md", sha256: HASH, bytes: 1 }],
      omissions: [
        { path: `Notas/${HIDDEN_NAME}`, reason: "unsafe_path", count: 3 },
        { path: "Notas/b.png", reason: "unsupported_type" },
      ],
      gone: [],
    });
    NodeAssert.equal(observation.items[1]?.count, 3);
    NodeAssert.deepEqual(countSourceItems(observation.items), { observed: 1, omitted: 4 });
  });
});

describe("sourceReferences", () => {
  const observed = read(
    undefined,
    available(["Notas/a.md"], [["Notas/s.md", "residual_secret: x"]]),
  );
  const stateOf = (
    { source: of, observation }: typeof observed,
    change: Partial<MemorySource> = {},
  ) => ({ memorySources: [{ ...of, ...change }], sourceObservations: [observation] });

  it("serves a reference with its origin, its digest, and its date", () => {
    const { lines, omitted } = sourceReferences(stateOf(observed), "p1");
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

  it("serves only the latest read, whatever else was loaded", () => {
    const later = read(observed.observation, available(["Notas/a.md"], [], OTHER_HASH), LATER);
    const { lines } = sourceReferences(
      {
        memorySources: [later.source],
        sourceObservations: [observed.observation, later.observation],
      },
      "p1",
    );
    NodeAssert.equal(lines.length, 1);
    NodeAssert.ok(must(lines[0], "line").includes(OTHER_HASH));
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
      const found = sourceReferences(stateOf(observed, change), "p1");
      NodeAssert.deepEqual(found.lines, []);
      NodeAssert.deepEqual(
        found.omitted.map((item) => item.reason),
        [reason],
      );
    }
  });

  it("serves nothing of another project", () => {
    NodeAssert.deepEqual(sourceReferences(stateOf(observed), "p2"), { lines: [], omitted: [] });
  });

  it("declares the references beyond the limit of one source", () => {
    const paths = Array.from({ length: SOURCE_REFERENCES_SHOWN + 3 }, (_, at) => `Notas/${at}.md`);
    const many = read(undefined, available(paths));
    const { lines, omitted } = sourceReferences(stateOf(many), "p1");
    NodeAssert.equal(lines.length, SOURCE_REFERENCES_SHOWN);
    NodeAssert.equal(omitted[0]?.reason, "3 referência(s) além do limite por fonte");
  });

  it("adds up the names that one hidden name stands for", () => {
    const hidden = read(undefined, {
      status: "available",
      files: [],
      omissions: [{ path: `Notas/${HIDDEN_NAME}`, reason: "unsafe_path", count: 2 }],
      gone: [],
    });
    const { omitted } = sourceReferences(stateOf(hidden), "p1");
    NodeAssert.equal(omitted[0]?.reason, "2 item(ns) omitido(s): nome não aceito");
  });

  it("serves no read of a revoked source, or of another one", () => {
    const { source: of, observation } = observed;
    NodeAssert.equal(servedObservation({ ...of, state: "revoked" }, [observation]), undefined);
    NodeAssert.equal(servedObservation({ ...of, id: "src-2" }, [observation]), undefined);
    NodeAssert.equal(servedObservation(of, [observation]), observation);
  });
});

describe("the secrets in a name", () => {
  const TOKENS = {
    provider_token: `ghp_${"A1b2".repeat(9)}`,
    "provider_token of a key": `AKIA${"ABCD1234".repeat(2)}`,
    hermes_grant: `hag_${"Ab3-".repeat(6)}x`,
    slack_token: `xoxb-${"1234567890".repeat(2)}`,
    google_api_key: `AIza${"Ab3_x".repeat(7)}`,
    stripe_key: `sk_live_${"A1b2".repeat(5)}`,
    npm_token: `npm_${"A1b2".repeat(9)}`,
    json_web_token: `eyJhbGci${"Ab3x".repeat(4)}.${"Ab3x".repeat(4)}.${"Ab3x".repeat(4)}`,
  };

  it("are found next to every character that a name uses to join words", () => {
    for (const [name, token] of Object.entries(TOKENS)) {
      const pattern = must(name.split(" ")[0], "pattern");
      for (const text of [token, `ata_${token}`, `ata-${token}`, `ata.${token}`, `${token}.md`]) {
        NodeAssert.ok(findResidualSecrets(text).includes(pattern), `${name}: ${text}`);
        NodeAssert.equal(redact(text).includes(token), false, text);
      }
    }
    for (const token of [
      TOKENS.provider_token,
      TOKENS["provider_token of a key"],
      TOKENS.npm_token,
    ]) {
      NodeAssert.equal(redact(`ata_${token}_copia.md`).includes(token), false, token);
    }
    for (const token of [
      ...Object.values(TOKENS),
      `sk-${"A1b2".repeat(6)}`,
      `sk-proj-${"A1b2".repeat(6)}`,
    ]) {
      for (const before of ["2026", "ata"]) {
        NodeAssert.equal(redact(`${before}${token}`).includes(token), false, before + token);
      }
    }
  });

  it("are not seen in ordinary names", () => {
    const names = [
      "task-alignment-of-the-whole-roadmap-2026",
      "2026-risk-assessment-of-the-roadmap",
      "my_high_level_plan",
      "task_test_configurationchanges",
      "monkeyJourney.somethingElse.anotherThing",
    ];
    for (const name of [...names, "03 - Decisões/ADR-HC-004-SESSIONS.md"]) {
      NodeAssert.equal(redact(name), name);
    }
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
    const reading = available(["Notas/a.md"]);
    const { source: after, observation } = read(undefined, reading, FIXED_ISO, source({ p }));
    return {
      ...state,
      memorySources: [{ ...after, ...change }],
      sourceObservations: [observation],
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
    // Another denied category says nothing about a source, so its event stays.
    const other = compile(
      state,
      ALL.filter((key) => key !== "decisions"),
    );
    NodeAssert.ok(other.presentedMarkdown.includes("Notas secretas"));
  });
});
