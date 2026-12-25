// Format 1 fixes the KDF parameters, nonce size and authenticated data layout.
export interface VaultRecord {
  format: 1;
  vaultId: string;
  revision: number;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export function parseVaultRecord(input: unknown): VaultRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid vault key record.");
  const value = input as Record<string, unknown>;
  const encoded = (s: unknown, length: number) => typeof s === "string" &&
    s.length === length && /^[a-zA-Z0-9_-]+$/.test(s);
  if (Object.keys(value).length !== 6 || value.format !== 1 ||
    typeof value.vaultId !== "string" || !/^age1[0-9a-z]{58}$/.test(value.vaultId) ||
    typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
    !encoded(value.salt, 22) || !encoded(value.nonce, 16) || !encoded(value.ciphertext, 120)) {
    throw new Error("Invalid vault key record.");
  }
  return {
    format: 1, vaultId: value.vaultId, revision: value.revision,
    salt: String(value.salt), nonce: String(value.nonce), ciphertext: String(value.ciphertext),
  };
}
