// oxlint-disable effecttsgo/node-builtin-import -- These tests prove that Git observation leaves real repositories unchanged.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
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
  it("asks Git with no optional locks on every observation command", async () => {
    const root = makeRepo();
    const seen: Array<ReadonlyArray<string>> = [];
    const tracking: HermesGitRun = (input) => {
      seen.push(input.args);
      return run(input);
    };
    await observeHermesGit(root, tracking);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((args) => args.includes("--no-optional-locks"))).toBe(true);
    expect(seen.every((args) => args.includes("--no-pager"))).toBe(true);
  });

  it("reads HEAD without changing a stat-stale index", async () => {
    const root = makeRepo();
    const index = NodePath.join(root, ".git", "index");
    const beforeStat = NodeFS.statSync(index);
    NodeFS.writeFileSync(NodePath.join(root, "README"), "mudou\n");
    const before = fingerprintGit(NodePath.join(root, ".git"));
    const observed = await observeHermesGit(root, run);
    expect(observed.headSha).toMatch(/^[0-9a-f]{40,64}$/);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(before);
    expect(NodeFS.statSync(index).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(NodeFS.existsSync(NodePath.join(root, ".git", "index.lock"))).toBe(false);
  });

  it("refuses a split index before reading it and leaves sharedindex intact", async () => {
    const root = makeRepo();
    git(root, ["update-index", "--split-index"]);
    const gitDir = NodePath.join(root, ".git");
    const shared = NodeFS.readdirSync(gitDir).find((name) => name.startsWith("sharedindex."));
    expect(shared).toBeDefined();
    const before = fingerprintGit(gitDir);
    await expect(observeHermesGit(root, run)).rejects.toThrow(HermesGitRefusedError);
    expect(fingerprintGit(gitDir)).toEqual(before);
  });

  it("reads HEAD when the host only has Git LFS and astextplain defaults", async () => {
    const root = makeRepo();
    const observed = await observeHermesGit(root, run);
    expect(observed.headSha).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("refuses external clean/process filters and LFS without running them", async () => {
    const root = makeRepo();
    const marker = NodePath.join(root, "filter-ran");
    git(root, ["config", "filter.evil.clean", `echo ran > "${marker}"`]);
    NodeFS.writeFileSync(NodePath.join(root, ".gitattributes"), "* filter=evil\n");
    const before = fingerprintGit(NodePath.join(root, ".git"));
    await expect(observeHermesGit(root, run)).rejects.toThrow(HermesGitRefusedError);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(before);

    const lfs = makeRepo();
    NodeFS.writeFileSync(
      NodePath.join(lfs, ".gitattributes"),
      "* filter=lfs diff=lfs merge=lfs -text\n",
    );
    await expect(observeHermesGit(lfs, run)).rejects.toThrow(HermesGitRefusedError);
  });

  it("does not fetch when a partial clone is missing an object", async () => {
    const source = makeRepo();
    const clone = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-git-partial-"));
    const cloned = git(NodeOS.tmpdir(), [
      "clone",
      "--filter=blob:none",
      "--no-local",
      source,
      clone,
    ]);
    expect(cloned.exitCode).toBe(0);
    const packDir = NodePath.join(clone, ".git", "objects", "pack");
    const packs = NodeFS.existsSync(packDir)
      ? NodeFS.readdirSync(packDir)
          .filter((name) => name.endsWith(".pack"))
          .map((name) => NodeFS.readFileSync(NodePath.join(packDir, name)))
      : [];
    NodeFS.rmSync(packDir, { recursive: true, force: true });
    for (const packed of packs) {
      NodeChildProcess.spawnSync("git", ["unpack-objects"], {
        cwd: clone,
        input: packed,
        windowsHide: true,
      });
    }
    const blob = git(clone, ["rev-parse", "HEAD:README"]).stdout.trim();
    const object = NodePath.join(clone, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    expect(NodeFS.existsSync(object)).toBe(true);
    NodeFS.rmSync(object);
    expect(NodeFS.existsSync(object)).toBe(false);
    const before = fingerprintGit(NodePath.join(clone, ".git"));
    await observeHermesGit(clone, run).catch((error: unknown) => {
      expect(error).toBeInstanceOf(HermesGitRefusedError);
    });
    expect(NodeFS.existsSync(object)).toBe(false);
    expect(fingerprintGit(NodePath.join(clone, ".git"))).toEqual(before);
  });

  it("neutralizes GIT_CONFIG and refuses an inconclusive preinspection", async () => {
    const root = makeRepo();
    git(root, ["config", "filter.evil.clean", "cat"]);
    const inherited = {
      ...process.env,
      GIT_CONFIG: HostProcess.Platform.defaultValue() === "win32" ? "NUL" : "/dev/null",
      git_config: HostProcess.Platform.defaultValue() === "win32" ? "NUL" : "/dev/null",
    };
    await expect(observeHermesGit(root, run, inherited)).rejects.toThrow(HermesGitRefusedError);

    const failing: HermesGitRun = (input) =>
      input.args.includes("--list") ? { exitCode: 6, stdout: "", stderr: "truncated" } : run(input);
    await expect(preinspectHermesGit(root, failing)).rejects.toThrow(HermesGitRefusedError);
  });

  it("refuses a worktree config list that does not exit 0", async () => {
    const clean = makeRepo();
    NodeFS.writeFileSync(NodePath.join(clean, ".git", "config.worktree"), "");
    const worktreeOne: HermesGitRun = (input) =>
      input.args.includes("--worktree") && input.args.includes("--list")
        ? { exitCode: 1, stdout: "", stderr: "missing" }
        : run(input);
    const refusedOne = await preinspectHermesGit(clean, worktreeOne).then(
      () => false,
      (error: unknown) => error instanceof HermesGitRefusedError,
    );
    expect(refusedOne).toBe(true);

    const worktreeFatal: HermesGitRun = (input) =>
      input.args.includes("--worktree") && input.args.includes("--list")
        ? { exitCode: 128, stdout: "", stderr: "fatal" }
        : run(input);
    const refusedFatal = await preinspectHermesGit(clean, worktreeFatal).then(
      () => false,
      (error: unknown) => error instanceof HermesGitRefusedError,
    );
    expect(refusedFatal).toBe(true);
  });

  it("does not consult a gitlink submodule, even without .gitmodules", async () => {
    const root = makeRepo();
    const sub = makeRepo();
    git(sub, ["update-index", "--split-index"]);
    const sha = git(sub, ["rev-parse", "HEAD"]).stdout.trim();
    git(root, ["update-index", "--add", "--cacheinfo", "160000," + sha + ",vendor"]);
    git(root, ["commit", "-m", "gitlink"]);
    if (NodeFS.existsSync(NodePath.join(root, ".gitmodules"))) {
      NodeFS.rmSync(NodePath.join(root, ".gitmodules"));
    }
    const beforeRoot = fingerprintGit(NodePath.join(root, ".git"));
    const beforeSub = fingerprintGit(NodePath.join(sub, ".git"));
    await observeHermesGit(root, run);
    expect(fingerprintGit(NodePath.join(root, ".git"))).toEqual(beforeRoot);
    expect(fingerprintGit(NodePath.join(sub, ".git"))).toEqual(beforeSub);
  });

  it("emits no Trace2 events even when inherited tracing and global targets exist", async () => {
    const root = makeRepo();
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-home-"));
    const trace = NodePath.join(root, ".git", "trace2-event");
    const gitconfig = ["[trace2]", "eventTarget = " + trace.split(NodePath.sep).join("/"), ""].join(
      "\n",
    );
    NodeFS.writeFileSync(NodePath.join(home, ".gitconfig"), gitconfig);
    const inherited = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GIT_TRACE: NodePath.join(root, ".git", "trace"),
      GIT_TRACE2_EVENT: trace,
      git_trace2_event: trace,
    };
    await observeHermesGit(root, run, inherited);
    expect(NodeFS.existsSync(trace)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(root, ".git", "trace"))).toBe(false);
  });
});
