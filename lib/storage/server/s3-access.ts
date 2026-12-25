import { safeObjectPath } from "./object-path";
import { randomUUID } from "node:crypto";
import { AbortMultipartUploadCommand, CreateMultipartUploadCommand, ListObjectsV2Command, ListPartsCommand, S3Client } from "@aws-sdk/client-s3";
import { AssumeRoleCommand, AssumeRoleWithWebIdentityCommand, GetCallerIdentityCommand, STSClient, type Credentials } from "@aws-sdk/client-sts";
import { getVercelOidcToken, getVercelOidcTokenSync } from "@vercel/oidc";
import { StorageError } from "./error";
import type { S3Settings } from "./s3-connections";

const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/[A-Za-z0-9_+=,.@/-]{1,576}$/;
const SESSION_SECONDS = 900;
const TEMP_CREDENTIAL_RENEWAL_MS = 4 * 60_000;
const FEDERATION_RENEWAL_MS = 60_000;

function roleCredentials(credentials: Credentials | undefined) {
  const expiration = credentials?.Expiration;
  if (!credentials?.AccessKeyId || !credentials.SecretAccessKey || !credentials.SessionToken ||
    !expiration || !(expiration.getTime() > Date.now())) {
    throw new StorageError("AWS did not issue temporary role credentials.", 502);
  }
  return {
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: credentials.SecretAccessKey,
    sessionToken: credentials.SessionToken,
    expiration,
  };
}

async function federateVercelRole(roleArn: string, region: string) {
  let token: string;
  try {
    token = process.env.VERCEL === "1" ? getVercelOidcTokenSync() : await getVercelOidcToken();
  } catch {
    throw new StorageError("The Vercel OIDC token is unavailable. Check the project's OIDC Federation settings.", 503);
  }
  const client = new STSClient({
    region,
    endpoint: `https://sts.${region}.amazonaws.com`,
    maxAttempts: 2,
  });
  try {
    const { Credentials } = await client.send(new AssumeRoleWithWebIdentityCommand({
      RoleArn: roleArn,
      RoleSessionName: "vaultdrive-vercel",
      WebIdentityToken: token,
      DurationSeconds: SESSION_SECONDS,
    }), { abortSignal: AbortSignal.timeout(10_000) });
    return roleCredentials(Credentials);
  } catch {
    throw new StorageError("AWS could not federate the Vercel workload role. Check the OIDC provider and role trust policy.", 503);
  } finally {
    client.destroy();
  }
}

let vercelRoleSession: {
  roleArn: string;
  expiresAt: number;
  promise: ReturnType<typeof federateVercelRole>;
} | undefined;

function getVercelRoleCredentials(roleArn: string, region: string) {
  if (vercelRoleSession?.roleArn === roleArn && vercelRoleSession.expiresAt > Date.now() + FEDERATION_RENEWAL_MS) {
    return vercelRoleSession.promise;
  }
  const promise = federateVercelRole(roleArn, region);
  const entry = { roleArn, expiresAt: Infinity, promise };
  vercelRoleSession = entry;
  void promise.then(({ expiration }) => {
    entry.expiresAt = expiration.getTime();
  }, () => {
    if (vercelRoleSession === entry) vercelRoleSession = undefined;
  });
  return promise;
}

export function s3WorkloadRoleArn() {
  const arn = process.env.VAULTDRIVE_AWS_PRINCIPAL_ARN;
  return arn && ROLE_ARN.test(arn) ? arn : null;
}

