import { runParallelDownload } from "@/lib/parallel-download";
import { openRandomAccessAgeReader } from "@/lib/random-access-age-reader";
import { openStorageRead } from "@/lib/storage-read";

const PREVIEW_DOWNLOAD_CHUNK_BYTES = 3 * 1024 * 1024;
const MEBIBYTE_BYTES = 1024 * 1024;

export interface MemoryPreviewDownloadOptions {
  identity: string;
  sourceId: string;
  metaFileId: string;
  mime: string;
  maxBytes: number;
  expectedSize?: number;
  requestsPerDownload: number;
  signal: AbortSignal;
  onProgress: (downloaded: number, total: number) => void;
}

function abortError() {
  return new DOMException("Preview download was cancelled.", "AbortError");
}

function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw abortError();
}

export async function downloadMemoryPreview({
  identity,
  sourceId,
  metaFileId,
  mime,
  maxBytes,
  expectedSize,
  requestsPerDownload,
  signal,
  onProgress,
}: MemoryPreviewDownloadOptions): Promise<Blob> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("The preview size limit must be a positive number of bytes.");
  }
  if (!Number.isSafeInteger(requestsPerDownload) || requestsPerDownload <= 0) {
    throw new Error("The preview download request limit is invalid.");
  }
  assertActive(signal);

  const reader = await openRandomAccessAgeReader({
    identity,
    expectedSize,
    signal,
    source: openStorageRead(sourceId, metaFileId, { signal }),
  });
  const chunks: Uint8Array<ArrayBuffer>[] = [];

  try {
    assertActive(signal);

    const total = reader.originalSize;
    if (total <= 0) throw new Error("This file is empty and cannot be previewed.");
    if (total > maxBytes) {
      const maximumMiB = Math.floor(maxBytes / MEBIBYTE_BYTES);
      throw new Error(`This file exceeds the ${maximumMiB} MiB preview limit. Download it to open the full file.`);
    }

    onProgress(0, total);
    await runParallelDownload({
      start: 0,
      end: total,
      chunkSize: PREVIEW_DOWNLOAD_CHUNK_BYTES,
      getConcurrency: () => requestsPerDownload,
      signal,
      read: (offset, length, requestSignal) => reader.read(offset, length, requestSignal),
      write: async (bytes) => {
        assertActive(signal);
        chunks.push(bytes.slice());
      },
      retainWrittenBytes: false,
      onCommit: (offset, length) => {
        assertActive(signal);
        onProgress(offset + length, total);
      },
      onPhase: () => undefined,
      assertCurrent: () => assertActive(signal),
    });

    assertActive(signal);
    return new Blob(chunks, { type: mime });
  } finally {
    reader.close();
    for (const chunk of chunks) chunk.fill(0);
    chunks.length = 0;
  }
}
