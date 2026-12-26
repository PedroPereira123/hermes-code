import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads the module it checks.
import * as NodeFS from "node:fs";
import { describe, it } from "vite-plus/test";

import {
  BRIEFING_CATEGORIES,
  BRIEFING_MAX_CHARS,
  RESIDUAL_CHANNEL_RISK_NOTICE,
  BriefingRefusedError,
  compileGovernedBriefing,
  type BriefingCategory,
  type BriefingOptions,
} from "../src/briefing.ts";
import { PROFILES, SECTIONS, type ProfileKey } from "../src/context.ts";
import { MARK, REDACTION_NOTICE, findResidualSecrets, redact } from "../src/redact.ts";
import type { HermesState } from "../src/types.ts";
import { ambientEffects, importsOf, prohibitedImports } from "./support/boundary.ts";
import { must } from "./support/must.ts";
import { seed } from "./support/seed.ts";
import { FIXED_ISO, createNodeSha256Digest } from "./support/testPorts.ts";

const sha256 = createNodeSha256Digest().sha256Hex;
const ALL = Object.keys(BRIEFING_CATEGORIES) as Array<BriefingCategory>;
const PROFILE_KEYS = Object.keys(PROFILES) as Array<ProfileKey>;
const SECRET = "ghp_SYNTHETICDEMOTOKEN000000000000000000";

const project = (s: HermesState) => must(s.projects[0], "project");
const compile = (s: HermesState, options: Partial<BriefingOptions> = {}) =>
  compileGovernedBriefing(s, {
    p: project(s).id,
    scope: { type: "project" },
    now: Date.parse(FIXED_ISO),
    profile: "full",
    allowedCategories: ALL,
    maxChars: BRIEFING_MAX_CHARS,
    sha256,
    ...options,
  });

/** One document of the first project, with `text` as its body. */
function withDocument(text: string, category = "Requisitos"): HermesState {
  const s = seed();
  const doc = must(
    s.docs.find((item) => item.p === project(s).id && item.category === category),
    "document",
  );
  doc.content = `# ${doc.title}\n\n${text}`;
  return s;
}

