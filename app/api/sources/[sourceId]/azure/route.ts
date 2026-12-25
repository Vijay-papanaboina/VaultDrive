import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { StorageError } from "@/lib/storage/server/error";
import { forgetAzureAccess, azureFederationConfig } from "@/lib/storage/server/azure-access";
import { verifyAzureSource } from "@/lib/storage/server/azure-connector";
import { activateAzureSource, getAzureSettings, parseAzureSettings, setAzurePermissions } from "@/lib/storage/server/azure-connections";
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
    if (source?.provider !== "azure") throw new StorageError("Azure Blob Storage connection not found.", 404);
    const setup = `/sources/${source.id}/setup/azure`;

    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/x-www-form-urlencoded") {
      throw new StorageError("Invalid Azure Blob Storage setup form.", 415);
    }
    const bytes = await readBoundedRequestBody(request, 8192);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    const active = source.rootFolderId ? await getAzureSettings(user.id, source.id) : null;
    if (source.rootFolderId && !active) throw new StorageError("Azure Blob Storage settings were not found.", 404);
    const allowUploads = form.get("allowUploads") === "on";
    const allowDeletes = form.get("allowDeletes") === "on";
    if (active && active.allowUploads === allowUploads && active.allowDeletes === allowDeletes) return redirectTo("/sources");
    if (active && (!allowUploads || active.allowUploads) && (!allowDeletes || active.allowDeletes)) {
      if (!(await setAzurePermissions(user.id, source.id, allowUploads, allowDeletes))) {
        throw new StorageError("Azure Blob Storage connection not found.", 404);
      }
      forgetAzureAccess(source.id);
      return redirectTo("/sources");
    }
    if (!azureFederationConfig()) return redirectTo(setup + "?notice=not-configured");

    let settings;
    try {
      settings = active ? { ...active, allowUploads, allowDeletes } : parseAzureSettings(form);
    } catch {
      return redirectTo(setup + "?notice=invalid-config");
    }

    try {
      await verifyAzureSource(settings, source.id, appOrigin(), request.signal);
    } catch (error) {
      const status = error instanceof StorageError ? error.status : 502;
      const notice = status === 422 ? "cors"
        : status === 403 ? "access-denied" : status === 400 ? "invalid-config" : "verification-failed";
      return redirectTo(setup + "?notice=" + notice + (allowUploads ? "&uploads=1" : ""));
    }

    request.signal.throwIfAborted();
    if (active) {
      if (!(await setAzurePermissions(user.id, source.id, allowUploads, allowDeletes))) {
        throw new StorageError("Azure Blob Storage connection not found.", 404);
      }
      forgetAzureAccess(source.id);
      return redirectTo("/sources");
    }
    if (!(await activateAzureSource(user.id, source.id, settings))) {
      throw new StorageError("This connection setup expired. Start again from Sources.", 409);
    }
    return redirectTo(storageBrowsePath(source.id));
  } catch (error) {
    return storageErrorResponse(error);
  }
}
