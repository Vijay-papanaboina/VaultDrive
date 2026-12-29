"use client";

import { Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import { unzipSync, zipSync, type UnzipFileInfo } from "fflate";
import type { MetaDetails } from "@/types";
import {
  MAX_ENCRYPTED_METADATA_BYTES as MAX_META_ARCHIVE_BYTES,
  MAX_METADATA_DETAILS_BYTES as MAX_META_DETAILS_BYTES,
  MAX_METADATA_THUMBNAIL_BYTES as MAX_META_THUMBNAIL_BYTES,
  METADATA_THUMBNAIL_LIMIT_MESSAGE,
} from "@/lib/metadata-limits";

export { inferMimeType } from "@/lib/preview-file-type";

export const IMAGE_EXTS = /\.(webp|jpg|jpeg|png|gif|avif|bmp|svg)$/i;
const MAX_META_ARCHIVE_ENTRIES = 2;
const UNSAFE_ARCHIVE_ENTRY_NAME = /[\\/\u0000-\u001f\u007f]/;
function getMimeType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    webp: "image/webp",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    avif: "image/avif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
  };
  return map[ext] ?? "image/jpeg";
}

function validateMetaArchiveEntry(
  file: UnzipFileInfo,
  seenNames: Set<string>,
  state: { entries: number; totalBytes: number; hasDetails: boolean; hasThumbnail: boolean },
) {
  const { name, size, originalSize, compression } = file;
  state.entries += 1;
  if (state.entries > MAX_META_ARCHIVE_ENTRIES) {
    throw new Error("Meta archive has too many entries");
  }
  if (!name || name === "." || name === ".." || UNSAFE_ARCHIVE_ENTRY_NAME.test(name)) {
    throw new Error("Meta archive has an unsafe entry name");
  }
  if (seenNames.has(name)) throw new Error("Meta archive contains duplicate entries");
  seenNames.add(name);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(originalSize) || size < 0 || originalSize < 0 || size > MAX_META_ARCHIVE_BYTES) {
    throw new Error("Meta archive has invalid entry sizes");
  }
  // Current uploads use stored entries (0); accept Deflate (8) for archives
  // created by compatible older clients, but reject every other decoder.
  if (compression !== 0 && compression !== 8) {
    throw new Error("Meta archive uses an unsupported compression method");
  }
  if (compression === 0 && size !== originalSize) {
    throw new Error("Meta archive has inconsistent stored entry sizes");
  }

  const isDetails = name === "details.json";
  if (!isDetails && !IMAGE_EXTS.test(name)) {
    throw new Error("Meta archive contains an unexpected entry");
  }
  if (isDetails) {
    if (state.hasDetails || originalSize > MAX_META_DETAILS_BYTES) {
      throw new Error("Meta archive has an invalid details.json entry");
    }
    state.hasDetails = true;
  } else {
    if (state.hasThumbnail || originalSize > MAX_META_THUMBNAIL_BYTES) {
      throw new Error("Meta archive has an invalid thumbnail entry");
    }
    state.hasThumbnail = true;
  }
  state.totalBytes += originalSize;
  if (state.totalBytes > MAX_META_ARCHIVE_BYTES) {
    throw new Error("Meta archive expands beyond the allowed size");
  }
}

function unzipMetaArchive(zipBytes: Uint8Array) {
  if (zipBytes.byteLength > MAX_META_ARCHIVE_BYTES) {
    throw new Error("Meta archive exceeds the allowed size");
  }
  const seenNames = new Set<string>();
  const state = { entries: 0, totalBytes: 0, hasDetails: false, hasThumbnail: false };
  const files = unzipSync(zipBytes, {
    // fflate invokes this before allocating an entry's output buffer.
    filter: (file) => {
      validateMetaArchiveEntry(file, seenNames, state);
      return true;
    },
  });
  if (!state.hasDetails) throw new Error("details.json not found in meta zip");
  return files;
}

export interface DecryptedZipResult {
  details: MetaDetails;
  thumbnailBytes: Uint8Array | null;
  thumbnailFilename: string | null;
  thumbnailMimeType: string | null;
}

export interface MetaArchiveInput {
  details: MetaDetails;
  thumbnailBytes: Uint8Array | null;
  thumbnailFilename: string | null;
}

