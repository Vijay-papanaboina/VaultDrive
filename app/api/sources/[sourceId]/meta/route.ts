import { NO_STORE, storageConnectorForOwner, withStorageSession } from "@/lib/storage/server/request";

export async function GET(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  return withStorageSession(request, async ({ user }) => {
    const { sourceId } = await params;
    const connector = await storageConnectorForOwner(user.id, sourceId);
    const folderId = new URL(request.url).searchParams.get("folderId") ?? "root";
    return Response.json({ files: await connector.listMetadata(folderId, request.signal) }, { headers: NO_STORE });
  }, { cached: true });
}
