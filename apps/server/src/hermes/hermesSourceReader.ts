// oxlint-disable effecttsgo/node-builtin-import -- The checks of one file must hold between its opening and its hash.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { findResidualSecrets } from "@t3tools/hermes-core/redact";
import {
  HIDDEN_NAME,
  isSafeRelativePath,
  isSafeName,
  isSafeSegment,
  isWithin,
  normalizeSourceScope,
  type SourceFile,
  type SourceOmission,
  type SourceReading,
} from "@t3tools/hermes-core/sources";

/** Reads what a person authorized. It never writes, and it returns no content. */
export type ReadMemorySource = (source: {
  readonly vault: string;
  readonly scope: ReadonlyArray<string>;
  /** The paths of the last read, to tell the ones that are gone from the ones left unread. */
  readonly known?: ReadonlyArray<string>;
}) => SourceReading;

/** Only a vault that carries this file can be read, so no real one is read by accident. */
export const SYNTHETIC_MARKER = ".hermes-synthetic.json";

export const SOURCE_LIMITS = {
  items: 500,
  depth: 8,
  fileBytes: 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
} as const;
export type SourceLimits = { readonly [Key in keyof typeof SOURCE_LIMITS]: number };

const MARKER_BYTES = 4096;
/** A link is not followed and a pipe does not block, where the system can promise it. */
const READ_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

const unavailable = (reason: string): SourceReading => ({ status: "unavailable", reason });

interface Refused {
  readonly refused: string;
}

/** Why the disk gave no answer: nothing is there, or nobody can tell. */
const failureReason = (cause: unknown): string => {
  const { code } = cause as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "read_failed";
};

/** The one place that `path` leads to. */
function realPath(path: string): { readonly path: string } | Refused {
  try {
    return { path: NodeFS.realpathSync.native(path) };
  } catch (cause) {
    return { refused: failureReason(cause) };
  }
}

/**
 * What is at `path` itself. Every link, junction, short name, or other spelling is refused,
 * because each one leads elsewhere.
 */
function lookAt(path: string): { readonly stats: NodeFS.BigIntStats } | Refused {
  let stats: NodeFS.BigIntStats;
  try {
    stats = NodeFS.lstatSync(path, { bigint: true });
  } catch (cause) {
    return { refused: failureReason(cause) };
  }
  if (stats.isSymbolicLink()) return { refused: "path_mismatch" };
  const real = realPath(path);
  if ("refused" in real) return real;
  return real.path === path ? { stats } : { refused: "path_mismatch" };
}

const sameFile = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino;
const sameContent = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats): boolean =>
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

type FileRead = { readonly bytes: Buffer } | Refused;

/** Why a file of `size` is not read, given its own limit and what is left for all of them. */
const sizeRefusal = (size: bigint, limit: number, left: number): string | undefined => {
  if (size > BigInt(limit)) return "too_large";
  return size > BigInt(left) ? "limit_bytes" : undefined;
};

/**
 * Reads one regular file and proves, before and after, that the open file is the one at `path`.
 * So a link that is swapped in during the read is noticed.
 */
function readRegularFile(path: string, limit: number, left = limit): FileRead {
  const found = lookAt(path);
  if ("refused" in found) return found;
  const before = found.stats;
  if (!before.isFile()) return { refused: "path_mismatch" };
  if (before.nlink !== 1n) return { refused: "hard_link" };
  const refused = sizeRefusal(before.size, limit, left);
  if (refused !== undefined) return { refused };
  let file: number;
  try {
    file = NodeFS.openSync(path, READ_FLAGS);
  } catch {
    return { refused: "read_failed" };
  }
  const read = readOpenFile(file, path, before, limit, left);
  try {
    NodeFS.closeSync(file);
  } catch {
    return { refused: "read_failed" };
  }
  return read;
}

