import { createHash } from "node:crypto";
import { getVercelOidcToken, getVercelOidcTokenSync } from "@vercel/oidc";
import { gcsAccountName, type GcsSettings } from "./gcs-connections";
import { StorageError } from "./error";

const IAM = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/";
const STORAGE = "https://storage.googleapis.com";
const CLOUD_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const ACCOUNT_EMAIL = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const AUDIENCE = /^\/\/iam\.googleapis\.com\/projects\/\d{6,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/;

export function gcsBrokerConfig() {
  const broker = process.env.VAULTDRIVE_GCS_BROKER_EMAIL ?? "";
  const audience = process.env.VAULTDRIVE_GCS_WIF_AUDIENCE ?? "";
  return ACCOUNT_EMAIL.test(broker) && AUDIENCE.test(audience) ? { broker, audience } : null;
}

export function gcsServiceAccount(settings: GcsSettings, sourceId: string) {
  return `${gcsAccountName(sourceId)}@${settings.projectId}.iam.gserviceaccount.com`;
}

type Access = { token: string; expiresAt: number };
const tokens = new Map<string, { pending: Promise<Access>; expiresAt: number }>();

function cached(key: string, create: () => Promise<Access>) {
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > Date.now() + 45_000) return cached.pending;
  tokens.delete(key);
  if (tokens.size >= 128) {
    const oldest = tokens.keys().next();
    if (!oldest.done) tokens.delete(oldest.value);
  }
  const entry = { pending: create(), expiresAt: Infinity };
  tokens.set(key, entry);
  void entry.pending.then(({ expiresAt }) => { entry.expiresAt = expiresAt; }, () => {
    if (tokens.get(key) === entry) tokens.delete(key);
  });
  return entry.pending;
}

export function forgetGcsAccess(sourceId: string) {
  for (const key of tokens.keys()) {
    if (key.startsWith(sourceId + ":")) tokens.delete(key);
  }
}

export async function gcsRequest(url: URL | string, token: string | null, signal: AbortSignal, init?: RequestInit) {
  signal.throwIfAborted();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  try {
    return await fetch(url, { ...init, headers, signal, redirect: "error", cache: "no-store" });
  } catch {
    if (signal.aborted) throw new StorageError("Google Cloud Storage request timed out or was cancelled.", 504);
    throw new StorageError("Could not connect to Google Cloud.", 502);
  }
}

export async function gcsOk(response: Response) {
  if (response.ok) return response;
  await response.body?.cancel().catch(() => undefined);
  switch (response.status) {
    case 401:
    case 403: throw new StorageError("Google Cloud denied access. Check the source IAM grants.", 403);
    case 404: throw new StorageError("The Cloud Storage bucket or object was not found.", 404);
    case 409:
    case 412: throw new StorageError("The Cloud Storage object changed or already exists.", 409);
    case 429: throw new StorageError("Google Cloud throttled the request. Try again shortly.", 429);
    default: throw new StorageError("Google Cloud could not complete the request.", 502);
  }
}

