// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Read-only Git observation inspects real worktrees and never writes them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/VcsProcess.ts";

export class HermesGitRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Hermes refused a Git observation: ${reason}.`);
    this.name = "HermesGitRefusedError";
    this.reason = reason;
  }
}

export interface HermesGitRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated?: boolean;
}

export type HermesGitRun = (input: {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}) => HermesGitRunResult | Promise<HermesGitRunResult>;

const invoke = async (
  run: HermesGitRun,
  input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<HermesGitRunResult> => await run(input);

const HARDENED_ENV: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_TRACE: "0",
  GIT_TRACE2: "0",
  GIT_TRACE2_EVENT: "0",
  GIT_TRACE2_PERF: "0",
};

const READ_PREFIX = ["--no-pager", "--no-optional-locks"] as const;

/** Host defaults shipped by Git for Windows and git-lfs. Observation never runs diff or LFS. */
const HOST_DEFAULT_CONVERSIONS = new Set([
  "filter.lfs.clean",
  "filter.lfs.smudge",
  "filter.lfs.process",
  "filter.lfs.required",
  "diff.astextplain.textconv",
]);

const HOST_DEFAULT_OVERRIDES = [
  "-c",
  "filter.lfs.clean=",
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.process=",
  "-c",
  "filter.lfs.required=false",
  "-c",
  "diff.astextplain.textconv=",
] as const;

/** Drop every inherited GIT_* name, including Windows case variants, then set the hardened values. */
export function sanitizeHermesGitEnv(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inherited };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("GIT_")) env[name] = undefined;
  }
  return { ...env, ...HARDENED_ENV };
}

const gitDirOf = (worktreePath: string): string => {
  const marker = NodePath.join(worktreePath, ".git");
  if (!NodeFS.existsSync(marker)) throw new HermesGitRefusedError("gitdir_unreadable");
  const stat = NodeFS.statSync(marker);
  if (stat.isDirectory()) return marker;
  if (!stat.isFile()) throw new HermesGitRefusedError("gitdir_unreadable");
  const text = NodeFS.readFileSync(marker, "utf8");
  const match = /^gitdir:\s*(.+)\s*$/m.exec(text);
  if (match?.[1] === undefined) throw new HermesGitRefusedError("gitdir_unreadable");
  return NodePath.resolve(worktreePath, match[1].trim());
};

const refuseIfSplitIndex = (gitDir: string): void => {
  if (!NodeFS.existsSync(gitDir) || !NodeFS.statSync(gitDir).isDirectory()) {
    throw new HermesGitRefusedError("gitdir_unreadable");
  }
  const shared = NodeFS.readdirSync(gitDir).filter((name) => name.startsWith("sharedindex."));
  if (shared.length > 0) throw new HermesGitRefusedError("split_index");
};

const parseNullConfig = (stdout: string): Array<readonly [string, string]> => {
  if (stdout.includes("\uFFFD")) throw new HermesGitRefusedError("preinspection_truncated");
  const entries: Array<readonly [string, string]> = [];
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const split = record.indexOf("\n");
    if (split <= 0) throw new HermesGitRefusedError("preinspection_inconclusive");
    entries.push([record.slice(0, split), record.slice(split + 1)]);
  }
  return entries;
};

const isConversionKey = (name: string): boolean =>
  /^filter\..+\.(clean|process|smudge)$/.test(name) || /^diff\..+\.textconv$/.test(name);

const refuseUnsafeConfig = (
  entries: ReadonlyArray<readonly [string, string]>,
  localNames: ReadonlySet<string>,
): void => {
  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (name === "core.splitindex" && value.toLowerCase() !== "false") {
      throw new HermesGitRefusedError("split_index");
    }
    const local = localNames.has(name);
    if (HOST_DEFAULT_CONVERSIONS.has(name) && !local) continue;
    if (isConversionKey(name)) {
      throw new HermesGitRefusedError(name.includes("lfs") ? "lfs" : "external_filter");
    }
    if (name === "filter.lfs.clean" || name === "filter.lfs.process" || name.includes("lfs")) {
      throw new HermesGitRefusedError("lfs");
    }
  }
};

const refuseAttributesText = (text: string): void => {
  if (/\bfilter\s*=\s*lfs\b/i.test(text) || /\blfs\b/i.test(text)) {
    throw new HermesGitRefusedError("lfs");
  }
  if (/\bfilter\s*=/i.test(text)) throw new HermesGitRefusedError("external_filter");
};

const refuseLfsAttributes = (worktreePath: string, gitDir: string): void => {
  for (const attributes of [
    NodePath.join(worktreePath, ".gitattributes"),
    NodePath.join(gitDir, "info", "attributes"),
  ]) {
    if (!NodeFS.existsSync(attributes)) continue;
    refuseAttributesText(NodeFS.readFileSync(attributes, "utf8"));
  }
};

function hermesGitArgs(args: ReadonlyArray<string>, lazyFetchFlag: boolean): Array<string> {
  return [
    ...READ_PREFIX,
    ...(lazyFetchFlag ? ["--no-lazy-fetch"] : []),
    ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
    ...HOST_DEFAULT_OVERRIDES,
    "-c",
    "core.hooksPath=",
    ...args,
  ];
}

async function supportsNoLazyFetch(
  run: HermesGitRun,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const result = await invoke(run, {
    cwd,
    args: hermesGitArgs(["--version"], true),
    env,
  });
  if (result.exitCode === 0) return true;
  if (result.exitCode === 129 || /unknown option/i.test(result.stderr)) return false;
  throw new HermesGitRefusedError("incompatible_git");
}

/**
 * Inspect the repository without reading the index. Any inconclusive answer refuses the observation.
 */
export async function preinspectHermesGit(
  worktreePath: string,
  run: HermesGitRun,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<{
  readonly gitDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly lazyFetchFlag: boolean;
}> {
  const env = sanitizeHermesGitEnv(inherited);
  const gitDir = gitDirOf(worktreePath);
  refuseIfSplitIndex(gitDir);
  refuseLfsAttributes(worktreePath, gitDir);
  const lazyFetchFlag = await supportsNoLazyFetch(run, worktreePath, env);
  if (!lazyFetchFlag) throw new HermesGitRefusedError("incompatible_git");

  const localListed = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(["config", "--local", "--includes", "--list", "--null"], lazyFetchFlag),
    env,
  });
  if (localListed.stdoutTruncated || localListed.exitCode !== 0) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }
  const localNames = new Set(parseNullConfig(localListed.stdout).map(([key]) => key.toLowerCase()));

  const worktreeListed = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(["config", "--worktree", "--includes", "--list", "--null"], lazyFetchFlag),
    env,
  });
  if (worktreeListed.stdoutTruncated) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }
  if (worktreeListed.exitCode === 0) {
    for (const [key] of parseNullConfig(worktreeListed.stdout)) localNames.add(key.toLowerCase());
  } else if (worktreeListed.exitCode !== 1 && worktreeListed.exitCode !== 128) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }

  const listed = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(["config", "--includes", "--list", "--null"], lazyFetchFlag),
    env,
  });
  if (listed.stdoutTruncated || listed.exitCode !== 0) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }
  refuseUnsafeConfig(parseNullConfig(listed.stdout), localNames);

  const split = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(
      ["config", "--includes", "--null", "--get-regexp", "^core\\.splitindex$"],
      lazyFetchFlag,
    ),
    env,
  });
  if (split.stdoutTruncated || (split.exitCode !== 0 && split.exitCode !== 1)) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }
  if (split.exitCode === 0) refuseUnsafeConfig(parseNullConfig(split.stdout), localNames);

  const filters = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(
      ["config", "--includes", "--null", "--get-regexp", "^(filter\\.|diff\\..*\\.textconv)"],
      lazyFetchFlag,
    ),
    env,
  });
  if (filters.stdoutTruncated || (filters.exitCode !== 0 && filters.exitCode !== 1)) {
    throw new HermesGitRefusedError("preinspection_inconclusive");
  }
  if (filters.exitCode === 0) refuseUnsafeConfig(parseNullConfig(filters.stdout), localNames);

  return { gitDir, env, lazyFetchFlag };
}

export interface HermesGitObservation {
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly porcelain: string;
}

/** Read HEAD and status without writing the index, locks, traces, or objects. */
export async function observeHermesGit(
  worktreePath: string,
  run: HermesGitRun,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<HermesGitObservation> {
  const { env, lazyFetchFlag } = await preinspectHermesGit(worktreePath, run, inherited);
  const head = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(["rev-parse", "--verify", "HEAD"], lazyFetchFlag),
    env,
  });
  const headSha = head.exitCode === 0 ? head.stdout.trim() : null;
  if (head.exitCode !== 0 && head.exitCode !== 128) {
    throw new HermesGitRefusedError("head_unreadable");
  }
  const status = await invoke(run, {
    cwd: worktreePath,
    args: hermesGitArgs(
      ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--ignore-submodules=all"],
      lazyFetchFlag,
    ),
    env,
  });
  if (status.exitCode !== 0 || status.stdoutTruncated) {
    throw new HermesGitRefusedError("status_unreadable");
  }
  const branchLine = status.stdout.split("\0").find((line) => line.startsWith("# branch.head "));
  return {
    headSha: headSha === "" ? null : headSha,
    branch: branchLine === undefined ? null : branchLine.slice("# branch.head ".length),
    porcelain: status.stdout,
  };
}

/** Production Git calls go through VcsProcess, never through a raw child process. */
export function hermesGitRunFromVcs(
  run: (input: {
    readonly operation: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly allowNonZeroExit: boolean;
  }) => Promise<HermesGitRunResult>,
): HermesGitRun {
  return ({ cwd, args, env }) =>
    run({
      operation: "HermesGitObserver.observe",
      command: "git",
      args,
      cwd,
      env,
      allowNonZeroExit: true,
    });
}
