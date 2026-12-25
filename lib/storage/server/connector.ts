import type { BreadcrumbItem, DriveFolder, DriveMetaFile } from "@/types";
import type { DirectPayloadSession } from "@/lib/direct-payload-source";

export interface StorageConnector {
  listFolders(folderId: string, signal: AbortSignal): Promise<DriveFolder[]>;
  listMetadata(folderId: string, signal: AbortSignal): Promise<DriveMetaFile[]>;
  breadcrumbs(folderId: string, signal: AbortSignal): Promise<BreadcrumbItem[]>;
  readMetadata(entryId: string, signal: AbortSignal): Promise<Response>;
  updateMetadata(entryId: string, content: Uint8Array, expectedModifiedTime?: string): Promise<DriveMetaFile>;
  trash(entryId: string, expected: { expectedMetaName: string; expectedModifiedTime: string }): Promise<{ metaFileId: string; payloadFileId: string }>;
  openRead(entryId: string, signal: AbortSignal): Promise<DirectPayloadSession>;
  beginMetadataUpload(folderId: string, size: number, origin: string, opaqueId?: string, checksum?: string): Promise<{
    metaFile: { id: string }; opaqueId: string; sessionUrl: string; transport?: "s3" | "gcs" | "azure" | "onedrive"; bucketOwner?: string;
  }>;
  completeMetadataUpload(entryId: string): Promise<{ id: string }>;
  beginPayloadUpload(entryId: string, size: number, origin: string): Promise<
    { transport?: "gcs" | "onedrive"; payloadFileId: string; sessionUrl: string; finalizationRequired?: boolean } |
    { transport: "s3" | "azure"; payloadFileId: string; partSize: number; finalizationRequired: true }
  >;
  uploadPart?(entryId: string, partNumber: number, checksum?: string): Promise<{ url: string; bucketOwner?: string }>;
  uploadStatus?(entryId: string): Promise<{ offset: number }>;
  completeUpload(entryId: string, payloadId: string): Promise<DriveMetaFile>;
  abortUpload(entryId: string, payloadId?: string): Promise<void>;
}
