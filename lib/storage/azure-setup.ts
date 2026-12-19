export const AZURE_ACCOUNT = /^[a-z0-9]{3,24}$/;
export const AZURE_CONTAINER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,61}[a-z0-9]$/;
export const AZURE_GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const AZURE_BLOB_HOST = /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/;
export const AZURE_STAGING = ".vaultdrive-azure-staging/";

export function azureAudience(sourceId: string) {
  return "urn:vaultdrive:azure:" + sourceId;
}

export function azureCors(allowUploads: boolean) {
  return {
    methods: allowUploads ? ["GET", "PUT"] : ["GET"],
    allowedHeaders: allowUploads ? ["If-Match", "Range", "Content-Type"] : ["If-Match", "Range"],
    exposedHeaders: ["Content-Range", "Content-Length"],
  };
}
