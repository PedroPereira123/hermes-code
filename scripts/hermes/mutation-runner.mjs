// Applies one mutation at a time to a disposable copy of the workspace and runs the suite that
// should notice it. A mutant counts as killed only when a test assertion failed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const OUTCOMES = ["killed", "survived", "timeout", "crash", "compile_error", "missing_report"];
const DEFAULT_TIMEOUT_MS = 180_000;
const COMPILE_ERROR =
  /SyntaxError|Transform failed|PARSE_ERROR|Failed to parse|Failed to resolve import|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|does not provide an export/i;
const TEST_TIMEOUT = /(?:Test|Hook) timed out in/;
const ASSERTION_HEADER = /^\s*(?:AssertionError(?:\s+\[ERR_ASSERTION\])?|ExpectError)(?::|\s*$)/;
/** Reporters may drop the name and the code, and then only the text tells what was thrown. */
const NON_ASSERTION_ERROR_HEADER =
  /^\s*(?:(?!AssertionError\b|ExpectError\b)(?:[A-Z]\w*)?Error|DOMException)(?:\s+\[\w+\])?:/;
/** How long a killed suite may take to exit before the runner stops waiting for it. */
const KILL_GRACE_MS = 5_000;
const isWindows = NodePath.sep === "\\";

const readJson = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const sha256 = (file) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

/** Hashes every file under the directories, so an edit, an addition, or a removal shows. */
function hashSources(root, directories) {
  const files = new Set();
  const visit = (relative) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(root, relative), {
      withFileTypes: true,
    })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.add(path);
    }
  };
  for (const directory of directories) visit(directory);
  return JSON.stringify([...files].sort().map((file) => [file, sha256(NodePath.join(root, file))]));
}

/** Refuses a catalog that could test nothing, or something other than what it says. */
function planMutations({ root, catalogFile, filter }) {
  const catalog = readJson(catalogFile);
  if (filter !== undefined && !filter.trim()) throw new Error("The filter is empty.");
  const mutations = (catalog.mutations ?? []).filter(({ id }) => id.includes(filter ?? ""));
  if (mutations.length === 0) throw new Error("No mutation matches, so nothing would be tested.");
  if (new Set(mutations.map(({ id }) => id)).size !== mutations.length) {
    throw new Error("Two mutations share an id.");
  }
  for (const { id, target, find, replace, suite } of mutations) {
    const { copy, tests } = catalog.suites[suite] ?? {};
    if (!copy?.some((directory) => target.startsWith(`${directory}/`)) || !tests?.length) {
      throw new Error(`${id}: suite ${suite} does not test ${target}.`);
    }
    if (!find || find === replace) throw new Error(`${id}: the mutation changes nothing.`);
    const source = NodeFS.readFileSync(NodePath.join(root, target), "utf8");
    const matches = source.split(find).length - 1;
    if (matches !== 1) throw new Error(`${id}: expected 1 match in ${target}, found ${matches}.`);
  }
  return { ...catalog, mutations };
}

/**
 * Copies the mutated directories and links everything else, so a mutant never touches the real
 * sources and needs no install of its own.
 */
function createOverlay(root, copied) {
  const overlay = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-mutations-")),
  );
  const links = [];
  const mirror = (relative, copying) => {
    NodeFS.mkdirSync(NodePath.join(overlay, relative), { recursive: true });
    for (const name of NodeFS.readdirSync(NodePath.join(root, relative))) {
      if (name === ".git" || name.startsWith(".env")) continue;
      const path = relative ? `${relative}/${name}` : name;
      const source = NodePath.join(root, path);
      const stats = NodeFS.statSync(source, { throwIfNoEntry: false });
      if (stats?.isFile()) {
        NodeFS.copyFileSync(source, NodePath.join(overlay, path));
      } else if (stats?.isDirectory()) {
        const copy = copying || copied.includes(path);
        const above = copied.some((directory) => directory.startsWith(`${path}/`));
        if (name !== "node_modules" && (copy || above)) {
          mirror(path, copy);
        } else {
          const link = NodePath.join(overlay, path);
          NodeFS.symlinkSync(NodeFS.realpathSync(source), link, "junction");
          links.push(link);
        }
      }
    }
  };
  const remove = () => {
    // Each link goes first, so deleting the copy can never reach into the real workspace.
    for (const link of links) NodeFS.unlinkSync(link);
    if (links.some((link) => NodeFS.lstatSync(link, { throwIfNoEntry: false }))) {
      throw new Error("A link of the temporary workspace is still there, so nothing was deleted.");
    }
    NodeFS.rmSync(overlay, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    mirror("", false);
  } catch (error) {
    remove();
    throw error;
  }
  return { overlay, remove };
}

