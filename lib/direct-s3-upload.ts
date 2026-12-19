"use client";

const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const AWS_S3_HOST = /^s3\.[a-z0-9-]+\.amazonaws\.com$/;

export const MIN_S3_PART_BYTES = 5 * 1024 * 1024;
export const MAX_S3_PART_BYTES = 32 * 1024 * 1024;

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function sha256Base64(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", asArrayBuffer(bytes)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function validateS3UploadUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384) {
    throw new Error("Amazon S3 returned an invalid upload URL.");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Amazon S3 returned an invalid upload URL.");
  }

  const pathSegments = url.pathname.split("/");
  const requiredQuery = ["X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Signature", "X-Amz-SignedHeaders", "X-Amz-Expires"];
  if (
    url.protocol !== "https:" || !AWS_S3_HOST.test(url.hostname) ||
    url.username !== "" || url.password !== "" || url.port !== "" || url.hash !== "" ||
    pathSegments.length < 3 || !pathSegments[1] || !pathSegments.slice(2).some(Boolean) ||
    requiredQuery.some((key) => url.searchParams.getAll(key).length !== 1) ||
    url.searchParams.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" ||
    !/^[a-f0-9]{64}$/i.test(url.searchParams.get("X-Amz-Signature") ?? "") ||
    !url.searchParams.get("X-Amz-Credential") ||
    !/^\d+$/.test(url.searchParams.get("X-Amz-Expires") ?? "")
  ) {
    throw new Error("Amazon S3 returned an invalid upload URL.");
  }

  const expires = Number(url.searchParams.get("X-Amz-Expires"));
  const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
  const uniqueHeaders = new Set(signedHeaders);
  if (
    !Number.isSafeInteger(expires) || expires < 1 || expires > 604_800 ||
    uniqueHeaders.size !== signedHeaders.length ||
    !uniqueHeaders.has("content-length") ||
    !uniqueHeaders.has("x-amz-expected-bucket-owner") ||
    !uniqueHeaders.has("x-amz-checksum-sha256")
  ) {
    throw new Error("Amazon S3 returned an invalid upload URL.");
  }

  const uploadIds = url.searchParams.getAll("uploadId");
  const partNumbers = url.searchParams.getAll("partNumber");
  const partNumber = partNumbers.length === 1 ? Number(partNumbers[0]) : NaN;
  if (
    uploadIds.length !== 1 || !uploadIds[0] || uploadIds[0].length > 2048 ||
    !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000
  ) {
    throw new Error("Amazon S3 returned an invalid multipart upload URL.");
  }

  return url.href;
}

export async function directS3Upload(
  value: unknown,
  bytes: Uint8Array,
  checksum: string,
  bucketOwner: string,
  signal: AbortSignal,
): Promise<Response> {
  if (!SHA256_BASE64.test(checksum)) throw new Error("The encrypted upload checksum is invalid.");
  if (!/^\d{12}$/.test(bucketOwner)) throw new Error("Amazon S3 returned an invalid bucket owner.");

  return fetch(validateS3UploadUrl(value), {
    method: "PUT",
    headers: {
      "X-Amz-Expected-Bucket-Owner": bucketOwner,
      "X-Amz-Checksum-Sha256": checksum,
    },
    body: asArrayBuffer(bytes),
    credentials: "omit",
    mode: "cors",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    redirect: "error",
    signal,
  });
}
