import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  branchPackage,
  documentDelta,
  type BranchNote,
  type BranchPackageInput,
} from "../src/branchMemory.ts";

describe("branch context v0.3", () => {
  it("mudanças documentais expõem metadados e seções com dados das versões", () => {
    const before = {
      id: "ADR-1",
      body: "# ADR\n## Motivo\nAnterior\n## Obsoleta\nX",
      metadata: { status: "proposed" },
    };
    const after = {
      id: "ADR-1",
      body: "# ADR\n## Motivo\nAtual\n## Nova\nY",
      metadata: { status: "accepted" },
    };
    NodeAssert.deepEqual(documentDelta(before, after), {
      id: "ADR-1",
      metadata: [{ key: "status", before: "proposed", after: "accepted" }],
      sections: [
        { key: "Motivo", change: "modificada" },
        { key: "Nova", change: "adicionada" },
        { key: "Obsoleta", change: "removida" },
      ],
    });
  });

  it("handoff exporta somente documentos selecionados da revisão confirmada", () => {
    const commit = "a".repeat(40);
    const note: BranchNote = {
      path: "vault/a.md",
      title: "A",
      id: "A",
      content: "Texto commitado",
      source: "git",
      commit,
      strategic: [],
      issues: [],
    };
    const local = {
      ...note,
      path: "vault/local.md",
      source: "worktree",
      content: "Texto confidencial local",
    };
    const { markdown, manifest } = branchPackage({
      project: "atlas",
      ref: "main",
      commit,
      profile: "handoff",
      documents: [note, local],
    });
    NodeAssert.match(markdown, /Texto commitado/);
    NodeAssert.doesNotMatch(markdown, /Texto confidencial local/);
    NodeAssert.equal(manifest.documents[0]?.commit, commit);
    NodeAssert.equal(manifest.omitted[0]?.path, "vault/local.md");
  });

  it("relatório inclui somente o diff da comparação selecionada e declara a proveniência", () => {
    const from = "a".repeat(40);
    const to = "b".repeat(40);
    const input: BranchPackageInput = {
      project: "atlas",
      ref: "main",
      commit: to,
      profile: "merge",
      comparison: {
        from,
        right: to,
        mode: "snapshot",
        ahead: 1,
        behind: 0,
        changes: [],
        exclusive: {
          total: 1,
          hasMore: false,
          commits: [{ commit: to, subject: "Checkpoint de teste" }],
        },
      },
      includeCommits: true,
    };
    const selectedDiff = {
      from,
      to,
      change: { path: "vault/NOTE.md" },
      patch: "+linha adicionada",
    };
    const valid = branchPackage({ ...input, selectedDiff });
    NodeAssert.equal(valid.manifest.commits[0]?.commit, to);
    NodeAssert.equal(valid.manifest.diff?.path, "vault/NOTE.md");
    NodeAssert.equal(valid.json.diff?.patch, "+linha adicionada");
    const mismatched = branchPackage({ ...input, selectedDiff: { ...selectedDiff, to: from } });
    NodeAssert.equal(mismatched.manifest.diff, null);
  });
});
