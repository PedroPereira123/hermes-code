// oxlint-disable effecttsgo/node-builtin-import -- Runs the real CLI on real files in a temporary workspace.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const RUNNER = NodePath.join(import.meta.dirname, "mutation-runner.mjs");
const TARGET = "pkg/src/target.txt";
const isWindows = NodePath.sep === "\\";

/** Stands in for Vitest: the word in the target file decides how the suite ends. */
const FAKE_VITEST = `
import * as NodeChildProcess from "node:child_process";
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
const noticed = failed("AssertionError: expected 1 to be 2");
const typeError = failed("TypeError: x is not a function\\n    at pkg/src/target.ts:1:1");
const slow = failed("Error: Test timed out in 5000ms.");
const withReport = (extra) => {
  const results = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  NodeFS.writeFileSync(file, JSON.stringify({ ...results, ...extra }));
};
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
  typeError: () => (report("failed", [passed, typeError]), 1),
  typeErrorBesideAssertion: () => (report("failed", [noticed, typeError]), 1),
  typeErrorAfterAssertion: () => {
    const failureMessages = [...noticed.failureMessages, ...typeError.failureMessages];
    report("failed", [{ ...noticed, failureMessages }]);
    return 1;
  },
  thrownError: () => (report("failed", [failed("Error: the store is closed")]), 1),
  errorMentioningAssertion: () =>
    (report("failed", [failed("Error: AssertionError is not defined")]), 1),
  errorAfterAssertion: () => {
    const failureMessages = [...noticed.failureMessages, "Error: the store is closed"];
    report("failed", [{ ...noticed, failureMessages }]);
    return 1;
  },
  nonAssertionDetail: () => {
    const failureDetails = [{ name: "Error", message: "boom" }];
    report("failed", [{ ...noticed, failureDetails }]);
    return 1;
  },
  unnamedErrorDetail: () => {
    const failureDetails = [{ message: "Error: the store is closed" }];
    report("failed", [{ ...noticed, failureDetails }]);
    return 1;
  },
  unnamedTypeErrorDetail: () => {
    const failureDetails = [{ message: "TypeError: x is not a function" }];
    report("failed", [{ ...noticed, failureDetails }]);
    return 1;
  },
  unexplainedDetail: () => {
    report("failed", [{ ...noticed, failureDetails: [{}, { message: "boom" }] }]);
    return 1;
  },
  assertionDetails: () => {
    const failureDetails = [{}, { message: "expected 1 to be 2" }];
    const failureMessages = [...noticed.failureMessages, ...noticed.failureMessages];
    report("failed", [{ ...noticed, failureMessages, failureDetails }]);
    return 1;
  },
  nodeAssert: () => (report("failed", [failed("AssertionError [ERR_ASSERTION]: 1 == 2")]), 1),
  importInTest: () =>
    (report("failed", [failed("Error [ERR_MODULE_NOT_FOUND]: no such file './gone.ts'")]), 1),
  importInFile: () => (report("failed", [], "Error: ERR_MODULE_NOT_FOUND './gone.ts'"), 1),
  importInLog: () => (console.error("code: 'ERR_MODULE_NOT_FOUND'"), 1),
  importInLogOnly: () => {
    console.error("Error: Failed to resolve import './gone'");
    report("failed", [], "");
    return 1;
  },
  redThen137: () => (report("failed", [noticed]), 137),
  redThenSigkill: () => (report("failed", [noticed]), process.kill(process.pid, "SIGKILL"), 1),
  redThenSigterm: () => (report("failed", [noticed]), process.kill(process.pid, "SIGTERM"), 1),
  redButExit0: () => (report("failed", [noticed]), 0),
  slowAmongOthers: () => (report("failed", [noticed, typeError, slow]), 1),
  interrupted: () => (report("failed", [noticed]), withReport({ wasInterrupted: true }), 1),
  brokenSuite: () => (report("failed", [noticed]), withReport({ numRuntimeErrorTestSuites: 1 }), 1),
  leavesFile: () => {
    if (NodeFS.existsSync("src/leftover.txt")) return void report("passed", [passed]);
    NodeFS.writeFileSync("src/leftover.txt", "left behind");
    report("failed", [noticed]);
    return 1;
  },
  hangWithDescendant: () => {
    const beat = 'setInterval(() => require("node:fs").appendFileSync(process.argv[1], "."), 50)';
    const args = ["-e", beat, process.env.HEARTBEAT];
    const descendant = NodeChildProcess.spawn(process.execPath, args, { stdio: "ignore" });
    NodeFS.writeFileSync(process.env.HEARTBEAT + ".pid", String(descendant.pid));
    setInterval(() => {}, 1000);
  },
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
      HEARTBEAT: NodePath.join(workspace, "heartbeat"),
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
    ["typeError", "crash"],
    ["typeErrorBesideAssertion", "crash"],
    ["typeErrorAfterAssertion", "crash"],
    ["thrownError", "crash"],
    ["errorMentioningAssertion", "crash"],
    ["errorAfterAssertion", "crash"],
    ["nonAssertionDetail", "crash"],
    ["unnamedErrorDetail", "crash"],
    ["unnamedTypeErrorDetail", "crash"],
    ["unexplainedDetail", "crash"],
    ["importInTest", "compile_error"],
    ["importInFile", "compile_error"],
    ["importInLog", "compile_error"],
    ["importInLogOnly", "compile_error"],
    ["redThen137", "crash"],
    ["redButExit0", "crash"],
    ["slowAmongOthers", "timeout"],
    ["interrupted", "crash"],
    ["brokenSuite", "crash"],
  ])("a mutant that ends as %s fails the run as %s", (mode, outcome) => {
    // The survivor changes the file in a way that the suite does not notice.
    const extra = mode === "other" ? { replace: "green " } : {};
    const timeoutMs = mode === "hang" ? 1500 : 60_000;
    const { status, summary } = run([mutation(mode, { ...extra, timeoutMs }), mutation("red")]);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", total: 2, killed: 1, [outcome]: 1 });
    expect(summary.mutants[0].outcome).toBe(outcome);
  });

  // Windows has no signals: a process that ends itself this way only reports exit code 1.
  it.skipIf(isWindows).each(["redThenSigkill", "redThenSigterm"])(
    "a mutant that ends as %s crashed, whatever its report says",
    (mode) => {
      const { status, summary } = run([mutation(mode)]);
      expect(status).toBe(1);
      expect(summary).toMatchObject({ status: "FAIL", total: 1, killed: 0, crash: 1 });
    },
  );

  it.each(["nodeAssert", "assertionDetails"])("counts %s as an assertion", (mode) => {
    const { status, summary } = run([mutation(mode)]);
    expect(status).toBe(0);
    expect(summary).toMatchObject({ status: "PASS", total: 1, killed: 1 });
  });

  it("hides from each mutant the files that the one before it left behind", () => {
    const { status, summary } = run([
      mutation("leavesFile"),
      mutation("leavesFile", { id: "again" }),
    ]);
    expect(status).toBe(0);
    expect(summary).toMatchObject({ status: "PASS", total: 2, killed: 2, survived: 0 });
    expect(NodeFS.existsSync(NodePath.join(workspace, "root/pkg/src/leftover.txt"))).toBe(false);
  });

  it("stops the descendants of a suite that times out, without waiting for them", () => {
    const timeoutMs = 5_000;
    const { status, summary } = run([mutation("hangWithDescendant", { timeoutMs })]);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", total: 1, timeout: 1 });
    expect(summary.mutants[0].durationMs).toBeLessThan(timeoutMs + 15_000);
    expect(read("heartbeat").length).toBeGreaterThan(0);
    const pid = Number(read("heartbeat.pid").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    let alive = true;
    try {
      process.kill(pid, 0);
      if (!isWindows) {
        const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
        if (state === "Z" || state === "X") alive = false;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH" || code === "ENOENT") alive = false;
      else throw error;
    }
    expect(alive).toBe(false);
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

  it.each([
    ["edits", "root/pkg/src/other.txt"],
    ["adds", "root/pkg/src/deep/added.txt"],
  ])("fails when a run %s a source file that is not a target", (_change, file) => {
    NodeFS.mkdirSync(NodePath.join(workspace, "root/pkg/src/deep"));
    write("root/pkg/src/other.txt", "kept");
    const meddler = `NodeFS.appendFileSync(${JSON.stringify(NodePath.join(workspace, file))}, "x");`;
    write("root/fake-vitest.mjs", `${FAKE_VITEST}\n${meddler}\n`);
    const { status, summary } = run([mutation("red")]);
    expect(status).toBe(1);
    expect(summary).toMatchObject({ status: "FAIL", killed: 1, targetsUnchanged: false });
  });
});
