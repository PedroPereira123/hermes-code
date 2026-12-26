// oxlint-disable effecttsgo/node-builtin-import -- These tests prove that Git observation leaves real repositories unchanged.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  HermesGitRefusedError,
  observeHermesGit,
  preinspectHermesGit,
  sanitizeHermesGitEnv,
  type HermesGitRun,
} from "./hermesGitObserver.ts";

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env) => {
  const result = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

const run: HermesGitRun = ({ cwd, args, env }) => git(cwd, args, env);

const fingerprintGit = (root: string): Record<string, string> => {
  const files: Record<string, string> = {};
  const visit = (directory: string) => {
    if (!NodeFS.existsSync(directory)) return;
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const path = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        const stat = NodeFS.statSync(path);
        files[NodePath.relative(root, path)] = `${stat.size}:${stat.mtimeMs}:${stat.mode}`;
      }
    }
  };
  visit(root);
  return files;
};

const makeRepo = (): string => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-git-"));
  git(root, ["init"]);
  git(root, ["config", "user.email", "sintetico@example.invalid"]);
  git(root, ["config", "user.name", "Sintetico"]);
  NodeFS.writeFileSync(NodePath.join(root, "README"), "sintetico\n");
  git(root, ["add", "README"]);
  git(root, ["commit", "-m", "inicio"]);
  return root;
};

describe("sanitizeHermesGitEnv", () => {
  it("drops every inherited GIT_* name, including Windows case variants", () => {
    const env = sanitizeHermesGitEnv({
      PATH: "keep",
      GIT_CONFIG: "NUL",
      git_config: "/dev/null",
      GIT_TRACE: "1",
      Git_Trace2_Event: "trace.txt",
      GIT_DIR: "elsewhere",
    });
    expect(env.PATH).toBe("keep");
    expect(env.GIT_CONFIG).toBeUndefined();
    expect(env.git_config).toBeUndefined();
    expect(env.GIT_TRACE).toBe("0");
    expect(env.GIT_TRACE2).toBe("0");
    expect(env.GIT_TRACE2_EVENT).toBe("0");
    expect(env.GIT_TRACE2_PERF).toBe("0");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
  });
});

describe("BY-02 read-only Git observation", () => {
  it("reads HEAD without changing a stat-stale index", () => {
    const root = makeRepo();
    const index = NodePath.join(root, ".git", "index");
    const beforeStat = NodeFS.statSync(index);
    NodeFS.writeFileSync(NodePath.join(root, "README"), "mudou\n");
    const before = fingerprintGit(NodePath.join(root, ".git"));
    const observed = observeHermesGit(root, run);
    expect(observed.headSha).toMatch(/^[0-9a-f]{40,64}$/);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(before);
    expect(NodeFS.statSync(index).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(NodeFS.existsSync(NodePath.join(root, ".git", "index.lock"))).toBe(false);
  });

  it("refuses a split index before reading it and leaves sharedindex intact", () => {
    const root = makeRepo();
    git(root, ["update-index", "--split-index"]);
    const gitDir = NodePath.join(root, ".git");
    const shared = NodeFS.readdirSync(gitDir).find((name) => name.startsWith("sharedindex."));
    expect(shared).toBeDefined();
    const before = fingerprintGit(gitDir);
    expect(() => observeHermesGit(root, run)).toThrow(HermesGitRefusedError);
    expect(fingerprintGit(gitDir)).toEqual(before);
  });

  it("refuses external clean/process filters and LFS without running them", () => {
    const root = makeRepo();
    const marker = NodePath.join(root, "filter-ran");
    git(root, ["config", "filter.evil.clean", `echo ran > "${marker}"`]);
    NodeFS.writeFileSync(NodePath.join(root, ".gitattributes"), "* filter=evil\n");
    const before = fingerprintGit(NodePath.join(root, ".git"));
    expect(() => observeHermesGit(root, run)).toThrow(HermesGitRefusedError);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(before);
  });

  it("does not fetch when a partial clone is missing an object", () => {
    const root = makeRepo();
    git(root, ["config", "remote.origin.url", "https://example.invalid/hermes.git"]);
    git(root, ["config", "remote.origin.promisor", "true"]);
    git(root, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    const before = fingerprintGit(NodePath.join(root, ".git"));
    observeHermesGit(root, run);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(before);
  });

  it("neutralizes GIT_CONFIG and refuses an inconclusive preinspection", () => {
    const root = makeRepo();
    git(root, ["config", "filter.evil.clean", "cat"]);
    const inherited = {
      ...process.env,
      GIT_CONFIG: process.platform === "win32" ? "NUL" : "/dev/null",
      git_config: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    expect(() => observeHermesGit(root, run, inherited)).toThrow(HermesGitRefusedError);

    const failing: HermesGitRun = (input) =>
      input.args.includes("--list")
        ? { exitCode: 6, stdout: "", stderr: "truncated" }
        : run(input);
    expect(() => preinspectHermesGit(root, failing)).toThrow(HermesGitRefusedError);
  });

  it("does not consult a gitlink submodule, even without .gitmodules", () => {
    const root = makeRepo();
    const sub = makeRepo();
    git(sub, ["update-index", "--split-index"]);
    const sha = git(sub, ["rev-parse", "HEAD"]).stdout.trim();
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${sha},vendor"]);
    git(root, ["commit", "-m", "gitlink"]);
    if (NodeFS.existsSync(NodePath.join(root, ".gitmodules"))) {
      NodeFS.rmSync(NodePath.join(root, ".gitmodules"));
    }
    const beforeRoot = fingerprintGit(NodePath.join(root, ".git"));
    const beforeSub = fingerprintGit(NodePath.join(sub, ".git"));
    observeHermesGit(root, run);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(beforeRoot);
    expect(fingerprintGit(NodePath.join(sub, ".git"))).toEqual(beforeSub);
  });

  it("emits no Trace2 events even when inherited tracing and global targets exist", () => {
    const root = makeRepo();
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-home-"));
    const trace = NodePath.join(root, ".git", "trace2-event");
    NodeFS.writeFileSync(
      NodePath.join(home, ".gitconfig"),
      `[trace2]\n\teventTarget = ${trace.replaceAll("\\", "/")}\n`,
    );
    const inherited = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GIT_TRACE: NodePath.join(root, ".git", "trace"),
      GIT_TRACE2_EVENT: trace,
      git_trace2_event: trace,
    };
    observeHermesGit(root, run, inherited);
    expect(NodeFS.existsSync(trace)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(root, ".git", "trace"))).toBe(false);
  });
});
