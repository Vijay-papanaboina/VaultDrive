import { deleteObjectPair } from "./delete-object-pair";
import { backupBytes } from "./vault-backup";
import { MAX_ENCRYPTED_METADATA_BYTES as MAX_METADATA_BYTES } from "@/lib/metadata-limits";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { AZURE_STAGING, azureCors } from "@/lib/storage/azure-setup";
import type { StorageConnector } from "./connector";
import { StorageError } from "./error";
import { azureAccess, azureBlobCapability, azureError } from "./azure-access";
import type { AzureSettings } from "./azure-connections";
import { azureUploadMethods, verifyAzureUploads } from "./azure-upload";
import { safeObjectPath } from "./object-path";

const META_NAME = /^\d{1,32}\.meta$/;

function encodePath(path: string) {
  return path ? "az_" + Buffer.from(path).toString("base64url") : "root";
}

function validPath(path: string, prefix: string) {
  return safeObjectPath(path) && Buffer.byteLength(prefix + path) <= 1024 &&
    !path.split("/").includes(AZURE_STAGING.slice(0, -1));
}

function decodePath(id: string, prefix: string) {
  if (!/^az_[A-Za-z0-9_-]{1,1366}$/.test(id)) throw new StorageError("Invalid Azure entry.", 400);
  const path = Buffer.from(id.slice(3), "base64url").toString("utf8");
  if (encodePath(path) !== id || !validPath(path, prefix)) throw new StorageError("Invalid Azure entry.", 400);
  return path;
}

async function verifyAzureCors(settings: AzureSettings, origin: string, signal: AbortSignal) {
  const rule = azureCors(settings.allowUploads);
  const url = `https://${settings.account}.blob.core.windows.net/${settings.container}`;
  await Promise.all(rule.methods.map(async (method) => {
    const requestedHeaders = method === "PUT" ? ["content-type"] : ["if-match", "range"];
    const response = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": requestedHeaders.join(", "),
        "x-ms-version": "2023-11-03",
      },
      redirect: "error",
      cache: "no-store",
      signal,
    });
    const allowedOrigin = response.headers.get("access-control-allow-origin");
    const methods = response.headers.get("access-control-allow-methods")?.split(",").map((item) => item.trim());
    const headers = response.headers.get("access-control-allow-headers")?.toLowerCase().split(",").map((item) => item.trim());
    await response.body?.cancel();
    if (!response.ok || (allowedOrigin !== origin && allowedOrigin !== "*") ||
        (!methods?.includes(method) && !methods?.includes("*")) ||
        requestedHeaders.some((header) => !headers?.includes(header) && !headers?.includes("*"))) {
      throw new StorageError("The Azure Blob service CORS rules do not allow this VaultDrive origin and method.", 422);
    }
  }));
}

export async function verifyAzureSource(settings: AzureSettings, sourceId: string, origin: string, signal: AbortSignal) {
  const operation = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
  try {
    const access = azureAccess(settings, sourceId);
    const pages = access.container.listBlobsByHierarchy("/", { prefix: settings.prefix, abortSignal: operation }).byPage({ maxPageSize: 1 });
    await pages.next();
    await pages.return?.(undefined);
    await access.delegation();
    await verifyAzureCors(settings, origin, operation);
    if (settings.allowUploads) await verifyAzureUploads(settings, sourceId, operation);
  } catch (error) {
    signal.throwIfAborted();
    throw azureError(error);
  }
}

