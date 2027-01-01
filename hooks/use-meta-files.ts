"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";
import { decryptMetadataBatch } from "@/lib/metadata-batch";
import { fetchMetaList } from "@/lib/drive-client";
import {
  markUndecryptedFilesStopped,
  replaceMetaFile,
  revokeThumbnailUrls,
  reconcileMetadataCache,
  sortDriveFilesNewestFirst,
} from "@/lib/meta-decryption";
import type { ProgressiveMetaFile, DriveMetaFile } from "@/types";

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

    const apply = (file: ProgressiveMetaFile) => {
      if (cancelled || cancelRequestedRef.current) return;
      const id = file.driveFile.id;
      setFiles(prev => replaceMetaFile(prev, id, file));
      queryClient.setQueryData<ProgressiveMetaFile[]>(decryptedQueryKey, prev =>
        prev ? replaceMetaFile(prev, id, file) : prev
      );
    };

    // Worker pool setup: dynamically capped at number of logical CPU cores (between 2 and 10)
    const workerCount = Math.min(navigator.hardwareConcurrency || 2, 10, filesToDecrypt.length);
    const workers: Worker[] = [];
    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(new URL("../lib/decrypt.worker.ts", import.meta.url));
      workers.push(worker);
    }
    activeWorkersRef.current = workers;

    async function processDecryption() {
      setDecryptError(null);
      for (const file of currentFiles) {
        if (!file.decrypted) apply({ ...file, status: "downloading" });
      }
      try {
        await decryptMetadataBatch(sourceId, encryptedMeta, filesToDecrypt, workers, passphrase!, decryptionAbort.signal, apply);
      } catch (error) {
        if (!decryptionAbort.signal.aborted) setDecryptError(error instanceof Error ? error.message : "Decryption failed");
      } finally {
        if (!cancelled && !cancelRequestedRef.current) setIsDecrypting(false);
        workers.splice(0).forEach(worker => worker.terminate());
        if (activeWorkersRef.current === workers) activeWorkersRef.current = [];
      }
    }

    processDecryption();

    return () => {
      cancelled = true;
      decryptionAbort.abort();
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
