import {
  DATA_NOTICE,
  PROFILES,
  SECTIONS,
  constructContext,
  sectionOfDocument,
  type ContextScope,
  type ManifestEntry,
  type OmittedItem,
  type ProfileKey,
  type SectionKey,
} from "./context.ts";
import { REDACTION_NOTICE, findResidualSecrets, redact, redactDeep } from "./redact.ts";
import type { HermesState, Project } from "./types.ts";

/** The most text that one turn sent to a provider can carry. */
export const BRIEFING_MAX_CHARS = 120_000;

export const RESIDUAL_CHANNEL_RISK_NOTICE =
  "O controle deste briefing vale só para o texto enviado por aqui. Colagem manual, anexos do compositor, terminal, MCP e outros canais não passam por esta revisão e continuam sendo um risco residual.";

/** Every section belongs to exactly one category, and a category must be allowed by name. */
export const BRIEFING_CATEGORIES = {
  overview: ["overview", "goals", "scope"],
  progress: ["hierarchy", "state", "next", "pending", "dependencies"],
  requirements: ["acceptance", "requirements", "rules"],
  decisions: ["approved", "superseded", "questions"],
  evidence: ["evidence", "audits"],
  content: ["issues", "documentation", "references"],
  history: ["history"],
} as const satisfies Record<string, ReadonlyArray<SectionKey>>;
export type BriefingCategory = keyof typeof BRIEFING_CATEGORIES;

const CATEGORY_KEYS = Object.keys(BRIEFING_CATEGORIES) as Array<BriefingCategory>;
const sectionsOf = (category: BriefingCategory): ReadonlyArray<SectionKey> =>
  BRIEFING_CATEGORIES[category];

const NOT_ALLOWED = "categoria não autorizada";
const CUT = "Texto cortado no limite de tamanho";

export interface BriefingOptions {
  readonly p: string;
  readonly scope: ContextScope;
  readonly now: number;
  readonly profile: ProfileKey;
  /** Narrows the profile; it never adds a section that the profile lacks. */
  readonly sections?: ReadonlyArray<SectionKey>;
  readonly allowedCategories: ReadonlyArray<BriefingCategory>;
  readonly maxChars: number;
  /** Lowercase hexadecimal SHA-256 of the UTF-8 encoding of the text. */
  readonly sha256: (text: string) => string;
}

export interface GovernedBriefing {
  readonly profile: ProfileKey;
  readonly scope: ContextScope;
  readonly allowedCategories: ReadonlyArray<BriefingCategory>;
  readonly includedSections: ReadonlyArray<SectionKey>;
  readonly omittedCategories: ReadonlyArray<BriefingCategory>;
  readonly omittedItems: ReadonlyArray<OmittedItem>;
  readonly warnings: ReadonlyArray<string>;
  readonly redactionCount: number;
  readonly maxChars: number;
  readonly constructedChars: number;
  readonly presentedChars: number;
  /** Digest of the text before redaction, which is never returned. */
  readonly constructedSha256: string;
  readonly presentedSha256: string;
  readonly notices: ReadonlyArray<string>;
  readonly presentedMarkdown: string;
  readonly manifestEntries: ReadonlyArray<ManifestEntry>;
  readonly candidates: ReadonlyArray<{ id: string; title: string; relation: string }>;
}

/** Safe to show and to log: `reason` is a code or the names of patterns, never the text. */
export class BriefingRefusedError extends Error {
  override readonly name = "BriefingRefusedError";
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

function originNotice(project: Project): string {
  if (project.origin === "github") return "Origem: dados reais importados do GitHub.";
  if (project.origin === "demo" || project.origin === "github-demo") {
    return "Origem: projeto demonstrativo, com conteúdo fictício.";
  }
  return "Origem: dados reais registrados neste projeto.";
}

/** Never cuts a surrogate pair in half, so the text stays the same when encoded as UTF-8. */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return "";
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/** Compiles, redacts, and digests the only text that a governed send may carry. */
export function compileGovernedBriefing(
  state: HermesState,
  options: BriefingOptions,
): GovernedBriefing {
  const { p, scope, now, profile, maxChars, sha256 } = options;
  if (!Object.hasOwn(PROFILES, profile)) throw new Error("Perfil desconhecido");
  if (!Number.isInteger(maxChars) || maxChars <= 0 || maxChars > BRIEFING_MAX_CHARS) {
    throw new Error(`O limite deve ser um inteiro entre 1 e ${BRIEFING_MAX_CHARS} caracteres`);
  }
  if (options.allowedCategories.some((key) => !Object.hasOwn(BRIEFING_CATEGORIES, key))) {
    throw new Error("Categoria desconhecida");
  }
  const project = state.projects.find((x) => x.id === p);
  if (!project) throw new Error("Projeto inexistente");

  const allowedCategories = CATEGORY_KEYS.filter((key) => options.allowedCategories.includes(key));
  const allowed = new Set<SectionKey>(allowedCategories.flatMap(sectionsOf));
  const requested = PROFILES[profile].sections.filter(
    (key) => !options.sections || options.sections.includes(key),
  );
  const sections = requested.filter((key) => allowed.has(key));
  const denied = requested.filter((key) => !allowed.has(key));

  const notices = [
    REDACTION_NOTICE,
    RESIDUAL_CHANNEL_RISK_NOTICE,
    DATA_NOTICE,
    originNotice(project),
  ];
  const noticeBlock = `\n\n${notices.map((notice) => `> ${notice}`).join("\n")}`;

  const built = constructContext(state, {
    p,
    scope,
    now,
    profile,
    sections,
    maxChars: maxChars - noticeBlock.length,
    // Otherwise the documentation section would pick up the documents of a denied section.
    canAccess: (doc) => allowed.has(sectionOfDocument(doc)),
  });
  const constructed = built.heading + noticeBlock + built.sections;

  const counter = { count: 0 };
  const head = redact(built.heading, counter) + noticeBlock;
  if (head.length > maxChars) {
    throw new BriefingRefusedError(
      "limit_too_small",
      "O limite não comporta os avisos obrigatórios do briefing",
    );
  }
  const body = redact(built.sections, counter);
  const presentedMarkdown = head + truncate(body, maxChars - head.length);

  const residual = findResidualSecrets(presentedMarkdown);
  if (residual.length > 0) {
    const names = residual.join(", ");
    throw new BriefingRefusedError(
      `residual_secret: ${names}`,
      `O briefing ainda contém padrões de credencial: ${names}`,
    );
  }

  const clean = redactDeep(structuredClone({ json: built.json, candidates: built.candidates }));
  const warnings = new Set(clean.json.warnings);
  if (head.length + body.length > maxChars) warnings.add(CUT);
  const dropped = new Set(clean.json.omitted.map((item) => item.id));
  return {
    profile,
    scope,
    allowedCategories,
    includedSections: sections.filter((key) => !dropped.has(key)),
    omittedCategories: CATEGORY_KEYS.filter((key) =>
      sectionsOf(key).some((section) => denied.includes(section)),
    ),
    omittedItems: [
      ...denied.map((key) => ({ id: key, title: SECTIONS[key], reason: NOT_ALLOWED })),
      ...clean.json.omitted,
    ],
    warnings: [...warnings],
    redactionCount: counter.count,
    maxChars,
    constructedChars: constructed.length,
    presentedChars: presentedMarkdown.length,
    constructedSha256: sha256(constructed),
    presentedSha256: sha256(presentedMarkdown),
    notices,
    presentedMarkdown,
    manifestEntries: clean.json.manifest,
    candidates: clean.candidates,
  };
}
