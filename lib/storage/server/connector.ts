import type { VaultRecord } from "@/lib/vault-record";
import type { BreadcrumbItem, DriveFolder, DriveMetaFile } from "@/types";
import type { DirectPayloadSession } from "@/lib/direct-payload-source";

export interface StorageConnector {
  saveVaultKey(name: string, record: VaultRecord, signal: AbortSignal): Promise<void>;
  listFolders(folderId: string, signal: AbortSignal): Promise<DriveFolder[]>;
  listMetadata(folderId: string, signal: AbortSignal): Promise<DriveMetaFile[]>;
  breadcrumbs(folderId: string, signal: AbortSignal): Promise<BreadcrumbItem[]>;
  readMetadata(entryId: string, signal: AbortSignal): Promise<Response>;
  updateMetadata(entryId: string, content: Uint8Array, expectedModifiedTime?: string, expectedRevision?: string): Promise<DriveMetaFile>;
  trash(entryId: string, expected: { expectedMetaName: string; expectedModifiedTime: string; expectedRevision?: string }): Promise<{ metaFileId: string; payloadFileId: string }>;
  relayRead?(entryId: string, revision: string, range: string, signal: AbortSignal): Promise<Response>;
  openRead(entryId: string, signal: AbortSignal): Promise<DirectPayloadSession>;
  beginMetadataUpload(folderId: string, size: number, origin: string, opaqueId?: string, checksum?: string): Promise<{
    metaFile: { id: string }; opaqueId: string; sessionUrl: string; transport?: "s3" | "gcs" | "azure" | "onedrive" | "dropbox"; bucketOwner?: string;
  }>;
  completeMetadataUpload(entryId: string): Promise<{ id: string }>;
  beginPayloadUpload(entryId: string, size: number, origin: string): Promise<
    { transport?: "gcs" | "onedrive" | "dropbox"; payloadFileId: string; sessionUrl: string; finalizationRequired?: boolean } |
    { transport: "s3" | "azure"; payloadFileId: string; partSize: number; finalizationRequired: true }
  >;
  uploadChunk?(id: string, kind: string, total: number, offset: number | null, bytes: Uint8Array, signal: AbortSignal): Promise<number>;
  uploadPart?(entryId: string, partNumber: number, checksum?: string): Promise<{ url: string; bucketOwner?: string }>;
  uploadStatus?(entryId: string): Promise<{ offset: number }>;
  completeUpload(entryId: string, payloadId: string): Promise<DriveMetaFile>;
  abortUpload(entryId: string, payloadId?: string): Promise<void>;
}
