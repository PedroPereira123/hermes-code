// oxlint-disable effecttsgo/node-builtin-import -- Runs the real CLI on real files in a temporary workspace.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const RUNNER = NodePath.join(import.meta.dirname, "mutation-runner.mjs");
const TARGET = "pkg/src/target.txt";

/** Stands in for Vitest: the word in the target file decides how the suite ends. */
const FAKE_VITEST = `
import * as NodeFS from "node:fs";
const mode = NodeFS.readFileSync("src/target.txt", "utf8").trim();
const file = process.argv.find((arg) => arg.startsWith("--outputFile.json=")).split("=")[1];
const report = (status, tests, message = "") =>
  NodeFS.writeFileSync(file, JSON.stringify({
    success: status === "passed",
    testResults: [{ status, message, assertionResults: tests }],
  }));
const passed = { status: "passed", fullName: "passes", failureMessages: [] };
const failed = (message) => ({ status: "failed", fullName: "notices", failureMessages: [message] });
const modes = {
  green: () => report("passed", [passed]),
  red: () => (report("failed", [passed, failed("AssertionError: expected 1 to be 2")]), 1),
  hang: () => void setInterval(() => {}, 1000),
  slowTest: () => (report("failed", [failed("Error: Test timed out in 5000ms.")]), 1),
  die: () => 137,
  noTestsRan: () => (report("failed", [], "TypeError: x is not a function"), 1),
  strayError: () => (report("passed", [passed]), 1),
  badSyntax: () => (console.error("SyntaxError: Unexpected token"), 1),
  badImport: () => (report("failed", [], "Error: Failed to resolve import './gone'"), 1),
  silent: () => 0,
  garbled: () => void NodeFS.writeFileSync(file, "{"),
  empty: () => report("passed", []),
};
process.exitCode = modes[mode]() ?? 0;
`;

let workspace: string;

beforeEach(() => {
  workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mutation-runner-test-"));
  for (const directory of ["root/pkg/src", "root/pkg/node_modules/dep", "root/other", "tmp"]) {
    NodeFS.mkdirSync(NodePath.join(workspace, directory), { recursive: true });
  }
  write("root/fake-vitest.mjs", FAKE_VITEST);
  write(`root/${TARGET}`, "green\n");
  write("root/pkg/node_modules/dep/index.js", "kept");
  write("root/other/kept.txt", "kept");
});

afterEach(() => {
  NodeFS.rmSync(workspace, { recursive: true, force: true });
});

const write = (file: string, text: string) =>
  NodeFS.writeFileSync(NodePath.join(workspace, file), text);
const read = (file: string) => NodeFS.readFileSync(NodePath.join(workspace, file), "utf8");

const mutation = (mode: string, extra: object = {}) => ({
  id: `to-${mode}`,
  target: TARGET,
  suite: "pkg",
  find: "green",
  replace: mode,
  ...extra,
});

function run(mutations: ReadonlyArray<object>, ...args: ReadonlyArray<string>) {
  const catalog = {
    command: [process.execPath, "../fake-vitest.mjs"],
    suites: { pkg: { cwd: "pkg", copy: ["pkg"], tests: ["target.test.ts"] } },
    mutations,
  };
  write("catalog.json", JSON.stringify(catalog));
  const options = ["--root", "root", "--catalog", "catalog.json", "--output", "out/summary.json"];
  const { status } = NodeChildProcess.spawnSync(process.execPath, [RUNNER, ...options, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      TMPDIR: NodePath.join(workspace, "tmp"),
      TEMP: NodePath.join(workspace, "tmp"),
      TMP: NodePath.join(workspace, "tmp"),
    },
  });
  return { status, summary: JSON.parse(read("out/summary.json")) };
}

