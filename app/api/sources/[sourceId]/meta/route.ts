import { NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

export async function GET(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    const { sourceId } = await params;
    const connector = await storageConnector(request, sourceId);
    const folderId = new URL(request.url).searchParams.get("folderId") ?? "root";
    return Response.json({ files: await connector.listMetadata(folderId, request.signal) }, { headers: NO_STORE });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
