import { deleteObjectPair } from "./delete-object-pair";
import { backupBytes } from "./vault-backup";
import { MAX_ENCRYPTED_METADATA_BYTES as MAX_METADATA_BYTES } from "@/lib/metadata-limits";
import { createHash } from "node:crypto";
import { gcsCorsRule } from "@/lib/storage/gcs-setup";
import type { DriveFolder, DriveMetaFile } from "@/types";
import { StorageError } from "./error";
import type { StorageConnector } from "./connector";
import { gcsAccess, gcsObject, gcsObjectsUrl, gcsOk, gcsRequest, signGcsRead, gcsXmlObjectUrl, type GcsObject } from "./gcs-access";
import type { GcsSettings } from "./gcs-connections";
import { gcsUploadMethods, verifyGcsUploads } from "./gcs-upload";
import { safeObjectPath } from "./object-path";

const META_NAME = /^\d{1,32}\.meta$/;

function encodePath(path: string) {
  return path ? "gcs_" + Buffer.from(path).toString("base64url") : "root";
}

function decodePath(id: string, prefix: string) {
  if (!/^gcs_[A-Za-z0-9_-]{1,1366}$/.test(id)) throw new StorageError("Invalid Cloud Storage entry.", 400);
  const path = Buffer.from(id.slice(4), "base64url").toString("utf8");
  if (encodePath(path) !== id || !safeObjectPath(path) || Buffer.byteLength(prefix + path) > 1024) {
    throw new StorageError("Invalid Cloud Storage entry.", 400);
  }
  return path;
}

function listUrl(bucket: string, prefix: string) {
  const url = gcsObjectsUrl(bucket);
  url.search = new URLSearchParams({ prefix, delimiter: "/", maxResults: "1000", fields: "prefixes,items(name,size,updated,generation),nextPageToken" }).toString();
  return url;
}

async function verifyGcsCors(settings: GcsSettings, origin: string, signal: AbortSignal) {
  const url = gcsXmlObjectUrl(settings.bucket, settings.prefix + "0");
  await Promise.all(gcsCorsRule(origin, settings.allowUploads).method.map(async (method) => {
    // The XML API uses its CORS header list for requests and exposed responses.
    // Check Range too because the browser needs to read the confirmed offset.
    const requestedHeaders = method === "PUT" ? ["content-range", "content-type", "range"] : [];
    const headers = new Headers({ Origin: origin, "Access-Control-Request-Method": method });
    if (requestedHeaders.length) headers.set("Access-Control-Request-Headers", requestedHeaders.join(", "));
    const response = await gcsRequest(url, null, signal, { method: "OPTIONS", headers });
    const allowedOrigin = response.headers.get("Access-Control-Allow-Origin");
    const methods = response.headers.get("Access-Control-Allow-Methods")?.split(",").map((item) => item.trim());
    const allowedHeaders = response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(",").map((item) => item.trim());
    await response.body?.cancel();
    if (!response.ok || (allowedOrigin !== origin && allowedOrigin !== "*") ||
        (!methods?.includes(method) && !methods?.includes("*")) ||
        requestedHeaders.some((header) => !allowedHeaders?.includes(header) && !allowedHeaders?.includes("*"))) {
      throw new StorageError("The bucket CORS rules do not allow this VaultDrive origin and transfer method.", 422);
    }
  }));
}

export async function verifyGcsSource(settings: GcsSettings, sourceId: string, origin: string, signal: AbortSignal) {
  const operation = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const { token } = await gcsAccess(settings, sourceId);
  const url = listUrl(settings.bucket, settings.prefix);
  url.searchParams.set("maxResults", "1");
  const listing = await gcsOk(await gcsRequest(url, token, operation));
  await listing.body?.cancel();
  await verifyGcsCors(settings, origin, operation);
  await signGcsRead(settings, sourceId, settings.prefix + "0", "1", operation);
  if (settings.allowUploads) await verifyGcsUploads(settings, sourceId, origin, operation);
}

