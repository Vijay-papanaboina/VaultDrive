"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { skipToken, useQueries, useQueryClient } from "@tanstack/react-query";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";
import { fetchMetaBytes, fetchMetaList, fetchSubfolders } from "@/lib/drive-client";
import {
  createResolvedMetaFile,
  decryptWithWorker,
  markUndecryptedFilesStopped,
  reconcileMetadataCache,
  replaceMetaFile,
} from "@/lib/meta-decryption";
import type { ProgressiveMetaFile } from "@/types";

const FOLDER_CONCURRENCY = 4;
const DECRYPT_CONCURRENCY = 4;

export function useRecursiveMetaFiles(rootFolderId: string, rootFolderName?: string) {
  const { hasPassphrase, keyVersion, getPassphrase, registerSensitiveCleanup, setDismissedPassphraseError } = useCrypto();
  const { sourceId, encryptedMeta } = useStorageSource();
  const queryClient = useQueryClient();
  const [refreshKey, setRefreshKey] = useState(0);
  const [files, setFiles] = useState<ProgressiveMetaFile[]>([]);
  const [folderIdToPath, setFolderIdToPath] = useState<Record<string, string>>({});
  // Pin the displayed folders while allowing normal cache collection on exit.
  useQueries({ queries: Object.keys(folderIdToPath).map((id) => ({ queryKey: ["decrypted-folder", id], queryFn: skipToken, enabled: false })) });
  const [isCrawling, setIsCrawling] = useState(false);
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef<AbortController | null>(null);

  const clearSensitiveState = useCallback(() => {
    operation.current?.abort();
    setFiles([]);
    setFolderIdToPath({});
    setError(null);
    setIsCrawling(false);
    setIsDecrypting(false);
  }, []);

  useEffect(() => registerSensitiveCleanup(clearSensitiveState), [registerSensitiveCleanup, clearSensitiveState]);

  const cancelDecryption = useCallback(() => {
    operation.current?.abort();
    setFiles(markUndecryptedFilesStopped);
    setIsCrawling(false);
    setIsDecrypting(false);
  }, []);

  const refetch = useCallback(() => {
    for (const file of files) {
      if (file.decryptError) encryptedMeta.delete(file.driveFile.id);
    }
    for (const id of new Set([rootFolderId, ...Object.keys(folderIdToPath)])) {
      for (const prefix of ["subfolders", "meta-list"]) {
        void queryClient.invalidateQueries({ queryKey: [prefix, id], refetchType: "none" });
      }
    }
    void queryClient.invalidateQueries({ queryKey: ["breadcrumbs", rootFolderId] });
    clearSensitiveState();
    setDismissedPassphraseError(false);
    setRefreshKey((key) => key + 1);
  }, [clearSensitiveState, encryptedMeta, files, folderIdToPath, queryClient, rootFolderId, setDismissedPassphraseError]);

  useEffect(() => {
    const identity = getPassphrase();
    if (!identity || !hasPassphrase || !rootFolderId) return;

    const controller = new AbortController();
    const { signal } = controller;
    operation.current = controller;
    const workers: Worker[] = [];
    const terminateWorkers = () => {
      for (const worker of workers.splice(0)) worker.terminate();
    };

    async function decryptBatch(folders: { id: string; files: ProgressiveMetaFile[] }[]) {
      const jobs = folders.flatMap(({ id, files }) => files.filter((file) => !file.decrypted).map((file) => ({ id, file })));
      if (!jobs.length) return;

      setIsDecrypting(true);
      const count = Math.min(DECRYPT_CONCURRENCY, jobs.length, navigator.hardwareConcurrency || DECRYPT_CONCURRENCY);
      while (workers.length < count) workers.push(new Worker(new URL("../lib/decrypt.worker.ts", import.meta.url)));
      let cursor = 0;
      await Promise.all(workers.slice(0, count).map(async (worker) => {
        while (!signal.aborted && cursor < jobs.length) {
          const { id, file } = jobs[cursor++];
          const cacheKey = ["decrypted-folder", id];
          const fileId = file.driveFile.id;
          const apply = (next: ProgressiveMetaFile) => {
            setFiles((previous) => replaceMetaFile(previous, fileId, next));
            queryClient.setQueryData<ProgressiveMetaFile[]>(cacheKey, (previous) =>
              previous ? replaceMetaFile(previous, fileId, next) : previous,
            );
          };
          apply({ ...file, status: "downloading" });
          try {
            const cached = encryptedMeta.get(file.driveFile);
            const bytes = cached ?? await fetchMetaBytes(sourceId, fileId, signal);
            signal.throwIfAborted();
            if (!cached) encryptedMeta.set(file.driveFile, bytes);
            apply({ ...file, status: "decrypting" });
            const result = await decryptWithWorker(worker, fileId, identity!, bytes, 30_000, signal);
            if (!signal.aborted) apply(createResolvedMetaFile(file.driveFile, result));
          } catch (error) {
            if (!signal.aborted) {
              apply(createResolvedMetaFile(file.driveFile, {
                success: false,
                error: error instanceof Error ? error.message : "Decryption failed.",
              }));
            }
          }
        }
      }));
      if (!signal.aborted) setIsDecrypting(false);
    }

    async function crawl() {
      setFiles([]);
      setFolderIdToPath({});
      setError(null);
      setIsCrawling(true);
      setIsDecrypting(false);
      const pathMap: Record<string, string> = { [rootFolderId]: rootFolderName || rootFolderId };
      const queue = [rootFolderId];
      const seen = new Set(queue);

      try {
        for (let cursor = 0; cursor < queue.length;) {
          signal.throwIfAborted();
          const batch = queue.slice(cursor, cursor + FOLDER_CONCURRENCY);
          cursor += batch.length;
          const results = await Promise.all(batch.map(async (id) => {
            const [children, listing] = await Promise.all([
              queryClient.fetchQuery({
                queryKey: ["subfolders", id],
                queryFn: ({ signal: querySignal }) => fetchSubfolders(sourceId, id, AbortSignal.any([signal, querySignal])),
                retry: false,
              }),
              queryClient.fetchQuery({
                queryKey: ["meta-list", id],
                queryFn: ({ signal: querySignal }) => fetchMetaList(sourceId, id, AbortSignal.any([signal, querySignal])),
                retry: false,
              }),
            ]);
            return { id, children, listing: listing.map((file) => ({ ...file, folderId: id })) };
          }));
          signal.throwIfAborted();

          const folders = results.map(({ id, children, listing }) => {
            for (const child of children) {
              if (seen.has(child.id)) continue;
              seen.add(child.id);
              pathMap[child.id] = `${pathMap[id]}/${child.name}`;
              queue.push(child.id);
            }
            const cacheKey = ["decrypted-folder", id];
            const cached = queryClient.getQueryData<ProgressiveMetaFile[]>(cacheKey);
            const files = reconcileMetadataCache(listing, cached);
            queryClient.setQueryData(cacheKey, files);
            return { id, files };
          });
          setFolderIdToPath({ ...pathMap });
          setFiles((previous) => [...previous, ...folders.flatMap(({ files }) => files)]);
          await decryptBatch(folders);
        }
      } catch (error) {
        if (!signal.aborted) {
          setError(error instanceof Error ? error.message : "Folder search failed.");
          setFiles(markUndecryptedFilesStopped);
        }
      } finally {
        terminateWorkers();
        if (!signal.aborted) {
          setIsCrawling(false);
          setIsDecrypting(false);
          controller.abort();
        }
      }
    }

    void crawl();
    return () => {
      controller.abort();
      terminateWorkers();
      if (operation.current === controller) operation.current = null;
    };
  }, [getPassphrase, hasPassphrase, keyVersion, queryClient, refreshKey, rootFolderId, rootFolderName, sourceId, encryptedMeta]);

  return {
    files: hasPassphrase ? files : [],
    isCrawling: hasPassphrase && isCrawling,
    isListLoading: hasPassphrase && isCrawling && files.length === 0,
    isDecrypting: hasPassphrase && isDecrypting,
    error,
    refetch,
    cancelDecryption,
    folderIdToPath,
  };
}
