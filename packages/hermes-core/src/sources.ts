import type { HermesState, MemorySource, SourceItem, SourceObservation } from "./types.ts";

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
  // A real name like this one could not be told from the names that it stands for.
  name !== HIDDEN_NAME &&
  name.length <= 200 &&
  !/^\s|[. ]$/.test(name) &&
  !UNSAFE.test(name) &&
  !DEVICE.test(name);

/** The name of a vault, or of anything in its scope. A hidden one belongs to a program. */
export const isSafeName = (name: string): boolean => isSafeSegment(name) && !name.startsWith(".");

/** A path inside a vault, with `/` between its names. It never climbs, and is never absolute. */
export const isSafeRelativePath = (path: string): boolean =>
  path.length <= MAX_PATH && path.split("/").every(isSafeName);

/** A label is one line that cannot close the text around it, and that Markdown shows as it is. */
export const isSafeLabel = (label: string): boolean =>
  label !== "" && label.length <= 120 && !/[`[\]<>]|:\/\/|www\.|\p{C}|\p{Zl}|\p{Zp}/iu.test(label);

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
  /** How many things the path stands for, when it is not a name of its own. */
  readonly count?: number;
}

/** What one authorized read found. It has no field for the content of a file. */
export type SourceReading =
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "available";
      readonly files: ReadonlyArray<SourceFile>;
      readonly omissions: ReadonlyArray<SourceOmission>;
      /** What was known before and is no longer in its folder, whose names were all seen. */
      readonly gone: ReadonlyArray<string>;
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
  readonly id: string;
  readonly now: string;
}

/**
 * Records one read of a source. `previous` is the read before it, which stays as it is. A file that
 * is gone keeps its last hash and date here, now declared as omitted.
 */
export function applySourceReading(
  source: MemorySource,
  previous: SourceObservation | undefined,
  reading: SourceReading,
  { id, now }: ReadingContext,
): { readonly source: MemorySource; readonly observation: SourceObservation } {
  const known = new Map(previous?.items.map((item) => [item.path, item]));
  const omit = (path: string, reason: string, count?: number): SourceItem => {
    const { sha256, bytes, observedAt } = known.get(path) ?? {};
    return {
      path,
      state: "omitted",
      reason,
      ...(count === undefined ? {} : { count }),
      ...(sha256 === undefined ? {} : { sha256, bytes, observedAt }),
    };
  };
  const lost = (reasonOf: (path: string) => string, seen: ReadonlySet<string>) =>
    [...known.values()]
      .filter((item) => !seen.has(item.path) && item.sha256 !== undefined)
      .map((item) => omit(item.path, reasonOf(item.path)));

  const items = (): ReadonlyArray<SourceItem> => {
    if (reading.status === "unavailable") return lost(() => reading.reason, new Set());
    const omitted = new Set(reading.omissions.map(({ path }) => path));
    const files = reading.files.filter(({ path }) => !omitted.has(path));
    const gone = new Set(reading.gone);
    // Anything else in a folder that was not read is not gone. Nobody looked.
    const lostReason = (path: string): string => {
      let nearest: SourceOmission | undefined;
      for (const folder of gone.has(path) ? [] : reading.omissions) {
        if (!isWithin(folder.path, path)) continue;
        if (folder.path.length > (nearest?.path.length ?? 0)) nearest = folder;
      }
      return nearest?.reason ?? "not_found";
    };
    return [
      ...files.map(({ path, sha256, bytes }): SourceItem => ({
        path,
        state: "observed",
        sha256,
        bytes,
        observedAt: now,
      })),
      ...reading.omissions.map(({ path, reason, count }) => omit(path, reason, count)),
      ...lost(lostReason, new Set([...omitted, ...files.map(({ path }) => path)])),
    ];
  };
  const reason = reading.status === "unavailable" ? { reason: reading.reason } : {};
  const { reason: _reason, ...rest } = source;
  return {
    source: { ...rest, ...reason, availability: reading.status, observation: id, checkedAt: now },
    observation: {
      id,
      p: source.p,
      source: source.id,
      ...(previous === undefined ? {} : { previous: previous.id }),
      status: reading.status,
      ...reason,
      checkedAt: now,
      items: items(),
      by: "",
      account: "",
    },
  };
}

/** How many things were seen, and how many were not, which is more than the number of items. */
export function countSourceItems(items: ReadonlyArray<SourceItem>): {
  readonly observed: number;
  readonly omitted: number;
} {
  let observed = 0;
  let omitted = 0;
  for (const { state, count = 1 } of items) {
    if (state === "observed") observed += count;
    else omitted += count;
  }
  return { observed, omitted };
}

/** The latest read of a source, and nothing when the source is not authorized. */
export const servedObservation = (
  source: MemorySource,
  observations: ReadonlyArray<SourceObservation>,
): SourceObservation | undefined =>
  source.state === "authorized"
    ? observations.find((item) => item.source === source.id && item.id === source.observation)
    : undefined;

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
    const own = [...(servedObservation(source, state.sourceObservations ?? [])?.items ?? [])];
    own.sort((a, b) => (a.path < b.path ? -1 : 1));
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
    for (const { state: found, reason = "", count = 1 } of own) {
      if (found !== "omitted") continue;
      const text = reasonText(reason);
      reasons.set(text, (reasons.get(text) ?? 0) + count);
    }
    for (const [text, count] of reasons) omit(`${count} item(ns) omitido(s): ${text}`);
  }
  return { lines, omitted };
}
