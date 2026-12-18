import { assertSameOrigin, NO_STORE, storageConnector, storageErrorResponse } from "@/lib/storage/server/request";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string; metaFileId: string }> }) {
  try {
    assertSameOrigin(request);
    const { sourceId, metaFileId } = await params;
    const connector = await storageConnector(request, sourceId);
    return Response.json(await connector.openRead(metaFileId, request.signal), { headers: NO_STORE });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499, headers: NO_STORE });
    return storageErrorResponse(error);
  }
}