export function azureConnector(sourceId: string, label: string, settings: AzureSettings): StorageConnector {
  const { prefix } = settings;
  const folder = (id: string) => id === "root" ? "" : decodePath(id, prefix);
  const folderPrefix = (id: string) => prefix + (id === "root" ? "" : folder(id) + "/");
  const metadataKey = (id: string) => {
    const path = decodePath(id, prefix);
    if (!META_NAME.test(path.split("/").at(-1)!)) throw new StorageError("Metadata blob not found.", 404);
    return prefix + path;
  };
  const operation = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const access = azureAccess(settings, sourceId);

  async function* list(id: string, signal: AbortSignal) {
    try {
      const pages = access.container.listBlobsByHierarchy("/", {
        prefix: folderPrefix(id), abortSignal: operation(signal),
      }).byPage({ maxPageSize: 1000 });
      let count = 0;
      for await (const page of pages) {
        if (++count > 100) throw new StorageError("This folder has too many entries. Use a narrower prefix.", 413);
        yield page.segment;
      }
    } catch (error) {
      signal.throwIfAborted();
      throw azureError(error);
    }
  }

  return {
    async saveVaultKey(name, record, signal) {
      if (!settings.allowUploads) throw new StorageError("Read-only source.", 403);
      const blob = access.container.getBlockBlobClient(prefix + name);
      const existing = await blob.download(0, 2049, { abortSignal: signal }).catch(error => {
        if (azureError(error).status !== 404) throw error;
        return null;
      });
      if (existing && (!existing.etag || !existing.readableStreamBody)) throw new StorageError("Invalid backup.", 409);
      const body = await backupBytes(record, existing?.readableStreamBody
        ? new Response(Readable.toWeb(existing.readableStreamBody as Readable) as ReadableStream<Uint8Array>) : undefined);
      if (body) await blob.uploadData(body, {
        abortSignal: signal, conditions: existing ? { ifMatch: existing.etag } : { ifNoneMatch: "*" },
      });
    },
    ...azureUploadMethods(sourceId, settings, folderPrefix, (key) => encodePath(key.slice(prefix.length))),
    async listFolders(id, signal) {
      const parent = folderPrefix(id);
      const folders = [];
      for await (const { blobPrefixes } of list(id, signal)) {
        for (const { name: key } of blobPrefixes ?? []) {
          if (!key.startsWith(parent) || !key.endsWith("/")) continue;
          const name = key.slice(parent.length, -1);
          const path = key.slice(prefix.length, -1);
          if (name && !name.includes("/") && validPath(path, prefix)) folders.push({ id: encodePath(path), name });
        }
      }
      return folders;
    },
    async listMetadata(id, signal) {
      const parent = folderPrefix(id);
      const files = [];
      for await (const { blobItems } of list(id, signal)) {
        for (const item of blobItems) {
          if (!item.name.startsWith(parent)) continue;
          const name = item.name.slice(parent.length);
          const { contentLength, lastModified, etag } = item.properties;
          if (META_NAME.test(name) && Number.isSafeInteger(contentLength) && lastModified) {
            files.push({ id: encodePath(item.name.slice(prefix.length)), name, size: String(contentLength), modifiedTime: lastModified.toISOString(), revision: etag });
          }
        }
      }
      return files;
    },
    async breadcrumbs(id, signal) {
      signal.throwIfAborted();
      let current = "";
      const crumbs = [{ id: "root", name: label }];
      const path = folder(id);
      for (const name of path ? path.split("/") : []) {
        current = current ? current + "/" + name : name;
        crumbs.push({ id: encodePath(current), name });
      }
      return crumbs;
    },
    async readMetadata(id, signal) {
      const requestSignal = operation(signal);
      try {
        const blob = access.container.getBlobClient(metadataKey(id));
        const { contentLength, contentEncoding, etag } = await blob.getProperties({ abortSignal: requestSignal });
        if (!contentLength || contentLength > MAX_METADATA_BYTES) throw new StorageError("The encrypted metadata has an invalid size.", 413);
        if (contentEncoding || !etag) throw new StorageError("The encrypted metadata has an unsupported encoding or revision.", 415);
        const { readableStreamBody } = await blob.download(0, contentLength, {
          conditions: { ifMatch: etag }, abortSignal: requestSignal, maxRetryRequests: 0,
        });
        if (!readableStreamBody) throw new StorageError("Azure returned an empty metadata response.", 502);
        const stream = Readable.toWeb(readableStreamBody as Readable) as ReadableStream<Uint8Array>;
        let received = 0;
        return new Response(stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > contentLength) controller.error(new Error("Azure metadata size changed."));
            else controller.enqueue(chunk);
          },
          flush(controller) {
            if (received !== contentLength) controller.error(new Error("Azure metadata ended early."));
          },
        }), { signal: requestSignal }));
      } catch (error) {
        signal.throwIfAborted();
        throw azureError(error);
      }
    },
    async openRead(id, signal) {
      const requestSignal = operation(signal);
      try {
        const meta = metadataKey(id);
        const name = meta.slice(0, -5);
        const [, object] = await Promise.all([
          access.container.getBlobClient(meta).getProperties({ abortSignal: requestSignal }),
          access.container.getBlobClient(name).getProperties({ abortSignal: requestSignal }),
        ]);
        const { etag, contentLength, contentEncoding } = object;
        if (!etag || !/^"[a-zA-Z0-9_-]{1,128}"$/.test(etag) || !contentLength || !Number.isSafeInteger(contentLength) || contentEncoding ||
            (object.copyStatus && object.copyStatus !== "success")) {
          throw new StorageError("Azure returned invalid or incomplete payload metadata.", 502);
        }
        const { url, expiresAt } = await azureBlobCapability(settings, access, name, "r");
        requestSignal.throwIfAborted();
        return {
          transport: "azure", downloadUri: url, expiresAt, etag,
          payloadFileId: createHash("sha256").update(JSON.stringify([settings.account, settings.container, name, etag])).digest("base64url"),
          encryptedSize: contentLength, partialDownloadAllowed: true,
        };
      } catch (error) {
        signal.throwIfAborted();
        throw azureError(error);
      }
    },
    async updateMetadata() { throw new StorageError("Azure metadata editing is unavailable.", 405); },
    async trash(id, expected) {
      if (!settings.allowDeletes) throw new StorageError("Azure deletion is disabled.", 405);
      const meta = metadataKey(id);
      const abortSignal = AbortSignal.timeout(30_000);
      try {
        return await deleteObjectPair(id, meta, encodePath(meta.slice(prefix.length, -5)), expected,
          async key => {
            const blob = await access.container.getBlobClient(key).getProperties({ abortSignal });
            return { revision: blob.etag, modifiedTime: blob.lastModified?.toISOString() };
          },
          async (key, ifMatch) => {
            await access.container.getBlobClient(key).delete({ abortSignal, conditions: { ifMatch } });
          });
      } catch (error) {
        throw azureError(error);
      }
    },
  };
}
