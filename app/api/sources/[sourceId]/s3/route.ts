import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { StorageError } from "@/lib/storage/server/error";
import { forgetS3Access, parseS3Settings, s3WorkloadRoleArn, s3Error, verifyS3Source } from "@/lib/storage/server/s3-access";
import { activateS3Source, getS3Settings, setS3Permissions } from "@/lib/storage/server/s3-connections";
import { appOrigin, assertSameOrigin, NO_STORE, requireStorageSession, storageErrorResponse } from "@/lib/storage/server/request";
import { storageBrowsePath } from "@/lib/storage-paths";

function redirectTo(path: string) {
  return new Response(null, {
    status: 303,
    headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href },
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    assertSameOrigin(request);
    const { user } = await requireStorageSession(request.headers);
    const { sourceId } = await params;
    const source = await getOwnedSource(user.id, sourceId);
    if (source?.provider !== "s3") throw new StorageError("Amazon S3 connection not found.", 404);
    const setup = `/sources/${source.id}/setup/s3`;

    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/x-www-form-urlencoded") {
      throw new StorageError("Invalid S3 setup form.", 415);
    }
    const bytes = await readBoundedRequestBody(request, 8192);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    const active = source.rootFolderId ? await getS3Settings(user.id, source.id) : null;
    if (source.rootFolderId && !active) throw new StorageError("Amazon S3 settings were not found.", 404);
    const allowUploads = form.get("allowUploads") === "on";
    const allowDeletes = form.get("allowDeletes") === "on";
    if (active && active.allowUploads === allowUploads && active.allowDeletes === allowDeletes) return redirectTo("/sources");
    if (active && (!allowUploads || active.allowUploads) && (!allowDeletes || active.allowDeletes)) {
      if (!(await setS3Permissions(user.id, source.id, allowUploads, allowDeletes))) {
        throw new StorageError("Amazon S3 connection not found.", 404);
      }
      forgetS3Access(source.id, true);
      return redirectTo("/sources");
    }
    if (!s3WorkloadRoleArn()) return redirectTo(setup + "?notice=not-configured");

    let settings;
    try {
      settings = active ? { ...active, allowUploads, allowDeletes } : parseS3Settings(form);
    } catch {
      return redirectTo(setup + "?notice=invalid-config");
    }

    try {
      await verifyS3Source(settings, source.id, request.signal);
    } catch (error) {
      const status = s3Error(error).status;
      const notice = status === 403 ? "access-denied" : status === 400 ? "invalid-config" : "verification-failed";
      return redirectTo(setup + "?notice=" + notice);
    }

    request.signal.throwIfAborted();
    if (active) {
      if (!(await setS3Permissions(user.id, source.id, allowUploads, allowDeletes))) {
        throw new StorageError("Amazon S3 connection not found.", 404);
      }
      forgetS3Access(source.id, true);
      return redirectTo("/sources");
    }
    if (!(await activateS3Source(user.id, source.id, settings))) {
      throw new StorageError("This connection setup expired. Start again from Sources.", 409);
    }
    return redirectTo(storageBrowsePath(source.id));
  } catch (error) {
    return storageErrorResponse(error);
  }
}
