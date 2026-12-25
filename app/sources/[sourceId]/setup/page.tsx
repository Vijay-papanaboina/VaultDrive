import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ArrowLeft, ChevronRight, Folder } from "lucide-react";
import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";
import { dropboxConnector } from "@/lib/storage/server/dropbox-connector";
import { oneDriveGraph, encodeId } from "@/lib/storage/server/onedrive-graph";
import { listFolders } from "@/lib/google-drive";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { getDriveAccessToken } from "@/lib/storage/server/google-credentials";
import { getDriveFolder, scopedDriveFolderPath } from "@/lib/storage/server/google-drive-connector";
import { storageBrowsePath } from "@/lib/storage-paths";

export default async function DriveSetupPage({ params, searchParams }: {
  params: Promise<{ sourceId: string }>;
  searchParams: Promise<{ folder?: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");
  const { sourceId } = await params;
  const source = await getOwnedSource(session.user.id, sourceId);
  if (!source || !["google-drive", "onedrive", "dropbox"].includes(source.provider)) redirect("/sources");
  if (source.rootFolderId) redirect(storageBrowsePath(source.id));
  const { folder } = await searchParams;
  const base = `/sources/${source.id}/setup`;
  const microsoft = source.provider === "onedrive";
  const dropbox = source.provider === "dropbox";
  const drive = dropbox ? "Dropbox" : microsoft ? "OneDrive" : "My Drive";
  const listing = await (async () => {
    try {
      if (dropbox) {
        const connector = dropboxConnector(source);
        const signal = AbortSignal.timeout(30_000);
        const path = await connector.breadcrumbs(typeof folder === "string" ? folder : "root", signal);
        const current = path.at(-1)!;
        const folders = await connector.listFolders(current.id, signal);
        return { current, folders, path };
      }
      if (microsoft) {
        const graph = oneDriveGraph(source);
        const path = await graph.path(typeof folder === "string" ? folder : "root");
        const current = path.at(-1)!;
        const folders = (await graph.children(current.id)).filter(item => item.folder)
          .map(item => ({ id: encodeId(item.id), name: item.name }));
        return { current, folders, path };
      }
      const { accessToken } = await getDriveAccessToken(source);
      const root = await getDriveFolder(accessToken, "root");
      const path = await scopedDriveFolderPath(accessToken, root.id, typeof folder === "string" ? folder : "root");
      const current = path.at(-1)!;
      const folders = await listFolders(accessToken, current.id);
      return { current, folders, path };
    } catch {
      return null;
    }
  })();

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-12">
      <Link href="/sources" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Sources
      </Link>
      <h1 className="text-2xl font-semibold">Choose a {dropbox ? "Dropbox" : microsoft ? "OneDrive" : "Drive"} folder</h1>
      <p className="mt-2 break-all text-sm text-muted-foreground">{source.label}</p>
      <p className="mt-2 text-sm text-muted-foreground">{dropbox
        ? "Dropbox grants VaultDrive access to your files. VaultDrive uses the folder you select and relays encrypted upload chunks through its server."
        : microsoft
        ? "Microsoft grants VaultDrive read and write access to your OneDrive. VaultDrive browses the folder you select and uses temporary links for transfers."
        : "VaultDrive browses the folder you select. Direct downloads and previews use a short-lived Google token that can read across this Drive account."}</p>
      {listing ? (
        <div className="mt-6 space-y-3">
          <nav aria-label="Drive folder path" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            {listing.path.map((entry, index) => (
              <Link key={entry.id} href={index === 0 ? base : `${base}?folder=${encodeURIComponent(entry.id)}`} className="break-all hover:text-foreground">
                {index === 0 ? drive : entry.name}
              </Link>
            ))}
          </nav>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {listing.folders.map((entry) => (
              <li key={entry.id}>
                <Link href={`${base}?folder=${encodeURIComponent(entry.id)}`} className="flex items-center gap-3 px-3 py-2.5 text-sm hover:bg-muted">
                  <Folder className="size-4 shrink-0 text-violet-400" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
          <form action={`/api/sources/${source.id}/root`} method="post">
            <input type="hidden" name="folderId" value={listing.current.id} />
            <Button type="submit">{listing.path.length === 1 ? "Use " + drive : "Use this folder"}</Button>
          </form>
        </div>
      ) : (
        <p role="alert" className="mt-6 text-sm text-muted-foreground">This folder could not be opened. Return to Sources and reconnect if Drive access has expired.</p>
      )}
    </main>
  );
}
