"use client";

import { sessionFetch } from "./session-fetch.ts";
import { dropboxDownloadUrl } from "@/lib/dropbox-transfer";
import { oneDriveUrl } from "@/lib/onedrive-url";
import { azureBlobUrl } from "@/lib/direct-azure-upload";

const READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const META_FILE_ID = /^[A-Za-z0-9_-]{1,1380}$/;
const PAYLOAD_FILE_ID = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_RANGE_BYTES = 4 * 1024 * 1024;
const MAX_RESOURCE_KEY_LENGTH = 2048;
const SESSION_RENEWAL_WINDOW_MS = 30_000;
const AUTH_RETRY_STATUSES = new Set([401, 403, 404, 410]);
const TRANSIENT_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_TRANSIENT_RETRIES = 2;
const TRANSIENT_RETRY_DELAYS_MS = [250, 750] as const;

export interface DirectPayloadRange {
  start: number;
  end: number;
}

interface PayloadSession {
  downloadUri: string;
  partialDownloadAllowed: boolean;
  payloadFileId: string;
  encryptedSize: number;
  expiresAt: number;
}

interface DrivePayloadSession extends PayloadSession {
  transport?: never;
  resourceKey?: string;
  accessToken: string;
  scope: string;
}

export interface S3PayloadSession extends PayloadSession {
  transport: "s3";
  etag: string;
  bucketOwner: string;
}

export interface GcsPayloadSession extends PayloadSession {
  transport: "gcs";
}

export interface AzurePayloadSession extends PayloadSession {
  transport: "azure";
  etag: string;
}

interface RevisionSession extends PayloadSession {
  transport: "onedrive" | "dropbox";
  revision: string;
}

export type DirectPayloadSession = RevisionSession | DrivePayloadSession | S3PayloadSession | GcsPayloadSession | AzurePayloadSession;

export interface DirectPayloadSourceOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sessionUrl: string;
}

export interface DirectPayloadSource {
  fetch(range?: DirectPayloadRange, signal?: AbortSignal): Promise<Response>;
  close(): void;
}

export class PayloadTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTransportError";
  }
}

function abortError(): DOMException {
  return new DOMException("Download cancelled", "AbortError");
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is being discarded already.
  }
}

function waitForCaller<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      cleanup();
      if (signal.aborted) reject(abortError());
      else resolve(value);
    }, (error: unknown) => {
      cleanup();
      reject(error);
    });
    if (signal.aborted) onAbort();
  });
}

function validateDownloadUri(value: unknown, payloadFileId: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384) {
    throw new Error("The direct download session is invalid.");
  }

  let uri: URL;
  try {
    uri = new URL(value);
  } catch {
    throw new Error("The direct download session is invalid.");
  }

  const hostname = uri.hostname.toLowerCase();
  const isGoogleApiHost = hostname === "www.googleapis.com";
  const isGoogleUserContentHost = hostname === "googleusercontent.com" || hostname.endsWith(".googleusercontent.com");
  const expectedFilePath = `/drive/v3/files/${encodeURIComponent(payloadFileId)}`;
  const hasOAuthQuery = Array.from(uri.searchParams.keys()).some((key) =>
    /^(access_token|oauth_token|refresh_token|id_token)$/i.test(key)
  );

  if (
    uri.protocol !== "https:" ||
    (!isGoogleApiHost && !isGoogleUserContentHost) ||
    (isGoogleApiHost && uri.pathname !== expectedFilePath) ||
    uri.username !== "" ||
    uri.password !== "" ||
    uri.port !== "" ||
    uri.hash !== "" ||
    hasOAuthQuery
  ) {
    throw new Error("The direct download session is invalid.");
  }

  return uri.toString();
}

