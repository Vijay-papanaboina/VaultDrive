"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";
import { fetchMetaBytes, fetchMetaList } from "@/lib/drive-client";
import {
  createResolvedMetaFile,
  decryptWithWorker,
  DOWNLOAD_CONCURRENCY,
  markUndecryptedFilesStopped,
  replaceMetaFile,
  revokeThumbnailUrls,
  reconcileMetadataCache,
  sortDriveFilesNewestFirst,
} from "@/lib/meta-decryption";
import type { ProgressiveMetaFile, DriveMetaFile, DecryptionStatus } from "@/types";

interface UseMetaFilesResult {
  files: ProgressiveMetaFile[];
  isListLoading: boolean;   // Stage 1: fetching list from Drive
  isDecrypting: boolean;    // Stage 2: decrypting files in batches
  error: string | null;     // top-level error (list fetch failed etc.)
  refetch: () => void;
  cancelDecryption: () => void;
}

export function useMetaFiles(
  folderId: string,
  initialFiles?: DriveMetaFile[]
): UseMetaFilesResult {
  const { hasPassphrase, keyVersion, getPassphrase, registerSensitiveCleanup, setDismissedPassphraseError } = useCrypto();
  const { sourceId, encryptedMeta } = useStorageSource();
  const queryClient = useQueryClient();
  // Keep displayed thumbnail URLs alive until this folder is left.
  useQuery({ queryKey: ["decrypted-folder", folderId], queryFn: skipToken, enabled: false });

  const { data: driveFiles, error: listError, isFetching: isListLoading, dataUpdatedAt } = useQuery<DriveMetaFile[]>({
    queryKey: ["meta-list", folderId],
    queryFn: ({ signal }) => fetchMetaList(sourceId, folderId, signal),
    enabled: !!folderId && hasPassphrase,
    initialData: initialFiles,
  });

  const [files, setFiles] = useState<ProgressiveMetaFile[]>([]);
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const activeFetchesRef = useRef<Set<AbortController>>(new Set());
  const activeWorkersRef = useRef<Worker[]>([]);
  const decryptionAbortRef = useRef<AbortController | null>(null);
  const latestFilesRef = useRef<ProgressiveMetaFile[]>([]);

  useEffect(() => {
    latestFilesRef.current = files;
  }, [files]);

  const clearSensitiveState = useCallback(() => {
    cancelRequestedRef.current = true;
    decryptionAbortRef.current?.abort();
    decryptionAbortRef.current = null;
    activeFetchesRef.current.forEach((controller) => controller.abort());
    activeFetchesRef.current.clear();
    activeWorkersRef.current.forEach((worker) => worker.terminate());
    activeWorkersRef.current = [];
    revokeThumbnailUrls(latestFilesRef.current);
    latestFilesRef.current = [];
    setFiles([]);
    setIsDecrypting(false);
    setDecryptError(null);
  }, []);

  useEffect(() => registerSensitiveCleanup(clearSensitiveState), [clearSensitiveState, registerSensitiveCleanup]);

  const refetch = useCallback(() => {
    cancelRequestedRef.current = false;
    setDecryptError(null);
    setDismissedPassphraseError(false);
    for (const file of latestFilesRef.current) {
      if (file.decryptError) encryptedMeta.delete(file.driveFile.id);
    }
    for (const prefix of ["meta-list", "subfolders", "breadcrumbs"]) {
      void queryClient.invalidateQueries({ queryKey: [prefix, folderId] });
    }
  }, [queryClient, folderId, encryptedMeta, setDismissedPassphraseError]);

  const cancelDecryption = useCallback(() => {
    cancelRequestedRef.current = true;
    decryptionAbortRef.current?.abort();
    decryptionAbortRef.current = null;
    activeFetchesRef.current.forEach((controller) => controller.abort());
    activeFetchesRef.current.clear();
    activeWorkersRef.current.forEach((worker) => worker.terminate());
    activeWorkersRef.current = [];
    setIsDecrypting(false);

    const decryptedQueryKey = ["decrypted-folder", folderId];

    setFiles((prev) => markUndecryptedFilesStopped(prev));

    queryClient.setQueryData<ProgressiveMetaFile[]>(decryptedQueryKey, (prev) =>
      prev ? markUndecryptedFilesStopped(prev) : prev
    );
  }, [folderId, queryClient, setIsDecrypting, setFiles]);

  useEffect(() => {
    if (!folderId || !hasPassphrase || !driveFiles) return;

    const passphrase = getPassphrase();
    if (!passphrase) return;

    let cancelled = false;
    cancelRequestedRef.current = false;
    const activeFetches = activeFetchesRef.current;
    const decryptionAbort = new AbortController();
    decryptionAbortRef.current = decryptionAbort;
    const decryptedQueryKey = ["decrypted-folder", folderId];
    const listing = sortDriveFilesNewestFirst(driveFiles);
    const currentFiles = reconcileMetadataCache(listing, queryClient.getQueryData(decryptedQueryKey));
    const filesToDecrypt = currentFiles.filter(file => !file.decrypted).map(file => file.driveFile);
    const publishListing = () => {
      setFiles(currentFiles);
      queryClient.setQueryData(decryptedQueryKey, currentFiles);
      setIsDecrypting(filesToDecrypt.length > 0);
    };
    publishListing();
    if (!filesToDecrypt.length) return;

    const updateFileStatus = (fileId: string, status: DecryptionStatus) => {
      if (cancelled || cancelRequestedRef.current) return;
      setFiles((prev) => {
        const match = prev.find((f) => f.driveFile.id === fileId);
        if (!match) return prev;
        return replaceMetaFile(prev, fileId, { ...match, status });
      });
      queryClient.setQueryData<ProgressiveMetaFile[]>(decryptedQueryKey, (prev) => {
        if (!prev) return prev;
        const match = prev.find((f) => f.driveFile.id === fileId);
        if (!match) return prev;
        return replaceMetaFile(prev, fileId, { ...match, status });
      });
    };

    // Worker pool setup: dynamically capped at number of logical CPU cores (between 2 and 10)
    const workerCount = Math.min(navigator.hardwareConcurrency || 2, 10, filesToDecrypt.length);
    const workers: Worker[] = [];
    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(new URL("../lib/decrypt.worker.ts", import.meta.url));
      workers.push(worker);
    }
    activeWorkersRef.current = workers;

    let nextJobIndex = 0;

    async function downloader() {
      while (
        nextJobIndex < filesToDecrypt.length &&
        !cancelled &&
        !cancelRequestedRef.current
      ) {
        const index = nextJobIndex++;
        if (index >= filesToDecrypt.length) break;

        const file = filesToDecrypt[index];

        try {
          updateFileStatus(file.id, "downloading");

          // Fetch bytes on main thread (highly non-blocking I/O)
          const controller = new AbortController();
          activeFetches.add(controller);
          let bytes: Uint8Array;
          try {
            const cached = encryptedMeta.get(file);
            bytes = cached ?? await fetchMetaBytes(sourceId, file.id, controller.signal);
            if (!cached && !cancelled && !cancelRequestedRef.current) encryptedMeta.set(file, bytes);
          } finally {
            activeFetches.delete(controller);
          }

          if (cancelled || cancelRequestedRef.current) break;

          updateFileStatus(file.id, "decrypting");

          // Delegate CPU heavy decryption to worker and await result
          const worker = workers[index % workerCount];
          const decrypted = await decryptWithWorker(
            worker,
            file.id,
            passphrase!,
            bytes,
            30000,
            decryptionAbort.signal
          );

          if (!cancelled && !cancelRequestedRef.current) {
            const nextFile = createResolvedMetaFile(file, decrypted);
            // Update React state purely
            setFiles((prev) => replaceMetaFile(prev, file.id, nextFile));

            // Update React Query Cache independently outside of React state updaters
            queryClient.setQueryData<ProgressiveMetaFile[]>(decryptedQueryKey, (prev) => {
              if (!prev) return prev;
              return replaceMetaFile(prev, file.id, nextFile);
            });
          }
        } catch (err) {
          if (!cancelled && !cancelRequestedRef.current) {
            const msg = err instanceof Error ? err.message : "Decryption failed";
            const nextFile = createResolvedMetaFile(file, { success: false, error: msg });

            // Update React state purely
            setFiles((prev) => replaceMetaFile(prev, file.id, nextFile));

            // Update React Query Cache independently outside of React state updaters
            queryClient.setQueryData<ProgressiveMetaFile[]>(decryptedQueryKey, (prev) => {
              if (!prev) return prev;
              return replaceMetaFile(prev, file.id, nextFile);
            });
          }
        }
      }
    }

    async function processDecryption() {
      setDecryptError(null);

      // Start DOWNLOAD_CONCURRENCY concurrent download routines
      const pool = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, filesToDecrypt.length) }).map(() => downloader());
      await Promise.all(pool);

      if (!cancelled && !cancelRequestedRef.current) setIsDecrypting(false);
      workers.forEach(worker => worker.terminate());
      if (activeWorkersRef.current === workers) activeWorkersRef.current = [];
    }

    processDecryption();

    return () => {
      cancelled = true;
      decryptionAbort.abort();
      activeFetches.forEach((controller) => controller.abort());
      activeFetches.clear();
      workers.forEach((w) => w.terminate());
      if (activeWorkersRef.current === workers) activeWorkersRef.current = [];
      if (decryptionAbortRef.current === decryptionAbort) decryptionAbortRef.current = null;
    };
  }, [
    folderId,
    sourceId,
    hasPassphrase,
    keyVersion,
    driveFiles,
    getPassphrase,
    queryClient,
    dataUpdatedAt,
    encryptedMeta,
  ]);

  const queryError = listError || decryptError;
  const errorMsg = queryError
    ? queryError instanceof Error ? queryError.message : String(queryError)
    : null;

  return {
    files: hasPassphrase ? files : [],
    isListLoading: hasPassphrase ? isListLoading : false,
    isDecrypting: hasPassphrase ? isDecrypting : false,
    error: errorMsg,
    refetch,
    cancelDecryption,
  };
}
