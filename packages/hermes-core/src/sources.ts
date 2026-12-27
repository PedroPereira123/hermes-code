import type { HermesState, MemorySource, SourceObservation } from "./types.ts";

/** How many references of one source a briefing lists. The rest is declared as omitted. */
export const SOURCE_REFERENCES_SHOWN = 50;

/** Stands for a name that cannot be shown, because it holds a secret or could forge a line. */
export const HIDDEN_NAME = "[nome oculto]";

const MAX_PATH = 400;
// Characters that a path cannot hold on Windows, that Markdown reads as code, or that show nothing.
const UNSAFE = /[\\/:*?"<>|`]|\p{C}|\p{Zl}|\p{Zp}/u;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

/** One name of a file or a folder that means the same on every system, and stays in its folder. */
export const isSafeSegment = (name: string): boolean =>
  name !== "" &&
  name.length <= 200 &&
  !/^\s|[. ]$/.test(name) &&
  !UNSAFE.test(name) &&
  !DEVICE.test(name);

/** A path inside a vault, with `/` between its names. It never climbs, and is never absolute. */
export const isSafeRelativePath = (path: string): boolean =>
  path.length <= MAX_PATH &&
  path.split("/").every((name) => isSafeSegment(name) && !name.startsWith("."));

/** A label is one line that cannot close the text around it. */
export const isSafeLabel = (label: string): boolean =>
  label !== "" && label.length <= 120 && !/`|\p{C}|\p{Zl}|\p{Zp}/u.test(label);

/** Whether `path` is the entry itself or something below it. */
export const isWithin = (entry: string, path: string): boolean =>
  path === entry || path.startsWith(`${entry}/`);

/** Drops what another entry already covers. Returns null when an entry is not a safe path. */
export function normalizeSourceScope(scope: ReadonlyArray<string>): Array<string> | null {
  if (scope.length === 0 || !scope.every(isSafeRelativePath)) return null;
  const unique = [...new Set(scope)].toSorted();
  return unique.filter((path) => !unique.some((other) => other !== path && isWithin(other, path)));
}

export interface SourceFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface SourceOmission {
  readonly path: string;
  readonly reason: string;
}

/** What one authorized read found. It has no field for the content of a file. */
export type SourceReading =
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "available";
      readonly files: ReadonlyArray<SourceFile>;
      readonly omissions: ReadonlyArray<SourceOmission>;
    };

/** The code before the names of the patterns, as in `residual_secret: github_token`. */
const reasonCode = (reason: string): string => reason.split(":", 1)[0] ?? reason;

const REASONS: Readonly<Record<string, string>> = {
  source_root_not_configured: "a leitura de fontes não está configurada neste servidor",
  source_reader_missing: "a leitura de fontes não está disponível neste servidor",
  not_synthetic: "a fonte não está marcada como sintética",
  not_found: "não encontrado",
  not_directory: "a fonte não é uma pasta",
  path_mismatch: "o caminho leva para fora da fonte autorizada",
  hard_link: "o arquivo tem outro nome fora do controle da fonte",
  unsupported_type: "tipo não aceito",
  hidden_entry: "item oculto",
  unsafe_path: "nome não aceito",
  residual_secret: "contém padrão de credencial",
  not_utf8_text: "não é texto UTF-8",
  too_large: "maior que o limite",
  limit_files: "limite de itens atingido",
  limit_bytes: "limite de leitura atingido",
  limit_depth: "limite de profundidade atingido",
  changed_during_read: "mudou durante a leitura",
  read_failed: "não pôde ser lido",
  restored_requires_authorization: "restaurada de um backup, exige nova autorização",
};
const reasonText = (reason: string): string => REASONS[reasonCode(reason)] ?? "motivo desconhecido";

interface ReadingContext {
  readonly now: string;
  readonly nextId: () => string;
}

/**
 * Replaces what is known about a source by what was read. A file that is gone keeps its last hash
 * and date, now declared as omitted, so what was seen once stays legible.
 */
export function applySourceReading(
  source: MemorySource,
  known: ReadonlyArray<SourceObservation>,
  reading: SourceReading,
  { now, nextId }: ReadingContext,
): { readonly source: MemorySource; readonly observations: ReadonlyArray<SourceObservation> } {
  const { reason: _reason, ...rest } = source;
  const own = known.filter((item) => item.source === source.id);
  const others = known.filter((item) => item.source !== source.id);
  const byPath = new Map(own.map((item) => [item.path, item]));
  const omit = (path: string, reason: string): SourceObservation => ({
    by: "",
    account: "",
    ...byPath.get(path),
    id: byPath.get(path)?.id ?? nextId(),
    p: source.p,
    source: source.id,
    path,
    state: "omitted",
    reason,
    checkedAt: now,
  });
  const lost = (reasonOf: (path: string) => string, seen: ReadonlySet<string>) =>
    own
      .filter((item) => !seen.has(item.path) && item.sha256 !== undefined)
      .map((item) => omit(item.path, reasonOf(item.path)));

  if (reading.status === "unavailable") {
    return {
      source: { ...rest, availability: "unavailable", reason: reading.reason, checkedAt: now },
      observations: [...others, ...lost(() => reading.reason, new Set())],
    };
  }
  const omissions = new Map(reading.omissions.map((item) => [item.path, item.reason]));
  const files = reading.files.filter(({ path }) => !omissions.has(path));
  const seen = new Set([...omissions.keys(), ...files.map(({ path }) => path)]);
  // What lies in a folder that was not read is not gone. Nobody looked.
  const unreadReason = (path: string): string =>
    [...omissions].find(([folder]) => isWithin(folder, path))?.[1] ?? "not_found";
  return {
    source: { ...rest, availability: "available", checkedAt: now },
    observations: [
      ...others,
      ...files.map(({ path, sha256, bytes }): SourceObservation => ({
        id: byPath.get(path)?.id ?? nextId(),
        p: source.p,
        source: source.id,
        path,
        state: "observed",
        sha256,
        bytes,
        observedAt: now,
        checkedAt: now,
        by: "",
        account: "",
      })),
      ...[...omissions].map(([path, reason]) => omit(path, reason)),
      ...lost(unreadReason, seen),
    ],
  };
}

/** The observations that may be served: only those of a source that is still authorized. */
export function servedObservations(
  sources: ReadonlyArray<MemorySource>,
  observations: ReadonlyArray<SourceObservation>,
): Array<SourceObservation> {
  const authorized = new Set(
    sources.filter((source) => source.state === "authorized").map((source) => source.id),
  );
  return observations.filter((item) => authorized.has(item.source));
}

export interface SourceReferences {
  readonly lines: ReadonlyArray<string>;
  readonly omitted: ReadonlyArray<{ id: string; title: string; reason: string }>;
}

/** References to consult at their origin, and an explicit omission for all that is not served. */
export function sourceReferences(
  state: Pick<HermesState, "memorySources" | "sourceObservations">,
  projectId: string,
): SourceReferences {
  const lines: Array<string> = [];
  const omitted: Array<{ id: string; title: string; reason: string }> = [];
  const sources = (state.memorySources ?? []).filter((source) => source.p === projectId);
  const served = servedObservations(sources, state.sourceObservations ?? []);
  for (const source of sources) {
    const omit = (reason: string) => {
      omitted.push({ id: source.id, title: `Fonte externa ${source.label}`, reason });
    };
    if (source.state !== "authorized") {
      omit(
        source.reason === undefined
          ? "autorização revogada, não servida"
          : `não servida: ${reasonText(source.reason)}`,
      );
      continue;
    }
    if (source.availability === "unchecked") {
      omit("autorizada, ainda não observada");
      continue;
    }
    if (source.availability === "unavailable") {
      omit(`indisponível: ${reasonText(source.reason ?? "")}`);
      continue;
    }
    const own = served
      .filter((item) => item.source === source.id)
      .toSorted((a, b) => (a.path < b.path ? -1 : 1));
    const observed = own.filter((item) => item.state === "observed");
    for (const item of observed.slice(0, SOURCE_REFERENCES_SHOWN)) {
      lines.push(
        `Fonte externa ${source.label} (\`${source.vault}\`): \`${item.path}\`, SHA-256 ${item.sha256}, observada em ${item.observedAt}. Consulte a origem, o conteúdo não foi copiado.`,
      );
    }
    if (observed.length > SOURCE_REFERENCES_SHOWN) {
      omit(`${observed.length - SOURCE_REFERENCES_SHOWN} referência(s) além do limite por fonte`);
    }
    const reasons = new Map<string, number>();
    for (const { state: found, reason = "" } of own) {
      if (found !== "omitted") continue;
      const text = reasonText(reason);
      reasons.set(text, (reasons.get(text) ?? 0) + 1);
    }
    for (const [text, count] of reasons) omit(`${count} item(ns) omitido(s): ${text}`);
  }
  return { lines, omitted };
}