function parseSession(value: unknown): DirectPayloadSession {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The direct download session is invalid.");
  }
  const session = value as Record<string, unknown>;
  if (session.transport === "onedrive" || session.transport === "dropbox") {
    const { payloadFileId, encryptedSize, expiresAt, revision } = session;
    if (typeof payloadFileId !== "string" || !PAYLOAD_FILE_ID.test(payloadFileId) ||
      typeof encryptedSize !== "number" || !Number.isSafeInteger(encryptedSize) || encryptedSize <= 0 ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      typeof revision !== "string" || !revision || revision.length > 1024 || session.partialDownloadAllowed !== true) {
      throw new Error("Invalid storage download session.");
    }
    return { transport: session.transport, downloadUri: session.transport === "dropbox" ? dropboxDownloadUrl(session.downloadUri) : oneDriveUrl(session.downloadUri, "read"),
      payloadFileId, encryptedSize, expiresAt, revision, partialDownloadAllowed: true };
  }
  if (session.transport === "s3") return parseS3Session(session);
  if (session.transport === "gcs") return parseGcsSession(session);
  if (session.transport === "azure") return parseAzureSession(session);
  const allowedKeys = new Set([
    "downloadUri",
    "partialDownloadAllowed",
    "payloadFileId",
    "encryptedSize",
    "resourceKey",
    "accessToken",
    "scope",
    "expiresAt",
  ]);
  const keys = Object.keys(session);
  if (keys.some((key) => !allowedKeys.has(key))) {
    throw new Error("The direct download session is invalid.");
  }

  const payloadFileId = session.payloadFileId;
  const encryptedSize = session.encryptedSize;
  const accessToken = session.accessToken;
  const expiresAt = session.expiresAt;
  if (
    typeof payloadFileId !== "string" ||
    !PAYLOAD_FILE_ID.test(payloadFileId) ||
    typeof encryptedSize !== "number" ||
    !Number.isSafeInteger(encryptedSize) ||
    encryptedSize <= 0 ||
    typeof accessToken !== "string" ||
    accessToken.length === 0 ||
    accessToken.length > 16_384 ||
    /\s/.test(accessToken) ||
    session.scope !== READONLY_SCOPE ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    typeof session.partialDownloadAllowed !== "boolean"
  ) {
    throw new Error("The direct download session is invalid.");
  }

  if (
    session.resourceKey !== undefined &&
    (typeof session.resourceKey !== "string" ||
      session.resourceKey.length === 0 ||
      session.resourceKey.length > MAX_RESOURCE_KEY_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(session.resourceKey))
  ) {
    throw new Error("The direct download session is invalid.");
  }

  if (typeof session.downloadUri !== "string") {
    throw new Error("The direct download session is invalid.");
  }

  return {
    downloadUri: validateDownloadUri(session.downloadUri, payloadFileId),
    partialDownloadAllowed: session.partialDownloadAllowed,
    payloadFileId,
    encryptedSize,
    ...(session.resourceKey ? { resourceKey: session.resourceKey } : {}),
    accessToken,
    scope: READONLY_SCOPE,
    expiresAt,
  };
}

function parseS3Session(session: Record<string, unknown>): S3PayloadSession {
  const { downloadUri, payloadFileId, encryptedSize, expiresAt, etag, bucketOwner } = session;
  if (
    typeof downloadUri !== "string" || downloadUri.length > 16_384 ||
    typeof payloadFileId !== "string" || !PAYLOAD_FILE_ID.test(payloadFileId) ||
    typeof encryptedSize !== "number" || !Number.isSafeInteger(encryptedSize) || encryptedSize <= 0 ||
    typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
    typeof etag !== "string" || !/^"[a-zA-Z0-9_-]{1,128}"$/.test(etag) ||
    typeof bucketOwner !== "string" || !/^\d{12}$/.test(bucketOwner) ||
    session.partialDownloadAllowed !== true
  ) {
    throw new Error("The S3 download session is invalid.");
  }
  const url = new URL(downloadUri);
  const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
  if (
    url.protocol !== "https:" || !/^s3\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname) ||
    url.username || url.password || url.port || url.hash ||
    !url.searchParams.has("X-Amz-Signature") ||
    !signedHeaders.includes("if-match") || !signedHeaders.includes("x-amz-expected-bucket-owner")
  ) {
    throw new Error("The S3 download session is invalid.");
  }
  return { transport: "s3", downloadUri: url.href, payloadFileId, encryptedSize, expiresAt, etag, bucketOwner, partialDownloadAllowed: true };
}

