import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Cloud, Folder, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SourcesSignOut } from "@/components/sources-sign-out";
import { auth } from "@/lib/auth";
import { listStorageSources } from "@/lib/storage/server/connections";
import { storageBrowsePath } from "@/lib/storage-paths";

const notices: Record<string, string> = {
  "not-configured": "Google Drive connections are unavailable. Ask your VaultDrive administrator to check the Google OAuth settings and storage credential encryption key.",
  "s3-not-configured": "Amazon S3 connections are unavailable. Ask your VaultDrive administrator to configure the AWS workload role.",
  "invalid-request": "The connection attempt expired or no longer matches this session. Connect again to continue.",
  cancelled: "Google Drive access was not granted. You are still signed in.",
  "connection-failed": "Google Drive could not be connected. Try again and allow the requested permissions.",
};

export default async function SourcesPage({ searchParams }: { searchParams: Promise<{ notice?: string }> }) {
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");
  const sources = await listStorageSources(session.user.id);
  const { notice } = await searchParams;
  const message = typeof notice === "string" && Object.hasOwn(notices, notice) ? notices[notice] : null;

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-12">
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Sources</h1>
        <div className="flex flex-wrap items-center gap-2">
          <form action="/api/sources/connect/s3" method="post">
            <Button type="submit" variant="outline"><Plus className="size-4" />Connect Amazon S3</Button>
          </form>
          <form action="/api/sources/connect/google" method="post">
            <Button type="submit"><Plus className="size-4" />Connect Google Drive</Button>
          </form>
          <SourcesSignOut />
        </div>
      </div>
      {message && <p role="status" className="mb-5 rounded-lg border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-sm text-amber-100">{message}</p>}
      {sources.length === 0 ? (
        <div className="grid min-h-52 place-items-center rounded-xl border border-dashed border-border px-6 text-center">
          <div className="space-y-2">
            <Cloud aria-hidden="true" className="mx-auto mb-4 size-6 text-violet-400" />
            <h2 className="font-medium">No connected sources</h2>
            <p className="text-sm text-muted-foreground">Connect Google Drive or Amazon S3 to open an encrypted vault.</p>
          </div>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {sources.map((source) => (
            <li key={source.id} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
              <Link href={source.rootFolderId
                ? storageBrowsePath(source.id)
                : source.provider === "s3"
                  ? `/sources/${source.id}/setup/s3`
                  : `/sources/${source.id}/setup`} className="flex min-w-0 flex-1 items-center gap-3 rounded-sm focus-visible:outline focus-visible:outline-ring">
                <Folder aria-hidden="true" className="size-5 shrink-0 text-violet-400" />
                <span className="min-w-0">
                  <span className="block truncate font-medium" title={source.label}>{source.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {source.provider === "s3"
                      ? source.rootFolderId
                        ? `Amazon S3 · ${source.allowUploads ? "Uploads enabled" : "Read only"}`
                        : "Amazon S3 · Configure bucket"
                      : source.rootFolderId ? "Google Drive" : "Google Drive · Choose folder"}
                  </span>
                </span>
              </Link>
              <div className="flex shrink-0 items-center gap-1">
                {source.provider === "s3" && source.rootFolderId && (
                  <Link
                    href={`/sources/${source.id}/setup/s3`}
                    className="rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    Upload settings
                  </Link>
                )}
                <form action={`/api/sources/${source.id}/disconnect`} method="post">
                  <Button type="submit" variant="ghost" size="sm" aria-label={`Disconnect ${source.label}`}>Disconnect</Button>
                </form>
              </div>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
