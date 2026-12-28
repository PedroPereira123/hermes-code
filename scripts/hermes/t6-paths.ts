// oxlint-disable effecttsgo/node-builtin-import -- Runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

// T6 matrix §8.1. A path match never authorizes a change of purpose (e.g. authentication).
const allowed = [
  /^apps\/desktop\//,
  /^assets\/hermes\//,
  /^scripts\/(?:build-desktop-artifact(?:\.test)?|smoke-desktop-app|verify-windows-desktop-artifact|apply-web-brand-assets|export-brand-icons)\.ts$/,
  /^scripts\/lib\/(?:brand-assets|icon-export|desktop-external-packages)\.ts$/,
  /^apps\/server\/src\/(?:httpCors|auth\/EnvironmentAuth\.test|ws\.test|preview\/ServerBrowser(?:\.test)?)\.ts$/,
  /^packages\/shared\/src\/(?:codexAuthHandoff|providerAuthReturnUrl|promptLinks|remote)(?:\.test)?\.ts$/,
  /^apps\/web\/src\/components\/desktop\/DesktopWebLinkCoordinator\.browser\.test\.tsx$/,
  /^apps\/(?:server|web)\/src\/hermes\//,
  /^packages\/hermes-core\/(?:src|test)\//,
  /^packages\/contracts\/src\/(?:hermesDomain|hermesRpc(?:\.test)?)\.ts$/,
  /^apps\/web\/src\/i18n\/translations\/[^/]+\.json$/,
  /^\.github\/workflows\/t6-validation\.yml$/,
  /^scripts\/hermes\/t6-[^/]+$/,
  /^docs\/(?:README|internals\/[^/]+_hermes-[^/]+)\.md$/,
];
const golden =
  /^packages\/hermes-core\/test\/(?:domain|operations-v021|sync-v021|v03-context)\.test\.ts$/;

function permitted(path: string) {
  if (golden.test(path)) return false;
  if (path.split("/").some((part) => !part || /[. ]$/.test(part))) return false;
  if (/[\\:\r\n\t]/.test(path)) return false;
  return allowed.some((pattern) => pattern.test(path));
}

export const refusedPaths = (paths: ReadonlyArray<string>) =>
  paths.filter((path) => !permitted(path)).map((path) => ({ path, rule: "T6 §8.1" }));

export function summarize(paths: ReadonlyArray<string>) {
  const refused = refusedPaths(paths);
  const status = paths.length > 0 && refused.length === 0 ? "PASS" : "FAIL";
  return { name: "boundaries", status, files: paths.length, refused };
}

// GT generates opaque IDs. Add IDs here only alongside the reviewed Hermes source changes.
const reviewedKeys: ReadonlySet<string> = new Set<string>([
  // HermesManagementPage: unofficial product notice.
  "f9a992e0c676572c",
]);
const isCatalog = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === "string" || Array.isArray(entry));

export function onlyReviewedKeys(before: unknown, after: unknown, keys = reviewedKeys) {
  if (!isCatalog(before) || !isCatalog(after)) return false;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(
    (key) =>
      keys.has(key) ||
      (Object.hasOwn(before, key) &&
        Object.hasOwn(after, key) &&
        NodeUtil.isDeepStrictEqual(before[key], after[key])),
  );
}

function reviewedTranslation(path: string) {
  if (!path.startsWith("apps/web/src/i18n/translations/")) return true;
  const base = "881f7225e6b7374a3c8d0df272fb0c024be5a6ad";
  try {
    const read = (revision: string): unknown =>
      JSON.parse(
        NodeChildProcess.execFileSync("git", ["show", revision + ":" + path], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 16 * 1024 * 1024,
        }),
      );
    return onlyReviewedKeys(read(base), read("HEAD"));
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const input = NodeFS.readFileSync(0, "utf8");
  // Git -z always terminates the last filename. A truncated comparison cannot pass.
  const paths = input.endsWith("\0") ? input.slice(0, -1).split("\0") : [];
  const result = summarize(paths);
  const invalidTranslations =
    result.status === "PASS" ? paths.filter((path) => !reviewedTranslation(path)).length : 0;
  const status = result.status === "PASS" && !invalidTranslations ? "PASS" : "FAIL";
  // Keep rejected filenames out of job logs and artifacts.
  const summary = {
    name: result.name,
    files: result.files,
    status,
    refused: result.refused.length + invalidTranslations,
  };
  const output = JSON.stringify(summary, null, 2) + "\n";
  NodeFS.writeFileSync(process.argv[2] ?? "boundaries-summary.json", output);
  process.stdout.write(output);
  process.exitCode = summary.status === "PASS" ? 0 : 1;
}
