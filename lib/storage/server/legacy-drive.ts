import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { storageBrowsePath } from "@/lib/storage-paths";
import { listStorageSources } from "./connections";

export async function redirectLegacyDriveFolder(folderId: string, search = false) {
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");
  const sources = (await listStorageSources(session.user.id)).filter((source) =>
    source.provider === "google-drive" && source.rootFolderId);
  if (sources.length !== 1) redirect("/sources");
  redirect(storageBrowsePath(sources[0].id, folderId, search));
}
