import {
  saveDriveVaultKey, completeMetaUpload, completePayloadUpload, createMetaUploadSession, createPayloadDownloadSession,
  createPayloadUploadSession, deleteUploadPair, DriveApiError, getDriveNode, getMetaFileStream,
  listFolders, listMetaFiles, trashVaultFilePair, updateFileContent, type DriveNode,
} from "@/lib/google-drive";
import type { StorageConnector } from "./connector";
import type { StorageConnection } from "./connections";
import { getDriveAccessToken, getDriveReadToken } from "./google-credentials";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

export async function getDriveFolder(token: string, id: string, signal?: AbortSignal) {
  const entry = await getDriveNode(token, id, signal);
  if (entry.trashed || entry.mimeType !== FOLDER_MIME) throw new DriveApiError("Folder not found.", 404);
  return entry;
}

export async function scopedDriveFolderPath(token: string, root: string, folderId: string, signal?: AbortSignal) {
  const path: Array<{ id: string; name: string }> = [];
  const visited = new Set<string>();
  let next = folderId === "root" ? root : folderId;
  while (!visited.has(next) && visited.size < 128) {
    visited.add(next);
    const folder = await getDriveFolder(token, next, signal);
    path.push({ id: folder.id, name: folder.name });
    if (folder.id === root) return path.reverse();
    if (folder.parents?.length !== 1) break;
    next = folder.parents[0];
  }
  throw new DriveApiError("Folder not found in this storage source.", 404);
}

async function assertScopedEntry(token: string, root: string, entry: DriveNode, metadata: boolean, allowTrashed = false, signal?: AbortSignal) {
  const parent = entry.parents?.[0];
  if ((!allowTrashed && entry.trashed) || entry.mimeType === FOLDER_MIME || entry.mimeType === SHORTCUT_MIME ||
    (metadata && !entry.name.toLowerCase().endsWith(".meta")) || !parent || entry.parents?.length !== 1) {
    throw new DriveApiError("File not found in this storage source.", 404);
  }
  await scopedDriveFolderPath(token, root, parent, signal);
}

async function findUploadEntry(token: string, id: string) {
  try {
    return await getDriveNode(token, id);
  } catch (error) {
    if (error instanceof DriveApiError && error.status === 404) return null;
    throw error;
  }
}

export function googleDriveConnector(source: StorageConnection & { rootFolderId: string }): StorageConnector {
  const root = source.rootFolderId;
  const access = async () => (await getDriveAccessToken(source)).accessToken;
  const folder = async (token: string, id: string, signal?: AbortSignal) => {
    await scopedDriveFolderPath(token, root, id, signal);
    return id === "root" ? root : id;
  };
  const metadataToken = async (id: string, allowTrashed = false, signal?: AbortSignal) => {
    const token = await access();
    await assertScopedEntry(token, root, await getDriveNode(token, id, signal), true, allowTrashed, signal);
    return token;
  };

  return {
    async saveVaultKey(name, record, signal) {
      await saveDriveVaultKey(await access(), root, name, record, signal);
    },
    async listFolders(id, signal) {
      const token = await access();
      return listFolders(token, await folder(token, id, signal), signal);
    },
    async listMetadata(id, signal) {
      const token = await access();
      return listMetaFiles(token, await folder(token, id, signal), signal);
    },
    async breadcrumbs(id, signal) {
      return scopedDriveFolderPath(await access(), root, id, signal);
    },
    async readMetadata(id, signal) {
      return getMetaFileStream(await metadataToken(id, false, signal), id, signal);
    },
    async updateMetadata(id, content, expectedModifiedTime) {
      return updateFileContent(await metadataToken(id), id, content, expectedModifiedTime);
    },
    async trash(id, expected) {
      return trashVaultFilePair(await metadataToken(id, true), id, expected);
    },
    async openRead(id, signal) {
      const token = await getDriveReadToken(source, signal);
      const payload = await createPayloadDownloadSession(token.accessToken, id, async (parentId, readSignal) => {
        await scopedDriveFolderPath(token.accessToken, root, parentId, readSignal);
      }, signal);
      return { ...payload, ...token };
    },
    async beginMetadataUpload(id, size, origin, opaqueId) {
      const token = await access();
      return createMetaUploadSession(token, await folder(token, id), size, opaqueId, origin);
    },
    async completeMetadataUpload(id) {
      return completeMetaUpload(await metadataToken(id), id);
    },
    async beginPayloadUpload(id, size, origin) {
      return createPayloadUploadSession(await metadataToken(id), id, size, origin);
    },
    async completeUpload(id, payloadId) {
      const token = await metadataToken(id);
      await assertScopedEntry(token, root, await getDriveNode(token, payloadId), false);
      return completePayloadUpload(token, id, payloadId);
    },
    async abortUpload(id, payloadId) {
      const token = await access();
      const meta = await findUploadEntry(token, id);
      const payload = payloadId ? await findUploadEntry(token, payloadId) : null;
      if (!meta && !payload) return;
      if (meta) await assertScopedEntry(token, root, meta, true);
      if (payload) await assertScopedEntry(token, root, payload, false);
      await deleteUploadPair(token, id, payloadId);
    },
  };
}
