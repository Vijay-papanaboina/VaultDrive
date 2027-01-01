import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { readStorageJson } from "@/lib/storage/server/body";
import type { StorageConnector } from "@/lib/storage/server/connector";
import { MAX_ENCRYPTED_METADATA_BYTES, MAX_METADATA_BATCH_FILES } from "@/lib/metadata-limits";
import { NO_STORE, storageConnectorForOwner, withStorageSession } from "@/lib/storage/server/request";

const CONCURRENCY = 4;

function metadataStream(connector: StorageConnector, ids: string[], signal: AbortSignal) {
  const controller = new AbortController();
  const upstream = AbortSignal.any([signal, controller.signal]);
  const pending = new Map<number, Promise<{ index: number; bytes?: Uint8Array }>>();
  async function read(index: number) {
    try {
      const response = await connector.readMetadata(ids[index], upstream);
      const bytes = await readBoundedRequestBody(response, MAX_ENCRYPTED_METADATA_BYTES);
      return { index, bytes };
    } catch {
      return { index };
    }
  }

  let next = 0;
  return new ReadableStream<Uint8Array>({
    async pull(stream) {
      if (next === ids.length && !pending.size) {
        stream.close();
        return;
      }
      upstream.throwIfAborted();
      while (pending.size < CONCURRENCY && next < ids.length) {
        const index = next++;
        pending.set(index, read(index));
      }
      const { index, bytes } = await Promise.race(pending.values());
      if (controller.signal.aborted) return;
      upstream.throwIfAborted();
      pending.delete(index);
      // Each frame is a big-endian request index and byte length, then ciphertext.
      // A zero length marks a failed item without discarding the other files.
      const header = new Uint8Array(8);
      const view = new DataView(header.buffer);
      view.setUint32(0, index);
      view.setUint32(4, bytes?.length ?? 0);
      stream.enqueue(header);
      if (bytes?.length) stream.enqueue(bytes);
    },
    cancel() {
      controller.abort();
      pending.clear();
    },
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  return withStorageSession(request, async ({ user }) => {
    const { ids } = await readStorageJson(request, 32 * 1024);
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_METADATA_BATCH_FILES ||
        new Set(ids).size !== ids.length ||
        !ids.every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,1400}$/.test(id))) {
      return new Response(null, { status: 400, headers: NO_STORE });
    }
    const { sourceId } = await params;
    const connector = await storageConnectorForOwner(user.id, sourceId);
    return new Response(metadataStream(connector, ids, request.signal), {
      headers: { ...NO_STORE, "Content-Type": "application/octet-stream" },
    });
  }, { cached: true });
}
