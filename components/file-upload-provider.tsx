"use client";

import { sessionFetch } from "@/lib/session-fetch";
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MetaDetails } from "@/types";
import { encryptMetaZip } from "@/lib/crypto";
import {
  createResumableEncryptedPayloadStream,
  createResumablePayloadContext,
  encryptedPayloadSize,
  sealUploadContext,
  unsealUploadContext,
  type PayloadDescriptor,
  type ResumablePayloadContext,
} from "@/lib/resumable-payload";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";
import { cancelGcsUpload, directGcsUpload, validateGcsUploadUrl } from "@/lib/direct-gcs-upload";
import { directDropboxUpload, dropboxUploadUrl } from "@/lib/dropbox-upload";
import { DROPBOX_CHUNK_BYTES } from "@/lib/dropbox-transfer";
import { directOneDriveUpload, ONE_DRIVE_CHUNK_BYTES } from "@/lib/direct-onedrive-upload";
import { oneDriveUrl } from "@/lib/onedrive-url";
import { directAzureBlockUpload } from "@/lib/direct-azure-upload";
import { storageApiPath } from "@/lib/storage-paths";
import {
  directResumableUpload,
  DRIVE_UPLOAD_CHUNK_BYTES,
  validateDriveUploadSessionUrl,
} from "@/lib/direct-drive-upload";
import {
  directS3Upload,
  MAX_S3_PART_BYTES,
  MIN_S3_PART_BYTES,
  sha256Base64,
  validateS3UploadUrl,
} from "@/lib/direct-s3-upload";

const FINALIZATION_ATTEMPTS = 3;

export type UploadStage = "preparing" | "meta" | "encrypting" | "uploading" | "retrying" | "finalizing" | "paused" | "complete" | "failed";

export interface UploadItem {
  id: string;
  folderId: string;
  filename: string;
  stage: UploadStage;
  bytesUploaded: number;
  encryptedSize: number;
  error?: string;
  startedAt: number;
  metaFileId?: string;
  payloadFileId?: string;
  resumable?: boolean;
}

interface UploadSessionBase {
  id: string;
  sourceId: string;
  folderId: string;
  filename: string;
  descriptor: PayloadDescriptor;
  metaFileId: string;
  payloadFileId: string;
  encryptedSize: number;
  bytesUploaded: number;
  context: string;
}

interface ResumableUploadSession extends UploadSessionBase {
  transport: "drive" | "gcs" | "onedrive" | "dropbox";
  sessionUrl: string;
  // Absent means a session made by an older client, whose payload still needs
  // the server-side .uploading -> final-name transition.
  finalizationRequired?: boolean;
}

interface BlockUploadSession extends UploadSessionBase {
  transport: "s3" | "azure";
  bucketOwner?: string;
  partSize: number;
  finalizationRequired: true;
}

type UploadSession = ResumableUploadSession | BlockUploadSession;
function isBlockUpload(state: UploadSession): state is BlockUploadSession {
  return state.transport === "s3" || state.transport === "azure";
}

type RemoteUploadTarget = { sourceId: string; metaFileId: string; payloadFileId?: string; gcsSessionUrl?: string; oneDriveSessionUrl?: string };

interface NewUpload {
  folderId: string;
  file: File;
  payloadName: string;
  opaqueId?: string;
  details: MetaDetails;
  thumbnail: File | null;
  thumbnailFilename: string | null;
}

interface FileUploadContextValue {
  uploadItems: Record<string, UploadItem>;
  startUpload(input: NewUpload, onStarted?: (id: string) => void): Promise<void>;
  pauseUpload(id: string): void;
  resumeUpload(id: string): Promise<void>;
  cancelUpload(id: string): Promise<void>;
  clearUploadHistory(): void;
}

const FileUploadContext = createContext<FileUploadContextValue | null>(null);

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const next = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    next.set(part, offset);
    offset += part.byteLength;
  }
  return next;
}

function asUploadBody(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function isSameSource(file: File, descriptor: PayloadDescriptor): boolean {
  return file.name === descriptor.filename && file.size === descriptor.size && file.lastModified === descriptor.lastModified;
}

class UploadProtocolError extends Error {}

function parseReceivedOffset(response: Response, allowMissing = false): number {
  const range = response.headers.get("Range");
  if (range === null && allowMissing) return 0;
  const match = range === null ? null : /^bytes=0-(\d+)$/.exec(range);
  const end = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(end) || end < 0) {
    throw new UploadProtocolError("The storage provider did not confirm the uploaded byte range.");
  }
  return end + 1;
}

function replacementSessionUrl(response: Response): string | undefined {
  const location = response.headers.get("Location");
  if (!location) return undefined;

  return validateDriveUploadSessionUrl(location);
}

async function responseMessage(response: Response): Promise<string> {
  return (await response.text()).trim() || `Upload failed: HTTP ${response.status}`;
}

function isNetworkFetchError(error: unknown): error is TypeError {
  return error instanceof TypeError && /failed to fetch|network(?:error| request failed)?|load failed/i.test(error.message);
}