function killDirectly(child) {
  try {
    child.kill("SIGKILL");
  } catch {
    // The child is already gone, or cannot be killed, and the caller stops waiting either way.
  }
}

/** Kills the child with its descendants: a test runner starts workers of its own. */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (isWindows) {
    const { error, status } = NodeChildProcess.spawnSync(
      "taskkill",
      ["/pid", String(child.pid), "/T", "/F"],
      { timeout: 10_000, windowsHide: true },
    );
    if (error || status !== 0) killDirectly(child);
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

async function runSuite({ command, overlay, suite, timeoutMs, track }) {
  const report = NodePath.join(overlay, ".mutation-report.json");
  const log = NodePath.join(overlay, ".mutation.log");
  NodeFS.rmSync(report, { force: true });
  const [program, ...prefix] = command;
  const reporting = ["--reporter=json", `--outputFile.json=${report}`];
  const startedAt = performance.now();
  // A file takes the output, because a pipe held open by a stray worker would never end.
  const output = NodeFS.openSync(log, "w");
  const child = NodeChildProcess.spawn(program, [...prefix, ...suite.tests, ...reporting], {
    cwd: NodePath.join(overlay, suite.cwd),
    detached: !isWindows,
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["ignore", output, output],
  });
  NodeFS.closeSync(output);
  track(child);
  const { promise, resolve } = Promise.withResolvers();
  child.once("error", (error) => resolve({ exitCode: null, signal: null, error: error.code }));
  child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
  let timedOut = false;
  let grace;
  const timer = setTimeout(() => {
    timedOut = true;
    grace = setTimeout(() => {
      killDirectly(child);
      child.unref();
      resolve({ exitCode: null, signal: "SIGKILL", error: "KILL_TIMEOUT" });
    }, KILL_GRACE_MS);
    killTree(child);
  }, timeoutMs);
  const { exitCode, signal, error } = await promise;
  clearTimeout(timer);
  clearTimeout(grace);
  track(undefined);

  let results;
  let reportState = "valid";
  try {
    results = readJson(report);
    if (!Array.isArray(results.testResults)) reportState = "invalid";
  } catch {
    reportState = NodeFS.existsSync(report) ? "invalid" : "absent";
  }
  const run = {
    exitCode,
    signal,
    timedOut,
    reportState,
    results,
    log: `${error ?? ""}${NodeFS.readFileSync(log, "utf8")}`,
    durationMs: Math.round(performance.now() - startedAt),
  };
  return { ...run, ...classify(run) };
}

const messagesOf = (test) => (test.failureMessages ?? []).map(String);
const detailsOf = (test) => test.failureDetails ?? [];
const failureText = (test) =>
  [
    ...messagesOf(test),
    ...detailsOf(test).map(
      (detail) => `${detail?.name ?? ""} ${detail?.code ?? ""} ${detail?.message ?? ""}`,
    ),
  ].join("\n");

const isAssertionMessage = (message) => ASSERTION_HEADER.test(message);
const isAssertionDetail = (detail) =>
  detail?.name === "AssertionError" ||
  detail?.name === "ExpectError" ||
  detail?.code === "ERR_ASSERTION";

const isForeignDetail = (detail) =>
  ((detail?.name !== undefined || detail?.code !== undefined) && !isAssertionDetail(detail)) ||
  (typeof detail?.message === "string" && NON_ASSERTION_ERROR_HEADER.test(detail.message));
const showsAssertion = (detail) =>
  isAssertionDetail(detail) ||
  (typeof detail?.message === "string" && isAssertionMessage(detail.message));

/** Every failure on the test must itself be an assertion failure, not a runtime or mixed error. */
const isAssertionFailure = (test) => {
  const messages = messagesOf(test);
  const details = detailsOf(test);
  if (messages.length === 0 && details.length === 0) return false;
  if (messages.length > 0 && !messages.every(isAssertionMessage)) return false;
  if (details.some(isForeignDetail)) return false;
  if (messages.length === 0) return details.every(isAssertionDetail);
  // A detail beyond the messages has no message to vouch for it, so it must show its own.
  return details.length <= messages.length || details.every(showsAssertion);
};

/** The order matters: a process that died early may still have left a convincing report. */
function classify({ exitCode, signal, timedOut, reportState, results, log }) {
  const none = { total: 0, passed: 0, failed: 0, failures: [] };
  if (timedOut) return { ...none, outcome: "timeout" };
  if (signal !== null && signal !== undefined) return { ...none, outcome: "crash" };
  // A shell reports a child that a signal killed as 128 plus the signal.
  if (exitCode === null || exitCode > 128) return { ...none, outcome: "crash" };
  if (reportState === "absent" && exitCode !== 0) {
    return { ...none, outcome: COMPILE_ERROR.test(log) ? "compile_error" : "crash" };
  }
  if (reportState !== "valid") return { ...none, outcome: "missing_report" };

  const files = results.testResults;
  const tests = files.flatMap((file) => file.assertionResults ?? []);
  const failing = tests.filter((test) => test.status === "failed");
  const counts = {
    total: tests.length,
    passed: tests.filter((test) => test.status === "passed").length,
    failed: failing.length,
    failures: failing.slice(0, 3).map((test) => test.fullName),
  };
  if (results.wasInterrupted === true || (results.numRuntimeErrorTestSuites ?? 0) > 0) {
    return { ...counts, outcome: COMPILE_ERROR.test(log) ? "compile_error" : "crash" };
  }
  // A file that fails without a failed test never ran its tests, so nothing was asserted.
  const broken = files.filter(
    (file) =>
      file.status === "failed" && !file.assertionResults?.some((test) => test.status === "failed"),
  );
  if (broken.length > 0) {
    const compile = [log, ...broken.map((file) => file.message ?? "")].some((text) =>
      COMPILE_ERROR.test(text),
    );
    return { ...counts, outcome: compile ? "compile_error" : "crash" };
  }
  if (counts.failed > 0) {
    const texts = failing.map(failureText);
    if (texts.some((text) => COMPILE_ERROR.test(text))) {
      return { ...counts, outcome: "compile_error" };
    }
    if (texts.some((text) => TEST_TIMEOUT.test(text))) return { ...counts, outcome: "timeout" };
    const asserted = exitCode !== 0 && failing.every(isAssertionFailure);
    return { ...counts, outcome: asserted ? "killed" : "crash" };
  }
  const clean = exitCode === 0 && results.success === true && counts.passed > 0;
  return { ...counts, outcome: clean ? "survived" : "crash" };
}

const describeRun = ({ outcome, exitCode, durationMs, total, passed, failed, failures }) => ({
  outcome,
  exitCode,
  durationMs,
  tests: { total, passed, failed },
  failures,
});

/** Runs a suite in a copy of its own, so nothing that one run leaves behind reaches the next. */
async function runIsolated({ root, suite, prepare, ...options }) {
  const { overlay, remove } = createOverlay(root, suite.copy);
  try {
    prepare?.(overlay);
    return await runSuite({ ...options, overlay, suite });
  } finally {
    remove();
  }
}

async function runPlan({ plan, used, pristine, track, stopped }) {
  const { command, suites, mutations, timeoutMs = DEFAULT_TIMEOUT_MS } = plan;
  const baselines = [];
  const mutants = [];
  for (const name of used) {
    const run = await runIsolated({
      root: pristine.get(name).overlay,
      suite: suites[name],
      command,
      timeoutMs,
      track,
    });
    baselines.push({ suite: name, ...describeRun(run) });
    if (stopped()) throw new Error("Interrupted.");
    // An unmutated suite that passes looks the same as a survivor: green, with tests that ran.
    if (run.outcome !== "survived") {
      console.log(run.log);
      return { baselines, mutants, reason: `The baseline of ${name} is not green.` };
    }
  }
  for (const mutation of mutations) {
    const { id, target, find, replace, suite } = mutation;
    const run = await runIsolated({
      root: pristine.get(suite).overlay,
      suite: suites[suite],
      command,
      timeoutMs: mutation.timeoutMs ?? timeoutMs,
      track,
      prepare: (overlay) => {
        const file = NodePath.join(overlay, target);
        const original = NodeFS.readFileSync(file, "utf8");
        // A function keeps `$` in the replacement literal.
        NodeFS.writeFileSync(
          file,
          original.replace(find, () => replace),
        );
      },
    });
    if (stopped()) throw new Error("Interrupted.");
    mutants.push({ id, target, suite, ...describeRun(run) });
    console.log(`${run.outcome.padEnd(14)} ${id} (${run.durationMs} ms)`);
    if (run.outcome !== "killed") console.log(run.log);
  }
  return { baselines, mutants };
}

async function runMutations({ root, plan, track, stopped }) {
  const used = [...new Set(plan.mutations.map(({ suite }) => suite))];
  const pristine = new Map();
  try {
    // Taken before anything runs, so a suite that edits the real sources cannot alter a later run.
    for (const name of used) pristine.set(name, createOverlay(root, plan.suites[name].copy));
    return await runPlan({ plan, used, pristine, track, stopped });
  } finally {
    for (const { remove } of pristine.values()) remove();
  }
}

async function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      catalog: { type: "string" },
      output: { type: "string" },
      filter: { type: "string" },
      root: { type: "string", default: "." },
    },
  });
  if (!values.catalog) throw new Error("Pass the mutation catalog with --catalog.");
  const root = NodeFS.realpathSync(values.root);

  let child;
  let interrupted = false;
  const track = (next) => {
    child = next;
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      interrupted = true;
      if (child) killTree(child);
    });
  }

  let result;
  let targetsUnchanged = true;
  try {
    const plan = planMutations({ root, catalogFile: values.catalog, filter: values.filter });
    const copied = plan.mutations.flatMap(({ suite }) => plan.suites[suite].copy);
    const hashes = () => hashSources(root, new Set(copied));
    const before = hashes();
    try {
      result = await runMutations({ root, plan, track, stopped: () => interrupted });
    } finally {
      targetsUnchanged = hashes() === before;
    }
    if (!targetsUnchanged) result.reason = "An original source file changed during the run.";
  } catch (error) {
    result = { baselines: [], mutants: [], reason: error.message };
  }

  const { baselines, mutants, reason } = result;
  const counts = Object.fromEntries(
    OUTCOMES.map((outcome) => [
      outcome,
      mutants.filter((mutant) => mutant.outcome === outcome).length,
    ]),
  );
  const passed =
    reason === undefined &&
    targetsUnchanged &&
    mutants.length > 0 &&
    counts.killed === mutants.length;
  const summary = {
    name: "mutations",
    status: passed ? "PASS" : "FAIL",
    ...(reason === undefined ? {} : { reason }),
    total: mutants.length,
    ...counts,
    targetsUnchanged,
    baselines,
    mutants,
  };
  if (values.output) {
    NodeFS.mkdirSync(NodePath.dirname(values.output), { recursive: true });
    NodeFS.writeFileSync(values.output, `${JSON.stringify(summary, null, 2)}\n`);
  }
  console.log(JSON.stringify({ ...summary, baselines: undefined, mutants: undefined }, null, 2));
  process.exitCode = passed ? 0 : 1;
}

await main();
