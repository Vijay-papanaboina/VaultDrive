"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { QueryProvider } from "@/components/query-provider";
import { useCrypto } from "@/hooks/use-crypto";
import { useSession } from "@/lib/auth-client";
import { EncryptedMetaCache } from "@/lib/encrypted-meta-cache";
import { revokeThumbnailUrls } from "@/lib/meta-decryption";
import type { ProgressiveMetaFile } from "@/types";

export interface StorageSource {
  sourceId: string;
  label: string;
  provider: string;
  readOnly: boolean;
  canUpload: boolean;
  canDelete: boolean;
}

type SourceContext = StorageSource & { encryptedMeta: EncryptedMetaCache };
const StorageSourceContext = createContext<SourceContext | null>(null);

function SourceQueryCacheCleanup({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const { registerSensitiveCleanup } = useCrypto();
  const clearSourceCache = useCallback(() => {
    queryClient.removeQueries({ queryKey: ["decrypted-folder"] });
    void queryClient.cancelQueries();
  }, [queryClient]);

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
      queryClient.clear();
      unsubscribe();
    };
  }, [clearSourceCache, queryClient, registerSensitiveCleanup]);

  return children;
}

export function StorageSourceProvider(props: StorageSource & { children: React.ReactNode }) {
  const { data: session } = useSession();
  return <SourceSession key={props.sourceId + ":" + (session?.session.id ?? "")} {...props} />;
}

function SourceSession({ children, ...source }: StorageSource & { children: React.ReactNode }) {
  const [encryptedMeta] = useState(() => new EncryptedMetaCache());
  useEffect(() => () => encryptedMeta.clear(), [encryptedMeta]);

  return (
    <StorageSourceContext.Provider value={{ ...source, encryptedMeta }}>
      <QueryProvider>
        <SourceQueryCacheCleanup>{children}</SourceQueryCacheCleanup>
      </QueryProvider>
    </StorageSourceContext.Provider>
  );
}

export function useStorageSource(): SourceContext {
  const source = useContext(StorageSourceContext);
  if (!source) throw new Error("useStorageSource must be used within StorageSourceProvider");
  return source;
}
