import { redirectLegacyDriveFolder } from "@/lib/storage/server/legacy-drive";

export default async function LegacySearchPage({ params }: { params: Promise<{ folderId: string }> }) {
  await redirectLegacyDriveFolder((await params).folderId, true);
}