function validateDetails(value: unknown): asserts value is MetaDetails {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid details.json.");
  const details = value as Record<string, unknown>;
  if (typeof details.name !== "string") throw new Error('details.json missing required "name" field');
  for (const field of ["description", "date"]) {
    if (details[field] !== undefined && typeof details[field] !== "string") throw new Error(`Invalid details.json ${field}.`);
  }
  if (details.extra !== undefined) {
    if (!details.extra || typeof details.extra !== "object" || Array.isArray(details.extra)) throw new Error("Invalid details.json extra.");
    const size = (details.extra as Record<string, unknown>).size_bytes;
    if (size !== undefined) {
      const numeric = typeof size === "number" || (typeof size === "string" && size.trim() !== "");
      if (!numeric || !Number.isSafeInteger(Number(size)) || Number(size) < 0) {
        throw new Error("Invalid details.json size_bytes.");
      }
    }
  }
}

/**
 * Decrypt an age-encrypted zip .meta file.
 *
 * Flow:
 *  1. age decrypt (X25519 identity decryption)
 *  2. fflate unzip — zip is used as a container, not for compression
 *  3. Extract details.json → parse as MetaDetails
 *  4. Find thumbnail.* → create blob URL
 */
export async function decryptMetaZip(
  identity: string,
  encryptedData: Uint8Array
): Promise<DecryptedZipResult> {
  // Step 1: age decrypt
  const d = new Decrypter();
  d.addIdentity(identity);
  const zipBytes = await d.decrypt(encryptedData);

  // Step 2: unzip
  const files = unzipMetaArchive(zipBytes);

  // Step 3: parse details.json
  const detailsBytes = files["details.json"];
  if (!detailsBytes) throw new Error("details.json not found in meta zip");
  const details: unknown = JSON.parse(new TextDecoder().decode(detailsBytes));
  validateDetails(details);

  // Step 4: find thumbnail (optional — any image file that isn't details.json)
  const thumbEntry = Object.entries(files).find(
    ([name]) => name !== "details.json" && IMAGE_EXTS.test(name)
  );
  let thumbnailBytes: Uint8Array | null = null;
  let thumbnailFilename: string | null = null;
  let thumbnailMimeType: string | null = null;
  if (thumbEntry) {
    const [thumbName, thumbBytes] = thumbEntry;
    thumbnailBytes = thumbBytes;
    thumbnailFilename = thumbName;
    thumbnailMimeType = getMimeType(thumbName);
  }

  return { details, thumbnailBytes, thumbnailFilename, thumbnailMimeType };
}

function safeArchiveFilename(filename: string): string {
  const normalized = filename
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .trim();
  if (!normalized || normalized === "." || normalized === ".." || !IMAGE_EXTS.test(normalized)) {
    return "thumbnail.webp";
  }
  return normalized;
}

/** Build and age-encrypt the metadata ZIP in the browser. */
export async function encryptMetaZip(
  identity: string,
  input: MetaArchiveInput
): Promise<Uint8Array> {
  validateDetails(input.details);
  const details = new TextEncoder().encode(JSON.stringify(input.details, null, 2));
  if (details.byteLength > MAX_META_DETAILS_BYTES) throw new Error("File details exceed 1 MiB.");
  if ((input.thumbnailBytes?.byteLength ?? 0) > MAX_META_THUMBNAIL_BYTES) {
    throw new Error(METADATA_THUMBNAIL_LIMIT_MESSAGE);
  }
  const archive: Record<string, Uint8Array> = { "details.json": details };

  if (input.thumbnailBytes && input.thumbnailFilename) {
    archive[safeArchiveFilename(input.thumbnailFilename)] = input.thumbnailBytes;
  }

  const zipBytes = zipSync(archive, { level: 0 });
  const recipient = await identityToRecipient(identity);
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const encrypted = await encrypter.encrypt(zipBytes);
  if (encrypted.byteLength > MAX_META_ARCHIVE_BYTES) {
    throw new Error("Encrypted metadata exceeds 25 MiB. Reduce the thumbnail or file details.");
  }
  return encrypted;
}

export async function decryptPayloadStream(identity: string, encryptedStream: ReadableStream<Uint8Array>) {
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  return decrypter.decrypt(encryptedStream);
}
