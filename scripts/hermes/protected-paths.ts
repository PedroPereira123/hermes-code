// oxlint-disable effecttsgo/node-builtin-import -- A small check that runs before anything is installed.
// Refuses a T5 candidate that touches a path that T5 has to leave as T4 delivered it. Reads the
// changed paths from standard input, separated by a null character.
import * as NodeFS from "node:fs";

const PROTECTED: Readonly<Record<string, RegExp>> = {
  "orchestration, sessions, MCP, and T3 migrations":
    /^apps\/server\/src\/(?:orchestration-v2|auth|mcp)\/|^apps\/server\/src\/persistence\/Migrations\.ts$/,
  "other clients": /^apps\/(?:mobile|desktop)\//,
  "earlier workflows": /^\.github\/(?!workflows\/t5-validation\.yml$)/,
  "earlier mutation catalogs": /^scripts\/hermes\/(?:t[1-4]-mutations\.json|mutation-runner\.)/,
  "golden suites":
    /^packages\/hermes-core\/test\/(?:domain|operations-v021|sync-v021|v03-context)\.test\.ts$/,
  "standalone Hermes": /^(?:dist|server)\//,
  lockfile: /^pnpm-lock\.yaml$/,
};

export const refusedPaths = (paths: ReadonlyArray<string>) =>
  paths.flatMap((path) =>
    Object.entries(PROTECTED)
      .filter(([, pattern]) => pattern.test(path))
      .map(([rule]) => ({ path, rule })),
  );

if (import.meta.main) {
  const paths = NodeFS.readFileSync(0, "utf8").split("\0").filter(Boolean);
  const refused = refusedPaths(paths);
  // No change at all means that the comparison did not see the candidate.
  const status = paths.length > 0 && refused.length === 0 ? "PASS" : "FAIL";
  const summary = { name: "boundaries", status, files: paths.length, refused };
  NodeFS.writeFileSync(
    process.argv[2] ?? "boundaries-summary.json",
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exitCode = status === "PASS" ? 0 : 1;
}