function parseGcsSession(session: Record<string, unknown>): GcsPayloadSession {
  const { downloadUri, payloadFileId, encryptedSize, expiresAt } = session;
  if (typeof downloadUri !== "string" || downloadUri.length > 16_384 ||
      typeof payloadFileId !== "string" || !PAYLOAD_FILE_ID.test(payloadFileId) ||
      typeof encryptedSize !== "number" || !Number.isSafeInteger(encryptedSize) || encryptedSize <= 0 ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      session.partialDownloadAllowed !== true) {
    throw new Error("The Cloud Storage download session is invalid.");
  }
  const url = new URL(downloadUri);
  if (url.origin !== "https://storage.googleapis.com" || url.username || url.password || url.hash ||
      !/^\/[a-z0-9._-]+\/(?:.*\/)?\d{1,32}$/.test(url.pathname) ||
      url.searchParams.get("X-Goog-Algorithm") !== "GOOG4-RSA-SHA256" ||
      url.searchParams.get("X-Goog-SignedHeaders") !== "host" ||
      !/^[a-f0-9]{128,1024}$/.test(url.searchParams.get("X-Goog-Signature") ?? "") ||
      url.searchParams.getAll("generation").length !== 1 ||
      !/^\d{1,24}$/.test(url.searchParams.get("generation") ?? "")) {
    throw new Error("The Cloud Storage download session is invalid.");
  }
  return { transport: "gcs", downloadUri: url.href, payloadFileId, encryptedSize, expiresAt, partialDownloadAllowed: true };
}

function parseAzureSession(session: Record<string, unknown>): AzurePayloadSession {
  const { downloadUri, payloadFileId, encryptedSize, expiresAt, etag } = session;
  if (typeof payloadFileId !== "string" || !PAYLOAD_FILE_ID.test(payloadFileId) ||
      typeof encryptedSize !== "number" || !Number.isSafeInteger(encryptedSize) || encryptedSize <= 0 ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      typeof etag !== "string" || !/^"[a-zA-Z0-9_-]{1,128}"$/.test(etag) ||
      session.partialDownloadAllowed !== true) {
    throw new Error("The Azure download session is invalid.");
  }
  const url = azureBlobUrl(downloadUri, "r");
  if (!/\/\d{1,32}$/.test(url.pathname) || url.searchParams.has("comp")) {
    throw new Error("The Azure download session is invalid.");
  }
  return { transport: "azure", downloadUri: url.href, payloadFileId, encryptedSize, expiresAt, etag, partialDownloadAllowed: true };
}

function validateRange(range: DirectPayloadRange | undefined): DirectPayloadRange | undefined {
  if (range === undefined) return undefined;
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.end < range.start ||
    range.end - range.start + 1 > MAX_RANGE_BYTES
  ) {
    throw new Error("The requested payload range is invalid.");
  }
  return range;
}

function rangeLengthHeader(response: Response): number {
  const value = response.headers.get("Content-Length");
  if (!value || !/^\d+$/.test(value)) {
    throw new Error("The storage provider returned an invalid payload range.");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length)) {
    throw new Error("The storage provider returned an invalid payload range.");
  }
  return length;
}

