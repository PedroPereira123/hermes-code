// oxlint-disable effecttsgo/node-builtin-import -- compare the exact on-disk Git index across a simulated disconnect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert } from "@effect/vitest";

export const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();

export function disconnect(worktree: string, aside = worktree + "-offline") {
  const admin = git(worktree, "rev-parse", "--absolute-git-dir");
  const file = "r01.txt";
  NodeFS.writeFileSync(NodePath.join(worktree, file), "staged only\n");
  git(worktree, "add", file);
  NodeFS.writeFileSync(NodePath.join(worktree, file), "disk only\n");
  const status = git(worktree, "status", "--porcelain");
  const staged = git(worktree, "diff", "--cached");
  const refs = git(worktree, "show-ref", "--heads");
  const index = NodeFS.readFileSync(NodePath.join(admin, "index"));
  const backlink = NodeFS.readFileSync(NodePath.join(admin, "gitdir"), "utf8");
  assert.include(staged, "+staged only");
  NodeFS.renameSync(worktree, aside);
  return () => {
    assert.isFalse(NodeFS.existsSync(worktree));
    assert.equal(NodeFS.readFileSync(NodePath.join(admin, "gitdir"), "utf8"), backlink);
    assert.deepEqual(NodeFS.readFileSync(NodePath.join(admin, "index")), index);
    NodeFS.renameSync(aside, worktree);
    assert.equal(NodeFS.readFileSync(NodePath.join(worktree, file), "utf8"), "disk only\n");
    assert.equal(git(worktree, "status", "--porcelain"), status);
    assert.equal(git(worktree, "diff", "--cached"), staged);
    assert.equal(git(worktree, "show-ref", "--heads"), refs);
  };
}
