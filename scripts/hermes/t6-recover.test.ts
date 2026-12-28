// oxlint-disable effecttsgo/node-builtin-import -- Runs the command as an operator does, on real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { openHermesDatabase } from "../../apps/server/src/hermes/HermesSqlite.ts";

const PASSPHRASE = "seis lagartos cruzam a ponte 47";
const RESTORE = ["restore", "--unprotected", "--backup", "bkp-1"];
let home: string;
let stateDir: string;

const recover = (args: ReadonlyArray<string>, passphrase: string | undefined = PASSPHRASE) => {
  const { HERMES_BACKUP_PASSPHRASE: _, ...env } = process.env;
  const { status, stdout, stderr } = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "t6-recover.ts"), ...args],
    {
      encoding: "utf8",
      windowsHide: true,
      env: passphrase === undefined ? env : { ...env, HERMES_BACKUP_PASSPHRASE: passphrase },
    },
  );
  return { status, stdout, stderr, text: stdout + stderr };
};
const contents = () =>
  Object.fromEntries(
    NodeFS.readdirSync(home, { recursive: true, encoding: "utf8" })
      .filter((name) => !name.includes("hermes-owner"))
      .filter((name) => NodeFS.statSync(NodePath.join(home, name)).isFile())
      .map((name) => [name, NodeFS.readFileSync(NodePath.join(home, name)).toString("base64")]),
  );

/** A project with one step, a backup of it, and a name that only the later state has. */
beforeEach(() => {
  home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-recover-"));
  stateDir = NodePath.join(home, "userdata");
  NodeFS.mkdirSync(stateDir);
  NodeFS.writeFileSync(NodePath.join(home, ".hermes-code-home"), "synthetic");
  const kept = [process.env.HERMES_CODE_PACKAGED, process.env.HERMES_BACKUP_PASSPHRASE];
  Object.assign(process.env, { HERMES_CODE_PACKAGED: "1", HERMES_BACKUP_PASSPHRASE: PASSPHRASE });
  const now = "2026-01-02T03:04:05.000Z";
  const database = openHermesDatabase(stateDir, { nowIso: now });
  try {
    database.db.exec(`INSERT INTO hermes_projects
      (id, lineage_id, revision, link_state, data_json, created_at, updated_at)
      VALUES ('p1', 'lin-1', 1, 'active', '{"id":"p1","name":"Antes"}', 'x', 'x')`);
    database.createBackup("p1", "bkp-1", now);
    database.db.exec(`UPDATE hermes_projects SET data_json = '{"id":"p1","name":"Depois"}'`);
  } finally {
    database.close();
    ["HERMES_CODE_PACKAGED", "HERMES_BACKUP_PASSPHRASE"].forEach((name, index) => {
      if (kept[index] === undefined) delete process.env[name];
      else process.env[name] = kept[index];
    });
  }
});
afterEach(() => NodeFS.rmSync(home, { recursive: true, force: true }));

const live = () => NodeFS.readFileSync(NodePath.join(stateDir, "hermes.sqlite")).toString("latin1");

describe("t6-recover", () => {
  it("restores a backup, and then returns to what it replaced", () => {
    expect(JSON.parse(recover(["list", "--home", home]).stdout)).toEqual({
      backups: ["bkp-1"],
      copies: [],
    });
    expect(recover([...RESTORE, "--home", home])).toMatchObject({ status: 0 });
    expect(live()).toContain("Antes");
    // What a crash leaves while it saves a copy is not a way back.
    for (const suffix of ["-wal.enc", "-wal.enc.12.0a1b2c.parcial", ".enc.12.0a1b2c.parcial"])
      NodeFS.writeFileSync(
        NodePath.join(stateDir, `hermes.sqlite.before-restore-2026-01-01T00-00-00.000Z${suffix}`),
        "",
      );
    const { copies } = JSON.parse(recover(["list", "--home", home]).stdout);
    expect(copies).toHaveLength(1);
    const returned = recover(["return", "--unprotected", "--home", home, "--copy", copies[0]]);
    expect(returned).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(returned.stdout)).toEqual({ returned: copies[0], schemaVersion: 6 });
    expect(live()).toContain("Depois");
  });

  it.each([
    ["no passphrase", "", /passphrase_missing/],
    ["a wrong passphrase", "sete lagartos cruzam a ponte 47", /unreadable|passphrase_changed/],
  ])("changes nothing with %s, and never repeats it", (_, passphrase, message) => {
    const before = contents();
    const { status, text } = recover([...RESTORE, "--home", home], passphrase);
    expect(status).toBe(1);
    expect(text).toMatch(message);
    if (passphrase) expect(text).not.toContain(passphrase);
    expect(text).not.toContain(home);
    expect(contents()).toEqual(before);
  });

  it("refuses a folder that is not of Hermes Code", () => {
    NodeFS.rmSync(NodePath.join(home, ".hermes-code-home"));
    const before = contents();
    const { status, text } = recover([...RESTORE, "--home", home]);
    expect(status).toBe(1);
    expect(text).toMatch(/does not belong to Hermes Code/);
    expect(contents()).toEqual(before);
  });

  it.each([
    ["restore", ["--backup", "bkp-1"]],
    ["return", ["--copy", "hermes.sqlite.before-restore-x.enc"]],
  ])("does not %s on a common disk unless a person asks for it", (command, args) => {
    const before = contents();
    const { status, text } = recover([command, "--home", home, ...args]);
    expect(status).toBe(1);
    expect(text).toMatch(/not wholly on an open encrypted volume/);
    expect(text).not.toContain(home);
    expect(contents()).toEqual(before);
  });

  it("explains itself when the command is incomplete", () => {
    for (const args of [[], ["restore", "--home", home], ["other", "--home", home]]) {
      expect(recover(args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") });
    }
  });
});
