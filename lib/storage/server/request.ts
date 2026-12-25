import { checkSession, attachSessionCookies } from "@/lib/server-session";
import { DriveApiError } from "@/lib/google-drive";
import { RequestBodyTooLargeError } from "@/lib/bounded-request-body";
import { requireActiveSource } from "./connections";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { googleDriveConnector } from "./google-drive-connector";

export const NO_STORE = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export function appOrigin() {
  const base = process.env.BETTER_AUTH_URL;
  if (!base) throw new StorageError("The VaultDrive origin is not configured.", 503);
  return new URL(base).origin;
}

export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (origin !== appOrigin() || request.headers.get("sec-fetch-site") === "cross-site") {
    throw new StorageError("Request origin is not allowed.", 403);
  }
}

export class SessionExpired extends StorageError {
  readonly cookies: string[];
  readonly navigation: boolean;

  constructor(cookies: string[], navigation: boolean) {
    super("Sign in to VaultDrive.", 401);
    this.cookies = cookies;
    this.navigation = navigation;
  }
}

export async function requireStorageSession(headers: Headers, fresh = true) {
  const { session, cookies } = await checkSession(headers, fresh);
  if (!session) throw new SessionExpired(cookies, headers.get("sec-fetch-mode") === "navigate");
  return session;
}

export async function storageConnector(request: Request, sourceId: string): Promise<StorageConnector> {
  const { user } = await requireStorageSession(request.headers, request.method !== "GET");
  return storageConnectorForOwner(user.id, sourceId);
}

export async function storageConnectorForOwner(ownerId: string, sourceId: string): Promise<StorageConnector> {
  const source = await requireActiveSource(ownerId, sourceId);
  if (!source) throw new StorageError("Storage source not found.", 404);
  switch (source.provider) {
    case "google-drive": return googleDriveConnector(source);
    case "dropbox": return (await import("./dropbox-connector")).dropboxConnector(source);
    case "onedrive": return (await import("./onedrive-connector")).oneDriveConnector(source);
    case "s3": {
      const [{ getS3Settings }, { s3Connector }] = await Promise.all([
        import("./s3-connections"),
        import("./s3-connector"),
      ]);
      const settings = await getS3Settings(ownerId, source.id);
      if (!settings) throw new StorageError("Storage source not found.", 404);
      return s3Connector(source.id, source.label, settings);
    }
    case "gcs": {
      const [{ getGcsSettings }, { gcsConnector }] = await Promise.all([
        import("./gcs-connections"),
        import("./gcs-connector"),
      ]);
      const settings = await getGcsSettings(ownerId, source.id);
      if (!settings) throw new StorageError("Storage source not found.", 404);
      return gcsConnector(source.id, source.label, settings);
    }
    case "azure": {
      const [{ getAzureSettings }, { azureConnector }] = await Promise.all([
        import("./azure-connections"),
        import("./azure-connector"),
      ]);
      const settings = await getAzureSettings(ownerId, source.id);
      if (!settings) throw new StorageError("Storage source not found.", 404);
      return azureConnector(source.id, source.label, settings);
    }
    default: throw new StorageError("Storage provider is unavailable.", 503);
  }
}

export function storageErrorResponse(error: unknown) {
  if (error instanceof SessionExpired) {
    const response = error.navigation
      ? new Response(null, { status: 303, headers: { ...NO_STORE, Location: "/" } })
      : new Response(error.message, { status: 401, headers: { ...NO_STORE, "X-VaultDrive-Session": "expired" } });
    return attachSessionCookies(response, error.cookies);
  }
  if (error instanceof StorageError) return new Response(error.message, { status: error.status, headers: NO_STORE });
  const inputStatus = error instanceof RequestBodyTooLargeError ? 413
    : error instanceof DriveApiError ? error.status : 500;
  const messages: Record<number, string> = {
    400: "Invalid storage request.",
    401: "Reconnect this storage source.",
    403: "Storage access was denied.",
    404: "The storage entry was not found.",
    409: "The storage entry or upload changed. Refresh and try again.",
    413: "The request is too large.",
    415: "Unsupported request content type.",
    429: "The storage provider is rate limiting requests. Try again shortly.",
    500: "The storage operation failed.",
    502: "The storage provider could not complete the operation.",
    504: "The storage operation timed out.",
  };
  const status = Object.hasOwn(messages, inputStatus) ? inputStatus : 502;
  return new Response(messages[status], { status, headers: NO_STORE });
}
