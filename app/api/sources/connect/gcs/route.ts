import { createPendingGcsSource } from "@/lib/storage/server/gcs-connections";
import { gcsBrokerConfig } from "@/lib/storage/server/gcs-access";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const path = gcsBrokerConfig()
      ? `/sources/${await createPendingGcsSource(user.id)}/setup/gcs`
      : "/sources?notice=gcs-not-configured";
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
