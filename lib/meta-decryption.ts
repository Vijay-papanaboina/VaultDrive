import type { DriveMetaFile, MetaDetails, ProgressiveMetaFile } from "@/types";

export const DOWNLOAD_CONCURRENCY = 20;
export const DECRYPTION_STOPPED_ERROR = "Decryption stopped";

export interface WorkerDecryptResult {
  success: boolean;
  result?: {
    details: MetaDetails;
    thumbnailBytes?: Uint8Array | null;
    thumbnailFilename?: string | null;
    thumbnailMimeType?: string | null;
  };
  error?: string;
}

export function sortDriveFilesNewestFirst<T extends Pick<DriveMetaFile, "createdTime" | "modifiedTime">>(
  files: T[]
) {
  return [...files].sort((a, b) => {
    const dateA = a.createdTime
      ? new Date(a.createdTime).getTime()
      : (a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0);
    const dateB = b.createdTime
      ? new Date(b.createdTime).getTime()
      : (b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0);
    return dateB - dateA;
  });
}

export function createPendingMetaFile(file: DriveMetaFile): ProgressiveMetaFile {
  return {
    driveFile: file,
    originalFileName: file.name.replace(/\.meta$/i, ""),
    decrypted: false,
    status: "pending",
  };
}

export function createResolvedMetaFile(
  file: DriveMetaFile,
  decrypted: WorkerDecryptResult
): ProgressiveMetaFile {
  if (decrypted.success && decrypted.result) {
    let thumbnailUrl: string | null = null;
    if (decrypted.result.thumbnailBytes) {
      const blob = new Blob([decrypted.result.thumbnailBytes as unknown as BlobPart], {
        type: decrypted.result.thumbnailMimeType ?? "image/webp",
      });
      thumbnailUrl = URL.createObjectURL(blob);
    }
    return {
      driveFile: file,
      originalFileName: file.name.replace(/\.meta$/i, ""),
      decrypted: true,
      status: "decrypted",
      details: decrypted.result.details,
      thumbnailBytes: decrypted.result.thumbnailBytes ?? null,
      thumbnailFilename: decrypted.result.thumbnailFilename ?? null,
      thumbnailMimeType: decrypted.result.thumbnailMimeType ?? null,
      thumbnailUrl,
    };
  }

  return {
    driveFile: file,
    originalFileName: file.name.replace(/\.meta$/i, ""),
    decrypted: true,
    status: "error",
    decryptError: decrypted.error || "Decryption failed",
  };
}

export function replaceMetaFile(
  files: ProgressiveMetaFile[],
  fileId: string,
  nextFile: ProgressiveMetaFile
) {
  const updated = [...files];
  const pos = updated.findIndex((file) => file.driveFile.id === fileId);
  if (pos !== -1) {
    updated[pos] = nextFile;
  }
  return updated;
}

export function upsertMetaFile(
  files: ProgressiveMetaFile[],
  fileId: string,
  nextFile: ProgressiveMetaFile
) {
  const updated = [...files];
  const pos = updated.findIndex((file) => file.driveFile.id === fileId);
  if (pos !== -1) {
    updated[pos] = nextFile;
  } else {
    updated.push(nextFile);
  }
  return updated;
}

export function markUndecryptedFilesStopped(files: ProgressiveMetaFile[]) {
  return files.map((file) =>
    file.decrypted
      ? file
      : {
          ...file,
          decrypted: true,
          status: "error" as const,
          decryptError: DECRYPTION_STOPPED_ERROR,
        }
  );
}

export function revokeThumbnailUrls(files: ProgressiveMetaFile[]) {
  for (const file of files) {
    if (file.thumbnailUrl) URL.revokeObjectURL(file.thumbnailUrl);
  }
}

export function matchesMetadataRevision(cached: DriveMetaFile, current: DriveMetaFile) {
  return cached.id === current.id && cached.name === current.name && cached.size === current.size &&
    cached.modifiedTime === current.modifiedTime && cached.revision === current.revision;
}

export function reconcileMetadataCache<T extends DriveMetaFile>(
  listing: T[],
  cached: ProgressiveMetaFile[] = [],
) {
  const entries = new Map(cached.map((file) => [file.driveFile.id, file]));
  const kept = new Set<ProgressiveMetaFile>();
  const files = listing.map((file) => {
    const match = entries.get(file.id);
    if (!match || !match.decrypted || match.decryptError || !matchesMetadataRevision(match.driveFile, file)) {
      return createPendingMetaFile(file);
    }
    kept.add(match);
    return { ...match, driveFile: file };
  });
  revokeThumbnailUrls(cached.filter((file) => !kept.has(file)));
  return files;
}

export async function decryptWithWorker(
  worker: Worker,
  fileId: string,
  identity: string,
  encryptedData: Uint8Array,
  timeoutMs = 30000,
  signal?: AbortSignal
): Promise<WorkerDecryptResult> {
  return new Promise<WorkerDecryptResult>((resolve) => {
    let resolved = false;

    const cleanup = () => {
      worker.removeEventListener("message", handleMessage);
      worker.removeEventListener("error", handleError);
      signal?.removeEventListener("abort", handleAbort);
      clearTimeout(timeoutId);
    };

    const finish = (result: WorkerDecryptResult) => {
      cleanup();
      if (!resolved) {
        resolved = true;
        resolve(result);
      }
    };

    const handleMessage = (e: MessageEvent) => {
      if (e.data.fileId === fileId) {
        finish(e.data as WorkerDecryptResult);
      }
    };

    const handleError = (e: ErrorEvent) => {
      finish({ success: false, error: e.message || "Worker error occurred" });
    };

    const handleAbort = () => finish({ success: false, error: DECRYPTION_STOPPED_ERROR });

    const timeoutId = setTimeout(() => {
      finish({ success: false, error: "Decryption timeout" });
    }, timeoutMs);

    if (signal?.aborted) {
      handleAbort();
      return;
    }

    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleError);
    signal?.addEventListener("abort", handleAbort, { once: true });
    worker.postMessage(
      {
        fileId,
        identity,
        encryptedData,
      },
      [encryptedData.buffer]
    );
  });
}
