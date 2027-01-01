import { NO_STORE, storageConnectorForOwner, withStorageSession } from "@/lib/storage/server/request";

export async function GET(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  return withStorageSession(request, async ({ user }) => {
    const { sourceId } = await params;
    const connector = await storageConnectorForOwner(user.id, sourceId);
    const parentId = new URL(request.url).searchParams.get("parentId") ?? "root";
    return Response.json({ folders: await connector.listFolders(parentId, request.signal) }, { headers: NO_STORE });
  }, { cached: true });
}
