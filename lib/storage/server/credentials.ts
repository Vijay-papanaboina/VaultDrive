import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { StorageConnection } from "./connections";
import { StorageError } from "./error";

export function encryptionKey() {
  const key = process.env.STORAGE_CREDENTIAL_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new StorageError("Storage credential encryption is not configured.", 503);
  return Buffer.from(key, "hex");
}

export function sealCredential(provider: string, token: string, ownerId: string, sourceId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(JSON.stringify([provider, ownerId, sourceId])));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function readCredential(source: StorageConnection) {
  try {
    const [version, iv, tag, ciphertext] = source.credential?.split(".") ?? [];
    if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Unsupported credential version.");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(JSON.stringify([source.provider, source.ownerId, source.id])));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new StorageError("Stored storage credentials could not be read.", 503);
  }
}

