import type { Metadata } from "next";
import { SearchView } from "@/components/search-view";

interface SearchPageProps {
  params: Promise<{ folderId: string }>;
}

export default async function SourceSearchPage({ params }: SearchPageProps) {
  const { folderId } = await params;
  return <SearchView folderId={folderId} />;
}

export async function generateMetadata({ params }: SearchPageProps): Promise<Metadata> {
  const { folderId } = await params;
  return {
    title: "VaultDrive: Search",
    description: `Recursive metadata search viewer for folder ${folderId}`,
  };
}
