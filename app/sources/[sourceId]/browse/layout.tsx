import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { PassphraseGate } from "@/components/passphrase-gate";
import { SelectionProvider } from "@/components/selection-provider";
import { DriveHeader } from "@/components/drive-header";
import { FileDownloadProvider } from "@/components/file-download-provider";
import { FileUploadProvider } from "@/components/file-upload-provider";
import { MediaPreviewProvider } from "@/components/media-preview-provider";
import { FileDeleteProvider } from "@/components/file-delete-provider";
import { StorageSourceProvider } from "@/hooks/use-storage-source";
import { auth } from "@/lib/auth";
import { requireActiveSource } from "@/lib/storage/server/connections";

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
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");

  const source = await requireActiveSource(session.user.id, sourceId);
  if (!source) redirect("/sources");

  return (
    <StorageSourceProvider key={source.id} sourceId={source.id} label={source.label}>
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
  );
}
