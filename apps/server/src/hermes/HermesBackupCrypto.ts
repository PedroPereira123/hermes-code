// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Backup encryption uses node:crypto and exclusive file publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

const HERMES_ENC_MAGIC = "HERMES-ENC1\n";
const HERMES_ENC_MAX_BYTES = 512 * 2 ** 20;
const HERMES_ENC_MIN_PASSPHRASE = 12;
const KDF = { N: 2 ** 17, r: 8, p: 1 } as const;
const TAG = 16;
const MAX_HEADER = 1024;
const BAD = "Encrypted backup is invalid or corrupt.";

export class HermesBackupCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HermesBackupCryptoError";
  }
}

const checkPassphrase = (passphrase: string): void => {
  if (passphrase.length < HERMES_ENC_MIN_PASSPHRASE) {
    throw new HermesBackupCryptoError(
      `The backup passphrase needs at least ${HERMES_ENC_MIN_PASSPHRASE} characters.`,
    );
  }
};

const deriveKey = (passphrase: string, salt: Buffer): Buffer =>
  NodeCrypto.scryptSync(passphrase.normalize("NFC"), salt, 32, { ...KDF, maxmem: 256 * 2 ** 20 });

export function encryptHermesBackup(plain: Buffer, passphrase: string): Buffer {
  checkPassphrase(passphrase);
  if (plain.length > HERMES_ENC_MAX_BYTES) {
    throw new HermesBackupCryptoError("The database is above the encrypted backup size limit.");
  }
  const salt = NodeCrypto.randomBytes(16);
  const nonce = NodeCrypto.randomBytes(12);
  const header = Buffer.from(
    JSON.stringify({
      v: 1,
      kdf: "scrypt",
      ...KDF,
      cipher: "aes-256-gcm",
      salt: salt.toString("base64"),
      nonce: nonce.toString("base64"),
    }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  const prefix = Buffer.concat([Buffer.from(HERMES_ENC_MAGIC), size, header]);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), nonce);
  cipher.setAAD(prefix);
  return Buffer.concat([prefix, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function decryptHermesBackup(sealed: Buffer, passphrase: string): Buffer {
  checkPassphrase(passphrase);
  const start = HERMES_ENC_MAGIC.length + 4;
  if (
    sealed.length < start ||
    sealed.subarray(0, HERMES_ENC_MAGIC.length).toString() !== HERMES_ENC_MAGIC
  ) {
    throw new HermesBackupCryptoError(BAD);
  }
  const length = sealed.readUInt32BE(HERMES_ENC_MAGIC.length);
  if (length < 2 || length > MAX_HEADER || sealed.length < start + length + TAG) {
    throw new HermesBackupCryptoError(BAD);
  }
  let header: {
    v?: number;
    kdf?: string;
    cipher?: string;
    N?: number;
    r?: number;
    p?: number;
    salt?: string;
    nonce?: string;
  };
  try {
    header = JSON.parse(sealed.subarray(start, start + length).toString("utf8")) as typeof header;
  } catch {
    throw new HermesBackupCryptoError(BAD);
  }
  const salt = Buffer.from(String(header.salt), "base64");
  const nonce = Buffer.from(String(header.nonce), "base64");
  if (
    header.v !== 1 ||
    header.kdf !== "scrypt" ||
    header.cipher !== "aes-256-gcm" ||
    header.N !== KDF.N ||
    header.r !== KDF.r ||
    header.p !== KDF.p ||
    salt.length !== 16 ||
    nonce.length !== 12
  ) {
    throw new HermesBackupCryptoError("Encrypted backup format or parameters are not supported.");
  }
  const body = sealed.subarray(start + length, sealed.length - TAG);
  if (body.length > HERMES_ENC_MAX_BYTES) {
    throw new HermesBackupCryptoError("The database is above the encrypted backup size limit.");
  }
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), nonce);
  decipher.setAAD(sealed.subarray(0, start + length));
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new HermesBackupCryptoError("Wrong passphrase or tampered encrypted backup.");
  }
}

export function encryptHermesBackupFile(
  source: string,
  destination: string,
  passphrase: string,
): void {
  if (NodeFS.existsSync(destination)) {
    throw new HermesBackupCryptoError("The encrypted backup destination already exists.");
  }
  publishHermesBackup(encryptHermesBackup(NodeFS.readFileSync(source), passphrase), destination);
}

/** Writes an encrypted copy beside its destination first, and never replaces what is there. */
export function publishHermesBackup(sealed: Buffer, destination: string): void {
  const staged = `${destination}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.parcial`;
  try {
    NodeFS.writeFileSync(staged, sealed, { flag: "wx" });
    try {
      NodeFS.linkSync(staged, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST")
        throw new HermesBackupCryptoError("The encrypted backup destination already exists.");
      NodeFS.writeFileSync(destination, sealed, { flag: "wx" });
    }
  } finally {
    NodeFS.rmSync(staged, { force: true });
  }
}

export function decryptHermesBackupFile(
  source: string,
  destination: string,
  passphrase: string,
): void {
  const plain = decryptHermesBackup(NodeFS.readFileSync(source), passphrase);
  try {
    NodeFS.writeFileSync(destination, plain, { flag: "wx" });
  } catch (cause) {
    NodeFS.rmSync(destination, { force: true });
    throw cause;
  }
}
