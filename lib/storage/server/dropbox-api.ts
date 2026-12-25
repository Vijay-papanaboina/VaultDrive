import { MAX_ENCRYPTED_METADATA_BYTES } from "@/lib/metadata-limits";
import type { DriveMetaFile } from "@/types";
import type { StorageConnection } from "./connections";
import { dropboxToken, forgetDropbox } from "./dropbox-credentials";
import { StorageError } from "./error";

export type Entry = {
  ".tag": "file" | "folder";
  id: string;
  name: string;
  path_lower: string;
  size: number;
  rev: string;
  server_modified: string;
  is_downloadable?: boolean;
};

const missing = () => new StorageError("Dropbox entry is unavailable.", 404);
const invalid = () => new StorageError("Dropbox returned invalid file information.", 502);
const root = { ".tag": "folder", id: "root", name: "Dropbox", path_lower: "" } as Entry;

export function entryId(item: Entry) {
  if (!/^id:[A-Za-z0-9_-]{1,250}$/.test(item.id) || item.id === "id:root") throw invalid();
  return item.id.slice(3);
}

export function isMetadata(item: Entry) {
  return item[".tag"] === "file" && /^\d{1,32}\.meta$/.test(item.name) &&
    item.size > 0 && item.size <= MAX_ENCRYPTED_METADATA_BYTES;
}

export function metadata(item: Entry): DriveMetaFile {
  if (!isMetadata(item)) throw missing();
  return { id: entryId(item), name: item.name, size: String(item.size), revision: item.rev, modifiedTime: item.server_modified };
}

export function dropboxApi(source: StorageConnection) {
  async function call(endpoint: string, arg: object, signal?: AbortSignal, bytes?: Uint8Array, range?: string) {
    const token = await dropboxToken(source);
    const timeout = AbortSignal.timeout(45_000);
    const headers = new Headers({ Authorization: "Bearer " + token });
    if (bytes) {
      if (endpoint !== "download") headers.set("Content-Type", "application/octet-stream");
      headers.set("Dropbox-API-Arg", JSON.stringify(arg).replace(/[^\x20-\x7e]/g, c =>
        "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
    } else headers.set("Content-Type", "application/json");
    if (range) headers.set("Range", range);
    const response = await fetch(`https://${bytes ? "content" : "api"}.dropboxapi.com/2/files/${endpoint}`, {
      method: "POST", headers, body: endpoint === "download" ? undefined : bytes ? new Uint8Array(bytes) : JSON.stringify(arg),
      cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) return response;
    if (response.status === 401) forgetDropbox(source.id);
    const data = await response.json().catch(() => null);
    if (response.status === 409 && data?.error?.[".tag"] === "path" && data.error.path?.[".tag"] === "not_found") throw missing();
    if (response.status === 409 && data?.error?.[".tag"] === "incorrect_offset") {
      const offset = data.error.incorrect_offset?.correct_offset;
      if (Number.isSafeInteger(offset) && offset >= 0) throw new DropboxOffsetError(offset);
    }
    const status = [401, 403, 409, 429].includes(response.status) ? response.status : 502;
    throw new StorageError("Dropbox could not complete the request. Refresh or reconnect the source.", status);
  }

  function check(item: Entry) {
    if (!item || !["folder", "file"].includes(item[".tag"]) || typeof item.name !== "string" ||
      typeof item.path_lower !== "string" || !item.path_lower.startsWith("/") ||
      item.path_lower.split("/").slice(1).some(s => !s || s === "." || s === "..") ||
      (item[".tag"] === "file" && (!Number.isSafeInteger(item.size) || item.size < 0 ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(item.rev) || !Number.isFinite(Date.parse(item.server_modified))))) throw invalid();
    entryId(item);
    return item;
  }

  async function get(path: string, signal?: AbortSignal) {
    if (path === "") return root;
    const item = check(await (await call("get_metadata", { path }, signal)).json());
    if (path.startsWith("id:") ? item.id !== path : item.path_lower !== path) throw invalid();
    return item;
  }

  async function byId(id: string, signal?: AbortSignal) {
    if (id === "root") return root;
    if (!/^[a-zA-Z0-9_-]{1,250}$/.test(id)) throw missing();
    return get("id:" + id, signal);
  }

  async function folder(id: string, signal?: AbortSignal) {
    const rootId = source.rootFolderId ?? "root";
    const selected = await byId(id === "root" ? rootId : id, signal);
    const base = id === "root" || id === rootId ? selected : await byId(rootId, signal);
    if (base[".tag"] !== "folder" || selected[".tag"] !== "folder" ||
      (selected.id !== base.id && !selected.path_lower.startsWith(base.path_lower + "/"))) throw missing();
    return { selected, base };
  }

  async function children(id: string, signal?: AbortSignal) {
    const { selected } = await folder(id, signal);
    let page = await (await call("list_folder", { path: selected.path_lower, limit: 1000 }, signal)).json();
    const items: Entry[] = [];
    const seen = new Set<string>();
    for (;;) {
      for (const entry of page.entries) {
        if (entry[".tag"] === "deleted" || !entry.path_lower || entry.is_downloadable === false) continue;
        const item = check(entry);
        if (item.path_lower.slice(0, item.path_lower.lastIndexOf("/")) !== selected.path_lower) throw invalid();
        items.push(item);
      }
      if (!page.has_more) return items;
      if (!page.cursor || seen.has(page.cursor) || seen.size >= 1000) throw invalid();
      seen.add(page.cursor);
      page = await (await call("list_folder/continue", { cursor: page.cursor }, signal)).json();
    }
  }

  async function scopedMeta(id: string, signal?: AbortSignal) {
    const item = await byId(id, signal);
    if (!isMetadata(item)) throw missing();
    const base = await byId(source.rootFolderId!, signal);
    if (base[".tag"] !== "folder" || !item.path_lower.startsWith(base.path_lower + "/")) throw missing();
    return item;
  }

  async function find(path: string) {
    try {
      return await get(path);
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return null;
      throw error;
    }
  }

  return { call, check, get, byId, folder, children, scopedMeta, find };
}

export class DropboxOffsetError extends StorageError {
  readonly offset: number;

  constructor(offset: number) {
    super("Dropbox upload offset changed.", 409);
    this.offset = offset;
  }
}

export type DropboxApi = ReturnType<typeof dropboxApi>;
