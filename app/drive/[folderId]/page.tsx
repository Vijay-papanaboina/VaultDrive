import { redirectLegacyDriveFolder } from "@/lib/storage/server/legacy-drive";

export default async function LegacyFolderPage({ params }: { params: Promise<{ folderId: string }> }) {
  await redirectLegacyDriveFolder((await params).folderId);
}
