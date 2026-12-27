// oxlint-disable effecttsgo/node-builtin-import -- These tests prove what happens to real files on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { HIDDEN_NAME } from "@t3tools/hermes-core/sources";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

import { SECRETS, fingerprint, sha256, temporaryDirectory } from "./HermesTestSupport.ts";
import { SOURCE_LIMITS, SYNTHETIC_MARKER, makeSourceReader } from "./hermesSourceReader.ts";

const isWindows = NodePath.sep === "\\";
const NOTES = { vault: "Vault", scope: ["Notas"] };

/** Writes synthetic files, and returns the root that holds the vault. */
const makeVault = Effect.fn("makeVault")(function* (
  files: Record<string, string | Buffer> = { "Notas/a.md": "# A\n" },
  marker: string | null = JSON.stringify({ synthetic: true }),
) {
  const root = yield* temporaryDirectory;
  const vault = NodePath.join(root, "Vault");
  NodeFS.mkdirSync(vault);
  if (marker !== null) NodeFS.writeFileSync(NodePath.join(vault, SYNTHETIC_MARKER), marker);
  for (const [path, content] of Object.entries(files)) {
    const file = NodePath.join(vault, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, content);
  }
  return { root, vault };
});

const available = (reading: ReturnType<ReturnType<typeof makeSourceReader>>) => {
  if (reading.status !== "available") return expect.unreachable(`unavailable: ${reading.reason}`);
  return {
    files: reading.files.map(({ path }) => path),
    omissions: reading.omissions.map(({ path, reason }) => [path, reason]),
  };
};

/** The module object behind the named exports, which are read-only until they are synced. */
const nodeFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
const real = {
  closeSync: NodeFS.closeSync,
  openSync: NodeFS.openSync,
  readSync: NodeFS.readSync,
  readdirSync: NodeFS.readdirSync,
  lstatSync: NodeFS.lstatSync,
};
const spyOpen = (work: typeof NodeFS.openSync = real.openSync) => {
  const spy = vi.spyOn(nodeFs, "openSync").mockImplementation(work);
  NodeModule.syncBuiltinESMExports();
  return spy;
};
const spyRead = (work: typeof NodeFS.readSync) => {
  vi.spyOn(nodeFs, "readSync").mockImplementation(work);
  NodeModule.syncBuiltinESMExports();
};
/** Runs `before` and `after` around the listing of `folder`, and tells what was listed. */
const spyList = (folder: string, before: () => void, after: () => void = () => {}) => {
  const spy = vi.spyOn(nodeFs, "readdirSync").mockImplementation(((path: string) => {
    if (path === folder) before();
    const names = real.readdirSync(path);
    if (path === folder) after();
    return names;
  }) as unknown as typeof NodeFS.readdirSync);
  NodeModule.syncBuiltinESMExports();
  return spy;
};
/** Fails to look at `target` with `code`, from the look number `from` to `to`. */
const failLook = (target: string, code: string, from = 1, to = Infinity) => {
  let looks = 0;
  vi.spyOn(nodeFs, "lstatSync").mockImplementation(((path: string, options: object) => {
    if (path === target) looks += 1;
    if (path === target && looks >= from && looks <= to)
      throw Object.assign(new Error(code), { code });
    return real.lstatSync(path, options);
  }) as unknown as typeof NodeFS.lstatSync);
  NodeModule.syncBuiltinESMExports();
};
/** A folder next to the vault that no one authorized. */
const makeOutside = (root: string, files: Record<string, string>): string => {
  const outside = NodePath.join(root, "Fora");
  for (const [path, content] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(outside, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(outside, path), content);
  }
  return outside;
};

afterEach(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
});

