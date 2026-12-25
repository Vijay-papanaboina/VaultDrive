import type { StorageConnection } from "./connections";
import { encryptionKey, readCredential, sealCredential } from "./credentials";
import { StorageError } from "./error";

export const dropboxScopes = "files.metadata.read files.content.read files.content.write";

export function dropboxConfig() {
  const clientId = process.env.STORAGE_DROPBOX_ID;
  const clientSecret = process.env.STORAGE_DROPBOX_SECRET;
  const base = process.env.BETTER_AUTH_URL;
  if (!clientId || !clientSecret || !base) throw new StorageError("Dropbox is unavailable.", 503);
  encryptionKey();
  return { clientId, clientSecret, redirectUri: new URL("/api/sources/connect/dropbox/callback", base).href };
}

export function dropboxAvailable() {
  try {
    dropboxConfig();
    return true;
  } catch {
    return false;
  }
}

async function exchange(grant: Record<string, string>) {
  const config = dropboxConfig();
  const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...grant }),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (data?.error === "invalid_grant") throw new StorageError("Reconnect Dropbox.", 401);
  if (!response.ok || typeof data?.access_token !== "string" || !/^[!-~]{1,32768}$/.test(data.access_token) ||
    typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer" ||
    !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.expires_in > 86400 ||
    ((grant.grant_type === "authorization_code" || data.scope !== undefined) &&
      (typeof data.scope !== "string" || !dropboxScopes.split(" ").every(scope => data.scope.split(" ").includes(scope))))) {
    throw new StorageError("Dropbox could not authorize this connection.", 502);
  }
  return { access: String(data.access_token), expires: Date.now() + data.expires_in * 1000,
    account: data.account_id, refresh: data.refresh_token };
}

export async function authorizeDropbox(code: string, verifier: string) {
  const grant = await exchange({
    grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: dropboxConfig().redirectUri,
  });
  if (typeof grant.account !== "string" || !/^dbid:[A-Za-z0-9_-]{1,256}$/.test(grant.account) ||
    typeof grant.refresh !== "string" || !/^[!-~]{1,32768}$/.test(grant.refresh)) {
    throw new StorageError("Dropbox did not return an offline grant.", 502);
  }
  return { account: grant.account, refresh: grant.refresh };
}

export function rebindDropbox(source: StorageConnection, id: string) {
  return sealCredential("dropbox", readCredential(source), source.ownerId, id);
}

const cache = new Map<string, { credential: string | null; expires: number; token: Promise<string> }>();

export function forgetDropbox(id: string) {
  cache.delete(id);
}

export function dropboxToken(source: StorageConnection) {
  const cached = cache.get(source.id);
  if (cached?.credential === source.credential && cached.expires > Date.now() + 60_000) return cached.token;
  const entry = { credential: source.credential, expires: Infinity, token: Promise.resolve("") };
  entry.token = exchange({ grant_type: "refresh_token", refresh_token: readCredential(source) }).then(grant => {
    if (grant.account && grant.account !== source.googleSubject) throw new StorageError("Dropbox account changed.", 401);
    entry.expires = grant.expires;
    return grant.access;
  });
  cache.set(source.id, entry);
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  void entry.token.catch(() => { if (cache.get(source.id) === entry) cache.delete(source.id); });
  return entry.token;
}
