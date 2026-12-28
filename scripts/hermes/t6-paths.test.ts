import { describe, expect, it } from "vite-plus/test";

import { onlyReviewedKeys, refusedPaths, summarize } from "./t6-paths.ts";

describe("T6 matrix §8.1", () => {
  it.each([
    "apps/desktop/src/main.ts",
    "scripts/build-desktop-artifact.test.ts",
    "scripts/lib/icon-export.ts",
    "assets/hermes/icon.ico",
    "apps/server/src/httpCors.ts",
    "packages/shared/src/codexAuthHandoff.test.ts",
    "packages/shared/src/remote.ts",
    "apps/server/src/auth/EnvironmentAuth.test.ts",
    "apps/server/src/ws.test.ts",
    "apps/web/src/components/desktop/DesktopWebLinkCoordinator.browser.test.tsx",
    "apps/server/src/preview/ServerBrowser.test.ts",
    "apps/server/src/hermes/db.ts",
    "packages/hermes-core/src/model.ts",
    "packages/hermes-core/test/model.test.ts",
    "packages/contracts/src/hermesRpc.test.ts",
    "apps/web/src/hermes/Panel.tsx",
    "apps/web/src/i18n/translations/pt-BR.json",
    ".github/workflows/t6-validation.yml",
    "scripts/hermes/t6-paths.ts",
    "docs/internals/20_hermes-package.md",
    "docs/README.md",
  ])("admits the reviewed surface %s", (file) => {
    expect(refusedPaths([file])).toEqual([]);
  });

  it.each([
    "README.md",
    "dist/domain/ops.mjs",
    "apps/mobile/src/app.ts",
    "apps/mobile-nitro/src/app.ts",
    "apps/server/src/auth/EnvironmentAuth.ts",
    "apps/server/src/auth/EnvironmentAuth.test.ts.bak",
    "apps/server/src/orchestration-v2/index.ts",
    "apps/server/src/mcp/tools.ts",
    "apps/server/src/persistence/Migrations.ts",
    "apps/server/src/ws.ts",
    "apps/server/src/preview/ServerBrowserPage.ts",
    "apps/server/src/hermesOther/file.ts",
    "apps/web/src/i18n/translations/sub/en.json",
    "packages/shared/src/oauth.ts",
    "packages/contracts/src/hermesDomain.test.ts",
    ".github/workflows/t5-validation.yml",
    ".github/actions/setup-ci-deps/action.yml",
    "pnpm-lock.yaml",
    "scripts/update-release-package-versions.ts",
    "scripts/hermes/protected-paths.ts",
    "scripts/hermes/mutation-catalogs.test.ts",
    "scripts/hermes/mutation-runner.mjs",
    "scripts/hermes/t6-dir/other.ts",
    ...[2, 3, 4, 5].map((n) => "scripts/hermes/t" + n + "-mutations.json"),
    ...["domain", "operations-v021", "sync-v021", "v03-context"].map(
      (name) => "packages/hermes-core/test/" + name + ".test.ts",
    ),
    "apps/desktop/../mobile/app.ts",
    "apps/desktop/./app.ts",
    "assets/hermes//app.png",
    "apps/desktop/src\\x.ts",
    "apps/desktop/file\n.ts",
    "apps/desktop/file:stream",
    "apps/desktop/",
  ])("rejects %s even alongside an allowed file", (file) => {
    const result = summarize(["docs/README.md", file]);
    expect(result.status).toBe("FAIL");
    expect(result.refused.map((entry) => entry.path)).toEqual([file]);
  });

  it("fails closed on an empty comparison", () => {
    expect(summarize([]).status).toBe("FAIL");
    expect(summarize(["scripts/hermes/t6-paths.ts"])).toEqual({
      name: "boundaries",
      files: 1,
      status: "PASS",
      refused: [],
    });
  });
});

describe("generated translation IDs", () => {
  const reviewed = new Set(["hermes"]);
  const base = { shared: "before", hermes: "old" };
  it("permits only reviewed Hermes keys to change", () => {
    expect(onlyReviewedKeys(base, { ...base, hermes: "new" }, reviewed)).toBe(true);
    expect(onlyReviewedKeys(base, { ...base, shared: "new" }, reviewed)).toBe(false);
    expect(onlyReviewedKeys(base, { ...base, extra: "new" }, reviewed)).toBe(false);
    expect(onlyReviewedKeys(base, { hermes: "new" }, reviewed)).toBe(false);
  });

  it("compares structured GT values by content", () => {
    const before = { shared: ["Thread on ", [1]] };
    expect(onlyReviewedKeys(before, { shared: ["Thread on ", [1]] })).toBe(true);
    expect(onlyReviewedKeys(before, { shared: ["Thread on ", [2]] })).toBe(false);
  });

  it("fails closed by default and on malformed catalogs", () => {
    expect(onlyReviewedKeys(base, base)).toBe(true);
    expect(onlyReviewedKeys(base, { ...base, hermes: "new" })).toBe(false);
    expect(onlyReviewedKeys(base, { ...base, hermes: 1 }, reviewed)).toBe(false);
    expect(onlyReviewedKeys([], {})).toBe(false);
    expect(onlyReviewedKeys(null, {})).toBe(false);
  });
});