describe("BY-09 an authorized read", () => {
  it.effect(
    "returns the path, the digest, and the size, never the content, and writes nothing",
    () =>
      Effect.gen(function* () {
        const { root, vault } = yield* makeVault({
          "Notas/a.md": "# Conteúdo sintético\n",
          "Notas/Sub pasta/b.MD": "",
          "Fora/c.md": "fora do escopo",
        });
        const before = fingerprint(root);
        const reading = makeSourceReader(root)(NOTES);
        expect(reading).toEqual({
          status: "available",
          files: [
            {
              path: "Notas/Sub pasta/b.MD",
              bytes: 0,
              sha256: sha256(NodePath.join(vault, "Notas/Sub pasta/b.MD")),
            },
            { path: "Notas/a.md", bytes: 23, sha256: sha256(NodePath.join(vault, "Notas/a.md")) },
          ],
          omissions: [],
          gone: [],
        });
        expect(JSON.stringify(reading)).not.toContain("Conteúdo sintético");
        expect(JSON.stringify(reading)).not.toContain(NodePath.basename(root));
        expect(fingerprint(root)).toEqual(before);
      }),
  );

  it.effect("reads one file when the scope names it, and only it", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({ "Notas/a.md": "a", "Notas/b.md": "b" });
      const reading = makeSourceReader(root)({ vault: "Vault", scope: ["Notas/b.md"] });
      expect(available(reading)).toEqual({ files: ["Notas/b.md"], omissions: [] });
    }),
  );

  it.effect("opens every file for reading only", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault();
      const open = spyOpen();
      expect(available(makeSourceReader(root)(NOTES)).files).toEqual(["Notas/a.md"]);
      const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = NodeFS.constants;
      for (const [, flags] of open.mock.calls) {
        expect(Number(flags) & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)).toBe(0);
      }
    }),
  );
});

describe("BY-09 a source that may not be read", () => {
  it.effect("is unavailable without a root, or with a relative one", () =>
    Effect.sync(() => {
      for (const root of [undefined, "", "vaults", "./vaults"]) {
        expect(makeSourceReader(root)(NOTES)).toEqual({
          status: "unavailable",
          reason: "source_root_not_configured",
        });
      }
    }),
  );

  it.effect.each([
    ["no marker", null],
    ["an empty marker", ""],
    ["a marker that is not JSON", "synthetic: true"],
    ["a marker that says no", '{"synthetic":false}'],
    ["a marker with a text", '{"synthetic":"true"}'],
    ["a marker in a list", '[{"synthetic":true}]'],
    ["a marker over the limit", `{"synthetic":true,"x":"${"x".repeat(5000)}"}`],
  ] as const)("BY-10 refuses a vault with %s, so no real vault is read", ([, marker]) =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({ "Notas/a.md": "a" }, marker);
      expect(makeSourceReader(root)(NOTES)).toEqual({
        status: "unavailable",
        reason: "not_synthetic",
      });
    }),
  );

  it.effect("is unavailable when the vault, or the root, is gone", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault();
      const gone = { status: "unavailable", reason: "not_found" };
      expect(makeSourceReader(root)({ ...NOTES, vault: "Outro" })).toEqual(gone);
      expect(makeSourceReader(NodePath.join(root, "nada"))(NOTES)).toEqual(gone);
      NodeFS.writeFileSync(NodePath.join(root, "Arquivo"), "x");
      expect(makeSourceReader(root)({ ...NOTES, vault: "Arquivo" })).toEqual({
        status: "unavailable",
        reason: "not_directory",
      });
    }),
  );

  it.effect.each(["..", ".", "a/b", "a\\b", "C:", "", "nul", ".oculto", HIDDEN_NAME])(
    "refuses the vault name %j without touching the disk",
    (vault) =>
      Effect.gen(function* () {
        const { root } = yield* makeVault();
        const open = spyOpen();
        expect(makeSourceReader(root)({ ...NOTES, vault })).toEqual({
          status: "unavailable",
          reason: "unsafe_path",
        });
        expect(open).not.toHaveBeenCalled();
      }),
  );

  it.effect.each(["../Fora", "Notas/../../Fora", "/Notas", "C:/Notas", "Notas\\a", ".git", ""])(
    "refuses the scope %j without touching the disk",
    (path) =>
      Effect.gen(function* () {
        const { root } = yield* makeVault();
        const open = spyOpen();
        expect(makeSourceReader(root)({ vault: "Vault", scope: ["Notas", path] })).toEqual({
          status: "unavailable",
          reason: "unsafe_path",
        });
        expect(open).not.toHaveBeenCalled();
      }),
  );
});

