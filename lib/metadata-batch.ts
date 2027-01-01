import type { DriveMetaFile, ProgressiveMetaFile } from "@/types";
import type { EncryptedMetaCache } from "@/lib/encrypted-meta-cache";
import { fetchMetaBatch } from "@/lib/drive-client";
import { createPendingMetaFile, createResolvedMetaFile, decryptWithWorker } from "@/lib/meta-decryption";

export async function decryptMetadataBatch(
  sourceId: string,
  cache: EncryptedMetaCache,
  files: DriveMetaFile[],
  workers: Worker[],
  identity: string,
  signal: AbortSignal,
  apply: (file: ProgressiveMetaFile) => void,
) {
  const byId = new Map(files.map(file => [file.id, file]));
  const available = [...workers];
  const pending = new Set<Promise<void>>();
  async function* load() {
    const missing: string[] = [];
    for (const file of byId.values()) {
      signal.throwIfAborted();
      const bytes = cache.get(file);
      if (bytes) yield { id: file.id, bytes };
      else missing.push(file.id);
    }
    for await (const item of fetchMetaBatch(sourceId, missing, signal)) {
      signal.throwIfAborted();
      if (item.bytes) cache.set(byId.get(item.id)!, item.bytes);
      yield item;
    }
  }
  for await (const { id, bytes } of load()) {
    if (signal.aborted) break;
    const file = byId.get(id)!;
    if (!bytes) {
      apply(createResolvedMetaFile(file, { success: false, error: "Failed to fetch metadata." }));
      continue;
    }
    if (!available.length) await Promise.race(pending);
    if (signal.aborted) break;
    const worker = available.pop()!;
    apply({ ...createPendingMetaFile(file), status: "decrypting" });
    const job = decryptWithWorker(worker, id, identity, bytes, 30_000, signal)
      .then(result => {
        if (!signal.aborted) apply(createResolvedMetaFile(file, result));
      })
      .finally(() => {
        available.push(worker);
        pending.delete(job);
      });
    pending.add(job);
  }
  await Promise.all(pending);
}