function uploadErrorMessage(error: unknown, finalizing = false, transport: UploadSession["transport"] = "drive"): string {
  if (error instanceof DOMException && error.name === "AbortError") return "Upload paused.";
  if (isNetworkFetchError(error)) {
    if (finalizing) {
      if (transport === "s3") {
        return "VaultDrive could not reach the finalization service. Your encrypted payload is already in Amazon S3; click Resume upload to retry finalization.";
      }
      return "VaultDrive could not reach the finalization service. Select Resume upload to retry finalization.";
    }
    return "Connection lost. Check your internet connection and retry the upload.";
  }
  return error instanceof Error ? error.message : "Upload failed.";
}

async function finalizeLegacyPayload(sourceId: string, metaFileId: string, payloadFileId: string): Promise<void> {
  const body = JSON.stringify({ metaFileId, payloadFileId });
  for (let attempt = 0; attempt < FINALIZATION_ATTEMPTS; attempt++) {
    try {
      const response = await sessionFetch(storageApiPath(sourceId, "upload/complete"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        // This is a tiny, idempotent request; do not bind it to the streaming
        // upload controller so a completed legacy upload can still finalize.
        keepalive: true,
      });
      if (!response.ok) throw new Error(await responseMessage(response));
      return;
    } catch (error) {
      if (!isNetworkFetchError(error) || attempt === FINALIZATION_ATTEMPTS - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

async function finalizeCloudPayload(
  sourceId: string,
  metaFileId: string,
  payloadFileId: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await sessionFetch(storageApiPath(sourceId, "upload/complete"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ metaFileId, payloadFileId }),
    signal,
  });
  if (!response.ok) throw new Error(await responseMessage(response));
}

class BlockUploadHttpError extends Error {
  constructor(readonly status: number, provider = "Amazon S3") {
    super(`${provider} rejected the encrypted upload part (HTTP ${status}).`);
  }

  get retryable(): boolean {
    return [403, 408, 429, 500, 502, 503, 504].includes(this.status);
  }
}

const resumableTransports = {
  drive: { send: directResumableUpload, provider: "Google Drive", chunkSize: DRIVE_UPLOAD_CHUNK_BYTES },
  gcs: { send: directGcsUpload, provider: "Cloud Storage", chunkSize: DRIVE_UPLOAD_CHUNK_BYTES },
  onedrive: { send: directOneDriveUpload, provider: "OneDrive", chunkSize: ONE_DRIVE_CHUNK_BYTES },
  dropbox: { send: directDropboxUpload, provider: "Dropbox", chunkSize: DROPBOX_CHUNK_BYTES },
};

async function uploadEncryptedMeta(
  sessionUrl: string, encryptedMeta: Uint8Array, signal: AbortSignal, transport: ResumableUploadSession["transport"],
): Promise<void> {
  const { send, provider, chunkSize } = resumableTransports[transport];
  let offset = 0;
  while (offset < encryptedMeta.byteLength) {
    const endExclusive = Math.min(offset + chunkSize, encryptedMeta.byteLength);
    const finalChunk = endExclusive === encryptedMeta.byteLength;
    const response = await send(
      sessionUrl,
      `bytes ${offset}-${endExclusive - 1}/${encryptedMeta.byteLength}`,
      asUploadBody(encryptedMeta.subarray(offset, endExclusive)),
      signal
    );
    if (finalChunk) {
      if (response.status !== 200 && response.status !== 201) {
        throw new Error(`${provider} rejected encrypted metadata (HTTP ${response.status}).`);
      }
      return;
    }
    if (response.status !== 308) {
      throw new Error(`${provider} did not accept the encrypted metadata chunk (HTTP ${response.status}).`);
    }
    const received = parseReceivedOffset(response);
    if (received !== endExclusive) {
      throw new UploadProtocolError(`${provider} confirmed an unexpected encrypted metadata range.`);
    }
    offset = received;
  }
}

async function uploadEncryptedMetaS3(
  sessionUrl: string,
  encryptedMeta: Uint8Array,
  checksum: string,
  bucketOwner: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await directS3Upload(sessionUrl, encryptedMeta, checksum, bucketOwner, signal);
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Amazon S3 rejected encrypted metadata (HTTP ${response.status}).`);
  }
  await response.body?.cancel().catch(() => undefined);
}

export function FileUploadProvider({ children }: { children: React.ReactNode }) {
  const { getPassphrase, registerSensitiveCleanup } = useCrypto();
  const { sourceId, provider } = useStorageSource();
  const queryClient = useQueryClient();
  const [uploadItems, setUploadItemsState] = useState<Record<string, UploadItem>>({});
  const uploadItemsRef = useRef<Record<string, UploadItem>>({});
  const setUploadItems = useCallback((update: Record<string, UploadItem> | ((previous: Record<string, UploadItem>) => Record<string, UploadItem>)) => {
    const next = typeof update === "function" ? update(uploadItemsRef.current) : update;
    uploadItemsRef.current = next;
    setUploadItemsState(next);
  }, []);
  const sessionsRef = useRef<Record<string, UploadSession>>({});
  const filesRef = useRef(new Map<string, File>());
  const controllersRef = useRef(new Map<string, AbortController>());
  const setupControllersRef = useRef(new Map<string, AbortController>());
  const cleanupControllersRef = useRef(new Map<string, AbortController>());
  const remoteTargetsRef = useRef(new Map<string, RemoteUploadTarget>());
  const cleanupPromisesRef = useRef(new Map<string, Promise<void>>());
  const cancelRequestedRef = useRef(new Set<string>());
  const readersRef = useRef(new Set<ReadableStreamDefaultReader<Uint8Array>>());
  const sensitiveGenerationRef = useRef(0);
  const getPassphraseRef = useRef(getPassphrase);

  useEffect(() => {
    getPassphraseRef.current = getPassphrase;
  }, [getPassphrase]);

  const clearSensitiveState = useCallback(() => {
    sensitiveGenerationRef.current += 1;
    controllersRef.current.forEach((controller) => controller.abort());
    controllersRef.current.clear();
    setupControllersRef.current.forEach((controller) => controller.abort());
    setupControllersRef.current.clear();
    cleanupControllersRef.current.forEach((controller) => controller.abort());
    cleanupControllersRef.current.clear();
    cleanupPromisesRef.current.clear();
    remoteTargetsRef.current.clear();
    cancelRequestedRef.current.clear();
    readersRef.current.forEach((reader) => void reader.cancel().catch(() => undefined));
    readersRef.current.clear();
    sessionsRef.current = {};
    filesRef.current.clear();
    setUploadItems({});
  }, [setUploadItems]);

  useEffect(() => registerSensitiveCleanup(clearSensitiveState), [clearSensitiveState, registerSensitiveCleanup]);
  useEffect(() => () => clearSensitiveState(), [clearSensitiveState]);
  useEffect(() => {
    try {
      window.localStorage.removeItem("vaultdrive.uploads.v1");
    } catch {
      // Storage may be unavailable. Upload sessions remain memory-only.
    }
  }, []);

  const updateItem = useCallback((id: string, update: Partial<UploadItem>) => {
    setUploadItems((previous) => previous[id] ? { ...previous, [id]: { ...previous[id], ...update } } : previous);
  }, [setUploadItems]);

  const cleanupRemoteTarget = useCallback((
    id: string,
    target: RemoteUploadTarget,
    generation: number
  ): Promise<void> => {
    if (generation !== sensitiveGenerationRef.current) {
      return Promise.reject(new DOMException("Upload paused", "AbortError"));
    }
    const pending = cleanupPromisesRef.current.get(id);
    if (pending) return pending;
    const controller = new AbortController();
    cleanupControllersRef.current.set(id, controller);

    const cleanup = (async () => {
      if (target.gcsSessionUrl) await cancelGcsUpload(target.gcsSessionUrl, controller.signal);
      if (target.oneDriveSessionUrl) {
        await fetch(oneDriveUrl(target.oneDriveSessionUrl, "upload"), {
          method: "DELETE", signal: controller.signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        }).catch(() => undefined);
      }
      const response = await sessionFetch(storageApiPath(target.sourceId, "upload/cleanup"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          metaFileId: target.metaFileId,
          ...(target.payloadFileId ? { payloadFileId: target.payloadFileId } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("Remote cleanup failed. Retry cancellation later.");
      const current = remoteTargetsRef.current.get(id);
      if (current?.sourceId === target.sourceId && current.metaFileId === target.metaFileId && current.payloadFileId === target.payloadFileId) {
        remoteTargetsRef.current.delete(id);
      }
    })();
    cleanupPromisesRef.current.set(id, cleanup);
    void cleanup.finally(() => {
      if (cleanupPromisesRef.current.get(id) === cleanup) cleanupPromisesRef.current.delete(id);
      if (cleanupControllersRef.current.get(id) === controller) cleanupControllersRef.current.delete(id);
    }).catch(() => undefined);
    return cleanup;
  }, []);

  const uploadPayload = useCallback(async (
    id: string,
    file: File,
    payloadName: string,
    context: ResumablePayloadContext,
    state: UploadSession,
    generation: number,
    parentSignal?: AbortSignal,
  ) => {
    const controller = new AbortController();
    const requestSignal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
    const ensureCurrent = () => {
      if (generation !== sensitiveGenerationRef.current || controller.signal.aborted || parentSignal?.aborted) {
        throw new DOMException("Upload paused", "AbortError");
      }
    };
    if (controllersRef.current.has(id)) throw new Error("This upload is already active.");
    controllersRef.current.set(id, controller);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      ensureCurrent();
      const acceptReplacementSessionUrl = (response: Response) => {
        if (state.transport !== "drive") return;
        const replacement = replacementSessionUrl(response);
        if (!replacement || replacement === state.sessionUrl) return;
        state.sessionUrl = replacement;
        sessionsRef.current[id] = state;
      };

      const resumable = isBlockUpload(state) ? resumableTransports.drive : resumableTransports[state.transport];
      const { send, provider: resumableProvider } = resumable;
      const queryResumableStatus = async () => {
        if (isBlockUpload(state)) throw new UploadProtocolError("Resumable upload state is invalid.");
        const response = await send(
          state.sessionUrl,
          `bytes */${state.encryptedSize}`,
          undefined,
          requestSignal,
        );
        acceptReplacementSessionUrl(response);
        ensureCurrent();
        if (state.transport === "onedrive" && response.status === 404) {
          // OneDrive closes the session immediately after accepting the final fragment.
          const status = await sessionFetch(storageApiPath(state.sourceId, "upload/status"), {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ metaFileId: state.metaFileId }), signal: requestSignal,
          });
          if (!status.ok || (await status.json()).offset !== state.encryptedSize) {
            throw new UploadProtocolError("The OneDrive upload session expired. Restart the upload.");
          }
          return { complete: true, offset: state.encryptedSize };
        }
        if (response.ok) return { complete: true, offset: state.encryptedSize };
        if (response.status !== 308) throw new Error(`${resumableProvider} rejected the upload status check (HTTP ${response.status}).`);
        const offset = parseReceivedOffset(response, true);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > state.encryptedSize) {
          throw new Error(`${resumableProvider} returned an invalid upload offset.`);
        }
        return { complete: false, offset };
      };

      const blockProvider = state.transport === "azure" ? "Azure Blob Storage" : "Amazon S3";
      const queryBlockStatus = async () => {
        if (!isBlockUpload(state)) throw new UploadProtocolError("Block upload state is invalid.");
        const response = await sessionFetch(storageApiPath(state.sourceId, "upload/status"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ metaFileId: state.metaFileId }),
          signal: requestSignal,
        });
        if (!response.ok) throw new Error(await responseMessage(response));
        const result = await response.json() as { offset?: unknown };
        if (typeof result.offset !== "number" || !Number.isSafeInteger(result.offset) || result.offset < 0 || result.offset > state.encryptedSize) {
          throw new UploadProtocolError(`${blockProvider} returned an invalid upload offset.`);
        }
        const offset = result.offset;
        if (offset !== state.encryptedSize && offset % state.partSize !== 0) {
          throw new UploadProtocolError(`${blockProvider} confirmed an unexpected block offset.`);
        }
        return { complete: offset === state.encryptedSize, offset };
      };

      const queryStatus = () => isBlockUpload(state) ? queryBlockStatus() : queryResumableStatus();

      const uploadBlock = async (chunk: Uint8Array, chunkStart: number): Promise<number> => {
        if (!isBlockUpload(state)) throw new UploadProtocolError("Block upload state is invalid.");
        if (chunkStart % state.partSize !== 0) throw new UploadProtocolError(`${blockProvider} resumed outside a block boundary.`);
        const partNumber = chunkStart / state.partSize + 1;
        if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
          throw new Error(`This file requires too many ${blockProvider} upload parts.`);
        }
        const checksum = state.transport === "s3" ? await sha256Base64(chunk) : undefined;
        let attempts = 0;
        while (true) {
          ensureCurrent();
          updateItem(id, { stage: attempts ? "retrying" : "uploading", bytesUploaded: chunkStart });
          try {
            const signedResponse = await sessionFetch(storageApiPath(state.sourceId, "upload/part"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ metaFileId: state.metaFileId, partNumber, checksum }),
              signal: requestSignal,
            });
            ensureCurrent();
            if (!signedResponse.ok) throw new Error(await responseMessage(signedResponse));
            const signed = await signedResponse.json() as { url?: unknown; bucketOwner?: unknown };
            let response: Response;
            if (state.transport === "azure") {
              response = await directAzureBlockUpload(signed.url, chunk, requestSignal);
            } else {
              const { bucketOwner } = state;
              if (!bucketOwner || signed.bucketOwner !== bucketOwner || !checksum) {
                throw new UploadProtocolError("Amazon S3 returned an unexpected bucket owner.");
              }
              response = await directS3Upload(signed.url, chunk, checksum, bucketOwner, requestSignal);
            }
            await response.body?.cancel().catch(() => undefined);
            ensureCurrent();
            if (response.status !== (state.transport === "azure" ? 201 : 200)) {
              throw new BlockUploadHttpError(response.status, blockProvider);
            }
            return chunkStart + chunk.byteLength;
          } catch (error) {
            if (controller.signal.aborted || parentSignal?.aborted) throw error;
            if (error instanceof UploadProtocolError) throw error;
            if (error instanceof BlockUploadHttpError && !error.retryable) throw error;
            if (!(error instanceof BlockUploadHttpError) && !isNetworkFetchError(error)) throw error;
            if (attempts++ >= 3) throw error;
            const remoteStatus = await queryBlockStatus();
            ensureCurrent();
            if (remoteStatus.offset === chunkStart + chunk.byteLength) return remoteStatus.offset;
            if (remoteStatus.offset !== chunkStart) {
              throw new UploadProtocolError(`${blockProvider} resumed outside the current encrypted part.`);
            }
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempts));
          }
        }
      };

      let offset = state.bytesUploaded;
      if (isBlockUpload(state) || offset < state.encryptedSize) {
        if (offset > 0) updateItem(id, { stage: "retrying", error: undefined });
        const status = await queryStatus();
        ensureCurrent();
        offset = status.offset;
        state.bytesUploaded = offset;
        sessionsRef.current[id] = state;
        ensureCurrent();
        updateItem(id, { stage: "encrypting", bytesUploaded: offset, error: undefined });

        if (!status.complete) {
          const chunkSize = isBlockUpload(state) ? state.partSize : resumable.chunkSize;
          const encrypted = createResumableEncryptedPayloadStream(file, payloadName, context, offset);
          const encryptedReader = encrypted.getReader();
          reader = encryptedReader;
          readersRef.current.add(encryptedReader);
          let carried: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
          const readChunk = async (): Promise<Uint8Array | null> => {
            const parts: Uint8Array[] = [];
            let size = 0;
            if (carried.byteLength) {
              parts.push(carried);
              size = carried.byteLength;
              carried = new Uint8Array(0);
            }
            while (size < chunkSize) {
              const { done, value } = await encryptedReader.read();
              ensureCurrent();
              if (done) break;
              if (!value?.byteLength) continue;
              const needed = chunkSize - size;
              if (value.byteLength > needed) {
                parts.push(value.subarray(0, needed));
                carried = value.subarray(needed);
                size += needed;
                break;
              }
              parts.push(value);
              size += value.byteLength;
            }
            return size ? concat(parts) : null;
          };

          while (true) {
            const chunk = await readChunk();
            ensureCurrent();
            if (!chunk) break;
            const chunkStart = offset;
            if (isBlockUpload(state)) {
              offset = await uploadBlock(chunk, chunkStart);
              ensureCurrent();
              state.bytesUploaded = offset;
              sessionsRef.current[id] = state;
              updateItem(id, { bytesUploaded: offset, stage: "encrypting" });
              continue;
            }
            let sentFrom = 0;
            let attempts = 0;
            while (sentFrom < chunk.byteLength) {
              updateItem(id, { stage: attempts ? "retrying" : "uploading", bytesUploaded: chunkStart + sentFrom });
              const body = chunk.subarray(sentFrom);
              try {
                const response = await send(
                  state.sessionUrl,
                  `bytes ${chunkStart + sentFrom}-${chunkStart + chunk.byteLength - 1}/${state.encryptedSize}`,
                  asUploadBody(body),
                  requestSignal,
                );
                acceptReplacementSessionUrl(response);
                ensureCurrent();
                if (response.status === 200 || response.status === 201) {
                  if (chunkStart + chunk.byteLength !== state.encryptedSize) {
                    throw new UploadProtocolError(`${resumableProvider} completed a non-final encrypted payload chunk.`);
                  }
                  offset = state.encryptedSize;
                  sentFrom = chunk.byteLength;
                  break;
                }
                if (response.status !== 308) throw new Error(`${resumableProvider} rejected the encrypted payload chunk (HTTP ${response.status}).`);
                const received = parseReceivedOffset(response);
                if (received < chunkStart || received > chunkStart + chunk.byteLength) {
                  throw new UploadProtocolError(`${resumableProvider} confirmed an unexpected upload offset.`);
                }
                if (received <= chunkStart + sentFrom) {
                  throw new UploadProtocolError(`${resumableProvider} did not advance the confirmed upload offset.`);
                }
                sentFrom = received - chunkStart;
                offset = received;
              } catch (error) {
                if (controller.signal.aborted || parentSignal?.aborted) throw error;
                if (error instanceof UploadProtocolError) throw error;
                if (attempts++ >= 3) throw error;
                const retryStatus = await queryStatus();
                ensureCurrent();
                if (retryStatus.complete) { offset = state.encryptedSize; sentFrom = chunk.byteLength; break; }
                if (retryStatus.offset < chunkStart || retryStatus.offset > chunkStart + chunk.byteLength) throw new Error(`${resumableProvider} resumed outside the current encrypted chunk.`);
                sentFrom = retryStatus.offset - chunkStart;
                offset = retryStatus.offset;
                await new Promise((resolve) => setTimeout(resolve, 1000 * attempts));
                ensureCurrent();
              }
            }
            state.bytesUploaded = offset;
            sessionsRef.current[id] = state;
            ensureCurrent();
            updateItem(id, { bytesUploaded: offset, stage: "encrypting" });
          }
        }
      }
      if (reader) {
        readersRef.current.delete(reader);
        reader.releaseLock();
        reader = undefined;
      }
      if (offset !== state.encryptedSize) {
        throw new Error(isBlockUpload(state)
          ? `Encrypted stream ended before ${blockProvider} received all bytes.`
          : `Encrypted stream ended before ${resumableProvider} received all bytes.`);
      }
      if (state.transport === "gcs") {
        const target = remoteTargetsRef.current.get(id);
        if (target) delete target.gcsSessionUrl;
      }
      if (isBlockUpload(state) || state.transport !== "drive") {
        updateItem(id, { stage: "finalizing", bytesUploaded: offset, error: undefined });
        await finalizeCloudPayload(state.sourceId, state.metaFileId, state.payloadFileId, requestSignal);
        ensureCurrent();
      } else if (state.finalizationRequired !== false) {
        updateItem(id, { stage: "finalizing", bytesUploaded: offset, error: undefined });
        await finalizeLegacyPayload(state.sourceId, state.metaFileId, state.payloadFileId);
        ensureCurrent();
      }
      delete sessionsRef.current[id];
      filesRef.current.delete(id);
      ensureCurrent();
      remoteTargetsRef.current.delete(id);
      updateItem(id, { stage: "complete", bytesUploaded: offset, resumable: false });
      void queryClient.invalidateQueries({ queryKey: ["meta-list", state.folderId] });
    } catch (error) {
      const message = uploadErrorMessage(error, state.bytesUploaded >= state.encryptedSize, state.transport);
      const aborted = controller.signal.aborted || parentSignal?.aborted === true;
      if (generation === sensitiveGenerationRef.current) {
        updateItem(id, { stage: aborted ? "paused" : "failed", error: aborted ? "Upload paused." : message, resumable: true });
      }
      if (aborted) throw new DOMException("Upload paused", "AbortError");
      throw new Error(message);
    } finally {
      if (reader) {
        readersRef.current.delete(reader);
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      if (controllersRef.current.get(id) === controller) {
        controllersRef.current.delete(id);
      }
    }
  }, [queryClient, updateItem]);

  const startUpload = useCallback(async (input: NewUpload, onStarted?: (id: string) => void) => {
    const generation = sensitiveGenerationRef.current;
    const id = crypto.randomUUID();
    const setupController = new AbortController();
    const ensureCurrent = () => {
      if (generation !== sensitiveGenerationRef.current || setupController.signal.aborted) {
        throw new DOMException("Upload paused", "AbortError");
      }
    };
    setupControllersRef.current.set(id, setupController);
    const descriptor: PayloadDescriptor = { filename: input.file.name, size: input.file.size, lastModified: input.file.lastModified };
    let createdMetaFileId: string | undefined;
    let createdPayloadFileId: string | undefined;
    let sessionReady = false;
    setUploadItems((previous) => ({
      ...previous,
      [id]: {
        id,
        folderId: input.folderId,
        filename: input.payloadName,
        stage: "preparing",
        bytesUploaded: 0,
        encryptedSize: 0,
        startedAt: Date.now(),
      },
    }));
    try {
      ensureCurrent();
      const identity = getPassphraseRef.current();
      if (!identity) throw new Error("Unlock the vault before uploading.");
      onStarted?.(id);
      ensureCurrent();
      const context = await createResumablePayloadContext(identity);
      ensureCurrent();
      const encryptedSize = encryptedPayloadSize(input.file, input.payloadName, context);
      updateItem(id, { stage: "meta", encryptedSize });
      const thumbnailBytes = input.thumbnail ? new Uint8Array(await input.thumbnail.arrayBuffer()) : null;
      ensureCurrent();
      const encryptedMeta = await encryptMetaZip(identity, { details: input.details, thumbnailBytes, thumbnailFilename: input.thumbnailFilename });
      ensureCurrent();
      const metadataChecksum = provider === "s3" ? await sha256Base64(encryptedMeta) : undefined;
      ensureCurrent();
      const metaResponse = await sessionFetch(storageApiPath(sourceId, "upload/meta"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderId: input.folderId,
          encryptedMetaSize: encryptedMeta.byteLength,
          opaqueId: input.opaqueId,
          ...(metadataChecksum ? { checksum: metadataChecksum } : {}),
        }),
        signal: setupController.signal,
      });
      ensureCurrent();
      if (!metaResponse.ok) throw new Error(await responseMessage(metaResponse));
      const meta = await metaResponse.json() as {
        metaFile?: { id?: unknown };
        sessionUrl?: unknown;
        transport?: unknown;
        bucketOwner?: unknown;
      };
      if (provider !== "google-drive" && provider !== "onedrive" && provider !== "dropbox" &&
        provider !== "gcs" && provider !== "azure" && provider !== "s3") {
        throw new Error("Unsupported upload provider.");
      }
      const expectedTransport = provider === "google-drive" ? undefined : provider;
      const fileIdPattern = provider === "s3" ? /^[A-Za-z0-9_-]{1,1380}$/ : /^[A-Za-z0-9_-]{1,256}$/;
      if (typeof meta.metaFile?.id !== "string" || !fileIdPattern.test(meta.metaFile.id)) {
        throw new Error(provider === "s3" ? "Amazon S3 returned an invalid metadata upload session." : "Drive returned an invalid metadata upload session.");
      }
      if (meta.transport !== expectedTransport) {
        throw new Error("The storage provider returned an unexpected metadata upload transport.");
      }
      createdMetaFileId = meta.metaFile.id;
      const remoteTarget: RemoteUploadTarget = { sourceId, metaFileId: createdMetaFileId };
      remoteTargetsRef.current.set(id, remoteTarget);
      updateItem(id, { stage: "meta", metaFileId: createdMetaFileId });
      if (provider === "s3") {
        if (!metadataChecksum || typeof meta.sessionUrl !== "string" || typeof meta.bucketOwner !== "string") {
          throw new Error("Amazon S3 returned an invalid metadata upload session.");
        }
        await uploadEncryptedMetaS3(
          validateS3UploadUrl(meta.sessionUrl),
          encryptedMeta,
          metadataChecksum,
          meta.bucketOwner,
          setupController.signal,
        );
      } else if (provider === "azure") {
        const response = await directAzureBlockUpload(meta.sessionUrl, encryptedMeta, setupController.signal);
        await response.body?.cancel().catch(() => undefined);
        if (response.status !== 201) throw new BlockUploadHttpError(response.status, "Azure Blob Storage");
      } else {
        const gcs = provider === "gcs";
        if (typeof meta.sessionUrl !== "string") throw new Error("Invalid metadata upload session.");
        const sessionUrl = provider === "dropbox" ? dropboxUploadUrl(meta.sessionUrl, sourceId, createdMetaFileId, "meta")
          : provider === "onedrive" ? oneDriveUrl(meta.sessionUrl, "upload") : gcs ? validateGcsUploadUrl(meta.sessionUrl) : validateDriveUploadSessionUrl(meta.sessionUrl);
        if (gcs) remoteTarget.gcsSessionUrl = sessionUrl;
        if (provider === "onedrive") remoteTarget.oneDriveSessionUrl = sessionUrl;
        await uploadEncryptedMeta(sessionUrl, encryptedMeta, setupController.signal, provider === "google-drive" ? "drive" : provider);
        delete remoteTarget.gcsSessionUrl;
        delete remoteTarget.oneDriveSessionUrl;
      }
      ensureCurrent();

      const metaCompleteResponse = await sessionFetch(storageApiPath(sourceId, "upload/meta-complete"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metaFileId: createdMetaFileId }),
        signal: setupController.signal,
      });
      ensureCurrent();
      if (!metaCompleteResponse.ok) throw new Error(await responseMessage(metaCompleteResponse));

      const sessionResponse = await sessionFetch(storageApiPath(sourceId, "upload/session"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ metaFileId: createdMetaFileId, encryptedSize }), signal: setupController.signal });
      ensureCurrent();
      if (!sessionResponse.ok) throw new Error(await responseMessage(sessionResponse));
      const session = await sessionResponse.json() as {
        transport?: unknown;
        payloadFileId?: unknown;
        sessionUrl?: unknown;
        partSize?: unknown;
        finalizationRequired?: unknown;
      };
      if (session.transport !== expectedTransport) {
        throw new Error("The storage provider returned an unexpected payload upload transport.");
      }
      if (typeof session.payloadFileId !== "string" || !fileIdPattern.test(session.payloadFileId)) {
        throw new Error(provider === "s3" ? "Amazon S3 returned an invalid payload upload session." : "Drive returned an invalid payload upload session.");
      }
      createdPayloadFileId = session.payloadFileId;
      remoteTarget.payloadFileId = createdPayloadFileId;
      if (provider === "onedrive" && typeof session.sessionUrl === "string") {
        remoteTarget.oneDriveSessionUrl = oneDriveUrl(session.sessionUrl, "upload");
      }
      if (provider === "gcs" && typeof session.sessionUrl === "string") {
        remoteTarget.gcsSessionUrl = validateGcsUploadUrl(session.sessionUrl);
      }
      updateItem(id, { metaFileId: createdMetaFileId, payloadFileId: createdPayloadFileId });
      const sealedContext = await sealUploadContext(identity, context);
      let state: UploadSession;
      if (provider === "s3" || provider === "azure") {
        if (
          (provider === "s3" && (typeof meta.bucketOwner !== "string" || !/^\d{12}$/.test(meta.bucketOwner))) ||
          typeof session.partSize !== "number" || !Number.isSafeInteger(session.partSize) ||
          session.partSize < MIN_S3_PART_BYTES || session.partSize > MAX_S3_PART_BYTES ||
          Math.ceil(encryptedSize / session.partSize) > 10_000 || session.finalizationRequired !== true
        ) {
          throw new Error("The storage provider returned an invalid block upload session.");
        }
        state = {
          id, sourceId, folderId: input.folderId, filename: input.payloadName, descriptor,
          transport: provider, bucketOwner: typeof meta.bucketOwner === "string" ? meta.bucketOwner : undefined, partSize: session.partSize,
          metaFileId: createdMetaFileId, payloadFileId: createdPayloadFileId, encryptedSize, bytesUploaded: 0,
          context: sealedContext, finalizationRequired: true,
        };
      } else {
        if (typeof session.sessionUrl !== "string") throw new Error("Invalid payload upload session.");
        state = {
          id, sourceId, folderId: input.folderId, filename: input.payloadName, descriptor,
          transport: provider === "google-drive" ? "drive" : provider,
          sessionUrl: provider === "dropbox" ? dropboxUploadUrl(session.sessionUrl, sourceId, createdMetaFileId, "payload")
            : provider === "onedrive" ? oneDriveUrl(session.sessionUrl, "upload") : remoteTarget.gcsSessionUrl ?? validateDriveUploadSessionUrl(session.sessionUrl),
          metaFileId: createdMetaFileId, payloadFileId: createdPayloadFileId, encryptedSize, bytesUploaded: 0,
          context: sealedContext,
          finalizationRequired: typeof session.finalizationRequired === "boolean" ? session.finalizationRequired : undefined,
        };
      }
      ensureCurrent();
      sessionsRef.current[id] = state;
      filesRef.current.set(id, input.file);
      sessionReady = true;
      updateItem(id, { stage: "encrypting", metaFileId: state.metaFileId, payloadFileId: state.payloadFileId, resumable: true });
      await uploadPayload(id, input.file, input.payloadName, context, state, generation, setupController.signal);
    } catch (error) {
      const message = uploadErrorMessage(error);
      if (generation === sensitiveGenerationRef.current) {
        let cleanupFailed = false;
        const remoteTarget = remoteTargetsRef.current.get(id);
        const target = remoteTarget ?? (createdMetaFileId
          ? { sourceId, metaFileId: createdMetaFileId, ...(createdPayloadFileId ? { payloadFileId: createdPayloadFileId } : {}) }
          : undefined);
        if (!sessionReady) {
          const alreadyCleanedByCancellation = cancelRequestedRef.current.has(id) && !remoteTarget;
          if (target && !alreadyCleanedByCancellation) {
            delete sessionsRef.current[id];
            try {
              await cleanupRemoteTarget(id, target, generation);
            } catch {
              cleanupFailed = true;
            }
          }
          if (generation === sensitiveGenerationRef.current) {
            if (cancelRequestedRef.current.has(id) && !cleanupFailed) {
              delete sessionsRef.current[id];
              remoteTargetsRef.current.delete(id);
              setUploadItems((previous) => { const next = { ...previous }; delete next[id]; return next; });
            } else if (cleanupFailed) {
              updateItem(id, {
                stage: "failed",
                error: `${message} Remote cleanup failed; retry cancellation later.`,
                metaFileId: target?.metaFileId,
                payloadFileId: target?.payloadFileId,
                resumable: false,
              });
            } else {
              updateItem(id, {
                stage: "failed",
                error: message,
                metaFileId: undefined,
                payloadFileId: undefined,
                resumable: false,
              });
            }
          }
        }
      }
      throw new Error(message);
    } finally {
      if (setupControllersRef.current.get(id) === setupController) {
        setupControllersRef.current.delete(id);
      }
      if (setupController.signal.aborted) cancelRequestedRef.current.delete(id);
    }
  }, [cleanupRemoteTarget, provider, setUploadItems, updateItem, uploadPayload, sourceId]);

  const pauseUpload = useCallback((id: string) => {
    const item = uploadItemsRef.current[id];
    if (!item?.resumable || item.stage === "finalizing") return;
    controllersRef.current.get(id)?.abort();
  }, []);

  const resumeUpload = useCallback(async (id: string) => {
    if (setupControllersRef.current.has(id) || controllersRef.current.has(id)) {
      throw new Error("This upload is already active.");
    }
    const generation = sensitiveGenerationRef.current;
    const setupController = new AbortController();
    setupControllersRef.current.set(id, setupController);
    try {
      if (generation !== sensitiveGenerationRef.current || setupController.signal.aborted) {
        throw new DOMException("Upload paused", "AbortError");
      }
      const identity = getPassphraseRef.current();
      const state = sessionsRef.current[id];
      const file = filesRef.current.get(id);
      if (!identity || !state || !file) throw new Error("This upload can no longer be resumed.");
      if (!isSameSource(file, state.descriptor)) throw new Error("Choose the same original file to resume this upload.");
      const context = await unsealUploadContext(identity, state.context);
      if (generation !== sensitiveGenerationRef.current || setupController.signal.aborted) {
        throw new DOMException("Upload paused", "AbortError");
      }
      updateItem(id, { stage: "encrypting", error: undefined });
      await uploadPayload(id, file, state.filename, context, state, generation, setupController.signal);
    } finally {
      if (setupControllersRef.current.get(id) === setupController) {
        setupControllersRef.current.delete(id);
      }
      if (setupController.signal.aborted) cancelRequestedRef.current.delete(id);
    }
  }, [updateItem, uploadPayload]);

  const cancelUpload = useCallback(async (id: string) => {
    const generation = sensitiveGenerationRef.current;
    cancelRequestedRef.current.add(id);
    setupControllersRef.current.get(id)?.abort();
    controllersRef.current.get(id)?.abort();
    const state = sessionsRef.current[id];
    const item = uploadItemsRef.current[id];
    const target = remoteTargetsRef.current.get(id) ?? (state
      ? { sourceId: state.sourceId, metaFileId: state.metaFileId, payloadFileId: state.payloadFileId }
      : item?.metaFileId
        ? { sourceId, metaFileId: item.metaFileId, ...(item.payloadFileId ? { payloadFileId: item.payloadFileId } : {}) }
        : undefined);
    const hasRunner = () => setupControllersRef.current.has(id) || controllersRef.current.has(id);
    if (target && generation === sensitiveGenerationRef.current) {
      try {
        await cleanupRemoteTarget(id, target, generation);
      } catch {
        if (generation !== sensitiveGenerationRef.current) return;
        updateItem(id, {
          stage: "failed",
          error: "Remote cleanup failed; retry cancellation later.",
          metaFileId: target.metaFileId,
          payloadFileId: target.payloadFileId,
          resumable: true,
        });
        if (!hasRunner()) cancelRequestedRef.current.delete(id);
        return;
      }
    }
    if (generation !== sensitiveGenerationRef.current) return;
    filesRef.current.delete(id);
    if (state) {
      delete sessionsRef.current[id];
      remoteTargetsRef.current.delete(id);
    }
    setUploadItems((previous) => { const next = { ...previous }; delete next[id]; return next; });
    if (!hasRunner()) cancelRequestedRef.current.delete(id);
  }, [setUploadItems, updateItem, cleanupRemoteTarget, sourceId]);

  const clearUploadHistory = useCallback(() => {
    const runningIds = new Set([
      ...setupControllersRef.current.keys(),
      ...controllersRef.current.keys(),
      ...cleanupControllersRef.current.keys(),
    ]);
    const clearableIds = Object.values(uploadItemsRef.current)
      .filter((item) => (item.stage === "complete" || item.stage === "failed") && !item.resumable && !remoteTargetsRef.current.has(item.id) && !runningIds.has(item.id))
      .map((item) => item.id);
    if (clearableIds.length === 0) return;

    for (const id of clearableIds) {
      delete sessionsRef.current[id];
      filesRef.current.delete(id);
      remoteTargetsRef.current.delete(id);
    }
    const ids = new Set(clearableIds);
    setUploadItems((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.has(id))));
  }, [setUploadItems]);

  return <FileUploadContext.Provider value={{ uploadItems, startUpload, pauseUpload, resumeUpload, cancelUpload, clearUploadHistory }}>{children}</FileUploadContext.Provider>;
}

export function useFileUpload() {
  const context = useContext(FileUploadContext);
  if (!context) throw new Error("useFileUpload must be used within FileUploadProvider");
  return context;
}