describe("BY-09 what cannot be served is declared", () => {
  it.effect(
    "declares a scope that is gone, another type, a hidden item, and bytes that are not text",
    () =>
      Effect.gen(function* () {
        const { root } = yield* makeVault({
          "Notas/a.md": "a",
          "Notas/.obsidian/x.md": "x",
          "Notas/foto.png": "x",
          "Notas/binario.md": Buffer.from([0xff, 0xfe, 0x41]),
          "Notas/nulo.md": "a\0b",
        });
        const reading = makeSourceReader(root)({ vault: "Vault", scope: ["Notas", "Ausente"] });
        expect(available(reading)).toEqual({
          files: ["Notas/a.md"],
          omissions: [
            ["Ausente", "not_found"],
            ["Notas/.obsidian", "hidden_entry"],
            ["Notas/binario.md", "not_utf8_text"],
            ["Notas/foto.png", "unsupported_type"],
            ["Notas/nulo.md", "not_utf8_text"],
          ],
        });
      }),
  );

  it.effect("BY-10 leaves out a file with a credential, and names only the pattern", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({
        "Notas/a.md": `chave ${SECRETS.github}`,
        [`Notas/${SECRETS.github}.md`]: "limpo",
        [`Notas/${SECRETS.github}/b.md`]: "limpo",
      });
      const reading = makeSourceReader(root)(NOTES);
      expect(available(reading)).toEqual({
        files: [],
        omissions: [
          ["Notas/a.md", "residual_secret: provider_token"],
          [`Notas/${HIDDEN_NAME}`, "unsafe_path"],
        ],
      });
      const text = JSON.stringify(reading);
      expect(text).not.toContain(SECRETS.github);
      expect(text).not.toContain(sha256(NodePath.join(vault, "Notas/a.md")));
    }),
  );

  it.effect("BY-10 hides a name with a credential next to a word, and counts each hidden one", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({
        [`Notas/ata_${SECRETS.github}_copia.md`]: "limpo",
        [`Notas/ata_${SECRETS.github}.txt`]: "limpo",
        [`Notas/${HIDDEN_NAME}`]: "um nome real igual à marca",
        "Notas/Sub/a.md": "limpo",
      });
      const reading = makeSourceReader(root)(NOTES);
      expect(reading).toMatchObject({
        files: [{ path: "Notas/Sub/a.md" }],
        omissions: [{ path: `Notas/${HIDDEN_NAME}`, reason: "unsafe_path", count: 3 }],
      });
      expect(JSON.stringify(reading)).not.toContain(SECRETS.github);
    }),
  );

  it.effect("does not follow a folder that leads out of the vault", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a" });
      const outside = NodePath.join(root, "Fora");
      NodeFS.mkdirSync(outside);
      NodeFS.writeFileSync(NodePath.join(outside, "privado.md"), "privado");
      NodeFS.symlinkSync(outside, NodePath.join(vault, "Notas", "elo"), "junction");
      NodeFS.symlinkSync(outside, NodePath.join(vault, "Atalho"), "junction");
      NodeFS.symlinkSync(vault, NodePath.join(root, "Outro"), "junction");
      const read = makeSourceReader(root);
      const open = spyOpen();
      const list = spyList(outside, () => {});
      expect(available(read({ vault: "Vault", scope: ["Notas", "Atalho/privado.md"] }))).toEqual({
        files: ["Notas/a.md"],
        omissions: [
          ["Atalho/privado.md", "path_mismatch"],
          ["Notas/elo", "path_mismatch"],
        ],
      });
      // A name beyond a link gets the same answer whether or not anything has it.
      for (const name of ["privado.md", "nada.md", "nada/x.md", "nada"]) {
        expect(available(read({ vault: "Vault", scope: [`Atalho/${name}`] })).omissions).toEqual([
          [`Atalho/${name}`, "path_mismatch"],
        ]);
      }
      for (const [path] of [...open.mock.calls, ...list.mock.calls]) {
        const inner = NodePath.relative(root, String(path));
        expect(inner).not.toMatch(/^Fora|Atalho|\belo\b/);
      }
      expect(read({ ...NOTES, vault: "Outro" })).toEqual({
        status: "unavailable",
        reason: "path_mismatch",
      });
    }),
  );

  it.effect.skipIf(isWindows)("does not follow a file link, and does not wait for a pipe", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a", "Fora.md": "privado" });
      NodeFS.symlinkSync(NodePath.join(vault, "Fora.md"), NodePath.join(vault, "Notas", "b.md"));
      const socket = NodeNet.createServer();
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            socket.listen(NodePath.join(vault, "Notas", "c.md"), resolve);
          }),
      );
      const reading = available(makeSourceReader(root)(NOTES));
      yield* Effect.promise(() => new Promise((resolve) => socket.close(resolve)));
      expect(reading).toEqual({
        files: ["Notas/a.md"],
        omissions: [
          ["Notas/b.md", "path_mismatch"],
          ["Notas/c.md", "unsupported_type"],
        ],
      });
    }),
  );

  it.effect("leaves out a file that has another name outside the control of the vault", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a" });
      NodeFS.writeFileSync(NodePath.join(root, "privado.md"), "privado");
      NodeFS.linkSync(NodePath.join(root, "privado.md"), NodePath.join(vault, "Notas", "b.md"));
      expect(available(makeSourceReader(root)(NOTES))).toEqual({
        files: ["Notas/a.md"],
        omissions: [["Notas/b.md", "hard_link"]],
      });
    }),
  );

  it.effect("leaves out a file that changes while it is read", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "antes" });
      const file = NodePath.join(vault, "Notas", "a.md");
      spyRead(((...args: Parameters<typeof NodeFS.readSync>) => {
        const length = real.readSync(...args);
        NodeFS.appendFileSync(file, "x");
        return length;
      }) as typeof NodeFS.readSync);
      expect(available(makeSourceReader(root)(NOTES))).toEqual({
        files: [],
        omissions: [["Notas/a.md", "changed_during_read"]],
      });
    }),
  );

  it.effect("leaves out a file that is swapped between the check and the opening", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "antes" });
      const file = NodePath.join(vault, "Notas", "a.md");
      spyOpen((path, ...rest) => {
        if (path === file) {
          NodeFS.renameSync(file, `${file}.old`);
          NodeFS.writeFileSync(file, "troca");
        }
        return real.openSync(path, ...rest);
      });
      const contents: Array<string> = [];
      spyRead(((...args: Parameters<typeof NodeFS.readSync>) => {
        const length = real.readSync(...args);
        contents.push((args[1] as Buffer).toString("utf8"));
        return length;
      }) as typeof NodeFS.readSync);
      expect(available(makeSourceReader(root)({ ...NOTES, scope: ["Notas/a.md"] }))).toEqual({
        files: [],
        omissions: [["Notas/a.md", "changed_during_read"]],
      });
      // The file that took its place is not even read.
      expect(contents.join()).toContain("synthetic");
      expect(contents.join()).not.toContain("troca");
    }),
  );

  it.effect("tells nothing of a folder that is swapped while it is listed, even if put back", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({
        "Notas/a.md": "a",
        "Notas/Sub/b.md": "b",
        "Outra/c.md": "c",
      });
      const outside = makeOutside(root, { "plano-privado.md": "privado" });
      const folder = NodePath.join(vault, "Notas", "Sub");
      const swap = () => {
        NodeFS.renameSync(folder, `${folder}.old`);
        NodeFS.symlinkSync(outside, folder, "junction");
      };
      const restore = () => {
        NodeFS.rmSync(folder);
        NodeFS.renameSync(`${folder}.old`, folder);
      };
      const read = makeSourceReader(root);
      spyList(folder, swap, restore);
      const reading = read({ vault: "Vault", scope: ["Notas", "Outra"] });
      expect(available(reading)).toEqual({
        files: ["Outra/c.md"],
        omissions: [["Notas", "changed_during_read"]],
      });
      expect(JSON.stringify(reading)).not.toContain("plano-privado");
      expect(available(read({ vault: "Vault", scope: ["Notas/Sub", "Outra"] }))).toEqual({
        files: ["Outra/c.md"],
        omissions: [["Notas/Sub", "changed_during_read"]],
      });
    }),
  );

  it.effect("tells nothing of a folder that gets a new file while it is listed", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a", "Notas/Sub/b.md": "b" });
      const folder = NodePath.join(vault, "Notas", "Sub");
      spyList(
        folder,
        () => {},
        () => NodeFS.writeFileSync(NodePath.join(folder, "novo.md"), "novo"),
      );
      expect(available(makeSourceReader(root)(NOTES))).toEqual({
        files: ["Notas/a.md"],
        omissions: [["Notas/Sub", "changed_during_read"]],
      });
    }),
  );

  it.effect("is unavailable when the vault is swapped after its marker was read", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a" });
      const outside = makeOutside(root, { "Notas/plano-privado.md": "privado" });
      let swapped = false;
      const swap = () => {
        NodeFS.renameSync(vault, `${vault}.old`);
        NodeFS.renameSync(outside, vault);
        swapped = true;
      };
      const restore = () => {
        NodeFS.renameSync(vault, outside);
        NodeFS.renameSync(`${vault}.old`, vault);
      };
      spyList(NodePath.join(vault, "Notas"), swap, restore);
      const gone = { status: "unavailable", reason: "changed_during_read" };
      expect(makeSourceReader(root)(NOTES)).toEqual(gone);
      expect(swapped).toBe(true);
      expect(NodeFS.existsSync(outside)).toBe(true);
      // The same, before anything but the marker was looked at.
      vi.restoreAllMocks();
      spyOpen((path, ...rest) => {
        const file = real.openSync(path, ...rest);
        if (String(path).endsWith(SYNTHETIC_MARKER)) {
          const content = real.readSync;
          spyRead(((...args: Parameters<typeof NodeFS.readSync>) => {
            const length = content(...args);
            if (length === 0) NodeFS.writeFileSync(NodePath.join(vault, "novo.md"), "novo");
            return length;
          }) as typeof NodeFS.readSync);
        }
        return file;
      });
      expect(makeSourceReader(root)(NOTES)).toEqual(gone);
    }),
  );

  it.effect("is unavailable when the marker itself changes, although its folder does not", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a" });
      const marker = NodePath.join(vault, SYNTHETIC_MARKER);
      spyList(NodePath.join(vault, "Notas"), () => {
        NodeFS.writeFileSync(marker, JSON.stringify({ synthetic: false }));
      });
      expect(makeSourceReader(root)(NOTES)).toEqual({
        status: "unavailable",
        reason: "changed_during_read",
      });
    }),
  );
});

