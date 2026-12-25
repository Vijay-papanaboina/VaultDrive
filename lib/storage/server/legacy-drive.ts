import { redirect } from "next/navigation";
import { getPageSession } from "@/lib/page-session";
import { storageBrowsePath } from "@/lib/storage-paths";
import { listStorageSources } from "./connections";

export async function redirectLegacyDriveFolder(folderId: string, search = false) {
  const session = await getPageSession();
  if (!session) redirect("/");
  const sources = (await listStorageSources(session.user.id)).filter((source) =>
    source.provider === "google-drive" && source.rootFolderId);
  if (sources.length !== 1) redirect("/sources");
  redirect(storageBrowsePath(sources[0].id, folderId, search));
}
