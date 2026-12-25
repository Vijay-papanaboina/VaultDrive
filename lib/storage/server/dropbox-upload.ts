import { randomInt, randomUUID } from "node:crypto";
import { database } from "@/lib/database";
import { DROPBOX_CHUNK_BYTES } from "@/lib/dropbox-transfer";
import { storageApiPath } from "@/lib/storage-paths";
import type { StorageConnection } from "./connections";
import type { StorageConnector } from "./connector";
import { readCredential, sealCredential } from "./credentials";
import { DropboxOffsetError, entryId, metadata, type DropboxApi } from "./dropbox-api";
import { StorageError } from "./error";

type Upload = {
  id: string;
  folder_id: string;
  opaque_id: string;
  meta_size: number;
  payload_size: string | null;
  received: string;
  session_id: string | null;
  meta_id: string | null;
  payload_id: string | null;
  completed_at: Date | null;
  expired: boolean;
};

const conflict = () => new StorageError("Dropbox upload is incomplete or changed.", 409);
const stage = (folder: string, id: string, kind: string) => `${folder}/vaultdrive-${id}-${kind}.uploading`;

export function dropboxUploads(source: StorageConnection, api: DropboxApi): Pick<StorageConnector,
  "beginMetadataUpload" | "completeMetadataUpload" | "beginPayloadUpload" | "completeUpload" | "abortUpload" | "uploadChunk"> {
  const sessionUrl = (id: string, kind: string) => storageApiPath(source.id, "upload/chunk") + "?id=" + id + "&kind=" + kind;
  const binding = (id: string) => ({ ...source, provider: "dropbox-upload", id });

  async function locked<T>(id: string, action: (row: Upload, folder: string, save: (sql: string, ...args: unknown[]) => Promise<void>) => Promise<T>) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw conflict();
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<Upload>(
        "SELECT *, created_at < now() - interval '7 days' AS expired FROM storage_dropbox_uploads WHERE source_id = $1 AND id = $2 FOR UPDATE", [source.id, id],
      );
      const row = result.rows[0];
      if (!row) throw conflict();
      const { selected } = await api.folder(row.folder_id);
      const output = await action(row, selected.path_lower, async (sql, ...args) => {
        await client.query(sql, [id, ...args]);
      });
      await client.query("COMMIT");
      return output;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function start(id: string) {
    const result = await (await api.call("upload_session/start", { close: false }, undefined, new Uint8Array())).json();
    if (typeof result.session_id !== "string" || !result.session_id || result.session_id.length > 4096) throw conflict();
    return sealCredential("dropbox-upload", result.session_id, source.ownerId, id);
  }

  function cursor(row: Upload) {
    if (!row.session_id) throw conflict();
    return { session_id: readCredential({ ...binding(row.id), credential: row.session_id }), offset: Number(row.received) };
  }

  async function finish(row: Upload, folder: string, kind: "meta" | "payload") {
    const path = stage(folder, row.id, kind);
    const size = kind === "meta" ? row.meta_size : Number(row.payload_size);
    if (Number(row.received) !== size) throw conflict();
    const existing = await api.find(path);
    const item = existing ?? api.check(await (await api.call("upload_session/finish", {
      cursor: cursor(row), commit: { path, mode: "add", autorename: false, strict_conflict: true },
    }, undefined, new Uint8Array())).json());
    if (item.path_lower !== path || item.size !== size || item[".tag"] !== "file") throw conflict();
    return entryId(item);
  }

  async function publish(row: Upload, folder: string, kind: "meta" | "payload") {
    const id = kind === "meta" ? row.meta_id : row.payload_id;
    if (!id) throw conflict();
    const item = await api.byId(id);
    const path = folder + "/" + row.opaque_id + (kind === "meta" ? ".meta" : "");
    if (item.size !== (kind === "meta" ? row.meta_size : Number(row.payload_size))) throw conflict();
    if (item.path_lower === path) return item;
    if (item.path_lower !== stage(folder, row.id, kind) || await api.find(path)) throw conflict();
    const moved = await (await api.call("move_v2", { from_path: item.path_lower, to_path: path, autorename: false })).json();
    const result = api.check(moved.metadata);
    if (entryId(result) !== id || result.path_lower !== path) throw conflict();
    return result;
  }

  async function cleanup(id: string, expiredOnly = false) {
    await locked(id, async (row, folder, save) => {
      if (row.completed_at || (expiredOnly && !row.expired)) return;
      const final = folder + "/" + row.opaque_id;
      if (row.meta_id && (await api.find(final + ".meta"))?.id === "id:" + row.meta_id) {
        await save("UPDATE storage_dropbox_uploads SET completed_at = now() WHERE id = $1");
        return;
      }
      for (const kind of ["payload", "meta"] as const) {
        const expected = kind === "meta" ? row.meta_id : row.payload_id;
        const file = await api.find(stage(folder, id, kind)) ?? (kind === "payload" && expected ? await api.find(final) : null);
        if (!file || file[".tag"] !== "file" || (expected && entryId(file) !== expected)) continue;
        const response = await api.call("delete_v2", { path: file.path_lower, parent_rev: file.rev });
        await response.body?.cancel();
      }
      await save("DELETE FROM storage_dropbox_uploads WHERE id = $1");
    });
  }

  return {
    async beginMetadataUpload(folderId, size, _origin, opaqueId) {
      const { selected } = await api.folder(folderId);
      const id = randomUUID();
      const opaque = opaqueId ?? String(randomInt(10000000000000, 99999999999999));
      const path = selected.path_lower + "/" + opaque;
      const folder = selected.id === "root" ? "root" : entryId(selected);
      const expired = await database.query<{ id: string }>(
        `SELECT id FROM storage_dropbox_uploads WHERE source_id = $1 AND folder_id = $2 AND opaque_id = $3
         AND completed_at IS NULL AND created_at < now() - interval '7 days'`, [source.id, folder, opaque],
      );
      if (expired.rows[0]) await cleanup(expired.rows[0].id, true);
      if (!/^\d{1,32}$/.test(opaque) || await api.find(path) || await api.find(path + ".meta")) throw conflict();
      await database.query("DELETE FROM storage_dropbox_uploads WHERE source_id = $1 AND completed_at < now() - interval '1 day'", [source.id]);
      const result = await database.query(
        `INSERT INTO storage_dropbox_uploads (id, source_id, folder_id, opaque_id, meta_size)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [id, source.id, folder, opaque, size],
      );
      if (!result.rowCount) throw conflict();
      try {
        await database.query("UPDATE storage_dropbox_uploads SET session_id = $2 WHERE id = $1", [id, await start(id)]);
      } catch (error) {
        await database.query("DELETE FROM storage_dropbox_uploads WHERE id = $1 AND source_id = $2", [id, source.id]);
        throw error;
      }
      return { transport: "dropbox", metaFile: { id }, opaqueId: opaque, sessionUrl: sessionUrl(id, "meta") };
    },
    async uploadChunk(id, kind, total, offset, bytes, signal) {
      return locked(id, async (row, _folder, save) => {
        const size = row.payload_size ? Number(row.payload_size) : row.meta_size;
        const received = Number(row.received);
        if (kind !== (row.payload_size ? "payload" : "meta") || total !== size) throw conflict();
        if (offset === null) return received;
        if (!row.session_id || offset !== received || !bytes.length || bytes.length !== Math.min(DROPBOX_CHUNK_BYTES, size - received)) {
          throw conflict();
        }
        try {
          const reply = await api.call("upload_session/append_v2", { cursor: cursor(row), close: false }, signal, bytes);
          await reply.body?.cancel();
        } catch (error) {
          // Dropbox may have accepted the previous attempt before the response was lost.
          if (!(error instanceof DropboxOffsetError) || error.offset !== received + bytes.length) throw error;
        }
        const next = received + bytes.length;
        await save("UPDATE storage_dropbox_uploads SET received = $2 WHERE id = $1", next);
        return next;
      });
    },
    async completeMetadataUpload(id) {
      return locked(id, async (row, folder, save) => {
        if (!row.meta_id) {
          const meta = await finish(row, folder, "meta");
          await save("UPDATE storage_dropbox_uploads SET meta_id = $2, session_id = NULL WHERE id = $1", meta);
        }
        return { id };
      });
    },
    async beginPayloadUpload(id, size) {
      return locked(id, async (row, _folder, save) => {
        if (!row.meta_id || row.payload_size || size > 350 * 1024 ** 3) throw conflict();
        if (row.expired) throw conflict();
        await save("UPDATE storage_dropbox_uploads SET session_id = $2, payload_size = $3, received = 0, created_at = now() WHERE id = $1", await start(id), size);
        return { transport: "dropbox", payloadFileId: id, sessionUrl: sessionUrl(id, "payload"), finalizationRequired: true };
      });
    },
    async completeUpload(id, payloadId) {
      if (id !== payloadId) throw conflict();
      await locked(id, async (row, folder, save) => {
        if (!row.meta_id || !row.payload_size) throw conflict();
        if (!row.payload_id) {
          const payload = await finish(row, folder, "payload");
          await save("UPDATE storage_dropbox_uploads SET payload_id = $2, session_id = NULL WHERE id = $1", payload);
        }
      });
      return locked(id, async (row, folder, save) => {
        if (row.completed_at) return metadata(await api.scopedMeta(row.meta_id!));
        await publish(row, folder, "payload");
        const file = metadata(await publish(row, folder, "meta"));
        await save("UPDATE storage_dropbox_uploads SET completed_at = now() WHERE id = $1");
        return file;
      });
    },
    async abortUpload(id, payloadId) {
      if (payloadId && payloadId !== id) throw conflict();
      await cleanup(id);
    },
  };
}