describe("BY-09 a disk that fails is not a file that is gone", () => {
  it.effect("tells a failure from an absence at every level", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a", "Notas/Sub/b.md": "b" });
      const realRoot = NodeFS.realpathSync.native(root);
      const at = (...path: Array<string>) => NodePath.join(realRoot, "Vault", ...path);
      const read = () => makeSourceReader(root)(NOTES);
      for (const top of [realRoot, at(), at(SYNTHETIC_MARKER)]) {
        for (const code of ["EIO", "EACCES"]) {
          failLook(top, code);
          expect(read()).toEqual({ status: "unavailable", reason: "read_failed" });
          vi.restoreAllMocks();
        }
        failLook(top, "EIO", 1, 1);
        expect(read()).toEqual({ status: "unavailable", reason: "read_failed" });
        vi.restoreAllMocks();
        // The same when it only fails at the end, where nothing can be proved any more.
        spyList(at("Notas"), () => failLook(top, "EIO"));
        expect(read()).toEqual({ status: "unavailable", reason: "read_failed" });
        vi.restoreAllMocks();
      }
      failLook(at("Notas"), "EIO");
      expect(available(read())).toEqual({ files: [], omissions: [["Notas", "read_failed"]] });
      vi.restoreAllMocks();
      failLook(at("Notas", "Sub"), "EIO");
      expect(available(read())).toEqual({
        files: ["Notas/a.md"],
        omissions: [["Notas/Sub", "read_failed"]],
      });
      vi.restoreAllMocks();
      for (const from of [1, 2, 3]) {
        failLook(at("Notas", "a.md"), "EIO", from);
        expect(available(read())).toEqual({
          files: ["Notas/Sub/b.md"],
          omissions: [["Notas/a.md", "read_failed"]],
        });
        vi.restoreAllMocks();
      }
      failLook(at("Notas", "a.md"), "ENOENT");
      expect(available(read()).omissions).toEqual([["Notas/a.md", "not_found"]]);
      expect(vault.length).toBeGreaterThan(0);
    }),
  );
});

