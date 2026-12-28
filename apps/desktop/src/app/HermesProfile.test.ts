// oxlint-disable effecttsgo/node-builtin-import -- The profile guard runs before any Effect runtime; these tests use the real file system.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  HERMES_HOME_MARKER,
  HermesProfileRefusedError,
  closedVolume,
  prepareHermesProfile,
} from "./HermesProfile.ts";
import { systemVolumes } from "./HermesVolume.ts";

let root: string;
let home: string;
let appData: string;

beforeEach(() => {
  root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-profile-")),
  );
  home = NodePath.join(root, "person");
  appData = NodePath.join(home, "AppData", "Roaming");
  NodeFS.mkdirSync(appData, { recursive: true });
});
beforeEach(() => {
  disk = { device: "\\Device\\HarddiskVolume3", serial: "0000c0de" };
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const platform = HostProcess.Platform.defaultValue();

/** Stands in for Windows: which disks are open, and what each one is. */
let disk: { device: string | undefined; serial: string; mounted?: string };
const volumes = {
  deviceOf: () => disk.device,
  serialOf: (path: string) =>
    disk.mounted !== undefined && path.startsWith(disk.mounted) ? "0badd15c" : disk.serial,
};

const prepare = (env: NodeJS.ProcessEnv = {}, development = false) => {
  const merged: NodeJS.ProcessEnv = { APPDATA: appData, XDG_CONFIG_HOME: appData, ...env };
  const profile = prepareHermesProfile({
    env: merged,
    homeDirectory: home,
    platform,
    development,
    volumes,
  });
  return { profile, env: merged };
};

/** Every entry below `directory`, with its size and time, to prove nothing changed. */
const snapshot = (directory: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const info = NodeFS.lstatSync(NodePath.join(directory, name));
      return `${name} ${info.size} ${info.mtimeMs}`;
    });

const seedOfficial = (directory: string) => {
  NodeFS.mkdirSync(NodePath.join(directory, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(directory, "userdata", "statev2.sqlite"), "official");
};

describe("prepareHermesProfile", () => {
  it("uses one Hermes home for the state, the Electron profile and temporary files", () => {
    const { profile, env } = prepare();
    const expected = NodePath.join(home, ".hermes-code");
    expect(profile).toEqual({
      home: expected,
      userData: NodePath.join(expected, "electron", "profile"),
    });
    expect(NodeFS.existsSync(NodePath.join(expected, HERMES_HOME_MARKER))).toBe(true);
    expect(env.T3CODE_HOME).toBe(expected);
    if (platform === "win32") {
      expect(env.TEMP).toBe(NodePath.join(expected, "tmp"));
      expect(env.TMP).toBe(env.TEMP);
      expect(NodeFS.existsSync(env.TEMP!)).toBe(true);
    }
  });

  it("ignores every setting inherited from the official app", () => {
    const { env } = prepare({
      T3CODE_HOME: NodePath.join(home, ".t3"),
      T3CODE_PORT: "3773",
      t3code_host: "0.0.0.0",
      T3_BOOT_SERVICE_UNIT: "t3code.service",
      T3CODE_TELEMETRY_ENABLED: "true",
      T3CODE_DISABLE_AUTO_UPDATE: "false",
      VITE_DEV_SERVER_URL: "http://localhost:5733",
      PATH: "kept",
    });
    expect(env.T3CODE_HOME).toBe(NodePath.join(home, ".hermes-code"));
    expect(env.T3CODE_TELEMETRY_ENABLED).toBe("false");
    expect(env.T3CODE_DISABLE_AUTO_UPDATE).toBe("true");
    // The server reads this to keep unfinished browser operations out of use.
    expect(env.HERMES_CODE_PACKAGED).toBe("1");
    expect(env.PATH).toBe("kept");
    for (const name of [
      "T3CODE_PORT",
      "t3code_host",
      "T3_BOOT_SERVICE_UNIT",
      "VITE_DEV_SERVER_URL",
    ])
      expect(env).not.toHaveProperty(name);
  });

  it("leaves populated official locations untouched on the first start", () => {
    seedOfficial(NodePath.join(home, ".t3"));
    for (const name of ["t3code", "t3code-v2", "T3 Code (Alpha)"])
      seedOfficial(NodePath.join(appData, name));
    const before = [snapshot(NodePath.join(home, ".t3")), snapshot(appData)];
    prepare();
    expect([snapshot(NodePath.join(home, ".t3")), snapshot(appData)]).toEqual(before);
  });

  it("starts again from a home it created, and accepts an empty configured folder", () => {
    const configured = NodePath.join(root, "volume");
    NodeFS.mkdirSync(configured);
    prepare({ HERMES_CODE_HOME: configured });
    NodeFS.writeFileSync(NodePath.join(configured, "kept"), "1");
    const { profile, env } = prepare({ HERMES_CODE_HOME: configured });
    expect(profile.home).toBe(configured);
    // A Hermes started from a Hermes terminal inherits its own home, not an official one.
    expect(prepare({ ...env, HERMES_CODE_HOME: configured }).profile.home).toBe(configured);
  });

  const refused = (env: NodeJS.ProcessEnv, reason: string) => {
    try {
      prepare(env);
    } catch (error) {
      expect(error).toBeInstanceOf(HermesProfileRefusedError);
      expect((error as HermesProfileRefusedError).reason).toBe(reason);
      // The warning may be copied into a report, so it never names a private folder.
      expect((error as Error).message).not.toContain(root);
      return;
    }
    expect.unreachable("The folder was accepted.");
  };

  it("refuses the official folders, what is inside them and what contains them", () => {
    seedOfficial(NodePath.join(home, ".t3"));
    const before = snapshot(root);
    for (const folder of [
      NodePath.join(home, ".t3"),
      NodePath.join(home, ".t3") + NodePath.sep,
      NodePath.join(home, "x", "..", ".t3"),
      NodePath.join(home, ".t3", "userdata", "hermes"),
      home,
      NodePath.join(appData, "t3code-v2"),
      NodePath.join(appData, "T3 Code (Beta)"),
    ])
      refused({ HERMES_CODE_HOME: folder }, "official-folder");
    if (platform === "win32")
      refused({ HERMES_CODE_HOME: NodePath.join(home, ".T3") }, "official-folder");
    expect(snapshot(root)).toEqual(before);
  });

  it("refuses a custom official home named by an inherited setting", () => {
    const custom = NodePath.join(root, "custom");
    seedOfficial(custom);
    refused(
      { T3CODE_HOME: custom, HERMES_CODE_HOME: NodePath.join(custom, "hermes") },
      "official-folder",
    );
    refused({ T3CODE_HOME: custom, HERMES_CODE_HOME: custom }, "unknown-folder");
  });

  it("refuses a folder in use that Hermes did not create", () => {
    const other = NodePath.join(root, "other");
    seedOfficial(other);
    const before = snapshot(root);
    refused({ HERMES_CODE_HOME: other }, "unknown-folder");
    expect(snapshot(root)).toEqual(before);
  });

  it("refuses a relative folder", () => {
    refused({ HERMES_CODE_HOME: "hermes" }, "relative-folder");
  });

  it("refuses links that lead to the official folder", () => {
    const official = NodePath.join(home, ".t3");
    seedOfficial(official);
    const link = NodePath.join(root, "link");
    NodeFS.symlinkSync(official, link, "junction");
    refused({ HERMES_CODE_HOME: link }, "official-folder");
    refused({ HERMES_CODE_HOME: NodePath.join(link, "new") }, "official-folder");
    // The default home itself can be the link.
    NodeFS.symlinkSync(official, NodePath.join(home, ".hermes-code"), "junction");
    refused({}, "official-folder");
  });

  it("refuses a managed folder redirected out of the Hermes home", () => {
    const official = NodePath.join(home, ".t3");
    seedOfficial(official);
    const { profile } = prepare();
    NodeFS.symlinkSync(
      NodePath.join(official, "userdata"),
      NodePath.join(profile.home, "userdata"),
      "junction",
    );
    refused({}, "redirected-folder");
  });

  it("refuses when the home cannot be created", () => {
    const file = NodePath.join(root, "file");
    NodeFS.writeFileSync(file, "");
    refused({ HERMES_CODE_HOME: NodePath.join(file, "home") }, "unavailable-folder");
  });

  it("keeps the development runner's settings", () => {
    const worktree = NodePath.join(root, "worktree-home");
    const { profile, env } = prepare(
      { T3CODE_HOME: worktree, T3CODE_PORT: "13773", VITE_DEV_SERVER_URL: "http://localhost:5733" },
      true,
    );
    expect(profile.home).toBe(worktree);
    expect(env.T3CODE_PORT).toBe("13773");
    expect(env.VITE_DEV_SERVER_URL).toBe("http://localhost:5733");
  });
});

describe("protected mode", () => {
  const record = () => NodePath.join(home, ".hermes-code-volume.json");
  const vault = () => NodePath.join(root, "vault", "Hermes");
  const protectedEnv = () => ({ HERMES_CODE_HOME: vault(), HERMES_CODE_PROTECTED: "1" });
  const open = (serial = "0000c0de") => {
    disk = { device: "\\Device\\VeraCryptVolumeV", serial };
  };
  const refusal = (env: NodeJS.ProcessEnv = {}) => {
    const before = snapshot(root);
    try {
      prepare(env);
    } catch (error) {
      expect(error).toBeInstanceOf(HermesProfileRefusedError);
      expect(snapshot(root)).toEqual(before);
      return (error as HermesProfileRefusedError).reason;
    }
    return "accepted";
  };

  it("refuses a common disk, whatever is written on it", () => {
    for (const device of [
      undefined,
      "\\Device\\HarddiskVolume3",
      "\\??\\C:\\VeraCryptVolumeV",
      "\\Device\\VeraCryptVolumeV\\..",
      "\\??\\C:\\Device\\VeraCryptVolumeV",
    ]) {
      disk = { device, serial: "0000c0de" };
      expect(refusal(protectedEnv())).toBe("unprotected-folder");
    }
    // The default home is on the system disk, so asking for protection alone is refused as well.
    expect(refusal({ HERMES_CODE_PROTECTED: "1" })).toBe("unprotected-folder");
  });

  it("keeps everything on the volume and remembers it without the settings", () => {
    open();
    expect(prepare(protectedEnv()).profile.home).toBe(vault());
    const { profile, env } = prepare();
    expect(profile.home).toBe(vault());
    expect(env.T3CODE_HOME).toBe(vault());
    if (platform === "win32") expect(env.TEMP).toBe(NodePath.join(vault(), "tmp"));
    expect(NodeFS.existsSync(NodePath.join(home, ".hermes-code"))).toBe(false);
  });

  it("never falls back to a common folder once the volume was used", () => {
    open();
    prepare(protectedEnv());
    disk = { device: "\\Device\\HarddiskVolume7", serial: "0000c0de" };
    expect(refusal()).toBe("unprotected-folder");
    open("0badc0de");
    expect(refusal()).toBe("other-volume");
    open();
    expect(refusal({ HERMES_CODE_HOME: NodePath.join(home, ".hermes-code") })).toBe("other-volume");
    NodeFS.rmSync(NodePath.join(vault(), HERMES_HOME_MARKER));
    expect(refusal()).toBe("other-volume");
    NodeFS.rmSync(NodePath.join(root, "vault"), { recursive: true });
    expect(refusal()).toBe("other-volume");
    NodeFS.writeFileSync(record(), "{");
    expect(refusal()).toBe("other-volume");
  });

  it("says that the volume is closed when its drive is gone", () => {
    // Windows alone has drives that can be missing.
    if (platform !== "win32") return;
    const drive = "ZYXWVUTSRQ".split("").find((letter) => !NodeFS.existsSync(`${letter}:\\`))!;
    const absent = `${drive}:\\Hermes`;
    disk = { device: undefined, serial: "" };
    expect(refusal({ HERMES_CODE_HOME: absent, HERMES_CODE_PROTECTED: "1" })).toBe("volume-closed");
    NodeFS.writeFileSync(record(), JSON.stringify({ home: absent, serial: "0000c0de" }));
    expect(refusal()).toBe("volume-closed");
  });

  it("follows a link to the disk that holds the data", () => {
    const seen: Array<string> = [];
    const target = NodePath.join(root, "common");
    NodeFS.mkdirSync(target);
    NodeFS.symlinkSync(target, NodePath.join(root, "vault"), "junction");
    prepareHermesProfile({
      env: { APPDATA: appData, XDG_CONFIG_HOME: appData, ...protectedEnv() },
      homeDirectory: home,
      platform,
      development: false,
      volumes: {
        deviceOf: () => "\\Device\\VeraCryptVolumeV",
        serialOf: (path) => {
          seen.push(path);
          return "0000c0de";
        },
      },
    });
    expect(seen).toContain(NodePath.join(target, "Hermes"));
    expect(seen.filter((path) => path.includes("vault"))).toEqual([]);
  });

  it("refuses another disk mounted in a folder of the volume", () => {
    open();
    const vault = protectedEnv().HERMES_CODE_HOME!;
    NodeFS.mkdirSync(NodePath.dirname(vault), { recursive: true });
    disk = { ...disk, mounted: NodePath.dirname(vault) };
    expect(refusal(protectedEnv())).toBe("unprotected-folder");
    delete disk.mounted;
    prepare(protectedEnv());
    for (const name of [
      "electron",
      "userdata",
      "tmp",
      "userdata/hermes-backups",
      "userdata/logs/provider",
      "electron/Partitions/a/b/c",
      "worktrees/repo/branch",
    ]) {
      NodeFS.mkdirSync(NodePath.join(vault, name), { recursive: true });
      disk = { ...disk, mounted: NodePath.join(vault, name) };
      expect(refusal()).toBe("unprotected-folder");
      expect(closedVolume(home, volumes)?.reason).toBe("unprotected-folder");
    }
  });

  it("never lists the folder that a link leads to", () => {
    const official = NodePath.join(home, ".t3");
    seedOfficial(official);
    open();
    prepare(protectedEnv());
    const folder = vault();
    NodeFS.symlinkSync(
      NodePath.join(official, "userdata"),
      NodePath.join(folder, "userdata"),
      "junction",
    );
    const listed = vi.spyOn(NodeModule.createRequire(import.meta.url)("node:fs"), "readdirSync");
    NodeModule.syncBuiltinESMExports();
    try {
      expect(refusal()).toBe("redirected-folder");
      const paths = listed.mock.calls.map(([path]) => String(path));
      expect(paths).toContain(folder);
      expect(paths.filter((path) => path.includes("userdata"))).toEqual([]);
    } finally {
      listed.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  });

  it("refuses a data folder that it cannot look into", () => {
    open();
    prepare(protectedEnv());
    const logs = NodePath.join(vault(), "userdata", "logs");
    NodeFS.mkdirSync(NodePath.join(logs, "provider"), { recursive: true });
    const nodeFs = NodeModule.createRequire(import.meta.url)("node:fs");
    const { readdirSync } = nodeFs;
    const reading = vi.spyOn(nodeFs, "readdirSync").mockImplementation((path, ...rest) => {
      if (path === logs) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return readdirSync(path, ...rest);
    });
    NodeModule.syncBuiltinESMExports();
    try {
      expect(closedVolume(home, volumes)?.reason).toBe("unavailable-folder");
    } finally {
      reading.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
    expect(closedVolume(home, volumes)).toBeUndefined();
  });

  it("accepts a link only to a folder that was checked as well", () => {
    open();
    prepare(protectedEnv());
    // Windows and macOS take any spelling of a folder for the same one.
    const spelling = platform === "linux" ? "userdata" : "UserData";
    const link = NodePath.join(vault(), spelling, "logs");
    // Another folder of the volume, where a disk below it would go unseen.
    const beside = NodePath.join(NodePath.dirname(vault()), "beside");
    for (const folder of [NodePath.dirname(link), beside]) NodeFS.mkdirSync(folder);
    NodeFS.symlinkSync(beside, link, "junction");
    expect(refusal()).toBe("redirected-folder");
    NodeFS.rmSync(link, { recursive: true });
    const inside = NodePath.join(vault(), "tmp", "logs", "provider");
    NodeFS.mkdirSync(inside, { recursive: true });
    NodeFS.symlinkSync(NodePath.dirname(inside), link, "junction");
    expect(prepare().profile.home).toBe(vault());
    disk = { ...disk, mounted: inside };
    expect(refusal()).toBe("unprotected-folder");
  });

  it("checks the volume again before each start of the server", () => {
    expect(closedVolume(home, volumes)).toBeUndefined();
    open();
    prepare(protectedEnv());
    expect(closedVolume(home, volumes)).toBeUndefined();
    disk = { device: "\\Device\\HarddiskVolume7", serial: "0000c0de" };
    expect(closedVolume(home, volumes)?.reason).toBe("unprotected-folder");
  });

  it.runIf(platform === "win32")("asks Windows for the device behind a drive", () => {
    const { root: system } = NodePath.parse(NodeOS.homedir());
    expect(systemVolumes.deviceOf(system.slice(0, 2))).toMatch(/^\\Device\\/);
    expect(systemVolumes.deviceOf("1:")).toBeUndefined();
    expect(systemVolumes.serialOf(system)).toMatch(/^[\da-f]{8}$/);
  });
});
