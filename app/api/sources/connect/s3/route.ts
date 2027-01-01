import { createPendingS3Source } from "@/lib/storage/server/s3-connections";
import { s3WorkloadRoleArn } from "@/lib/storage/server/s3-access";
import { NO_STORE, appOrigin, withStorageSession } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  return withStorageSession(request, async ({ user }) => {
    const path = s3WorkloadRoleArn()
      ? `/sources/${await createPendingS3Source(user.id)}/setup/s3`
      : "/sources?notice=s3-not-configured";
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href },
    });
  });
}