describe("briefing categories", () => {
  it("maps every section to exactly one of the 7 categories", () => {
    const mapped = Object.values(BRIEFING_CATEGORIES).flat();
    NodeAssert.equal(ALL.length, 7);
    NodeAssert.equal(mapped.length, 20);
    NodeAssert.deepEqual([...mapped].sort(), Object.keys(SECTIONS).sort());
  });

  it.each(PROFILE_KEYS)("includes in %s only its own sections", (profile) => {
    const briefing = compile(seed(), { profile });
    NodeAssert.deepEqual(briefing.includedSections, PROFILES[profile].sections);
    NodeAssert.deepEqual(briefing.omittedCategories, []);
    NodeAssert.deepEqual(briefing.omittedItems, []);
  });

  it.each(PROFILE_KEYS)("denies every section of %s when no category is allowed", (profile) => {
    const briefing = compile(seed(), { profile, allowedCategories: [] });
    NodeAssert.deepEqual(briefing.includedSections, []);
    NodeAssert.doesNotMatch(briefing.presentedMarkdown, /^## /m);
    NodeAssert.deepEqual(briefing.manifestEntries, []);
    NodeAssert.deepEqual(briefing.candidates, []);
    NodeAssert.deepEqual(
      briefing.omittedItems.map((item) => item.id),
      PROFILES[profile].sections,
    );
    NodeAssert.deepEqual(
      briefing.omittedCategories,
      ALL.filter((key) =>
        BRIEFING_CATEGORIES[key].some((section) => PROFILES[profile].sections.includes(section)),
      ),
    );
  });

  it("hides the history marker unless history is allowed", () => {
    const s = seed();
    must(
      s.events.find((event) => event.p === project(s).id),
      "event",
    ).title = "MARCADOR-DO-HISTORICO";
    must(
      s.events.find((event) => event.p === project(s).id),
      "event",
    ).date = "2099-01-01T00:00:00.000Z";
    NodeAssert.match(compile(s).presentedMarkdown, /MARCADOR-DO-HISTORICO/);
    const briefing = compile(s, { allowedCategories: ALL.filter((key) => key !== "history") });
    NodeAssert.doesNotMatch(JSON.stringify(briefing), /MARCADOR-DO-HISTORICO/);
    NodeAssert.deepEqual(briefing.omittedCategories, ["history"]);
    NodeAssert.deepEqual(briefing.omittedItems, [
      { id: "history", title: SECTIONS.history, reason: "categoria não autorizada" },
    ]);
  });

  it("does not move a denied document into the documentation section", () => {
    const s = withDocument("MARCADOR-DE-REQUISITO");
    NodeAssert.match(compile(s).presentedMarkdown, /MARCADOR-DE-REQUISITO/);
    const briefing = compile(s, { allowedCategories: ["content"] });
    NodeAssert.deepEqual(briefing.includedSections, ["issues", "documentation", "references"]);
    NodeAssert.doesNotMatch(briefing.presentedMarkdown, /MARCADOR-DE-REQUISITO/);
  });

  it("narrows the profile to the requested sections and never widens it", () => {
    const briefing = compile(seed(), { profile: "briefing", sections: ["state", "history"] });
    NodeAssert.deepEqual(briefing.includedSections, ["state"]);
  });

  it("refuses unknown profiles, categories, and projects", () => {
    NodeAssert.throws(() => compile(seed(), { profile: "constructor" as ProfileKey }), /Perfil/);
    NodeAssert.throws(
      () => compile(seed(), { allowedCategories: ["toString" as BriefingCategory] }),
      /Categoria/,
    );
    NodeAssert.throws(() => compile(seed(), { p: "missing" }), /Projeto inexistente/);
  });
});

describe("briefing size", () => {
  it("accepts at most 120000 characters", () => {
    NodeAssert.equal(BRIEFING_MAX_CHARS, 120_000);
    NodeAssert.equal(compile(seed()).maxChars, 120_000);
    for (const maxChars of [120_001, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      NodeAssert.throws(() => compile(seed(), { maxChars }), /limite deve ser um inteiro/);
    }
  });

  it("fails when the mandatory notices do not fit", () => {
    const { presentedMarkdown } = compile(seed(), { allowedCategories: [] });
    const needed = presentedMarkdown.length;
    NodeAssert.equal(
      compile(seed(), { allowedCategories: [], maxChars: needed }).presentedMarkdown,
      presentedMarkdown,
    );
    NodeAssert.throws(
      () => compile(seed(), { allowedCategories: [], maxChars: needed - 1 }),
      /avisos obrigatórios/,
    );
    NodeAssert.throws(() => compile(seed(), { maxChars: 1 }), /avisos obrigatórios/);
  });

  it("lists what the limit left out and keeps the notices", () => {
    const briefing = compile(seed(), { maxChars: 4000 });
    NodeAssert.ok(briefing.presentedChars <= 4000);
    NodeAssert.ok(briefing.omittedItems.some((item) => item.reason === "limite de tamanho"));
    for (const notice of briefing.notices) {
      NodeAssert.ok(briefing.presentedMarkdown.includes(notice), notice);
    }
  });

  it("never splits a surrogate pair when it cuts the text", () => {
    // Each redacted value is longer than the secret, so the text outgrows the limit it was built for.
    const s = withDocument(`${"password=abcd1234 😀😀😀 ".repeat(400)}`);
    const room = compile(s, { allowedCategories: ["requirements"] }).constructedChars + 900;
    let cut = 0;
    // One whole repetition, so some limit falls inside each emoji.
    for (let extra = 0; extra < 36; extra += 1) {
      const maxChars = room + extra;
      const briefing = compile(s, { allowedCategories: ["requirements"], maxChars });
      NodeAssert.ok(briefing.presentedChars <= maxChars);
      NodeAssert.doesNotMatch(
        briefing.presentedMarkdown,
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      if (briefing.warnings.includes("Texto cortado no limite de tamanho")) {
        NodeAssert.ok(briefing.presentedChars >= maxChars - 1);
        if (briefing.presentedChars === maxChars - 1) cut += 1;
      }
    }
    NodeAssert.ok(cut > 0, "no limit fell inside a surrogate pair");
  });
});

describe("briefing digests and notices", () => {
  it("digests the constructed and the presented text separately", () => {
    const plain = compile(withDocument("Sem credenciais."));
    NodeAssert.equal(plain.redactionCount, 0);
    NodeAssert.equal(plain.constructedSha256, plain.presentedSha256);
    NodeAssert.equal(plain.presentedSha256, sha256(plain.presentedMarkdown));

    const secret = compile(withDocument(`Use ${SECRET} para entrar.`));
    NodeAssert.equal(secret.redactionCount, 1);
    NodeAssert.notEqual(secret.constructedSha256, secret.presentedSha256);
    NodeAssert.equal(
      secret.constructedSha256,
      sha256(secret.presentedMarkdown.replace(MARK, SECRET)),
    );
    NodeAssert.doesNotMatch(JSON.stringify(secret), /SYNTHETICDEMOTOKEN/);
  });

  it("is deterministic and ignores the order of the categories", () => {
    NodeAssert.deepEqual(compile(seed()), compile(seed()));
    NodeAssert.deepEqual(
      compile(seed(), { allowedCategories: [...ALL].reverse() }),
      compile(seed()),
    );
  });

  it("always carries the four notices", () => {
    const { notices, presentedMarkdown } = compile(seed(), { allowedCategories: [] });
    NodeAssert.equal(notices.length, 4);
    NodeAssert.ok(notices.includes(REDACTION_NOTICE));
    NodeAssert.ok(notices.includes(RESIDUAL_CHANNEL_RISK_NOTICE));
    for (const channel of ["Colagem manual", "anexos", "terminal", "MCP", "risco residual"]) {
      NodeAssert.ok(RESIDUAL_CHANNEL_RISK_NOTICE.includes(channel), channel);
    }
    for (const notice of notices) NodeAssert.ok(presentedMarkdown.includes(notice), notice);
  });

  it("states where the data comes from", () => {
    const origin = (value: string) => {
      const s = seed();
      project(s).origin = value;
      return compile(s, { allowedCategories: [] }).notices.at(-1);
    };
    NodeAssert.match(must(origin("demo")), /fictício/);
    NodeAssert.match(must(origin("github")), /GitHub/);
    NodeAssert.match(must(origin("local")), /registrados neste projeto/);
  });

  it("fails closed on a secret that redaction could not remove, naming only the pattern", () => {
    const body = "MIISYNTHETICKEYBODY0000";
    const split = `ghp_SYNTHETIC\u200BDEMOTOKEN000000000000000000`;
    for (const [text, pattern] of [
      [`${body}\n-----END PRIVATE KEY-----`, "pem_private_key_fragment"],
      [split, "provider_token"],
    ] as const) {
      NodeAssert.throws(
        () => compile(withDocument(text)),
        (error: unknown) => {
          NodeAssert.ok(error instanceof BriefingRefusedError);
          NodeAssert.equal(error.reason, `residual_secret: ${pattern}`);
          NodeAssert.doesNotMatch(`${error.message}${error.stack}`, /SYNTHETIC/);
          return true;
        },
      );
    }
  });
});

describe("secret patterns", () => {
  const CAUGHT: ReadonlyArray<[name: string, text: string, kept: string]> = [
    ["demo token", SECRET, MARK],
    ["Hermes grant", "grant hag_SYNTHETIC-demo_0000 fim", `grant ${MARK} fim`],
    ["T3 session", "t3_session=syntheticsession", `t3_session=${MARK}`],
    ["session id", "session_id=synthetic0session; x", `session_id=${MARK}; x`],
    ["Express session", "connect.sid=s%3Asynthetic.demo", `connect.sid=${MARK}`],
    ["basic header", "Authorization: Basic c3ludGhldGljOmRlbW8=", `Authorization: Basic ${MARK}`],
    ["JSON header", '{"authorization":"Basic c3ludGhldGlj"}', `{"authorization":"Basic ${MARK}"}`],
    ["cookie header", "Cookie: a=synthetic; b=demo", `Cookie: ${MARK}`],
    ["quoted cookie", 'Set-Cookie: sid="synthetic demo"; HttpOnly', `Set-Cookie: ${MARK}`],
    [
      "whole key",
      "-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----\nfim",
      `${MARK}\nfim`,
    ],
    ["cut key", "-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC\nSYNTHETIC", MARK],
    ["YAML password", "password: synthetic123", `password: ${MARK}`],
    ["quoted token", 'const token = "syntheticvalue";', `const token = "${MARK}";`],
    ["JSON secret", '{"client_secret":"syntheticvalue"}', `{"client_secret":"${MARK}"}`],
    [
      "escaped JSON",
      String.raw`{\"apiKey\":\"syntheticvalue\"}`,
      String.raw`{\"apiKey\":\"${MARK}\"}`,
    ],
    [
      "query string",
      "https://x.test/?access_key=synthetic123",
      `https://x.test/?access_key=${MARK}`,
    ],
    ["passphrase", "--passwd=synthetic-demo-value", `--passwd=${MARK}`],
    ["header key", "x-api-key: synthetic0000", `x-api-key: ${MARK}`],
    ["private key value", "private_key=synthetic0000", `private_key=${MARK}`],
  ];
  it.each(CAUGHT)("removes: %s", (_name, text, expected) => {
    const counter = { count: 0 };
    NodeAssert.ok(findResidualSecrets(text).length > 0);
    NodeAssert.equal(redact(text, counter), expected);
    NodeAssert.equal(counter.count, 1);
    NodeAssert.equal(redact(expected), expected);
    NodeAssert.deepEqual(findResidualSecrets(expected), []);
  });

  const ORDINARY = [
    "const token = read()",
    "const accessToken = base64Token1;",
    "token = await readToken2(input);",
    "function login(password: string, secret: Uint8Array) {}",
    "const secret = process.env.CLIENT_SECRET_NAME;",
    "if (token === expected1Token) return;",
    "login(token=access_token, session_id=session_id)",
    "session_id = current_session",
    "max_tokens: 100000000",
    "password: $DB_PASSWORD_1",
    "password=<sua-senha-123>",
    'token: "{{ACCESS_TOKEN_1}}"',
    "api_key: [preencher-aqui-1]",
    "Cookie: session=$SESSION",
    "Authorization: Bearer ${token}",
    'password: "Informe a senha"',
    "O token expira em 30 minutos e o segredo fica no cofre.",
    "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----",
  ];
  it.each(ORDINARY)("keeps: %s", (text) => {
    NodeAssert.equal(redact(text), text);
    NodeAssert.deepEqual(findResidualSecrets(text), []);
  });

  it("answers the same on every call and returns names only", () => {
    const text = `${SECRET} t3_session=syntheticsession`;
    const first = findResidualSecrets(text);
    NodeAssert.deepEqual(first, ["provider_token", "session_cookie"]);
    NodeAssert.deepEqual(findResidualSecrets(text), first);
    NodeAssert.deepEqual(findResidualSecrets("nada"), []);
  });

  it("stays fast on long hostile text", () => {
    for (const unit of [
      "token=",
      "Cookie: a",
      "a-",
      "password: ",
      "session_id = ",
      "-----BEGIN ",
    ]) {
      const text = unit.repeat(Math.ceil(BRIEFING_MAX_CHARS / unit.length));
      NodeAssert.equal(typeof redact(text), "string");
      NodeAssert.ok(Array.isArray(findResidualSecrets(text)));
    }
  });
});

describe("briefing boundary", () => {
  it("imports only this package and has no ambient effect", () => {
    const source = NodeFS.readFileSync(new URL("../src/briefing.ts", import.meta.url), "utf8");
    NodeAssert.deepEqual(importsOf(source), ["./context.ts", "./redact.ts", "./types.ts"]);
    NodeAssert.deepEqual(prohibitedImports(source), []);
    NodeAssert.deepEqual(ambientEffects(source), []);
  });
});