describe("BY-09 a file that cannot be closed", () => {
  it.effect("leaves out that file alone, and closes every other one", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({ "Notas/a.md": "a", "Notas/b.md": "b" });
      const failClose = (name: string) => {
        const failing = new Set<number>();
        const left = new Set<number>();
        spyOpen((path, ...rest) => {
          const file = real.openSync(path, ...rest);
          left.add(file);
          if (String(path).endsWith(name)) failing.add(file);
          return file;
        });
        vi.spyOn(nodeFs, "closeSync").mockImplementation((file) => {
          real.closeSync(file);
          left.delete(file);
          if (failing.delete(file)) throw Object.assign(new Error("EIO"), { code: "EIO" });
        });
        NodeModule.syncBuiltinESMExports();
        return left;
      };
      const left = failClose("a.md");
      expect(available(makeSourceReader(root)(NOTES))).toEqual({
        files: ["Notas/b.md"],
        omissions: [["Notas/a.md", "read_failed"]],
      });
      expect(left.size).toBe(0);
      vi.restoreAllMocks();
      failClose(SYNTHETIC_MARKER);
      expect(makeSourceReader(root)(NOTES)).toEqual({
        status: "unavailable",
        reason: "read_failed",
      });
    }),
  );
});

describe("BY-09 what was seen before and is gone", () => {
  const goneOf = (reading: ReturnType<ReturnType<typeof makeSourceReader>>) =>
    reading.status === "available" ? reading.gone : expect.unreachable(reading.reason);

  it.effect("tells it from what a limit left unread, by the names of each listed folder", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({
        "Notas/a.md": "a",
        "Notas/x/b.md": "b",
        "Notas/y": "agora é um arquivo",
        "Outra/c.md": "c",
      });
      const known = [
        "Notas/a.md",
        "Notas/antes.md",
        "Notas/x/b.md",
        "Notas/x/antes.md",
        "Notas/y/antes.md",
        "Notas/z/w/antes.md",
        "Outra/antes.md",
      ];
      const scope = ["Notas", "Outra"];
      const cut = makeSourceReader(root, { ...SOURCE_LIMITS, items: 2 });
      // The limit stops at the folder "x", which was not listed, and long before "Outra".
      expect(goneOf(cut({ vault: "Vault", scope, known }))).toEqual([
        "Notas/antes.md",
        "Notas/z/w/antes.md",
      ]);
      expect(goneOf(makeSourceReader(root)({ vault: "Vault", scope, known }))).toEqual([
        "Notas/antes.md",
        "Notas/x/antes.md",
        "Notas/y/antes.md",
        "Notas/z/w/antes.md",
        "Outra/antes.md",
      ]);
      expect(goneOf(makeSourceReader(root)({ vault: "Vault", scope }))).toEqual([]);
    }),
  );

  it.effect("tells nothing about a folder that changed while it was listed", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "a", "Notas/x/b.md": "b" });
      const folder = NodePath.join(vault, "Notas", "x");
      spyList(
        folder,
        () => {},
        () => NodeFS.writeFileSync(NodePath.join(folder, "antes.md"), "voltou"),
      );
      const known = ["Notas/x/antes.md", "Notas/antes.md"];
      expect(goneOf(makeSourceReader(root)({ ...NOTES, known }))).toEqual(["Notas/antes.md"]);
    }),
  );
});

