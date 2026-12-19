import { setTimeout as delay } from "node:timers/promises";
import {
  BlobServiceClient, BlobSASPermissions, generateBlobSASQueryParameters, SASProtocol,
  type ContainerClient, type UserDelegationKey,
} from "@azure/storage-blob";
import { getVercelOidcToken, getVercelOidcTokenSync } from "@vercel/oidc";
import { azureAudience } from "@/lib/storage/azure-setup";
import type { AzureSettings } from "./azure-connections";
import { StorageError } from "./error";

export function azureFederationConfig() {
  const team = process.env.VAULTDRIVE_AZURE_VERCEL_TEAM ?? "";
  const project = process.env.VAULTDRIVE_AZURE_VERCEL_PROJECT ?? "";
  if (!/^[a-z0-9_-]+$/i.test(team) || !/^[a-z0-9_.-]+$/i.test(project)) return null;
  return {
    issuer: "https://oidc.vercel.com/" + team,
    subject: `owner:${team}:project:${project}:environment:production`,
  };
}

type Token = { token: string; expiresOnTimestamp: number };
type Access = {
  container: ContainerClient;
  delegation: () => Promise<UserDelegationKey>;
  getToken: () => Promise<Token>;
};
const accessCache = new Map<string, Access>();

export function forgetAzureAccess(sourceId: string) {
  for (const key of accessCache.keys()) {
    if (key.startsWith(sourceId + ":")) accessCache.delete(key);
  }
}

async function exchangeToken(settings: AzureSettings, sourceId: string): Promise<Token> {
  if (!azureFederationConfig()) throw new StorageError("Azure Blob Storage is not configured.", 503);
  let assertion: string;
  const deadline = new AbortController();
  try {
    if (process.env.VERCEL === "1") getVercelOidcTokenSync();
    // Ask Vercel for this source's audience. Never exchange its default token with Entra.
    assertion = await Promise.race([
      getVercelOidcToken({ audience: azureAudience(sourceId) }),
      delay(12_000, undefined, { signal: deadline.signal }).then(() => { throw new Error("Vercel OIDC timed out."); }),
    ]);
  } catch {
    throw new StorageError("Vercel could not issue the Azure source's OIDC token.", 503);
  } finally {
    deadline.abort();
  }
  const response = await fetch(`https://login.microsoftonline.com/${settings.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: settings.clientId,
      scope: "https://storage.azure.com/.default",
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
    }),
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new StorageError("Microsoft Entra rejected this source's federated identity.", 403);
  }
  const result = await response.json() as { access_token?: string; expires_in?: number };
  if (!result.access_token || !Number.isSafeInteger(result.expires_in) || result.expires_in! <= 0) {
    throw new StorageError("Microsoft Entra returned invalid temporary credentials.", 502);
  }
  return { token: result.access_token, expiresOnTimestamp: Date.now() + result.expires_in! * 1000 };
}

export function azureAccess(settings: AzureSettings, sourceId: string): Access {
  const key = [sourceId, settings.tenantId, settings.clientId, settings.account, settings.container].join(":");
  const current = accessCache.get(key);
  if (current) return current;
  if (accessCache.size >= 128) {
    const oldest = accessCache.keys().next();
    if (!oldest.done) accessCache.delete(oldest.value);
  }
  let token: Promise<Token> | undefined;
  let tokenExpires = 0;
  let delegation: Promise<UserDelegationKey> | undefined;
  let delegationExpires = 0;
  function getToken() {
    if (token && tokenExpires > Date.now() + 120_000) return token;
    tokenExpires = Infinity;
    token = exchangeToken(settings, sourceId).then((result) => {
      tokenExpires = result.expiresOnTimestamp;
      return result;
    }, (error) => {
      token = undefined;
      throw error;
    });
    return token;
  }
  const service = new BlobServiceClient(
    `https://${settings.account}.blob.core.windows.net`, { getToken }, { retryOptions: { maxTries: 2 } },
  );

  const access: Access = {
    container: service.getContainerClient(settings.container),
    getToken,
    delegation() {
      if (delegation && delegationExpires > Date.now() + 240_000) return delegation;
      delegationExpires = Infinity;
      delegation = service.getUserDelegationKey(new Date(Date.now() - 60_000), new Date(Date.now() + 900_000), {
        abortSignal: AbortSignal.timeout(25_000),
      }).then((result) => {
        delegationExpires = result.signedExpiresOn.getTime();
        return result;
      }, (error) => {
        delegation = undefined;
        throw error;
      });
      return delegation;
    },
  };
  accessCache.set(key, access);
  return access;
}

export async function azureBlobCapability(settings: AzureSettings, access: Access, name: string, mode: "r" | "w") {
  const key = await access.delegation();
  const expiresAt = Math.min(Date.now() + 180_000, key.signedExpiresOn.getTime() - 5000);
  if (expiresAt <= Date.now()) throw new StorageError("The Azure delegation key expired.", 503);
  const sas = generateBlobSASQueryParameters({
    containerName: settings.container,
    blobName: name,
    permissions: BlobSASPermissions.parse(mode),
    protocol: SASProtocol.Https,
    startsOn: new Date(Math.max(key.signedStartsOn.getTime(), Date.now() - 5000)),
    expiresOn: new Date(expiresAt),
    ...(mode === "r" ? { cacheControl: "private, no-store" } : {}),
  }, key, settings.account);
  return { url: access.container.getBlobClient(name).url + "?" + sas.toString(), expiresAt };
}

export function azureStatus(error: unknown) {
  return (error as { statusCode?: number } | null)?.statusCode;
}

export function azureError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  switch (azureStatus(error)) {
    case 401:
    case 403: return new StorageError("Azure denied access. Check the identity and storage role assignments.", 403);
    case 404: return new StorageError("The Azure container or blob was not found.", 404);
    case 409:
    case 412: return new StorageError("The Azure blob changed or already exists.", 409);
    case 429: return new StorageError("Azure throttled the request. Try again shortly.", 429);
    default: return new StorageError("Azure Blob Storage could not complete the request.", 502);
  }
}
