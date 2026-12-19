"use client";

import { createContext, useCallback, useContext, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { QueryProvider } from "@/components/query-provider";
import { useCrypto } from "@/hooks/use-crypto";
import { revokeThumbnailUrls } from "@/lib/meta-decryption";
import type { ProgressiveMetaFile } from "@/types";

export interface StorageSource {
  sourceId: string;
  label: string;
  provider: string;
  readOnly: boolean;
  canUpload: boolean;
}

const StorageSourceContext = createContext<StorageSource | null>(null);

function SourceQueryCacheCleanup({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const { registerSensitiveCleanup } = useCrypto();
  const clearSourceCache = useCallback(() => queryClient.clear(), [queryClient]);

  useEffect(() => {
    const unsubscribe = queryClient.getQueryCache().subscribe(({ type, query }) => {
      const { data } = query.state;
      if (type === "removed" && query.queryKey[0] === "decrypted-folder" && Array.isArray(data)) {
        revokeThumbnailUrls(data as ProgressiveMetaFile[]);
      }
    });
    const unregister = registerSensitiveCleanup(clearSourceCache);
    return () => {
      unregister();
      clearSourceCache();
      unsubscribe();
    };
  }, [clearSourceCache, queryClient, registerSensitiveCleanup]);

  return children;
}

export function StorageSourceProvider({
  sourceId,
  label,
  provider,
  readOnly,
  canUpload,
  children,
}: StorageSource & { children: React.ReactNode }) {
  const source = { sourceId, label, provider, readOnly, canUpload };

  return (
    <StorageSourceContext.Provider value={source}>
      <QueryProvider>
        <SourceQueryCacheCleanup>{children}</SourceQueryCacheCleanup>
      </QueryProvider>
    </StorageSourceContext.Provider>
  );
}

export function useStorageSource(): StorageSource {
  const source = useContext(StorageSourceContext);
  if (!source) throw new Error("useStorageSource must be used within StorageSourceProvider");
  return source;
}
