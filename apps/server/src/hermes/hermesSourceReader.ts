// oxlint-disable effecttsgo/node-builtin-import -- The checks of one file must hold between its opening and its hash.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { findResidualSecrets } from "@t3tools/hermes-core/redact";
import {
  HIDDEN_NAME,
  isSafeRelativePath,
  isSafeSegment,
  normalizeSourceScope,
  type SourceFile,
  type SourceOmission,
  type SourceReading,
} from "@t3tools/hermes-core/sources";

/** Reads what a person authorized. It never writes, and it returns no content. */
export type ReadMemorySource = (source: {
  readonly vault: string;
  readonly scope: ReadonlyArray<string>;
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

/** The one place that `path` leads to, or nothing when it cannot be resolved. */
function realPath(path: string): string | undefined {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** False for every link, junction, short name, or other spelling: each one leads elsewhere. */
const leadsToItself = (path: string): boolean => realPath(path) === path;

function statOf(path: string): NodeFS.BigIntStats | undefined {
  try {
    return NodeFS.lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

const sameFile = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino;
const sameContent = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats): boolean =>
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

type FileRead = { readonly bytes: Buffer } | { readonly refused: string };

/**
 * Reads one regular file and proves, before and after, that the open file is the one at `path`.
 * So a link that is swapped in during the read is noticed.
 */
function readRegularFile(path: string, limit: number): FileRead {
  const before = statOf(path);
  if (before === undefined) return { refused: "not_found" };
  if (!before.isFile() || !leadsToItself(path)) return { refused: "path_mismatch" };
  if (before.nlink !== 1n) return { refused: "hard_link" };
  if (before.size > BigInt(limit)) return { refused: "too_large" };
  let file: number;
  try {
    file = NodeFS.openSync(path, READ_FLAGS);
  } catch {
    return { refused: "read_failed" };
  }
  try {
    const opened = NodeFS.fstatSync(file, { bigint: true });
    if (!opened.isFile() || !sameFile(before, opened)) return { refused: "changed_during_read" };
    // One byte more than expected shows a file that grew.
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = NodeFS.readSync(file, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    const after = NodeFS.fstatSync(file, { bigint: true });
    const current = statOf(path);
    const steady =
      BigInt(length) === opened.size &&
      sameContent(opened, after) &&
      current !== undefined &&
      sameFile(current, opened) &&
      leadsToItself(path);
    return steady ? { bytes: buffer.subarray(0, length) } : { refused: "changed_during_read" };
  } catch {
    return { refused: "read_failed" };
  } finally {
    NodeFS.closeSync(file);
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

function isSynthetic(vault: string): boolean {
  const marker = readRegularFile(NodePath.join(vault, SYNTHETIC_MARKER), MARKER_BYTES);
  if ("refused" in marker) return false;
  try {
    const value: unknown = JSON.parse(textOf(marker.bytes) ?? "");
    return (
      value !== null &&
      typeof value === "object" &&
      Object.hasOwn(value, "synthetic") &&
      Reflect.get(value, "synthetic") === true
    );
  } catch {
    return false;
  }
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
  return ({ vault: name, scope }) => {
    if (root === undefined || !NodePath.isAbsolute(root)) {
      return unavailable("source_root_not_configured");
    }
    const entries = normalizeSourceScope(scope);
    if (!isSafeSegment(name) || entries === null) return unavailable("unsafe_path");
    const realRoot = realPath(root);
    if (realRoot === undefined) return unavailable("not_found");
    const vault = NodePath.join(realRoot, name);
    const found = statOf(vault);
    if (found === undefined) return unavailable("not_found");
    if (!leadsToItself(vault)) return unavailable("path_mismatch");
    if (!found.isDirectory()) return unavailable("not_directory");
    if (!isSynthetic(vault)) return unavailable("not_synthetic");

    const files: Array<SourceFile> = [];
    const omissions: Array<SourceOmission> = [];
    let items = 0;
    let totalBytes = 0;
    const omit = (path: string, reason: string) => void omissions.push({ path, reason });
    const absolute = (path: string) => NodePath.join(vault, ...path.split("/"));

    const visitFile = (path: string): void => {
      if (!/\.md$/i.test(path)) return omit(path, "unsupported_type");
      const left = limits.totalBytes - totalBytes;
      const size = statOf(absolute(path))?.size ?? 0n;
      if (size <= BigInt(limits.fileBytes) && size > BigInt(left)) return omit(path, "limit_bytes");
      const read = readRegularFile(absolute(path), limits.fileBytes);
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

    const visit = (path: string, depth: number): boolean => {
      const stats = statOf(absolute(path));
      if (stats === undefined) omit(path, "not_found");
      else if (!leadsToItself(absolute(path))) omit(path, "path_mismatch");
      else if (stats.isFile()) visitFile(path);
      else if (!stats.isDirectory()) omit(path, "unsupported_type");
      else if (depth >= limits.depth) omit(path, "limit_depth");
      else return visitDirectory(path, depth);
      return true;
    };

    const visitDirectory = (path: string, depth: number): boolean => {
      let names: Array<string>;
      try {
        names = NodeFS.readdirSync(absolute(path)).toSorted();
      } catch {
        omit(path, "read_failed");
        return true;
      }
      // Listing through a link that was swapped in would show names from another place.
      if (!leadsToItself(absolute(path))) {
        omit(path, "path_mismatch");
        return true;
      }
      for (const child of names) {
        const inner = `${path}/${child}`;
        if (!spend()) {
          omit(path, "limit_files");
          return false;
        }
        if (!isShown(child, inner)) omit(`${path}/${HIDDEN_NAME}`, "unsafe_path");
        else if (child.startsWith(".")) omit(inner, "hidden_entry");
        else if (!isSafeRelativePath(inner)) omit(`${path}/${HIDDEN_NAME}`, "unsafe_path");
        else if (!visit(inner, depth + 1)) return false;
      }
      return true;
    };

    let reading = true;
    for (const entry of entries) {
      if (reading && spend()) reading = visit(entry, 1);
      else omit(entry, "limit_files");
    }
    return { status: "available", files, omissions };
  };
}
