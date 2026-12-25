import { MAX_ENCRYPTED_METADATA_BYTES } from "@/lib/metadata-limits";
import type { DriveMetaFile } from "@/types";
import type { StorageConnection } from "./connections";
import { StorageError } from "./error";
import { forgetOneDrive, oneDriveToken } from "./onedrive-credentials";

const graph = "https://graph.microsoft.com/v1.0/me/drive";
const fields = "id,name,folder,file,size,parentReference,lastModifiedDateTime,createdDateTime,eTag,remoteItem,deleted,package";
const invalid = () => new StorageError("OneDrive entry is unavailable.", 404);
const idPattern = /^[A-Za-z0-9!._-]{1,190}$/;

export function encodeId(id: string) {
  if (!idPattern.test(id) || id === "." || id === "..") throw invalid();
  return Buffer.from(id).toString("base64url");
}

function decodeId(id: string) {
  const raw = Buffer.from(id, "base64url").toString();
  if (encodeId(raw) !== id) throw invalid();
  return raw;
}

export interface Item {
  id: string;
  name: string;
  size: number;
  folder?: object;
  file?: object;
  parentReference?: { driveId: string; id?: string };
  eTag: string;
  lastModifiedDateTime: string;
  createdDateTime?: string;
  remoteItem?: object;
  deleted?: object;
  package?: object;
  "@microsoft.graph.downloadUrl"?: string;
}

export function isVaultMetadata(item: Item) {
  return Boolean(item.file) && /^\d{1,32}\.meta$/.test(item.name) && item.size > 0 && item.size <= MAX_ENCRYPTED_METADATA_BYTES;
}

export function metadata(item: Item): DriveMetaFile {
  if (!isVaultMetadata(item)) throw invalid();
  return {
    id: encodeId(item.id), name: item.name, size: String(item.size), revision: item.eTag,
    modifiedTime: item.lastModifiedDateTime, createdTime: item.createdDateTime,
  };
}

export function oneDriveGraph(source: StorageConnection) {
  const itemPath = (id: string) => id === "root" ? "/root" : "/items/" + encodeURIComponent(decodeId(id));
  async function request(path: string, options: RequestInit = {}) {
    const url = new URL(path.startsWith("/") ? graph + path : path);
    if (url.origin !== "https://graph.microsoft.com" || !url.pathname.startsWith("/v1.0/me/drive/") || url.username || url.password) {
      throw new StorageError("Invalid OneDrive page.", 502);
    }
    const token = await oneDriveToken(source);
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(url, {
      ...options, headers: { ...options.headers, Authorization: "Bearer " + token },
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) forgetOneDrive(source.id);
      const status = [401, 403, 404, 409, 429].includes(response.status) ? response.status : response.status === 412 ? 409 : 502;
      throw new StorageError("OneDrive could not complete the request. Refresh or reconnect the source.", status);
    }
    return response.status === 204 ? null : response.json();
  }

  function check(item: Item) {
    if (!item || item.deleted || item.remoteItem || item.package || item.parentReference?.driveId !== source.googleSubject ||
      typeof item.name !== "string" || typeof item.eTag !== "string" || !Number.isFinite(Date.parse(item.lastModifiedDateTime)) ||
      !Number.isSafeInteger(item.size) || item.size < 0 || !(item.folder || item.file)) throw invalid();
    encodeId(item.id);
    return item;
  }

  async function get(id: string, signal?: AbortSignal) {
    const item = check(await request(itemPath(id) + "?$select=" + fields + ",@microsoft.graph.downloadUrl", { signal }));
    if (id !== "root" && encodeId(item.id) !== id) throw invalid();
    return item;
  }

  async function path(id: string, signal?: AbortSignal) {
    const root = source.rootFolderId ?? encodeId((await get("root", signal)).id);
    let next = id === "root" ? root : id;
    const result: { id: string; name: string }[] = [];
    const seen = new Set<string>();
    while (seen.size < 128 && !seen.has(next)) {
      seen.add(next);
      const item = await get(next, signal);
      if (!item.folder) throw invalid();
      result.push({ id: next, name: item.name });
      if (next === root) return result.reverse();
      if (!item.parentReference?.id) break;
      next = encodeId(item.parentReference.id);
    }
    throw invalid();
  }

  async function children(id: string, signal?: AbortSignal) {
    const parent = (await path(id, signal)).at(-1)!.id;
    const endpoint = itemPath(parent) + "/children";
    let page = endpoint + "?$select=" + fields + "&$top=200";
    const items: Item[] = [];
    const seen = new Set<string>();
    while (page) {
      if (seen.has(page) || seen.size >= 1000) throw new StorageError("Invalid OneDrive pagination.", 502);
      seen.add(page);
      const data = await request(page, { signal });
      for (const item of data.value) {
        if (item.remoteItem || item.deleted || item.package || !(item.file || item.folder)) continue;
        if (item.parentReference?.id !== decodeId(parent)) throw invalid();
        items.push(check(item));
      }
      page = data["@odata.nextLink"] ?? "";
      if (page && new URL(page).pathname !== "/v1.0/me/drive" + endpoint) throw invalid();
    }
    return items;
  }

  async function named(folder: string, name: string, signal?: AbortSignal) {
    if (!name || name === "." || name === ".." || /[\\/:*?"<>|#%\u0000-\u001f]/.test(name)) throw invalid();
    const item = check(await request(itemPath(folder) + ":/" + encodeURIComponent(name) + "?$select=" + fields + ",@microsoft.graph.downloadUrl", { signal }));
    if (!item.file || item.parentReference?.id !== decodeId(folder) || item.name !== name) {
      throw new StorageError("OneDrive returned an unexpected item at this path.", 409);
    }
    return item;
  }

  async function scopedMeta(id: string, signal?: AbortSignal) {
    const item = await get(id, signal);
    metadata(item);
    if (!item.parentReference?.id) throw invalid();
    const folder = encodeId(item.parentReference.id);
    await path(folder, signal);
    return { item, folder };
  }

  return { get, path, children, named, scopedMeta, request, itemPath, check };
}

export type OneDriveGraph = ReturnType<typeof oneDriveGraph>;