export function parseS3Settings(form: URLSearchParams): S3Settings {
  const roleArn = form.get("roleArn")?.trim() ?? "";
  const bucket = form.get("bucket")?.trim() ?? "";
  const region = form.get("region")?.trim() ?? "";
  const rawPrefix = form.get("prefix")?.trim().replace(/\/$/, "") ?? "";
  if (
    !ROLE_ARN.test(roleArn) || roleArn === process.env.VAULTDRIVE_AWS_PRINCIPAL_ARN ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket.includes("..") || /^\d+(?:\.\d+){3}$/.test(bucket) ||
    /(?:--x-s3|--table-s3|-s3alias|--ol-s3|\.mrap)$/.test(bucket) ||
    !/^[a-z]{2}-[a-z]+-\d+$/.test(region) || /^(?:cn-|us-(?:gov|iso))/.test(region) ||
    Buffer.byteLength(rawPrefix) > 1000 ||
    (rawPrefix && (!safeObjectPath(rawPrefix) || /[*?$]/.test(rawPrefix)))
  ) {
    throw new StorageError("Enter a valid role, bucket, AWS region, and prefix.", 400);
  }
  const settings = { roleArn, bucket, region, prefix: rawPrefix ? rawPrefix + "/" : "", allowUploads: form.get("allowUploads") === "on", allowDeletes: form.get("allowDeletes") === "on" };
  if (sessionPolicy(settings, settings.allowUploads).length > 2048) {
    throw new StorageError("Use a shorter vault prefix for the AWS session policy.", 400);
  }
  return settings;
}

export function expectedBucketOwner(settings: S3Settings) {
  const owner = ROLE_ARN.exec(settings.roleArn)?.[1];
  if (!owner) throw new StorageError("The Amazon S3 role is invalid.", 503);
  return owner;
}

function sessionPolicy({ bucket, prefix }: S3Settings, write: boolean | "delete" = false): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: `arn:aws:s3:::${bucket}`,
        ...(prefix ? { Condition: { StringLike: { "s3:prefix": `${prefix}*` } } } : {}),
      },
      {
        Effect: "Allow",
        Action: write === "delete" ? ["s3:GetObject", "s3:DeleteObject"] : write ? ["s3:GetObject", "s3:PutObject", "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload"] : "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/${prefix}*`,
      },
    ],
  }).replace(/[^\x20-\x7e]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

async function assumeRole(settings: S3Settings, externalId: string | undefined, signal: AbortSignal, write: boolean | "delete" = false) {
  if (!s3WorkloadRoleArn()) throw new StorageError("Amazon S3 is not configured.", 503);
  const client = stsClient(settings);
  try {
    return await client.send(new AssumeRoleCommand({
      RoleArn: settings.roleArn,
      RoleSessionName: externalId ? `vaultdrive-${externalId}` : "vaultdrive-trust-check",
      ExternalId: externalId,
      DurationSeconds: SESSION_SECONDS,
      Policy: sessionPolicy(settings, write),
    }), { abortSignal: signal });
  } finally {
    client.destroy();
  }
}

function stsClient(settings: S3Settings) {
  const roleArn = s3WorkloadRoleArn();
  const useVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_OIDC_TOKEN || process.env.VERCEL_OIDC_TOKEN_FILE);
  return new STSClient({
    region: settings.region,
    endpoint: `https://sts.${settings.region}.amazonaws.com`,
    maxAttempts: 2,
    ...(useVercel && roleArn ? { credentials: () => getVercelRoleCredentials(roleArn, settings.region) } : {}),
  });
}

async function connectS3(settings: S3Settings, externalId: string, signal: AbortSignal, write: boolean | "delete" = false) {
  const { Credentials } = await assumeRole(settings, externalId, signal, write);
  const credentials = roleCredentials(Credentials);
  const client = new S3Client({
    region: settings.region,
    endpoint: `https://s3.${settings.region}.amazonaws.com`,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    maxAttempts: 2,
    credentials,
  });
  return { client, expiresAt: credentials.expiration.getTime() };
}