describe("mutation-runner", () => {
  it("passes only when a failed assertion killed every mutant", () => {
    const { status, summary } = run([mutation("red"), mutation("red", { id: "again" })]);
    expect(status).toBe(0);
    expect(summary).toMatchObject({
      status: "PASS",
      total: 2,
      killed: 2,
      survived: 0,
      timeout: 0,
      crash: 0,

      compile_error: 0,
      missing_report: 0,
      targetsUnchanged: true,
      baselines: [{ suite: "pkg", outcome: "survived", tests: { total: 1, passed: 1, failed: 0 } }],
    });
    expect(summary.mutants[0]).toMatchObject({
      id: "to-red",
      target: TARGET,
      outcome: "killed",
      failures: ["notices"],
      tests: { total: 2, passed: 1, failed: 1 },
    });
  });

  it.each([
    ["other", "survived"],
    ["hang", "timeout"],
    ["slowTest", "timeout"],
    ["die", "crash"],
    ["noTestsRan", "crash"],
    ["strayError", "crash"],
    ["empty", "crash"],
    ["badSyntax", "compile_error"],
    ["badImport", "compile_error"],
    ["silent", "missing_report"],
    ["garbled", "missing_report"],
  ])("a mutant that ends as %s fails the run as %s", (mode, outcome) => {
    // The survivor changes the file in a way that the suite does not notice.
    const extra = mode === "other" ? { replace: "green " } : {};
    const timeoutMs = mode === "hang" ? 1500 : 60_000;
    const { status, summary } = run([mutation(mode, { ...extra, timeoutMs }), mutation("red")]);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", total: 2, killed: 1, [outcome]: 1 });
    expect(summary.mutants[0].outcome).toBe(outcome);
  });

  it.each(["red", "empty", "silent", "die"])(
    "runs no mutation when the baseline ends as %s",
    (mode) => {
      write(`root/${TARGET}`, `${mode}\n`);
      const { status, summary } = run([mutation("green", { find: mode })]);
      expect(status).toBe(1);
      expect(summary).toMatchObject({
        status: "FAIL",
        total: 0,
        mutants: [],
        reason: "The baseline of pkg is not green.",
      });
    },
  );

  it.each([
    { args: ["--filter", "no-such-mutation"], mutations: [mutation("red")] },
    { args: ["--filter", ""], mutations: [mutation("red")] },
    { args: [], mutations: [] },
  ])("fails when nothing would be tested: $args", ({ args, mutations }) => {
    const { status, summary } = run(mutations, ...args);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", total: 0, baselines: [], mutants: [] });
  });

  it("runs only the mutations that the filter names", () => {
    const { status, summary } = run([mutation("red"), mutation("die")], "--filter", "to-red");
    expect(status).toBe(0);
    expect(summary).toMatchObject({ status: "PASS", total: 1, killed: 1 });
  });

  it.each([
    { source: "red\n", found: 0 },
    { source: "green green\n", found: 2 },
  ])("refuses a snippet that occurs $found times", ({ source, found }) => {
    write(`root/${TARGET}`, source);
    const { status, summary } = run([mutation("red")]);
    expect(status).toBe(1);
    expect(summary.reason).toBe(`to-red: expected 1 match in ${TARGET}, found ${found}.`);
  });

  it("leaves the workspace untouched and removes its own copy", () => {
    run([mutation("red"), mutation("die")]);
    expect(read(`root/${TARGET}`)).toBe("green\n");
    expect(read("root/pkg/node_modules/dep/index.js")).toBe("kept");
    expect(read("root/other/kept.txt")).toBe("kept");
    expect(NodeFS.readdirSync(NodePath.join(workspace, "tmp"))).toEqual([]);
  });

  it("fails when an original source changes during the run", () => {
    const meddler = `NodeFS.appendFileSync(${JSON.stringify(NodePath.join(workspace, "root", TARGET))}, "x");`;
    write("root/fake-vitest.mjs", `${FAKE_VITEST}\n${meddler}\n`);
    const { status, summary } = run([mutation("red")]);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", killed: 1, targetsUnchanged: false });
  });
});
