import { getOwnedSource, removeStorageSource } from "@/lib/storage/server/connections";
import { forgetDriveToken } from "@/lib/storage/server/google-credentials";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const { sourceId } = await params;
    const source = await getOwnedSource(user.id, sourceId);
    if (source) {
      await removeStorageSource(user.id, sourceId);
      if (source.provider === "dropbox") {
        const { forgetDropbox } = await import("@/lib/storage/server/dropbox-credentials");
        forgetDropbox(source.id);
      } else if (source.provider === "onedrive") {
        const { forgetOneDrive } = await import("@/lib/storage/server/onedrive-credentials");
        forgetOneDrive(source.id);
      } else if (source.provider === "s3") {
        const { forgetS3Access } = await import("@/lib/storage/server/s3-access");
        forgetS3Access(source.id);
      } else if (source.provider === "gcs") {
        const { forgetGcsAccess } = await import("@/lib/storage/server/gcs-access");
        forgetGcsAccess(source.id);
      } else if (source.provider === "azure") {
        const { forgetAzureAccess } = await import("@/lib/storage/server/azure-access");
        forgetAzureAccess(source.id);
      } else {
        forgetDriveToken(source.id);
      }
    }
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL("/sources", appOrigin()).href },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
