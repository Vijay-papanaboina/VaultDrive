import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { StorageConnection } from "./connections";
import { StorageError } from "./error";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
export const GOOGLE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

function encryptionKey() {
  const key = process.env.STORAGE_CREDENTIAL_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new StorageError("Storage credential encryption is not configured.", 503);
  return Buffer.from(key, "hex");
}

export function googleStorageConfig() {
  const clientId = process.env.AUTH_GOOGLE_ID;
  const clientSecret = process.env.AUTH_GOOGLE_SECRET;
  const baseUrl = process.env.BETTER_AUTH_URL;
  if (!clientId || !clientSecret || !baseUrl) {
    throw new StorageError("Google OAuth is not configured.", 503);
  }
  encryptionKey();
  return { clientId, clientSecret, redirectUri: new URL("/api/sources/connect/google/callback", baseUrl).href };
}

export function sealDriveCredential(token: string, ownerId: string, sourceId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(JSON.stringify(["google-drive", ownerId, sourceId])));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

function readDriveCredential(source: StorageConnection) {
  try {
    const [version, iv, tag, ciphertext] = source.credential?.split(".") ?? [];
    if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Unsupported credential version.");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(JSON.stringify(["google-drive", source.ownerId, source.id])));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new StorageError("Stored Drive credentials could not be read.", 503);
  }
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,16384}$/.test(value);
}

async function requestGoogleToken(form: URLSearchParams, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      body: form,
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
  } catch {
    signal?.throwIfAborted();
    throw new StorageError("The Google token request failed.", timeout.aborted ? 504 : 502);
  }
  const json: unknown = await response.json().catch(() => null);
  const data = json && typeof json === "object" ? json as Record<string, unknown> : {};
  if (!response.ok) {
    if (data.error === "invalid_grant") throw new StorageError("Reconnect this Google Drive source.", 401);
    throw new StorageError("Google could not authorize this storage request.", 502);
  }
  const { access_token, expires_in, token_type, scope, refresh_token } = data;
  if (!isToken(access_token) || typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" ||
    typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in <= 0 || expires_in > 86_400) {
    throw new StorageError("Google returned an invalid storage token.", 502);
  }
  return {
    accessToken: access_token,
    expiresAt: Date.now() + expires_in * 1000,
    scopes: typeof scope === "string" ? scope.trim().split(/\s+/) : [],
    refreshToken: isToken(refresh_token) ? refresh_token : null,
  };
}

export async function exchangeDriveAuthorization(code: string, verifier: string) {
  const config = googleStorageConfig();
  const result = await requestGoogleToken(new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
  }));
  if (!result.refreshToken || !result.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
    throw new StorageError("Google Drive consent was incomplete.", 403);
  }
  const identity = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${result.accessToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!identity.ok) throw new StorageError("Google Drive account verification failed.", 502);
  const user: { sub?: unknown; email?: unknown } = await identity.json();
  if (typeof user.sub !== "string" || user.sub.length === 0 || user.sub.length > 255) {
    throw new StorageError("Google returned an invalid Drive account.", 502);
  }
  return { subject: user.sub, label: typeof user.email === "string" ? user.email.slice(0, 254) : "Google Drive", refreshToken: result.refreshToken };
}

async function refreshDriveToken(source: StorageConnection, readOnly: boolean, signal?: AbortSignal) {
  const config = googleStorageConfig();
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: readDriveCredential(source),
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  if (readOnly) form.set("scope", GOOGLE_READ_SCOPE);
  const result = await requestGoogleToken(form, signal);
  if (readOnly && (result.scopes.length !== 1 || result.scopes[0] !== GOOGLE_READ_SCOPE)) {
    throw new StorageError("Google did not return a strictly read-only Drive token.", 502);
  }
  return result;
}

type Token = { accessToken: string; expiresAt: number };
const accessTokens = new Map<string, { credential: string | null; pending: Promise<Token>; expiresAt: number }>();

export function getDriveAccessToken(source: StorageConnection) {
  const previous = accessTokens.get(source.id);
  if (previous?.credential === source.credential && previous.expiresAt > Date.now() + 60_000) {
    return previous.pending;
  }
  const pending = refreshDriveToken(source, false).then(({ accessToken, expiresAt }) => ({ accessToken, expiresAt }));
  const entry = { credential: source.credential, pending, expiresAt: Infinity };
  accessTokens.delete(source.id);
  accessTokens.set(source.id, entry);
  if (accessTokens.size > 256) {
    const oldest = accessTokens.keys().next().value;
    if (oldest) accessTokens.delete(oldest);
  }
  void pending.then(({ expiresAt }) => { entry.expiresAt = expiresAt; }, () => {
    if (accessTokens.get(source.id) === entry) accessTokens.delete(source.id);
  });
  return pending;
}

export function forgetDriveToken(sourceId: string) {
  accessTokens.delete(sourceId);
}

export async function getDriveReadToken(source: StorageConnection, signal?: AbortSignal) {
  const { accessToken, expiresAt } = await refreshDriveToken(source, true, signal);
  return { accessToken, expiresAt, scope: GOOGLE_READ_SCOPE };
}

export function rebindDriveCredential(source: StorageConnection, id: string) {
  return sealDriveCredential(readDriveCredential(source), source.ownerId, id);
}