export function gcsConnector(sourceId: string, label: string, settings: GcsSettings): StorageConnector {
  const { bucket, prefix } = settings;
  const folderPath = (id: string) => id === "root" ? "" : decodePath(id, prefix);
  const folderPrefix = (id: string) => prefix + (id === "root" ? "" : folderPath(id) + "/");
  const metaKey = (id: string) => {
    const path = decodePath(id, prefix);
    if (!META_NAME.test(path.split("/").at(-1)!)) throw new StorageError("Metadata object not found.", 404);
    return prefix + path;
  };

  async function* list(id: string, signal: AbortSignal) {
    const url = listUrl(bucket, folderPrefix(id));
    const operation = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const { token } = await gcsAccess(settings, sourceId);
    for (let page = 0; page < 100; page++) {
      const response = await gcsOk(await gcsRequest(url, token, operation));
      const result = await response.json() as { prefixes?: string[]; items?: GcsObject[]; nextPageToken?: string };
      yield result;
      if (!result.nextPageToken) return;
      if (result.nextPageToken === url.searchParams.get("pageToken")) throw new StorageError("Cloud Storage returned an invalid listing cursor.", 502);
      url.searchParams.set("pageToken", result.nextPageToken);
    }
    throw new StorageError("This folder has too many entries. Use a narrower prefix.", 413);
  }

  return {
    async saveVaultKey(name, record, signal) {
      if (!settings.allowUploads) throw new StorageError("Read-only source.", 403);
      const key = prefix + name;
      const { token } = await gcsAccess(settings, sourceId, true);
      const existing = await gcsObject(bucket, key, token, signal);
      const url = gcsObjectsUrl(bucket, key);
      url.pathname = "/download" + url.pathname;
      url.search = new URLSearchParams({ alt: "media", generation: existing?.generation ?? "0" }).toString();
      const body = await backupBytes(record, existing ? await gcsOk(await gcsRequest(url, token, signal)) : undefined);
      if (!body) return;
      const upload = gcsObjectsUrl(bucket, undefined, true);
      upload.search = new URLSearchParams({ uploadType: "media", name: key, ifGenerationMatch: existing?.generation ?? "0" }).toString();
      const result = await gcsOk(await gcsRequest(upload, token, signal, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: new Uint8Array(body),
      }));
      await result.body?.cancel();
    },
    ...gcsUploadMethods(sourceId, settings, folderPrefix, (key) => encodePath(key.slice(prefix.length))),
    async listFolders(id, signal) {
      const parent = folderPrefix(id);
      const folders: DriveFolder[] = [];
      for await (const page of list(id, signal)) {
        for (const child of page.prefixes ?? []) {
          if (!child.startsWith(parent) || !child.endsWith("/")) continue;
          const name = child.slice(parent.length, -1);
          const path = child.slice(prefix.length, -1);
          if (name && !name.includes("/") && safeObjectPath(path)) folders.push({ id: encodePath(path), name });
        }
      }
      return folders;
    },
    async listMetadata(id, signal) {
      const parent = folderPrefix(id);
      const files: DriveMetaFile[] = [];
      for await (const page of list(id, signal)) {
        for (const item of page.items ?? []) {
          if (!item.name.startsWith(parent)) continue;
          const name = item.name.slice(parent.length);
          if (META_NAME.test(name) && /^\d+$/.test(item.size) && Number.isFinite(Date.parse(item.updated))) {
            files.push({ id: encodePath(item.name.slice(prefix.length)), name, size: item.size, modifiedTime: item.updated, revision: item.generation });
          }
        }
      }
      return files;
    },
    async breadcrumbs(id, signal) {
      signal.throwIfAborted();
      const path = folderPath(id);
      const crumbs = [{ id: "root", name: label }];
      let current = "";
      for (const name of path ? path.split("/") : []) {
        current = current ? current + "/" + name : name;
        crumbs.push({ id: encodePath(current), name });
      }
      return crumbs;
    },
    async readMetadata(id, signal) {
      const operation = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const key = metaKey(id);
      const { token } = await gcsAccess(settings, sourceId);
      const object = await gcsObject(bucket, key, token, operation);
      if (!object) throw new StorageError("Metadata object not found.", 404);
      const size = Number(object.size);
      if (size > MAX_METADATA_BYTES) throw new StorageError("The encrypted metadata is too large.", 413);
      if (object.contentEncoding) throw new StorageError("The encrypted metadata has an unsupported content encoding.", 415);
      const url = gcsObjectsUrl(bucket, key);
      url.pathname = "/download" + url.pathname;
      url.search = new URLSearchParams({ alt: "media", generation: object.generation }).toString();
      const response = await gcsOk(await gcsRequest(url, token, operation));
      if (!response.body) throw new StorageError("Cloud Storage returned empty metadata.", 502);
      let received = 0;
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > size) controller.error(new Error("Cloud Storage metadata size changed."));
          else controller.enqueue(chunk);
        },
        flush(controller) {
          if (received !== size) controller.error(new Error("Cloud Storage metadata ended early."));
        },
      }), { signal: operation }));
    },
    async openRead(id, signal) {
      const operation = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const metadata = metaKey(id);
      const key = metadata.slice(0, -5);
      const { token } = await gcsAccess(settings, sourceId);
      const [sidecar, payload] = await Promise.all([
        gcsObject(bucket, metadata, token, operation),
        gcsObject(bucket, key, token, operation),
      ]);
      if (!sidecar || !payload) throw new StorageError("The encrypted file pair was not found.", 404);
      if (payload.contentEncoding || Number(payload.size) <= 0) {
        throw new StorageError("The encrypted payload has an unsupported encoding or size.", 415);
      }
      return {
        transport: "gcs",
        ...await signGcsRead(settings, sourceId, key, payload.generation, operation),
        payloadFileId: createHash("sha256").update(JSON.stringify([bucket, key, payload.generation])).digest("base64url"),
        encryptedSize: Number(payload.size),
        partialDownloadAllowed: true,
      };
    },
    async updateMetadata() { throw new StorageError("Cloud Storage metadata editing is unavailable.", 405); },
    async trash(id, expected) {
      if (!settings.allowDeletes) throw new StorageError("Cloud Storage deletion is disabled.", 405);
      const meta = metaKey(id);
      const signal = AbortSignal.timeout(30_000);
      const { token } = await gcsAccess(settings, sourceId, true);
      return deleteObjectPair(id, meta, encodePath(meta.slice(prefix.length, -5)), expected,
        async key => {
          const object = await gcsObject(bucket, key, token, signal);
          return object && { revision: object.generation, modifiedTime: object.updated };
        },
        async (key, generation) => {
          const url = gcsObjectsUrl(bucket, key);
          url.searchParams.set("ifGenerationMatch", generation);
          const response = await gcsOk(await gcsRequest(url, token, signal, { method: "DELETE" }));
          await response.body?.cancel();
        });
    },
  };
}