/** Reads `file`, which was opened at `path` after it was seen there as `before`. */
function readOpenFile(
  file: number,
  path: string,
  before: NodeFS.BigIntStats,
  limit: number,
  left: number,
): FileRead {
  try {
    const opened = NodeFS.fstatSync(file, { bigint: true });
    if (!opened.isFile() || !sameFile(before, opened)) return { refused: "changed_during_read" };
    // The file may have grown since the first look, and nothing over a limit is ever read.
    const grown = sizeRefusal(opened.size, limit, left);
    if (grown !== undefined) return { refused: grown };
    // One byte more than expected shows a file that grew.
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = NodeFS.readSync(file, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    const after = NodeFS.fstatSync(file, { bigint: true });
    const current = lookAt(path);
    if ("refused" in current && current.refused === "read_failed") return current;
    const steady =
      BigInt(length) === opened.size &&
      sameContent(opened, after) &&
      "stats" in current &&
      sameFile(current.stats, opened);
    return steady ? { bytes: buffer.subarray(0, length) } : { refused: "changed_during_read" };
  } catch {
    return { refused: "read_failed" };
  }
}

/** The text, or nothing when the bytes are not the UTF-8 text that Markdown has to be. */
function textOf(bytes: Buffer): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

const isMarker = (value: unknown): boolean =>
  value !== null &&
  typeof value === "object" &&
  Object.hasOwn(value, "synthetic") &&
  Reflect.get(value, "synthetic") === true;

const markerReason = ({ refused }: Refused): string =>
  refused === "read_failed" ? refused : "not_synthetic";

/** Nothing when the marker at `path` says that the vault is synthetic. */
function markerRefusal(path: string): string | undefined {
  const marker = readRegularFile(path, MARKER_BYTES);
  if ("refused" in marker) return markerReason(marker);
  try {
    return isMarker(JSON.parse(textOf(marker.bytes) ?? "")) ? undefined : "not_synthetic";
  } catch {
    return "not_synthetic";
  }
}

/** Disks may stamp two changes in the same tick of the system clock with the same time. */
const CLOCK_TICK_MS = 20;

/** How a folder is now, taken when a later change can no longer have the time that it shows. */
function settledLookAt(path: string): ReturnType<typeof lookAt> {
  const found = lookAt(path);
  if ("refused" in found) return found;
  // oxlint-disable-next-line effecttsgo/global-date -- It is compared with a time that the disk wrote.
  if (Date.now() - Number(found.stats.ctimeMs) >= CLOCK_TICK_MS) return found;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CLOCK_TICK_MS);
  return lookAt(path);
}

interface Seen {
  readonly path: string;
  readonly stats: NodeFS.BigIntStats;
}

/**
 * Nothing when a folder that was read is still the same one, and nothing in it was added, removed,
 * or renamed. For a file, when its content is still the same. A folder that was swapped, and even
 * one that was swapped and put back, fails here, because each of those changes the folder that
 * holds it.
 */
function unsteadyReason({ path, stats }: Seen): string | undefined {
  const current = lookAt(path);
  if ("refused" in current) {
    return current.refused === "read_failed" ? current.refused : "changed_during_read";
  }
  const steady = sameFile(current.stats, stats) && sameContent(current.stats, stats);
  return steady ? undefined : "changed_during_read";
}

/** Whether a name can be recorded: it forges no line, and neither it nor its path is a secret. */
const isShown = (name: string, path: string): boolean =>
  isSafeSegment(name) &&
  findResidualSecrets(name).length === 0 &&
  !findResidualSecrets(path).length;

/**
 * Reads vaults that are folders directly under `root`, which only the operator of the server
 * chooses. Everything inside the scope that is not served comes back as an omission.
 */
