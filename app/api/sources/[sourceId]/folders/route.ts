import { NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

export async function GET(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    const { sourceId } = await params;
    const connector = await storageConnector(request, sourceId);
    const parentId = new URL(request.url).searchParams.get("parentId") ?? "root";
    return Response.json({ folders: await connector.listFolders(parentId, request.signal) }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
