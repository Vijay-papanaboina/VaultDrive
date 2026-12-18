import { getOwnedSource, removeStorageSource } from "@/lib/storage/server/connections";
import { forgetDriveToken } from "@/lib/storage/server/google-credentials";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const { sourceId } = await params;
    if (await getOwnedSource(user.id, sourceId)) {
      await removeStorageSource(user.id, sourceId);
      forgetDriveToken(sourceId);
    }
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL("/sources", appOrigin()).href },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
