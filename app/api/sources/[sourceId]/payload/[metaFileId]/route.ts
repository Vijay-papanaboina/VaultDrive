import { NO_STORE, storageConnectorForOwner, storageErrorResponse, withStorageSession } from "@/lib/storage/server/request";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string; metaFileId: string }> }) {
  return withStorageSession(request, async ({ user }) => {
    const { sourceId, metaFileId } = await params;
    const connector = await storageConnectorForOwner(user.id, sourceId);
    const revision = request.headers.get("x-vaultdrive-revision");
    const range = request.headers.get("range");
    if (connector.relayRead && revision && range) {
      const result = await connector.relayRead(metaFileId, revision, range, request.signal);
      for (const [name, value] of Object.entries(NO_STORE)) result.headers.set(name, value);
      return result;
    }
    return Response.json(await connector.openRead(metaFileId, request.signal), { headers: NO_STORE });
  }, {
    onError: error => request.signal.aborted
      ? new Response(null, { status: 499, headers: NO_STORE })
      : storageErrorResponse(error),
  });
}
