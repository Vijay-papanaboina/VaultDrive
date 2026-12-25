import { backupBytes } from "./vault-backup";
import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { DROPBOX_CHUNK_BYTES, dropboxDownloadUrl } from "@/lib/dropbox-transfer";
import type { StorageConnection } from "./connections";
import type { StorageConnector } from "./connector";
import { dropboxApi, entryId, isMetadata, metadata, type Entry } from "./dropbox-api";
import { dropboxUploads } from "./dropbox-upload";
import { StorageError } from "./error";

export function dropboxConnector(source: StorageConnection): StorageConnector {
  const api = dropboxApi(source);
  const paired = async (item: Entry, signal?: AbortSignal) => {
    const payload = await api.get(item.path_lower.slice(0, -5), signal);
    if (payload[".tag"] !== "file" || payload.size <= 0 || payload.is_downloadable === false) {
      throw new StorageError("Dropbox payload is unavailable.", 404);
    }
    return payload;
  };

  return {
    async saveVaultKey(name, record, signal) {
      const { selected } = await api.folder("root", signal);
      const path = selected.path_lower + "/" + name;
      const existing = await api.find(path);
      if (existing && existing[".tag"] !== "file") throw new StorageError("Invalid backup.", 409);
      const body = await backupBytes(record, existing
        ? await api.call("download", { path: "rev:" + existing.rev }, signal, new Uint8Array()) : undefined);
      if (!body) return;
      const result = await api.call("upload", {
        path, mode: existing ? { ".tag": "update", update: existing.rev } : "add", autorename: false, strict_conflict: true,
      }, signal, body);
      await result.body?.cancel();
    },
    ...dropboxUploads(source, api),
    async listFolders(id, signal) {
      return (await api.children(id, signal)).filter(item => item[".tag"] === "folder")
        .map(item => ({ id: entryId(item), name: item.name }));
    },
    async listMetadata(id, signal) {
      return (await api.children(id, signal)).filter(isMetadata).map(metadata);
    },
    async breadcrumbs(id, signal) {
      const { base, selected } = await api.folder(id, signal);
      const path = [{ id: source.rootFolderId ?? "root", name: base.name }];
      let current = base.path_lower;
      for (const part of selected.path_lower.slice(current.length).split("/").filter(Boolean)) {
        current += "/" + part;
        const folder = current === selected.path_lower ? selected : await api.get(current, signal);
        path.push({ id: entryId(folder), name: folder.name });
      }
      return path;
    },
    async readMetadata(id, signal) {
      const item = await api.scopedMeta(id, signal);
      const response = await api.call("download", { path: "rev:" + item.rev }, signal, new Uint8Array());
      const body = await readBoundedRequestBody(response, item.size);
      if (body.length !== item.size) throw new StorageError("Dropbox metadata changed.", 409);
      return new Response(new Uint8Array(body));
    },
    async updateMetadata(id, content, expected, revision) {
      const item = await api.scopedMeta(id);
      if (revision !== item.rev || expected !== item.server_modified) throw new StorageError("Metadata changed. Refresh first.", 409);
      const result = await api.call("upload", {
        path: item.path_lower, mode: { ".tag": "update", update: item.rev }, autorename: false, strict_conflict: true,
      }, undefined, content);
      const updated = api.check(await result.json());
      if (updated.id !== item.id || updated.path_lower !== item.path_lower) throw new StorageError("Dropbox metadata changed.", 409);
      return metadata(updated);
    },
    async trash(id, expected) {
      const item = await api.scopedMeta(id);
      if (expected.expectedRevision !== item.rev || expected.expectedMetaName !== item.name || expected.expectedModifiedTime !== item.server_modified) {
        throw new StorageError("Metadata changed. Refresh first.", 409);
      }
      const payload = await paired(item);
      const remove = async (file: Entry) => {
        const response = await api.call("delete_v2", { path: file.path_lower, parent_rev: file.rev });
        await response.body?.cancel();
      };
      await remove(payload);
      try {
        await remove(item);
      } catch {
        throw new StorageError("The payload moved to Dropbox deleted files. Restore it before retrying deletion.", 409);
      }
      return { metaFileId: id, payloadFileId: entryId(payload) };
    },
    async relayRead(id, revision, range, signal) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1]);
      const end = Number(match?.[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= DROPBOX_CHUNK_BYTES) {
        throw new StorageError("Invalid Dropbox range.", 400);
      }
      const item = await api.scopedMeta(id, signal);
      const payload = await paired(item, signal);
      if (payload.rev !== revision || start >= payload.size) throw new StorageError("Dropbox payload changed.", 409);
      const last = Math.min(payload.size - 1, end);
      const response = await api.call("download", { path: "rev:" + payload.rev }, signal, new Uint8Array(), range);
      const expected = `bytes ${start}-${last}/${payload.size}`;
      if (response.status !== 206 || response.headers.get("Content-Range") !== expected) {
        await response.body?.cancel();
        throw new StorageError("Dropbox returned an invalid range.", 502);
      }
      const length = last - start + 1;
      const data = await readBoundedRequestBody(response, length);
      if (data.length !== length) throw new StorageError("Dropbox returned an incomplete range.", 502);
      return new Response(new Uint8Array(data), { status: 206, headers: {
        "Content-Range": expected, "Content-Length": String(length), "Content-Type": "application/octet-stream",
      } });
    },
    async openRead(id, signal) {
      const item = await api.scopedMeta(id, signal);
      const payload = await paired(item, signal);
      const data = await (await api.call("get_temporary_link", { path: payload.id }, signal)).json();
      const current = api.check(data.metadata);
      if (current.id !== payload.id || current.rev !== payload.rev || current.path_lower !== payload.path_lower ||
        current.size !== payload.size) throw new StorageError("Dropbox payload changed.", 409);
      return {
        transport: "dropbox", downloadUri: dropboxDownloadUrl(data.link), payloadFileId: entryId(payload),
        encryptedSize: payload.size, revision: payload.rev, expiresAt: Date.now() + 180_000, partialDownloadAllowed: true,
      };
    },
  };
}
