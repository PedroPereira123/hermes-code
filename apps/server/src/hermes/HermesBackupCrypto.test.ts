// oxlint-disable effecttsgo/node-builtin-import -- These tests use synthetic files and passphrases only.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  decryptHermesBackup,
  decryptHermesBackupFile,
  encryptHermesBackup,
  encryptHermesBackupFile,
  HermesBackupCryptoError,
} from "./HermesBackupCrypto.ts";

const PASS = "frase-sintetica-t4";
const OTHER = "outra-frase-sintetica";

describe("T4-D2(a) encrypted backups", () => {
  it("round-trips a synthetic payload and authenticates the header", () => {
    const plain = Buffer.from("SQLite format 3 synthetic");
    const sealed = encryptHermesBackup(plain, PASS);
    expect(sealed.subarray(0, 12).toString()).toBe("HERMES-ENC1\n");
    expect(decryptHermesBackup(sealed, PASS).equals(plain)).toBe(true);
  });

  it("rejects a wrong passphrase and a tampered ciphertext", () => {
    const sealed = encryptHermesBackup(Buffer.from("conteudo-sintetico"), PASS);
    expect(() => decryptHermesBackup(sealed, OTHER)).toThrow(HermesBackupCryptoError);
    const tampered = Buffer.from(sealed);
    const index = tampered.length - 20;
    tampered[index] = (tampered[index] ?? 0) ^ 0xff;
    expect(() => decryptHermesBackup(tampered, PASS)).toThrow(HermesBackupCryptoError);
  });

  it("publishes exclusively and leaves no staged plaintext", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-enc-"));
    const source = NodePath.join(dir, "plain.sqlite");
    const dest = NodePath.join(dir, "backup.enc");
    NodeFS.writeFileSync(source, "sqlite-sintetico");
    encryptHermesBackupFile(source, dest, PASS);
    expect(NodeFS.existsSync(dest)).toBe(true);
    expect(NodeFS.readdirSync(dir).filter((name) => name.endsWith(".parcial"))).toEqual([]);
    expect(() => encryptHermesBackupFile(source, dest, PASS)).toThrow(HermesBackupCryptoError);
    const restored = NodePath.join(dir, "restored.sqlite");
    decryptHermesBackupFile(dest, restored, PASS);
    expect(NodeFS.readFileSync(restored, "utf8")).toBe("sqlite-sintetico");
    expect(() => decryptHermesBackupFile(dest, restored, PASS)).toThrow();
  });
});