export function awsStatus(error: unknown) {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

export function s3Error(error: unknown) {
  if (error instanceof StorageError) return error;
  switch (awsStatus(error)) {
    case 401:
    case 403: return new StorageError("AWS denied access. Verify the role and bucket policy.", 403);
    case 404: return new StorageError("The S3 bucket or object was not found.", 404);
    case 409:
    case 412: return new StorageError("The S3 object changed. Refresh and try again.", 409);
    case 429:
    case 503: return new StorageError("AWS throttled the request. Try again shortly.", 429);
    default: return new StorageError("Amazon S3 could not complete the request.", 502);
  }
}

export async function verifyS3Source(settings: S3Settings, externalId: string, requestSignal: AbortSignal) {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(20_000)]);
  const workloadArn = s3WorkloadRoleArn();
  const principal = workloadArn && ROLE_ARN.exec(workloadArn);
  if (!workloadArn || !principal) throw new StorageError("Amazon S3 is not configured.", 503);
  const sts = stsClient(settings);
  try {
    const { Account, Arn } = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: signal });
    const roleName = workloadArn.split("/").at(-1);
    if (Account !== principal[1] || !Arn?.startsWith(`arn:aws:sts::${Account}:assumed-role/${roleName}/`)) {
      throw new StorageError("The server is using a different AWS workload role.", 503);
    }
  } finally {
    sts.destroy();
  }
  const access = await connectS3(settings, externalId, signal);
  try {
    const requireExternalId = async (candidate?: string) => {
      try {
        await assumeRole(settings, candidate, signal);
      } catch (error) {
        if (awsStatus(error) === 403) return;
        throw error;
      }
      throw new StorageError("The AWS role must require the External ID shown in VaultDrive.", 403);
    };
    await Promise.all([requireExternalId(), requireExternalId(randomUUID())]);
    await access.client.send(new ListObjectsV2Command({
      Bucket: settings.bucket,
      ExpectedBucketOwner: expectedBucketOwner(settings),
      Prefix: settings.prefix,
      MaxKeys: 1,
    }), { abortSignal: signal });
  } finally {
    access.client.destroy();
  }

  if (settings.allowUploads) {
    if (sessionPolicy(settings, true).length > 2048) {
      throw new StorageError("Use a shorter vault prefix for the AWS session policy.", 400);
    }
    const writer = await connectS3(settings, externalId, signal, true);
    const object = {
      Bucket: settings.bucket,
      ExpectedBucketOwner: expectedBucketOwner(settings),
      Key: settings.prefix + "vaultdrive-permission-check-" + randomUUID(),
    };
    try {
      const { UploadId } = await writer.client.send(new CreateMultipartUploadCommand({
        ...object, ChecksumAlgorithm: "SHA256", ServerSideEncryption: "AES256",
      }), { abortSignal: signal });
      if (!UploadId) throw new StorageError("AWS did not initiate an upload.", 502);
      try {
        await writer.client.send(new ListPartsCommand({ ...object, UploadId, MaxParts: 1 }), { abortSignal: signal });
      } finally {
        await writer.client.send(new AbortMultipartUploadCommand({ ...object, UploadId }), {
          abortSignal: AbortSignal.timeout(10_000),
        });
      }
    } finally {
      writer.client.destroy();
    }
  }
}

type Access = Awaited<ReturnType<typeof connectS3>>;
const sessions = new Map<string, { promise: Promise<Access>; expiresAt: number }>();

export function getS3Access(settings: S3Settings, sourceId: string, write: boolean | "delete" = false): Promise<Access> {
  if (write === "delete" && !settings.allowDeletes) throw new StorageError("Deletion is disabled for this S3 source.", 405);
  if (write === true && !settings.allowUploads) throw new StorageError("Uploads are disabled for this S3 source.", 405);
  const key = write === "delete" ? sourceId + ":delete" : write ? sourceId + ":upload" : sourceId;
  const cached = sessions.get(key);
  if (cached && cached.expiresAt > Date.now() + TEMP_CREDENTIAL_RENEWAL_MS) return cached.promise;

  const promise = connectS3(settings, sourceId, AbortSignal.timeout(15_000), write);
  const entry = { promise, expiresAt: Infinity };
  sessions.delete(key);
  sessions.set(key, entry);
  if (sessions.size > 64) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
  }
  void promise.then(({ expiresAt }) => {
    entry.expiresAt = expiresAt;
  }, () => {
    if (sessions.get(key) === entry) sessions.delete(key);
  });
  return promise;
}

export function forgetS3Access(sourceId: string, uploadsOnly = false) {
  for (const key of uploadsOnly ? [sourceId + ":upload", sourceId + ":delete"] : [sourceId, sourceId + ":upload", sourceId + ":delete"]) {
    const entry = sessions.get(key);
    sessions.delete(key);
    void entry?.promise.then(({ client }) => client.destroy(), () => undefined);
  }
}
