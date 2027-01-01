"use client";

import { useQuery } from "@tanstack/react-query";
import { useMetaFiles } from "@/hooks/use-meta-files";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";
import { FolderList } from "@/components/folder-list";
import { BreadcrumbNav } from "@/components/breadcrumb-nav";
import { DecryptionErrorDialog } from "@/components/decryption-error-dialog";
import { DriveFileBrowser } from "@/components/drive-file-browser";
import FolderLoading from "@/app/drive/[folderId]/loading";
import type { DriveFolder, BreadcrumbItem } from "@/types";
import { Folder, Search, Upload } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { UploadModal } from "@/components/upload-modal";
import { fetchBreadcrumbs, fetchSubfolders } from "@/lib/drive-client";
import { breadcrumbsToRelativePath } from "@/lib/drive-path";
import { storageBrowsePath } from "@/lib/storage-paths";
import { useDecryptionErrorPrompt } from "@/hooks/use-decryption-error-prompt";

interface FolderViewProps {
  folderId: string;
}

export function FolderView({ folderId }: FolderViewProps) {
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const { sourceId, canUpload } = useStorageSource();
  const {
    hasPassphrase,
    clearPassphrase,
    dismissedPassphraseError,
    setDismissedPassphraseError,
  } = useCrypto();

  const {
    files,
    isListLoading,
    isDecrypting,
    error: metaError,
    refetch,
    cancelDecryption,
  } = useMetaFiles(folderId);

  const {
    data: subFolders = [],
    isLoading: isFoldersLoading,
    error: foldersError,
  } = useQuery<DriveFolder[]>({
    queryKey: ["subfolders", folderId],
    queryFn: ({ signal }) => fetchSubfolders(sourceId, folderId, signal),
    enabled: !!folderId && hasPassphrase,
  });

  const {
    data: breadcrumbs = [],
    isLoading: isPathLoading,
    error: pathError,
  } = useQuery<BreadcrumbItem[]>({
    queryKey: ["breadcrumbs", folderId],
    queryFn: ({ signal }) => fetchBreadcrumbs(sourceId, folderId, signal),
    enabled: !!folderId && hasPassphrase,
  });

  const relativePath = breadcrumbsToRelativePath(breadcrumbs);

  const isLoading = isFoldersLoading || isPathLoading;
  const decryptPrompt = useDecryptionErrorPrompt({
    files,
    dismissedPassphraseError,
    setDismissedPassphraseError,
    clearPassphrase,
    cancelDecryption,
  });

  if (isLoading) {
    return <FolderLoading />;
  }

  const combinedError =
    metaError || foldersError?.message || pathError?.message || null;

  return (
    <div className="flex flex-col gap-6">
      {/* Breadcrumb & Recursive View Action */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>{breadcrumbs.length > 0 && <BreadcrumbNav path={breadcrumbs} />}</div>
        <Link
          href={storageBrowsePath(sourceId, folderId, true)}
          className="flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-300 transition-colors hover:border-violet-400/60 hover:bg-violet-500/20"
        >
          <Search className="h-3.5 w-3.5" />
          <span>Open in Recursive</span>
        </Link>
      </div>

      {/* Subfolders List */}
      {subFolders.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Folder className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
              Folders
            </h2>
          </div>
          <FolderList folders={subFolders} />
        </section>
      )}

      <DriveFileBrowser
        folderId={folderId}
        heading="Files"
        headingAccessory={canUpload ? (
          <button
            type="button"
            onClick={() => setIsUploadOpen(true)}
            className="ml-1 flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 transition-colors hover:border-emerald-400/60 hover:bg-emerald-500/20"
          >
            <Upload className="h-3.5 w-3.5" />Upload
          </button>
        ) : undefined}
        files={files}
        isListLoading={isListLoading}
        isDecrypting={isDecrypting}
        error={combinedError}
        relativePath={relativePath}
        onRefresh={refetch}
        searchPlaceholder="Search files..."
        emptyMessage={'No `.meta` files in this folder.'}
        noMatchesMessage={(query) => `No files in this folder match "${query}".`}
      />

      <DecryptionErrorDialog
        open={decryptPrompt.isOpen}
        description="Some files in this folder could not be decrypted. They may belong to another vault or be damaged."
        onOpenChange={decryptPrompt.setIsOpen}
        onCancel={decryptPrompt.dismiss}
        onStop={decryptPrompt.stop}
        onReenter={decryptPrompt.reenter}
      />
      {canUpload && (
        <UploadModal
          folderId={folderId}
          open={isUploadOpen}
          onOpenChange={setIsUploadOpen}
        />
      )}
    </div>
  );
}
