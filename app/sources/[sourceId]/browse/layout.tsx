import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PassphraseGate } from "@/components/passphrase-gate";
import { SelectionProvider } from "@/components/selection-provider";
import { DriveHeader } from "@/components/drive-header";
import { FileDownloadProvider } from "@/components/file-download-provider";
import { FileUploadProvider } from "@/components/file-upload-provider";
import { MediaPreviewProvider } from "@/components/media-preview-provider";
import { FileDeleteProvider } from "@/components/file-delete-provider";
import { StorageSourceProvider } from "@/hooks/use-storage-source";
import { CryptoProvider } from "@/hooks/use-crypto";
import { getPageSession } from "@/lib/page-session";
import { requireActiveSource } from "@/lib/storage/server/connections";
import { getAzureSettings } from "@/lib/storage/server/azure-connections";
import { getGcsSettings } from "@/lib/storage/server/gcs-connections";
import { getS3Settings } from "@/lib/storage/server/s3-connections";

export const metadata: Metadata = {
  title: "VaultDrive: Storage Source",
  description: "Browse encrypted metadata from a connected storage source",
};

interface BrowseLayoutProps {
  children: React.ReactNode;
  params: Promise<{ sourceId: string }>;
}

export default async function BrowseLayout({ children, params }: BrowseLayoutProps) {
  const { sourceId } = await params;
  const session = await getPageSession();
  if (!session) redirect("/");

  const source = await requireActiveSource(session.user.id, sourceId);
  if (!source) redirect("/sources");
  const settings = source.provider === "s3"
    ? await getS3Settings(session.user.id, source.id)
    : source.provider === "gcs" ? await getGcsSettings(session.user.id, source.id)
      : source.provider === "azure" ? await getAzureSettings(session.user.id, source.id) : null;

  return (
    <CryptoProvider key={source.id} sourceId={source.id}>
      <StorageSourceProvider
        key={source.id}
        sourceId={source.id}
        label={source.displayName}
        provider={source.provider}
        readOnly={!["google-drive", "onedrive", "dropbox"].includes(source.provider)}
        canDelete={["google-drive", "onedrive", "dropbox"].includes(source.provider) || Boolean(settings?.allowDeletes)}
        canUpload={["google-drive", "onedrive", "dropbox"].includes(source.provider) || Boolean(settings?.allowUploads)}
      >
        <SelectionProvider>
          <FileDownloadProvider>
            <FileUploadProvider>
              <MediaPreviewProvider>
                <FileDeleteProvider>
                  <div className="flex min-h-screen flex-col">
                    <DriveHeader />
                    <PassphraseGate>
                      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
                        {children}
                      </main>
                    </PassphraseGate>
                  </div>
                </FileDeleteProvider>
              </MediaPreviewProvider>
            </FileUploadProvider>
          </FileDownloadProvider>
        </SelectionProvider>
      </StorageSourceProvider>
    </CryptoProvider>
  );
}
