// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Runs synchronously before Electron or any Effect runtime touches the disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * The live database and its WAL are only protected at rest by the disk below them. A drive letter,
 * a writable folder and a marker file prove nothing about that disk, so this asks Windows which
 * device is behind the letter. Only VeraCrypt's own driver creates devices with this name.
 */
const VERACRYPT_DEVICE = /^\\Device\\VeraCryptVolume[A-Z]$/i;
const RECORD = ".hermes-code-volume.json";

export type VolumeProblem = "volume-closed" | "unprotected-folder" | "other-volume";

export interface VolumeReader {
  /** The device behind a drive such as `V:`, or nothing when no such drive is open. */
  readonly deviceOf: (drive: string) => string | undefined;
  readonly serialOf: (path: string) => string;
}

export interface VolumeRecord {
  readonly home: string;
  readonly serial: string;
}

/**
 * Outside the volume, so that a start with the volume closed still knows that it must wait for it.
 * It holds no secret. Only a person removes it.
 */
const recordPath = (homeDirectory: string) => NodePath.join(homeDirectory, RECORD);

/** Throws for a record that exists and cannot be read, which must not pass for no record. */
export function readVolumeRecord(homeDirectory: string): VolumeRecord | undefined {
  const path = recordPath(homeDirectory);
  if (NodeFS.lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
  const { home, serial } = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Partial<VolumeRecord>;
  if (typeof home !== "string" || !NodePath.isAbsolute(home) || typeof serial !== "string")
    throw new Error("The volume record is not valid.");
  return { home, serial };
}

export function writeVolumeRecord(homeDirectory: string, record: VolumeRecord): void {
  NodeFS.writeFileSync(recordPath(homeDirectory), `${JSON.stringify(record)}\n`, { flag: "wx" });
}

/** `real` is `home` with its links followed, so a link to a common disk is judged by that disk. */
export function volumeProblem(
  real: string,
  record: VolumeRecord | undefined,
  { deviceOf, serialOf }: VolumeReader,
): VolumeProblem | undefined {
  const device = deviceOf(NodePath.parse(real).root.replace(/[\\/]+$/, ""));
  if (device === undefined || !VERACRYPT_DEVICE.test(device)) return "unprotected-folder";
  if (record === undefined) return undefined;
  if (!NodeFS.existsSync(real) || serialOf(real) !== record.serial) return "other-volume";
  return undefined;
}

/** Another disk can be mounted in a folder of the volume, and the letter says nothing about it. */
export function leavesVolume(path: string, { serialOf }: VolumeReader): boolean {
  let existing = path;
  while (!NodeFS.existsSync(existing)) existing = NodePath.dirname(existing);
  return serialOf(existing) !== serialOf(NodePath.parse(path).root);
}

let queryDosDevice: ((drive: string, target: Buffer, size: number) => number) | undefined;

export const systemVolumes: VolumeReader = {
  deviceOf: (drive) => {
    // Elsewhere there is no such device, so no folder passes for protected.
    if (process.platform !== "win32") return undefined;
    // Loaded only in protected mode. The installer ships it.
    const koffi = require("koffi") as typeof import("koffi");
    queryDosDevice ??= koffi
      .load("kernel32.dll")
      .func("uint32_t __stdcall QueryDosDeviceW(str16 name, _Out_ uint8_t *target, uint32_t size)");
    const target = Buffer.alloc(2_048);
    const length = queryDosDevice(drive, target, target.length / 2);
    // The current target comes first, and older ones of the same letter may follow it.
    return length === 0 ? undefined : target.toString("utf16le").split("\0")[0];
  },
  // The low half, because versions of Node read the serial number with 32 or with 64 bits.
  serialOf: (path) =>
    BigInt.asUintN(32, NodeFS.statSync(path, { bigint: true }).dev)
      .toString(16)
      .padStart(8, "0"),
};
