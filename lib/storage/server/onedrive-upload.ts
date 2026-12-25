import { randomInt, randomUUID } from "node:crypto";
import { database } from "@/lib/database";
import { oneDriveUrl } from "@/lib/onedrive-url";
import type { StorageConnection } from "./connections";
import type { StorageConnector } from "./connector";
import { oneDriveToken } from "./onedrive-credentials";
import { StorageError } from "./error";
import { encodeId, metadata, type Item, type OneDriveGraph } from "./onedrive-graph";

type Upload = {
  id: string;
  folder_id: string;
  opaque_id: string;
  meta_size: number;
  payload_size: string | null;
  meta_id: string | null;
  payload_id: string | null;
  completed_at: Date | null;
};

const conflict = () => new StorageError("OneDrive upload changed or is incomplete.", 409);
const stage = (id: string, kind: "meta" | "payload") => `vaultdrive-${id}-${kind}.uploading`;

export function oneDriveUploads(source: StorageConnection, graph: OneDriveGraph): Pick<StorageConnector,
  "uploadStatus" | "beginMetadataUpload" | "completeMetadataUpload" | "beginPayloadUpload" | "completeUpload" | "abortUpload"> {
  async function session(folder: string, name: string) {
    const result = await graph.request(graph.itemPath(folder) + ":/" + name + ":/createUploadSession", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "fail", name } }),
    });
    return oneDriveUrl(result.uploadUrl, "upload");
  }

  async function locked<T>(id: string, action: (row: Upload, save: (sql: string, value?: string | number) => Promise<void>) => Promise<T>) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw conflict();
    // Refresh before holding a pool connection for the upload lock.
    await oneDriveToken(source);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<Upload>(
        "SELECT * FROM storage_onedrive_uploads WHERE source_id = $1 AND id = $2 FOR UPDATE", [source.id, id],
      );
      const row = result.rows[0];
      if (!row) throw conflict();
      await graph.path(row.folder_id);
      const value = await action(row, async (sql, value) => {
        await client.query(sql, value === undefined ? [id] : [id, value]);
      });
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function find(folder: string, name: string) {
    try {
      return await graph.named(folder, name);
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return null;
      throw error;
    }
  }

  async function publish(row: Upload, kind: "payload" | "meta") {
    const name = row.opaque_id + (kind === "meta" ? ".meta" : "");
    const id = kind === "meta" ? row.meta_id : row.payload_id;
    const size = kind === "meta" ? row.meta_size : Number(row.payload_size);
    if (!id) throw conflict();
    const item = await graph.get(id);
    if (!item.file || item.size !== size || encodeId(item.parentReference!.id!) !== row.folder_id) throw conflict();
    if (item.name === name) return item;
    if (item.name !== stage(row.id, kind) || await find(row.folder_id, name)) throw conflict();
    const result = graph.check(await graph.request(graph.itemPath(id), {
      method: "PATCH", headers: { "Content-Type": "application/json", "If-Match": item.eTag },
      body: JSON.stringify({ name, "@microsoft.graph.conflictBehavior": "fail" }),
    }));
    if (result.name !== name || encodeId(result.id) !== id) throw conflict();
    return result;
  }

  async function uploadStatus(id: string) {
    return locked(id, async (row, save) => {
      if (!row.payload_size) throw conflict();
      if (!row.payload_id) {
        const item = await find(row.folder_id, stage(id, "payload"));
        if (!item || item.size !== Number(row.payload_size)) throw conflict();
        await save("UPDATE storage_onedrive_uploads SET payload_id = $2 WHERE id = $1", encodeId(item.id));
      }
      return { offset: Number(row.payload_size) };
    });
  }

  return {
    async beginMetadataUpload(folderId, size, _origin, opaqueId) {
      const folder = (await graph.path(folderId)).at(-1)!.id;
      const id = randomUUID();
      const opaque = opaqueId ?? String(randomInt(10000000000000, 99999999999999));
      if (!/^\d{1,32}$/.test(opaque) || await find(folder, opaque) || await find(folder, opaque + ".meta")) throw conflict();
      await database.query(
        "DELETE FROM storage_onedrive_uploads WHERE source_id = $1 AND completed_at < now() - interval '1 day'", [source.id],
      );
      const result = await database.query(
        `INSERT INTO storage_onedrive_uploads (id, source_id, folder_id, opaque_id, meta_size)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [id, source.id, folder, opaque, size],
      );
      if (!result.rowCount) throw conflict();
      try {
        const sessionUrl = await session(folder, stage(id, "meta"));
        return { transport: "onedrive", metaFile: { id }, opaqueId: opaque, sessionUrl };
      } catch (error) {
        await database.query("DELETE FROM storage_onedrive_uploads WHERE id = $1 AND source_id = $2", [id, source.id]);
        throw error;
      }
    },
    async completeMetadataUpload(id) {
      return locked(id, async (row, save) => {
        if (!row.meta_id) {
          const item = await graph.named(row.folder_id, stage(id, "meta"));
          if (item.size !== row.meta_size) throw conflict();
          await save("UPDATE storage_onedrive_uploads SET meta_id = $2 WHERE id = $1", encodeId(item.id));
        }
        return { id };
      });
    },
    async beginPayloadUpload(id, size) {
      return locked(id, async (row, save) => {
        if (!row.meta_id || row.payload_size || size > 250 * 1024 ** 3) throw conflict();
        const sessionUrl = await session(row.folder_id, stage(id, "payload"));
        await save("UPDATE storage_onedrive_uploads SET payload_size = $2 WHERE id = $1", size);
        return { transport: "onedrive", payloadFileId: id, sessionUrl, finalizationRequired: true };
      });
    },
    uploadStatus,
    async completeUpload(id, payloadId) {
      if (id !== payloadId) throw conflict();
      // Commit the identity before the first rename so a retry can locate a partially published pair.
      await uploadStatus(id);
      return locked(id, async (row, save) => {
        if (!row.meta_id || !row.payload_size || !row.payload_id) throw conflict();
        if (row.completed_at) return metadata(await graph.get(row.meta_id));
        await publish(row, "payload");
        const file = metadata(await publish(row, "meta"));
        await save("UPDATE storage_onedrive_uploads SET completed_at = now() WHERE id = $1");
        return file;
      });
    },
    async abortUpload(id, payloadId) {
      if (payloadId && payloadId !== id) throw conflict();
      await locked(id, async (row, save) => {
        if (row.completed_at) return;
        const staged: Item[] = [];
        if (row.meta_id) {
          const meta = await find(row.folder_id, row.opaque_id + ".meta");
          if (meta && encodeId(meta.id) === row.meta_id) return;
        }
        if (row.payload_id) {
          const item = await find(row.folder_id, row.opaque_id);
          if (item && encodeId(item.id) === row.payload_id) staged.push(item);
        }
        for (const kind of ["meta", "payload"] as const) {
          const item = await find(row.folder_id, stage(id, kind));
          const expected = kind === "meta" ? row.meta_id : row.payload_id;
          if (item && expected && encodeId(item.id) !== expected) throw conflict();
          if (item) staged.push(item);
        }
        for (const item of staged) {
          await graph.request(graph.itemPath(encodeId(item.id)), { method: "DELETE", headers: { "If-Match": item.eTag } });
        }
        await save("DELETE FROM storage_onedrive_uploads WHERE id = $1");
      });
    },
  };
}