async function iamJson<T>(account: string, method: "generateAccessToken" | "signBlob", token: string, body: object, signal: AbortSignal): Promise<T> {
  const response = await gcsOk(await gcsRequest(IAM + encodeURIComponent(account) + ":" + method, token, signal, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  return response.json() as Promise<T>;
}

async function generateAccess(account: string, token: string, scope: string, signal: AbortSignal): Promise<Access> {
  const result = await iamJson<{ accessToken?: string; expireTime?: string }>(
    account, "generateAccessToken", token, { scope: [scope], lifetime: "900s" }, signal,
  );
  const expiresAt = Date.parse(result.expireTime ?? "");
  if (!result.accessToken || !(expiresAt > Date.now())) throw new StorageError("Google Cloud returned invalid temporary credentials.", 502);
  return { token: result.accessToken, expiresAt };
}

function brokerAccess() {
  const config = gcsBrokerConfig();
  if (!config) throw new StorageError("Google Cloud Storage is not configured.", 503);
  return cached("broker:" + config.broker + ":" + config.audience, async () => {
    const signal = AbortSignal.timeout(12_000);
    let subjectToken: string;
    try {
      subjectToken = process.env.VERCEL === "1" ? getVercelOidcTokenSync() : await getVercelOidcToken();
    } catch {
      throw new StorageError("The Vercel OIDC token is unavailable. Check OIDC Federation settings.", 503);
    }
    const response = await gcsOk(await gcsRequest("https://sts.googleapis.com/v1/token", null, signal, {
      method: "POST",
      body: new URLSearchParams({
        audience: config.audience,
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: CLOUD_SCOPE,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        subject_token: subjectToken,
      }),
    }));
    const result = await response.json() as { access_token?: string };
    if (!result.access_token) throw new StorageError("Google Cloud did not federate the Vercel workload.", 502);
    return generateAccess(config.broker, result.access_token, CLOUD_SCOPE, signal);
  });
}

export async function gcsAccess(settings: GcsSettings, sourceId: string, write = false) {
  const account = gcsServiceAccount(settings, sourceId);
  return cached(sourceId + ":" + account + (write ? ":write" : ":read"), async () => {
    const broker = await brokerAccess();
    return generateAccess(account, broker.token, "https://www.googleapis.com/auth/devstorage." +
      (write ? "read_write" : "read_only"), AbortSignal.timeout(12_000));
  });
}

export function gcsObjectsUrl(bucket: string, key?: string, upload = false) {
  const base = upload ? "/upload/storage/v1" : "/storage/v1";
  return new URL(`${base}/b/${bucket}/o${key === undefined ? "" : "/" + encodeURIComponent(key)}`, STORAGE);
}

function encode(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function gcsXmlObjectUrl(bucket: string, key: string) {
  return new URL(STORAGE + "/" + bucket + "/" + key.split("/").map(encode).join("/"));
}

export async function signGcsRead(settings: GcsSettings, sourceId: string, key: string, generation: string, signal: AbortSignal) {
  const account = gcsServiceAccount(settings, sourceId);
  const broker = await brokerAccess();
  const now = Date.now();
  const date = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = date.slice(0, 8) + "/auto/storage/goog4_request";
  const path = gcsXmlObjectUrl(settings.bucket, key).pathname;
  const parameters = {
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": account + "/" + scope,
    "X-Goog-Date": date,
    "X-Goog-Expires": "180",
    "X-Goog-SignedHeaders": "host",
    generation,
  };
  const query = Object.entries(parameters).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, value]) => encode(name) + "=" + encode(value)).join("&");
  const canonical = ["GET", path, query, "host:storage.googleapis.com\n", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["GOOG4-RSA-SHA256", date, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const result = await iamJson<{ signedBlob?: string }>(
    account, "signBlob", broker.token, { payload: Buffer.from(toSign).toString("base64") }, signal,
  );
  if (!result.signedBlob || !/^[\w+/]+=*$/.test(result.signedBlob)) {
    throw new StorageError("Google Cloud did not sign the download URL.", 502);
  }
  const signature = Buffer.from(result.signedBlob, "base64").toString("hex");
  return { downloadUri: STORAGE + path + "?" + query + "&X-Goog-Signature=" + signature, expiresAt: now + 180_000 };
}

export type GcsObject = {
  name: string;
  size: string;
  generation: string;
  updated: string;
  contentEncoding?: string;
  metadata?: Record<string, string>;
};

export async function gcsObject(bucket: string, key: string, token: string, signal: AbortSignal): Promise<GcsObject | null> {
  const response = await gcsRequest(gcsObjectsUrl(bucket, key), token, signal);
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const object = await (await gcsOk(response)).json() as GcsObject;
  if (object.name !== key || !/^\d+$/.test(object.size) || !/^\d{1,24}$/.test(object.generation) ||
      !Number.isSafeInteger(Number(object.size))) {
    throw new StorageError("Cloud Storage returned invalid object metadata.", 502);
  }
  return object;
}

