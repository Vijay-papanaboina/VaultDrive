export function storageApiPath(sourceId: string, path: string): string {
  return `/api/sources/${encodeURIComponent(sourceId)}/${path}`;
}

export function storageBrowsePath(
  sourceId: string,
  folderId?: string,
  search = false
): string {
  const basePath = `/sources/${encodeURIComponent(sourceId)}/browse/${encodeURIComponent(folderId ?? "root")}`;
  return search ? `${basePath}/search` : basePath;
}
