import Link from "next/link";
import { redirect } from "next/navigation";
import { Cloud, Folder } from "lucide-react";
import { ConnectStoragePicker, SourceActions } from "@/components/storage-source-controls";
import { SourcesSignOut } from "@/components/sources-sign-out";
import { getPageSession } from "@/lib/page-session";
import { listStorageSources } from "@/lib/storage/server/connections";
import { azureFederationConfig } from "@/lib/storage/server/azure-access";
import { gcsBrokerConfig } from "@/lib/storage/server/gcs-access";
import { dropboxAvailable } from "@/lib/storage/server/dropbox-credentials";
import { oneDriveAvailable } from "@/lib/storage/server/onedrive-credentials";
import { googleStorageConfig } from "@/lib/storage/server/google-credentials";
import { s3WorkloadRoleArn } from "@/lib/storage/server/s3-access";
import { storageBrowsePath } from "@/lib/storage-paths";

const notices: Record<string, string> = {
  "not-configured": "Google Drive connections are unavailable. Ask your VaultDrive administrator to check the Google OAuth settings and storage credential encryption key.",
  "azure-not-configured": "Azure Blob Storage is unavailable. Ask your VaultDrive administrator to configure Vercel workload federation.",
  "gcs-not-configured": "Google Cloud Storage is unavailable. Ask your VaultDrive administrator to configure Vercel workload federation.",
  "s3-not-configured": "Amazon S3 connections are unavailable. Ask your VaultDrive administrator to configure the AWS workload role.",
  "invalid-request": "The connection attempt expired or no longer matches this session. Connect again to continue.",
  "dropbox-cancelled": "Dropbox access was cancelled. You are still signed in.",
  "dropbox-failed": "Dropbox could not be connected. Check the Dropbox app settings and try again.",
  "onedrive-cancelled": "OneDrive access was cancelled. You are still signed in.",
  "onedrive-failed": "OneDrive could not be connected. Check the Microsoft app settings and try again.",
  cancelled: "Google Drive access was not granted. You are still signed in.",
  "connection-failed": "Google Drive could not be connected. Try again and allow the requested permissions.",
};

export default async function SourcesPage({ searchParams }: { searchParams: Promise<{ notice?: string }> }) {
  const session = await getPageSession();
  if (!session) redirect("/");
  const sources = await listStorageSources(session.user.id);
  const { notice } = await searchParams;
  const message = typeof notice === "string" && Object.hasOwn(notices, notice) ? notices[notice] : null;
  let driveAvailable = false;
  try {
    googleStorageConfig();
    driveAvailable = true;
  } catch {
    // The connect endpoint reports the same configuration issue if called directly.
  }
  const providers = {
    googleDrive: driveAvailable,
    onedrive: oneDriveAvailable(),
    dropbox: dropboxAvailable(),
    s3: Boolean(s3WorkloadRoleArn()),
    gcs: Boolean(gcsBrokerConfig()),
    azure: Boolean(azureFederationConfig()),
  };

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-12">
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Sources</h1>
        <div className="flex flex-wrap items-center gap-2">
          <ConnectStoragePicker providers={providers} />
          <SourcesSignOut />
        </div>
      </div>
      {message && <p role="status" className="mb-5 rounded-lg border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-sm text-amber-100">{message}</p>}
      {sources.length === 0 ? (
        <div className="grid min-h-52 place-items-center rounded-xl border border-dashed border-border px-6 text-center">
          <div className="space-y-2">
            <Cloud aria-hidden="true" className="mx-auto mb-4 size-6 text-violet-400" />
            <h2 className="font-medium">No connected sources</h2>
            <p className="text-sm text-muted-foreground">Connect a storage source to open an encrypted vault.</p>
          </div>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {sources.map((source) => {
            const objectStorage = source.provider === "s3" || source.provider === "gcs" || source.provider === "azure";
            const setupPath = `/sources/${source.id}/setup${objectStorage ? "/" + source.provider : ""}`;
            const provider = source.provider === "dropbox" ? "Dropbox" : source.provider === "onedrive" ? "OneDrive" : source.provider === "google-drive" ? "Google Drive" : source.provider === "azure" ? "Azure Blob Storage"
              : source.provider === "gcs" ? "Google Cloud Storage" : "Amazon S3";
            return (
              <li key={source.id} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
                <Link href={source.rootFolderId
                  ? storageBrowsePath(source.id)
                  : setupPath} className="flex min-w-0 flex-1 items-center gap-3 rounded-sm focus-visible:outline focus-visible:outline-ring">
                  <Folder aria-hidden="true" className="size-5 shrink-0 text-violet-400" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium" title={source.displayName}>{source.displayName}</span>
                    {source.label !== source.displayName && (
                      <span className="block truncate text-xs text-muted-foreground" title={source.label}>{source.label}</span>
                    )}
                    <span className="block text-xs text-muted-foreground">
                      {objectStorage
                        ? source.rootFolderId
                          ? `${provider} · ${source.allowUploads && source.allowDeletes ? "Uploads and deletion enabled" : source.allowDeletes ? "Deletion enabled" : source.allowUploads ? "Uploads enabled" : "Read only"}`
                          : provider + " · Configure bucket"
                        : source.rootFolderId ? provider : provider + " · Choose folder"}
                    </span>
                  </span>
                </Link>
                <SourceActions
                  sourceId={source.id}
                  sourceLabel={source.displayName}
                  canRename={Boolean(source.rootFolderId)}
                  setupPath={setupPath}
                  showUploadSettings={objectStorage && Boolean(source.rootFolderId)}
                />
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
