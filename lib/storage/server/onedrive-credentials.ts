import { database } from "@/lib/database";
import type { StorageConnection } from "./connections";
import { encryptionKey, readCredential, sealCredential } from "./credentials";
import { StorageError } from "./error";

export const microsoftScope = "offline_access Files.ReadWrite";

export function oneDriveConfig() {
  const clientId = process.env.STORAGE_MICROSOFT_ID;
  const clientSecret = process.env.STORAGE_MICROSOFT_SECRET;
  const base = process.env.BETTER_AUTH_URL;
  if (!clientId || !clientSecret || !base) throw new StorageError("OneDrive is unavailable.", 503);
  encryptionKey();
  return { clientId, clientSecret, redirectUri: new URL("/api/sources/connect/onedrive/callback", base).href };
}

export function oneDriveAvailable() {
  try {
    oneDriveConfig();
    return true;
  } catch {
    return false;
  }
}

export async function microsoftToken(grant: Record<string, string>) {
  const config = oneDriveConfig();
  const response = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: config.clientId, client_secret: config.clientSecret,
      redirect_uri: config.redirectUri, scope: microsoftScope, ...grant,
    }),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (data?.error === "invalid_grant") throw new StorageError("Reconnect OneDrive.", 401);
  if (!response.ok || typeof data?.access_token !== "string" || typeof data.refresh_token !== "string" ||
    typeof data.token_type !== "string" || typeof data.scope !== "string" || !/^[!-~]{1,32768}$/.test(data.access_token) ||
    !/^[!-~]{1,32768}$/.test(data.refresh_token) || data.token_type.toLowerCase() !== "bearer" ||
    !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.expires_in > 86400 ||
    !data.scope.split(" ").some((scope: string) => /^(?:https:\/\/graph.microsoft.com\/)?Files.ReadWrite$/i.test(scope))) {
    throw new StorageError("Microsoft could not authorize OneDrive.", 502);
  }
  return { access: String(data.access_token), refresh: String(data.refresh_token), expires: Date.now() + data.expires_in * 1000 };
}

export function rebindOneDrive(source: StorageConnection, id: string) {
  return sealCredential("onedrive", readCredential(source), source.ownerId, id);
}

const cache = new Map<string, { credential: string | null; expires: number; token: Promise<string> }>();

export function forgetOneDrive(sourceId: string) {
  cache.delete(sourceId);
}

export function oneDriveToken(source: StorageConnection) {
  const cached = cache.get(source.id);
  if (cached && cached.credential === source.credential && cached.expires > Date.now() + 60_000) return cached.token;
  const entry = { credential: source.credential, expires: Infinity, token: Promise.resolve("") };
  entry.token = (async () => {
    const refresh = readCredential(source);
    const grant = await microsoftToken({ grant_type: "refresh_token", refresh_token: refresh });
    if (grant.refresh !== refresh) {
      const credential = sealCredential("onedrive", grant.refresh, source.ownerId, source.id);
      const result = await database.query(
        "UPDATE storage_connections SET credential = $1 WHERE id = $2 AND owner_id = $3 AND credential = $4",
        [credential, source.id, source.ownerId, source.credential],
      );
      if (result.rowCount === 1) {
        entry.credential = credential;
        source.credential = credential;
      }
    }
    entry.expires = grant.expires;
    return grant.access;
  })();
  cache.set(source.id, entry);
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  void entry.token.catch(() => { if (cache.get(source.id) === entry) cache.delete(source.id); });
  return entry.token;
}
