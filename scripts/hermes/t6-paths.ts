// oxlint-disable effecttsgo/node-builtin-import -- Runs before dependencies are installed.
import * as NodeFS from "node:fs";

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

if (import.meta.main) {
  const input = NodeFS.readFileSync(0, "utf8");
  // Git -z always terminates the last filename. A truncated comparison cannot pass.
  const summary = summarize(input.endsWith("\0") ? input.slice(0, -1).split("\0") : []);
  const output = JSON.stringify(summary, null, 2) + "\n";
  NodeFS.writeFileSync(process.argv[2] ?? "boundaries-summary.json", output);
  process.stdout.write(output);
  process.exitCode = summary.status === "PASS" ? 0 : 1;
}