function validateReadableContentRange(
  value: string,
  range: DirectPayloadRange,
  expectedEnd: number,
  total: number
): void {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error("The storage provider returned an invalid payload range.");
  const start = Number(match[1]);
  const end = Number(match[2]);
  const contentTotal = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(contentTotal) ||
    start !== range.start ||
    end !== expectedEnd ||
    contentTotal !== total
  ) {
    throw new Error("The storage provider returned an invalid payload range.");
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function transientRetryDelayMs(attemptIndex: number, response?: Response): number {
  const base = TRANSIENT_RETRY_DELAYS_MS[Math.min(attemptIndex, TRANSIENT_RETRY_DELAYS_MS.length - 1)];
  const retryAfter = response?.headers.get("Retry-After");
  if (retryAfter) {
    const value = retryAfter.trim();
    const parsedMs = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(parsedMs)) return Math.min(Math.max(0, parsedMs), 5_000);
  }
  return base;
}

function abortAwareSignal(lifetimeSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  return callerSignal ? AbortSignal.any([lifetimeSignal, callerSignal]) : lifetimeSignal;
}

function sessionError(status: number): Error {
  if (status === 401) return new Error("Sign in again to create a direct download session.");
  if (status === 403) return new Error("Storage access is required to download this file.");
  if (status === 408 || status === 429 || status >= 500) {
    return new PayloadTransportError(status === 504 ? "Creating the direct download session timed out." : "Could not create a direct download session.");
  }
  return new Error("Could not create a direct download session.");
}

function payloadResponseError(status: number, provider: string): Error {
  if (status === 408 || status === 429 || status >= 500) {
    return new PayloadTransportError(`${provider} download failed (HTTP ${status}).`);
  }
  if (AUTH_RETRY_STATUSES.has(status)) {
    return new Error(`${provider} download authorization failed. Reconnect the storage source and try again.`);
  }
  if (status === 412) return new Error("The encrypted payload changed while downloading. Start the download again.");
  return new Error(`${provider} download failed (HTTP ${status}).`);
}

