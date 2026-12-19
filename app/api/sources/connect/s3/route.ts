import { createPendingS3Source } from "@/lib/storage/server/s3-connections";
import { s3WorkloadRoleArn } from "@/lib/storage/server/s3-access";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const path = s3WorkloadRoleArn()
      ? `/sources/${await createPendingS3Source(user.id)}/setup/s3`
      : "/sources?notice=s3-not-configured";
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
