import type { DriveMetaFile } from "@/types";
import { matchesMetadataRevision } from "./meta-decryption.ts";

const LIMIT = 64 * 1024 * 1024;

// One bounded, memory-only cache per source. Workers take ownership of their input buffer.
export class EncryptedMetaCache {
  private entries = new Map<string, { file: DriveMetaFile; bytes: Uint8Array }>();
  private size = 0;

  get(file: DriveMetaFile) {
    const entry = this.entries.get(file.id);
    if (!entry) return;
    if (!matchesMetadataRevision(entry.file, file)) {
      this.delete(file.id);
      return;
    }
    this.entries.delete(file.id);
    this.entries.set(file.id, entry);
    return entry.bytes.slice();
  }

  set(file: DriveMetaFile, bytes: Uint8Array) {
    this.delete(file.id);
    if (bytes.byteLength > LIMIT) return;
    while (this.size + bytes.byteLength > LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.entries.set(file.id, { file, bytes: bytes.slice() });
    this.size += bytes.byteLength;
  }

  delete(id: string) {
    const entry = this.entries.get(id);
    if (entry) this.size -= entry.bytes.byteLength;
    this.entries.delete(id);
  }

  clear() {
    this.entries.clear();
    this.size = 0;
  }
}