export function createDirectPayloadSource(
  metaFileId: string,
  { signal: parentSignal, fetchImpl = fetch, sessionUrl }: DirectPayloadSourceOptions
): DirectPayloadSource {
  if (!META_FILE_ID.test(metaFileId)) {
    throw new Error("The requested payload is invalid.");
  }

  const lifetimeController = new AbortController();
  const lifetimeSignal = parentSignal
    ? AbortSignal.any([lifetimeController.signal, parentSignal])
    : lifetimeController.signal;
  let closed = false;
  let pinnedRevision: string | undefined;
  let relayDropbox = false;
  let session: DirectPayloadSession | null = null;
  let pendingSession: Promise<DirectPayloadSession> | null = null;
  let pinnedPayloadFileId: string | null = null;
  let pinnedEncryptedSize: number | null = null;

  const clear = () => {
    session = null;
    pendingSession = null;
    pinnedRevision = undefined;
    pinnedPayloadFileId = null;
    pinnedEncryptedSize = null;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    lifetimeController.abort();
    parentSignal?.removeEventListener("abort", close);
    clear();
  };

  const assertOpen = () => {
    if (closed || lifetimeSignal.aborted) throw abortError();
  };

  const startSessionRequest = (): Promise<DirectPayloadSession> => {
    assertOpen();
    if (pendingSession) return pendingSession;

    const pending = (async () => {
      let response: Response;
      try {
        response = await sessionFetch(sessionUrl, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          signal: lifetimeSignal,
        }, fetchImpl);
      } catch {
        if (closed || lifetimeSignal.aborted) throw abortError();
        throw new PayloadTransportError("Could not create a direct download session.");
      }
      if (closed || lifetimeSignal.aborted) {
        await discardBody(response);
        throw abortError();
      }
      if (!response.ok) {
        await discardBody(response);
        throw sessionError(response.status);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        if (closed || lifetimeSignal.aborted) throw abortError();
        throw new Error("The direct download session response is invalid.");
      }
      const nextSession = parseSession(body);
      if (closed || lifetimeSignal.aborted) throw abortError();
      if (
        (pinnedRevision !== undefined && (!("revision" in nextSession) || nextSession.revision !== pinnedRevision)) ||
        (pinnedPayloadFileId !== null && nextSession.payloadFileId !== pinnedPayloadFileId) ||
        (pinnedEncryptedSize !== null && nextSession.encryptedSize !== pinnedEncryptedSize)
      ) {
        throw new Error("The encrypted payload changed while downloading. Start the download again.");
      }

      if ("revision" in nextSession) pinnedRevision = nextSession.revision;
      pinnedPayloadFileId ??= nextSession.payloadFileId;
      pinnedEncryptedSize ??= nextSession.encryptedSize;
      session = nextSession;
      return nextSession;
    })();

    pendingSession = pending;
    const clearPending = () => {
      if (pendingSession === pending) pendingSession = null;
    };
    void pending.then(clearPending, clearPending);
    return pending;
  };

  const getSession = (callerSignal?: AbortSignal): Promise<DirectPayloadSession> => {
    assertOpen();
    if (pendingSession) return waitForCaller(pendingSession, callerSignal);
    if (session && session.expiresAt - Date.now() > SESSION_RENEWAL_WINDOW_MS) {
      return waitForCaller(Promise.resolve(session), callerSignal);
    }
    return waitForCaller(startSessionRequest(), callerSignal);
  };

  const refreshAfterAuthorizationFailure = (
    staleSession: DirectPayloadSession,
    callerSignal?: AbortSignal
  ): Promise<DirectPayloadSession> => {
    assertOpen();
    if (session && session !== staleSession && session.expiresAt > Date.now()) {
      return waitForCaller(Promise.resolve(session), callerSignal);
    }
    return waitForCaller(startSessionRequest(), callerSignal);
  };

  const performFetch = async (
    currentSession: DirectPayloadSession,
    range: DirectPayloadRange | undefined,
    callerSignal?: AbortSignal
  ): Promise<Response> => {
    assertOpen();
    if (callerSignal?.aborted) throw abortError();
    if (range) {
      if (!currentSession.partialDownloadAllowed) {
        throw new Error("Google Drive does not allow partial downloads for this file.");
      }
      if (range.start >= currentSession.encryptedSize) {
        throw new Error("The requested payload range is outside the encrypted file.");
      }
    }

    const headers = new Headers();
    if (currentSession.transport === "s3") {
      headers.set("If-Match", currentSession.etag);
      headers.set("X-Amz-Expected-Bucket-Owner", currentSession.bucketOwner);
    } else if (currentSession.transport === "azure") {
      headers.set("If-Match", currentSession.etag);
    } else if (currentSession.transport === undefined) {
      headers.set("Authorization", `Bearer ${currentSession.accessToken}`);
      if (currentSession.resourceKey) {
        headers.set("X-Goog-Drive-Resource-Keys", `${currentSession.payloadFileId}/${currentSession.resourceKey}`);
      }
    }
    if (range) headers.set("Range", `bytes=${range.start}-${range.end}`);

    const signal = abortAwareSignal(lifetimeSignal, callerSignal);
    const send = async () => {
      if (relayDropbox && range && currentSession.transport === "dropbox") {
        headers.set("X-VaultDrive-Revision", currentSession.revision);
        return sessionFetch(sessionUrl, {
          method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal, headers,
        }, fetchImpl);
      }
      return fetchImpl(currentSession.downloadUri, {
        headers, credentials: "omit", mode: "cors", referrerPolicy: "no-referrer",
        cache: "no-store", redirect: "error", signal,
      });
    };
    let response: Response;
    try {
      response = await send();
    } catch {
      if (callerSignal?.aborted || closed || lifetimeSignal.aborted) throw abortError();
      if (relayDropbox || !range || currentSession.transport !== "dropbox") {
        throw new PayloadTransportError("Could not connect to the storage provider to download this file.");
      }
      // Some Dropbox download hosts block browser cross-origin requests.
      relayDropbox = true;
      response = await send().catch(() => {
        if (signal.aborted) throw abortError();
        throw new PayloadTransportError("Could not retrieve the encrypted Dropbox range.");
      });
    }

    if (callerSignal?.aborted || closed || lifetimeSignal.aborted) {
      await discardBody(response);
      throw abortError();
    }
    return response;
  };

  const fetchPayload = async (
    requestedRange?: DirectPayloadRange,
    callerSignal?: AbortSignal
  ): Promise<Response> => {
    const range = validateRange(requestedRange);
    assertOpen();
    if (callerSignal?.aborted) throw abortError();

    const retrySignal = abortAwareSignal(lifetimeSignal, callerSignal);
    let currentSession: DirectPayloadSession | null = null;
    let staleSession: DirectPayloadSession | null = null;
    let transientRetries = 0;

    while (true) {
      assertOpen();
      if (callerSignal?.aborted) throw abortError();

      let response: Response;
      try {
        if (!currentSession) {
          currentSession = staleSession
            ? await refreshAfterAuthorizationFailure(staleSession, callerSignal)
            : await getSession(callerSignal);
        }
        response = await performFetch(currentSession, range, callerSignal);
      } catch (error) {
        if (error instanceof PayloadTransportError && transientRetries < MAX_TRANSIENT_RETRIES) {
          const delayMs = transientRetryDelayMs(transientRetries);
          transientRetries += 1;
          await abortableDelay(delayMs, retrySignal);
          continue;
        }
        throw error;
      }

      const provider = currentSession.transport === "dropbox" ? "Dropbox" : currentSession.transport === "s3" ? "Amazon S3"
        : currentSession.transport === "gcs" ? "Google Cloud Storage"
          : currentSession.transport === "azure" ? "Azure Blob Storage" : currentSession.transport === "onedrive" ? "OneDrive" : "Google Drive";
      if (AUTH_RETRY_STATUSES.has(response.status)) {
        await discardBody(response);
        if (staleSession) throw payloadResponseError(response.status, provider);
        staleSession = currentSession;
        currentSession = null;
        continue;
      }

      if (TRANSIENT_RETRY_STATUSES.has(response.status)) {
        const status = response.status;
        const delayMs = transientRetryDelayMs(transientRetries, response);
        await discardBody(response);
        if (transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries += 1;
          await abortableDelay(delayMs, retrySignal);
          continue;
        }
        throw payloadResponseError(status, provider);
      }

      if (range) {
        const expectedEnd = Math.min(range.end, currentSession.encryptedSize - 1);
        const expectedLength = expectedEnd - range.start + 1;
        if (response.status !== 206 || !response.body) {
          const status = response.status;
          await discardBody(response);
          throw response.status !== 206
            ? payloadResponseError(status, provider)
            : new Error("The storage provider returned an empty payload range.");
        }

        let contentLength: number;
        try {
          contentLength = rangeLengthHeader(response);
          if (contentLength !== expectedLength) throw new Error("The storage provider returned an invalid payload range.");
          const contentRange = response.headers.get("Content-Range");
          if (contentRange !== null) {
            validateReadableContentRange(contentRange, range, expectedEnd, currentSession.encryptedSize);
          }
        } catch (error) {
          await discardBody(response);
          throw error;
        }

        if (response.headers.get("Content-Range") === null) {
          const headers = new Headers(response.headers);
          headers.set("Content-Range", `bytes ${range.start}-${expectedEnd}/${currentSession.encryptedSize}`);
          response = new Response(response.body, {
            status: 206,
            statusText: response.statusText,
            headers,
          });
        }
        return response;
      }

      if (response.status !== 200 || !response.body) {
        const status = response.status;
        await discardBody(response);
        throw response.status !== 200
          ? payloadResponseError(status, provider)
          : new Error("The storage provider returned an empty payload.");
      }
      const contentLength = response.headers.get("Content-Length");
      if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) !== currentSession.encryptedSize)) {
        await discardBody(response);
        throw new Error("The storage provider returned an invalid encrypted payload size.");
      }
      return response;
    }
  };

  if (parentSignal?.aborted) close();
  else parentSignal?.addEventListener("abort", close, { once: true });

  return {
    fetch: fetchPayload,
    close,
  };
}