describe("BY-09 limits", () => {
  const limited = (change: Partial<typeof SOURCE_LIMITS> | Record<string, number>) => ({
    ...SOURCE_LIMITS,
    ...change,
  });

  it.effect("declares what lies beyond the size of a file, the total, and the depth", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({
        "Notas/a.md": "123456",
        "Notas/b.md": "1234",
        "Notas/c.md": "1234",
        "Notas/d/e/f.md": "1",
      });
      const read = makeSourceReader(root, limited({ fileBytes: 5, totalBytes: 6, depth: 2 }));
      expect(available(read(NOTES))).toEqual({
        files: ["Notas/b.md"],
        omissions: [
          ["Notas/a.md", "too_large"],
          ["Notas/c.md", "limit_bytes"],
          ["Notas/d", "limit_depth"],
        ],
      });
    }),
  );

  it.effect("applies the limits to a file that grew between the first look and the opening", () =>
    Effect.gen(function* () {
      const { root, vault } = yield* makeVault({ "Notas/a.md": "1", "Notas/b.md": "1" });
      const grow = (name: string, size: number) => {
        spyOpen((path, ...rest) => {
          if (String(path).endsWith(name)) {
            NodeFS.writeFileSync(NodePath.join(vault, "Notas", name), "x".repeat(size));
          }
          return real.openSync(path, ...rest);
        });
      };
      const sizes: Array<number> = [];
      spyRead(((...args: Parameters<typeof NodeFS.readSync>) => {
        sizes.push((args[1] as Buffer).length);
        return real.readSync(...args);
      }) as typeof NodeFS.readSync);
      const read = makeSourceReader(root, limited({ fileBytes: 50, totalBytes: 40 }));
      grow("a.md", 51);
      expect(available(read(NOTES)).omissions).toEqual([["Notas/a.md", "too_large"]]);
      NodeFS.writeFileSync(NodePath.join(vault, "Notas", "a.md"), "1");
      grow("b.md", 40);
      expect(available(read(NOTES)).omissions).toEqual([["Notas/b.md", "limit_bytes"]]);
      // Nothing over a limit was ever given room in memory. The marker has a limit of its own.
      expect(Math.max(...sizes)).toBeLessThan(40);
    }),
  );

  it.effect(
    "stops at the limit of items, hidden ones included, and says so for every scope left",
    () =>
      Effect.gen(function* () {
        const { root } = yield* makeVault({
          "Notas/.a": "x",
          "Notas/.b": "x",
          "Notas/c.md": "x",
          "Outra/d.md": "x",
        });
        const read = makeSourceReader(root, limited({ items: 3 }));
        expect(available(read({ vault: "Vault", scope: ["Notas", "Outra"] }))).toEqual({
          files: [],
          omissions: [
            ["Notas/.a", "hidden_entry"],
            ["Notas/.b", "hidden_entry"],
            ["Notas", "limit_files"],
            ["Outra", "limit_files"],
          ],
        });
      }),
  );

  it.effect("declares the whole scope when the limit of items is reached inside a folder", () =>
    Effect.gen(function* () {
      const { root } = yield* makeVault({
        "Notas/a.md": "x",
        "Notas/Sub/b.md": "x",
        "Notas/Sub/c.md": "x",
        "Notas/z.md": "x",
      });
      const read = makeSourceReader(root, limited({ items: 3 }));
      expect(available(read(NOTES))).toEqual({
        files: ["Notas/Sub/b.md"],
        omissions: [["Notas", "limit_files"]],
      });
    }),
  );
});

describe("BY-09 the module itself", () => {
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "hermesSourceReader.ts"),
    "utf8",
  );

  it("imports only the disk, the digest, and the domain", () => {
    const imports = [...source.matchAll(/from "([^"]+)"/g)].map(([, name]) => name);
    expect(imports).toEqual([
      "node:crypto",
      "node:fs",
      "node:path",
      "@t3tools/hermes-core/redact",
      "@t3tools/hermes-core/sources",
    ]);
    expect(source).not.toMatch(/\bimport\(|\brequire\(|\bfetch\(/);
  });

  it("calls only functions of the disk that read", () => {
    const used = [...new Set([...source.matchAll(/NodeFS\.(\w+)[.(]/g)].map(([, name]) => name))];
    expect(used.toSorted()).toEqual([
      "closeSync",
      "constants",
      "fstatSync",
      "lstatSync",
      "openSync",
      "readSync",
      "readdirSync",
      "realpathSync",
    ]);
  });
});
