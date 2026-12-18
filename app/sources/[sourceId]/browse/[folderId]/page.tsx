import type { Metadata } from "next";
import { FolderView } from "@/components/folder-view";

interface FolderPageProps {
  params: Promise<{ folderId: string }>;
}

export default async function SourceFolderPage({ params }: FolderPageProps) {
  const { folderId } = await params;
  return <FolderView folderId={folderId} />;
}

export async function generateMetadata({ params }: FolderPageProps): Promise<Metadata> {
  const { folderId } = await params;
  return {
    title: "VaultDrive: Folder",
    description: `Encrypted metadata viewer for folder ${folderId}`,
  };
}