export function makeSourceReader(
  root: string | undefined,
  limits: SourceLimits = SOURCE_LIMITS,
): ReadMemorySource {
  return ({ vault: name, scope, known = [] }) => {
    if (root === undefined || !NodePath.isAbsolute(root)) {
      return unavailable("source_root_not_configured");
    }
    const entries = normalizeSourceScope(scope);
    if (!isSafeName(name) || entries === null) return unavailable("unsafe_path");
    const realRoot = realPath(root);
    if ("refused" in realRoot) return unavailable(realRoot.refused);
    const vault = NodePath.join(realRoot.path, name);
    const marker = NodePath.join(vault, SYNTHETIC_MARKER);
    const rootFound = settledLookAt(realRoot.path);
    if ("refused" in rootFound) return unavailable(rootFound.refused);
    const vaultFound = settledLookAt(vault);
    if ("refused" in vaultFound) return unavailable(vaultFound.refused);
    if (!vaultFound.stats.isDirectory()) return unavailable("not_directory");
    const markerFound = settledLookAt(marker);
    if ("refused" in markerFound) return unavailable(markerReason(markerFound));
    const refusedMarker = markerRefusal(marker);
    if (refusedMarker !== undefined) return unavailable(refusedMarker);

    /** Every folder that was used, as it was before anything in it was looked at. */
    const folders = new Map<string, Seen>();
    /** All names in each folder that was listed, in memory only: a hidden one may be a secret. */
    const listed = new Map<string, ReadonlySet<string>>();
    const files: Array<SourceFile> = [];
    const omissions = new Map<string, SourceOmission>();
    let items = 0;
    let totalBytes = 0;
    /** Names that cannot be shown share one path, so their number is what tells them apart. */
    const omit = (path: string, reason: string): void => {
      const count = omissions.get(path)?.count ?? 0;
      omissions.set(path, {
        path,
        reason,
        ...(path.endsWith(`/${HIDDEN_NAME}`) ? { count: count + 1 } : {}),
      });
    };
    const absolute = (path: string) => NodePath.join(vault, ...path.split("/"));

    const visitFile = (path: string): void => {
      if (!/\.md$/i.test(path)) return omit(path, "unsupported_type");
      const left = limits.totalBytes - totalBytes;
      const read = readRegularFile(absolute(path), limits.fileBytes, left);
      if ("refused" in read) return omit(path, read.refused);
      totalBytes += read.bytes.length;
      const text = textOf(read.bytes);
      if (text === undefined) return omit(path, "not_utf8_text");
      // The digest of a file with a credential could confirm a guess of it, so it is left out too.
      const secrets = findResidualSecrets(text);
      if (secrets.length > 0) {
        return omit(path, `residual_secret: ${[...secrets].toSorted().join(", ")}`);
      }
      const sha256 = NodeCrypto.createHash("sha256").update(read.bytes).digest("hex");
      files.push({ path, sha256, bytes: read.bytes.length });
    };

    /** Returns false when the limit of items was reached, which ends the whole read. */
    const spend = (): boolean => {
      items += 1;
      return items <= limits.items;
    };

    /** Nothing when `path` is a folder that may be read, and the reason when it is not. */
    const enter = (path: string): string | undefined => {
      if (folders.has(path)) return undefined;
      const found = settledLookAt(absolute(path));
      if ("refused" in found) return found.refused;
      if (!found.stats.isDirectory()) return "unsupported_type";
      folders.set(path, { path: absolute(path), stats: found.stats });
      return undefined;
    };

    const visit = (path: string, depth: number): boolean => {
      const found = lookAt(absolute(path));
      if ("refused" in found) {
        omit(path, found.refused);
        return true;
      }
      if (found.stats.isDirectory()) {
        if (depth < limits.depth) return visitDirectory(path, depth);
        omit(path, "limit_depth");
        return true;
      }
      // What was in a folder is gone when the folder is something else now.
      listed.set(path, new Set());
      if (found.stats.isFile()) visitFile(path);
      else omit(path, "unsupported_type");
      return true;
    };

    /** Asks each folder above `entry` first, so one that leads elsewhere tells nothing beyond it. */
    const visitEntry = (entry: string): boolean => {
      const names = entry.split("/");
      for (let length = 1; length < names.length; length += 1) {
        const refused = enter(names.slice(0, length).join("/"));
        if (refused === undefined) continue;
        omit(entry, refused === "unsupported_type" ? "not_found" : refused);
        return true;
      }
      return visit(entry, 1);
    };

    const visitDirectory = (path: string, depth: number): boolean => {
      const refused = enter(path);
      if (refused !== undefined) {
        omit(path, refused);
        return true;
      }
      let names: Array<string>;
      try {
        names = NodeFS.readdirSync(absolute(path)).toSorted();
      } catch {
        omit(path, "read_failed");
        return true;
      }
      listed.set(path, new Set(names));
      for (const child of names) {
        const inner = `${path}/${child}`;
        if (!spend()) return false;
        if (!isShown(child, inner)) omit(`${path}/${HIDDEN_NAME}`, "unsafe_path");
        else if (child.startsWith(".")) omit(inner, "hidden_entry");
        else if (!isSafeRelativePath(inner)) omit(`${path}/${HIDDEN_NAME}`, "unsafe_path");
        else if (!visit(inner, depth + 1)) return false;
      }
      return true;
    };

    // The rest of a scope was not looked at, wherever in it the limit was reached.
    let reading = true;
    for (const entry of entries) {
      reading &&= spend() && visitEntry(entry);
      if (!reading) omit(entry, "limit_files");
    }

    // One wrong folder at the top makes every name below it doubtful, so nothing of it is told.
    const top = [
      { path: realRoot.path, stats: rootFound.stats },
      { path: vault, stats: vaultFound.stats },
      // Its text can change in place, which leaves no trace in the folder.
      { path: marker, stats: markerFound.stats },
    ];
    for (const seen of top) {
      const reason = unsteadyReason(seen);
      if (reason !== undefined) return unavailable(reason);
    }
    const doubtful = new Map<string, string>();
    for (const [path, folder] of folders) {
      const reason = unsteadyReason(folder);
      if (reason === undefined) continue;
      const below = entries.filter((entry) => isWithin(path, entry));
      for (const told of below.length > 0 ? below : [path]) {
        if (!doubtful.has(told)) doubtful.set(told, reason);
      }
    }
    const isDoubtful = (path: string) =>
      [...doubtful.keys()].some((folder) => isWithin(folder, path));
    const outermost = [...doubtful].filter(
      ([path]) => ![...doubtful.keys()].some((other) => other !== path && isWithin(other, path)),
    );
    /** Whether the nearest folder above `path` that was listed no longer has the next name. */
    const isGone = (path: string): boolean => {
      const names = path.split("/");
      for (let length = names.length - 1; length > 0; length -= 1) {
        const inFolder = listed.get(names.slice(0, length).join("/"));
        if (inFolder !== undefined) return !inFolder.has(names[length] ?? "");
      }
      return false;
    };
    return {
      status: "available",
      files: files.filter(({ path }) => !isDoubtful(path)),
      omissions: [
        ...[...omissions.values()].filter(({ path }) => !isDoubtful(path)),
        ...outermost.map(([path, reason]) => ({ path, reason })),
      ],
      gone: known.filter((path) => isGone(path) && !isDoubtful(path)),
    };
  };
}
