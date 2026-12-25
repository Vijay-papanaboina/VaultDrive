import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { base64urlnopad, bech32 } from "@scure/base";
import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { argon2id } from "hash-wasm";
import { parseVaultRecord, type VaultRecord } from "./vault-record.ts";

const encoder = new TextEncoder();

export async function createRecoveryPhrase() {
  const identity = await generateX25519Identity();
  const bytes = bech32.decodeToBytes(identity).bytes;
  try {
    return entropyToMnemonic(bytes, wordlist);
  } finally {
    bytes.fill(0);
  }
}

export function recoverIdentity(phrase: string) {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (words.length !== 24) throw new Error("Enter all 24 recovery words.");
  let bytes;
  try {
    bytes = mnemonicToEntropy(words.join(" "), wordlist);
    return bech32.encodeFromBytes("AGE-SECRET-KEY-", bytes).toUpperCase();
  } catch {
    throw new Error("Invalid recovery phrase. Check the words and their order.");
  } finally {
    bytes?.fill(0);
  }
}

async function wrappingKey(passphrase: string, salt: string) {
  const bytes = await argon2id({
    password: passphrase, salt: base64urlnopad.decode(salt), iterations: 3,
    memorySize: 65536, hashLength: 32, parallelism: 1, outputType: "binary",
  });
  try {
    return await crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

function parameters(record: Omit<VaultRecord, "ciphertext">) {
  return {
    name: "AES-GCM", iv: new Uint8Array(base64urlnopad.decode(record.nonce)),
    additionalData: encoder.encode(JSON.stringify(["VaultDrive", record.format, record.vaultId, record.revision, record.salt])),
  };
}

export async function wrapIdentity(identity: string, passphrase: string, revision = 1) {
  if (Array.from(passphrase).length < 12) throw new Error("Choose a passphrase of at least 12 characters.");
  const record = {
    format: 1 as const, vaultId: await identityToRecipient(identity), revision,
    salt: base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(16))),
    nonce: base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(12))),
  };
  const key = await wrappingKey(passphrase, record.salt);
  const plain = encoder.encode(identity);
  try {
    const encrypted = await crypto.subtle.encrypt(parameters(record), key, plain);
    return parseVaultRecord({ ...record, ciphertext: base64urlnopad.encode(new Uint8Array(encrypted)) });
  } finally {
    plain.fill(0);
  }
}

export async function unlockIdentity(input: unknown, passphrase: string) {
  const record = parseVaultRecord(input);
  const key = await wrappingKey(passphrase, record.salt);
  let bytes;
  try {
    bytes = new Uint8Array(await crypto.subtle.decrypt(parameters(record), key, new Uint8Array(base64urlnopad.decode(record.ciphertext))));
    const identity = new TextDecoder().decode(bytes);
    if (await identityToRecipient(identity) !== record.vaultId) throw new Error();
    return identity;
  } catch {
    throw new Error("Incorrect passphrase or damaged vault key record.");
  } finally {
    bytes?.fill(0);
  }
}
