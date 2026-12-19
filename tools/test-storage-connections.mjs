import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListPartsCommand, S3Client,
} from "@aws-sdk/client-s3";
import { AssumeRoleCommand, AssumeRoleWithWebIdentityCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

const testDatabase = process.env.VAULTDRIVE_STORAGE_TEST_DATABASE_URL;
assert.ok(testDatabase, "Set VAULTDRIVE_STORAGE_TEST_DATABASE_URL to a disposable migrated test database.");
const origin = "http://127.0.0.1:42675";
Object.assign(process.env, {
  DATABASE_URL: testDatabase,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: "test-only-vaultdrive-session-secret",
  AUTH_GOOGLE_ID: "vaultdrive.apps.googleusercontent.com",
  AUTH_GOOGLE_SECRET: "test-only-google-client-secret",
  STORAGE_CREDENTIAL_KEY: "8f".repeat(32),
  VAULTDRIVE_AWS_PRINCIPAL_ARN: "arn:aws:iam::111122223333:role/VaultDriveWorkload",
});

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith(root.href)) {
      const candidate = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { auth } = await import("../lib/auth.ts");
const { database } = await import("../lib/database.ts");
const { getOwnedSource, listStorageSources } = await import("../lib/storage/server/connections.ts");
const { POST: start } = await import("../app/api/sources/connect/google/route.ts");
const { GET: callback } = await import("../app/api/sources/connect/google/callback/route.ts");
const { POST: startS3 } = await import("../app/api/sources/connect/s3/route.ts");
const { POST: activateS3 } = await import("../app/api/sources/[sourceId]/s3/route.ts");
const { POST: activate } = await import("../app/api/sources/[sourceId]/root/route.ts");
const { POST: disconnect } = await import("../app/api/sources/[sourceId]/disconnect/route.ts");
const { GET: folders } = await import("../app/api/sources/[sourceId]/folders/route.ts");
const { GET: path } = await import("../app/api/sources/[sourceId]/path/route.ts");
const { GET: metadataList } = await import("../app/api/sources/[sourceId]/meta/route.ts");
const { GET: metadata, PUT: updateMetadata, DELETE: trashMetadata } = await import("../app/api/sources/[sourceId]/meta/[fileId]/route.ts");
const { POST: payload } = await import("../app/api/sources/[sourceId]/payload/[metaFileId]/route.ts");
const { POST: upload, DELETE: cleanup } = await import("../app/api/sources/[sourceId]/upload/[action]/route.ts");

const scope = "https://www.googleapis.com/auth/drive";
const readScope = scope + ".readonly";
const folderMime = "application/vnd.google-apps.folder";
const file = (id, name, mimeType, parents = [], size = undefined) => ({ id, name, mimeType, parents, size, trashed: false });
const drive = new Map([
  ["root", file("myRoot", "My Drive", folderMime)],
  ["myRoot", file("myRoot", "My Drive", folderMime)],
  ["vaultRoot", file("vaultRoot", "Vault", folderMime, ["myRoot"])],
  ["vaultChild", file("vaultChild", "Vault child", folderMime, ["vaultRoot"])],
  ["outside", file("outside", "Outside", folderMime, ["myRoot"])],
  ["meta", file("meta", "100.meta", "application/octet-stream", ["vaultChild"], "3")],
  ["original", file("original", "100", "application/octet-stream", ["vaultChild"], "1024")],
]);
const originalFetch = globalThis.fetch;
let exchanges = 0;
let driveCalls = 0;
let downloadSessions = 0;
let challenge;
let incorrectReadScope = false;
const token = (access_token, extras = {}) => Response.json({ access_token, token_type: "Bearer", expires_in: 3600, ...extras });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.href === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(init.body);
    assert.equal(form.get("client_id"), process.env.AUTH_GOOGLE_ID);
    assert.equal(form.get("client_secret"), process.env.AUTH_GOOGLE_SECRET);
    if (form.get("grant_type") === "authorization_code") {
      exchanges++;
      assert.equal(form.get("redirect_uri"), origin + "/api/sources/connect/google/callback");
      assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), challenge);
      return token("setup-token", { scope, refresh_token: "fixture-storage-refresh-secret" });
    }
    assert.equal(form.get("refresh_token"), "fixture-storage-refresh-secret");
    if (form.has("scope")) {
      assert.equal(form.get("scope"), readScope);
      return token("read-only-token", { scope: incorrectReadScope ? scope : readScope });
    }
    return token("write-token", { scope });
  }
  if (url.href === "https://openidconnect.googleapis.com/v1/userinfo") {
    assert.equal(init.headers.Authorization, "Bearer setup-token");
    return Response.json({ sub: "drive-account-subject", email: "storage-account@example.invalid" });
  }
  assert.equal(url.origin, "https://www.googleapis.com");
  driveCalls++;
  const id = url.pathname.split("/")[4];
  if (url.pathname.endsWith("/download")) {
    downloadSessions++;
    assert.equal(id, "original");
    assert.equal(init.headers.Authorization, "Bearer read-only-token");
    return Response.json({ done: true, response: {
      downloadUri: "https://www.googleapis.com/drive/v3/files/original?alt=media",
      partialDownloadAllowed: true,
    } });
  }
  if (url.searchParams.get("uploadType") === "resumable") {
    assert.equal(init.method, "PATCH");
    assert.equal(init.headers.Authorization, "Bearer write-token");
    assert.equal(init.headers.Origin, origin);
    const session = new URL(url);
    session.searchParams.set("upload_id", "fixture-session");
    return new Response(null, { headers: { Location: session.href } });
  }
  if (!id && init.method === "POST") {
    assert.equal(init.headers.Authorization, "Bearer write-token");
    const fields = JSON.parse(init.body);
    const created = { ...fields, id: fields.name.endsWith(".meta") ? "newMeta" : "newPayload", trashed: false, size: "0" };
    drive.set(created.id, created);
    return Response.json(created);
  }
  if (!id) {
    const query = url.searchParams.get("q");
    const name = /name = '([^']+)'/.exec(query)?.[1];
    const parent = /'([^']+)' in parents/.exec(query)?.[1];
    const entries = Array.from(drive.values()).filter((entry) => entry.parents.includes(parent));
    return Response.json({ files: entries.filter((entry) => name ? entry.name === name : entry.mimeType === folderMime) });
  }
  if (!drive.has(id)) return new Response(null, { status: 404 });
  if (init.method === "PATCH") {
    const changes = JSON.parse(init.body);
    Object.assign(drive.get(id), changes);
    return Response.json(drive.get(id));
  }
  if (init.method === "DELETE") {
    drive.delete(id);
    return new Response(null, { status: 204 });
  }
  if (url.searchParams.get("alt") === "media") return new Response(Uint8Array.of(1, 2, 3));
  return Response.json(drive.get(id));
};

const users = [];
async function newSession() {
  const context = await auth.$context;
  const user = await context.internalAdapter.createUser({ name: "Storage test", email: `storage-${randomUUID()}@example.invalid` });
  users.push(user.id);
  const session = await context.internalAdapter.createSession(user.id);
  const signature = createHmac("sha256", context.secret).update(session.token).digest("base64");
  return {
    user,
    cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(session.token + "." + signature)}`,
  };
}

function request(location, actor, { method = "GET", body, contentType, origin: sender = origin } = {}) {
  const headers = new Headers();
  if (actor) headers.set("Cookie", actor.cookie);
  if (method !== "GET") headers.set("Origin", sender);
  if (contentType) headers.set("Content-Type", contentType);
  return new Request(new URL(location, origin), { method, body, headers });
}

async function testS3Pilot(owner, outsider) {
  const originalStsSend = Object.getOwnPropertyDescriptor(STSClient.prototype, "send");
  const originalS3Send = Object.getOwnPropertyDescriptor(S3Client.prototype, "send");
  const federationEnvKeys = [
    "VERCEL", "VERCEL_OIDC_TOKEN", "VERCEL_OIDC_TOKEN_FILE",
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
  ];
  const originalFederationEnv = new Map(federationEnvKeys.map((key) => [key, process.env[key]]));
  const workloadAccount = "111122223333";
  const workloadRoleName = "VaultDriveWorkload";
  const workloadRoleArn = process.env.VAULTDRIVE_AWS_PRINCIPAL_ARN;
  const callerArn = `arn:aws:sts::${workloadAccount}:assumed-role/${workloadRoleName}/session`;
  const selectedRoleArn = "arn:aws:iam::444455556666:role/VaultDriveReadOnly";
  const bucket = "vaultdrive-test-bucket";
  const region = "us-east-1";
  const prefix = "vault/section/";
  const expectedPolicy = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: `arn:aws:s3:::${bucket}`,
        Condition: { StringLike: { "s3:prefix": `${prefix}*` } },
      },
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/${prefix}*`,
      },
    ],
  };
  const metadataBytes = Uint8Array.of(1, 2, 3, 4);
  const modifiedTime = new Date("2026-12-18T00:00:00.000Z");
  const accessKeyId = "ASIAEXAMPLEVAULTDRIVE";
  const secretAccessKey = "S3_SECRET_ACCESS_KEY_NEVER_LEAK";
  const sessionToken = "S3_TEMPORARY_SESSION_TOKEN";
  const workloadAccessKeyId = "ASIAEXAMPLEVERCELWORKLOAD";
  const workloadSecretAccessKey = "S3_WORKLOAD_SECRET_ACCESS_KEY";
  const workloadSessionToken = "S3_WORKLOAD_SESSION_TOKEN";
  const vercelOidcToken = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({
    aud: "sts.amazonaws.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: "owner:fixture:project:fixture",
  })).toString("base64url")}.fixture-signature`;
  const knownExternalIds = new Set();
  const assumeRoleCalls = [];
  const assumeRoleWithWebIdentityCalls = [];
  const s3Calls = [];
  const multipart = new Map();
  const objects = new Map();
  const committedKeys = [];
  const writeActions = ["s3:GetObject", "s3:PutObject", "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload"];
  let allowAwsWrites = false;
  let acceptAnyExternalId = false;

  const temporaryCredentials = () => ({
    Credentials: {
      AccessKeyId: accessKeyId,
      SecretAccessKey: secretAccessKey,
      SessionToken: sessionToken,
      Expiration: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const workloadCredentials = () => ({
    Credentials: {
      AccessKeyId: workloadAccessKeyId,
      SecretAccessKey: workloadSecretAccessKey,
      SessionToken: workloadSessionToken,
      Expiration: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const denyAssumeRole = () => {
    const error = new Error("AccessDenied: external ID did not match the role trust policy");
    error.$metadata = { httpStatusCode: 403 };
    return error;
  };

  const restorePrototype = (prototype, name, descriptor) => {
    if (descriptor) Object.defineProperty(prototype, name, descriptor);
    else delete prototype[name];
  };

  process.env.VERCEL = "0";
  delete process.env.VERCEL_OIDC_TOKEN;
  delete process.env.VERCEL_OIDC_TOKEN_FILE;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;

  try {
    STSClient.prototype.send = async function (command) {
      if (command instanceof GetCallerIdentityCommand) {
        if (process.env.VERCEL === "1") await this.config.credentials();
        return { Account: workloadAccount, Arn: callerArn };
      }
      if (command instanceof AssumeRoleWithWebIdentityCommand) {
        const input = command.input;
        assumeRoleWithWebIdentityCalls.push(input);
        assert.equal(input.RoleArn, workloadRoleArn);
        assert.equal(input.RoleSessionName, "vaultdrive-vercel");
        assert.equal(input.WebIdentityToken, vercelOidcToken);
        assert.equal(input.DurationSeconds, 900);
        return workloadCredentials();
      }
      if (command instanceof AssumeRoleCommand) {
        const input = command.input;
        assumeRoleCalls.push(input);
        if (process.env.VERCEL === "1") {
          const credentials = await this.config.credentials();
          assert.equal(credentials.accessKeyId, workloadAccessKeyId);
          assert.equal(credentials.secretAccessKey, workloadSecretAccessKey);
          assert.equal(credentials.sessionToken, workloadSessionToken);
        }
        assert.equal(input.RoleArn, selectedRoleArn);
        assert.equal(input.DurationSeconds, 900);
        const policy = JSON.parse(input.Policy);
        const requestedWrites = Array.isArray(policy.Statement[1].Action);
        assert.deepEqual(policy, requestedWrites ? {
          ...expectedPolicy, Statement: [expectedPolicy.Statement[0], { ...expectedPolicy.Statement[1], Action: writeActions }],
        } : expectedPolicy);
        if (acceptAnyExternalId || knownExternalIds.has(input.ExternalId)) return temporaryCredentials();
        throw denyAssumeRole();
      }
      throw new Error(`Unexpected STS command: ${command.constructor.name}`);
    };

    S3Client.prototype.send = async function (command) {
      const input = command.input;
      s3Calls.push({ command, input });
      assert.equal(input.Bucket, bucket);
      assert.equal(input.ExpectedBucketOwner, "444455556666");

      if (command instanceof ListObjectsV2Command) {
        assert.equal(input.Prefix, prefix);
        if (input.MaxKeys === 1) {
          assert.equal(input.Delimiter, undefined);
          return { IsTruncated: false, Contents: [], CommonPrefixes: [] };
        }
        assert.equal(input.Delimiter, "/");
        return {
          IsTruncated: false,
          CommonPrefixes: [
            { Prefix: `${prefix}reports/` },
            { Prefix: `${prefix}../outside/` },
          ],
          Contents: [
            { Key: `${prefix}100.meta`, LastModified: modifiedTime, Size: metadataBytes.byteLength },
            { Key: `${prefix}reports/200.meta`, LastModified: modifiedTime, Size: 99 },
            { Key: "vault/section-other/300.meta", LastModified: modifiedTime, Size: 99 },
            { Key: `${prefix}readme.txt`, LastModified: modifiedTime, Size: 99 },
          ],
        };
      }

      if (command instanceof GetObjectCommand) {
        assert.equal(input.Key, `${prefix}100.meta`);
        assert.equal(input.Range, "bytes=0-26214400");
        return {
          ContentLength: metadataBytes.byteLength,
          Body: { transformToWebStream: () => new Response(metadataBytes).body },
        };
      }

      if (command instanceof CreateMultipartUploadCommand) {
        if (!allowAwsWrites) throw denyAssumeRole();
        assert.ok(input.Key.startsWith(prefix));
        assert.equal(input.ChecksumAlgorithm, "SHA256");
        const uploadId = randomUUID();
        multipart.set(uploadId, { key: input.Key, metadata: input.Metadata, parts: [] });
        return { UploadId: uploadId };
      }
      if (command instanceof ListPartsCommand || command instanceof CompleteMultipartUploadCommand ||
          command instanceof AbortMultipartUploadCommand) {
        const pending = multipart.get(input.UploadId);
        if (!pending) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload", $metadata: { httpStatusCode: 404 } });
        assert.equal(pending.key, input.Key);
        if (command instanceof ListPartsCommand) return { Parts: pending.parts };
        if (command instanceof CompleteMultipartUploadCommand) {
          assert.equal(input.IfNoneMatch, "*");
          assert.deepEqual(input.MultipartUpload.Parts, pending.parts.map(({ PartNumber, ETag, ChecksumSHA256 }) => ({
            PartNumber, ETag, ChecksumSHA256,
          })));
          objects.set(input.Key, {
            Metadata: pending.metadata,
            ContentLength: pending.parts.reduce((size, part) => size + part.Size, 0),
          });
          committedKeys.push(input.Key);
        }
        multipart.delete(input.UploadId);
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        if (objects.has(input.Key)) return objects.get(input.Key);
        if (input.Key !== `${prefix}100` && input.Key !== `${prefix}100.meta`) {
          throw Object.assign(new Error("NotFound"), { $metadata: { httpStatusCode: 404 } });
        }
        if (input.Key === `${prefix}100.meta`) return { ContentLength: metadataBytes.byteLength, ETag: '"meta-etag"' };
        assert.equal(input.Key, `${prefix}100`);
        return { ContentLength: 8192, ETag: '"payload-etag"' };
      }

      throw new Error(`Unexpected S3 command: ${command.constructor.name}`);
    };

    const connect = (actor, sender = origin) => startS3(request("/api/sources/connect/s3", actor, { method: "POST", origin: sender }));
    assert.equal((await connect(null)).status, 401);
    assert.equal((await connect(owner, "https://other.example")).status, 403);

    const started = await connect(owner);
    assert.equal(started.status, 303);
    const setupPath = new URL(started.headers.get("location")).pathname;
    const sourceId = /^\/sources\/([a-f0-9-]{36})\/setup\/s3$/.exec(setupPath)?.[1];
    assert.ok(sourceId, "S3 connect should create an owner-only pending setup source");
    knownExternalIds.add(sourceId);

    const { getPendingS3Source, getS3Settings } = await import("../lib/storage/server/s3-connections.ts");
    const { getOwnedSource } = await import("../lib/storage/server/connections.ts");
    assert.deepEqual(await getPendingS3Source(owner.user.id, sourceId), { id: sourceId, externalId: sourceId });
    assert.equal(await getPendingS3Source(outsider.user.id, sourceId), null);
    const pendingSource = await getOwnedSource(owner.user.id, sourceId);
    assert.equal(pendingSource.provider, "s3");
    assert.equal(pendingSource.rootFolderId, null);
    assert.equal(pendingSource.credential, null);
    assert.ok((await listStorageSources(owner.user.id)).some((source) => source.id === sourceId && source.provider === "s3"));
    assert.ok(!(await listStorageSources(outsider.user.id)).some((source) => source.id === sourceId));

    const form = new URLSearchParams({ bucket, region, prefix: prefix.slice(0, -1), roleArn: selectedRoleArn }).toString();
    const activate = (id, actor = owner, body = form) => activateS3(
      request(`/api/sources/${id}/s3`, actor, {
        method: "POST",
        body,
        contentType: "application/x-www-form-urlencoded",
      }),
      { params: Promise.resolve({ sourceId: id }) },
    );

    const beforeUnauthorizedActivation = assumeRoleCalls.length;
    assert.equal((await activate(sourceId, outsider)).status, 404);
    assert.equal(assumeRoleCalls.length, beforeUnauthorizedActivation);

    const activation = await activate(sourceId);
    assert.equal(activation.status, 303);
    assert.equal(new URL(activation.headers.get("location")).pathname, `/sources/${sourceId}/browse/root`);
    assert.equal((await getOwnedSource(owner.user.id, sourceId)).rootFolderId, "root");
    assert.deepEqual(await getS3Settings(owner.user.id, sourceId), {
      roleArn: selectedRoleArn,
      bucket,
      region,
      prefix,
      allowUploads: false,
    });
    assert.equal(await getS3Settings(outsider.user.id, sourceId), null);
    assert.ok(assumeRoleCalls.some(({ ExternalId }) => ExternalId === sourceId));
    assert.ok(assumeRoleCalls.some(({ ExternalId }) => ExternalId === undefined));
    assert.ok(assumeRoleCalls.some(({ ExternalId }) => ExternalId && ExternalId !== sourceId));

    const context = { params: Promise.resolve({ sourceId }) };
    const scoped = `/api/sources/${sourceId}`;
    const reportsId = `s3_${Buffer.from("reports").toString("base64url")}`;
    const metaId = `s3_${Buffer.from("100.meta").toString("base64url")}`;
    const beforeOutsiderCalls = s3Calls.length;
    assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
    assert.equal((await metadataList(request(scoped + "/meta?folderId=root", outsider), context)).status, 404);
    assert.equal(s3Calls.length, beforeOutsiderCalls);

    const folderResponse = await folders(request(scoped + "/folders", owner), context);
    assert.equal(folderResponse.status, 200);
    assert.deepEqual(await folderResponse.json(), { folders: [{ id: reportsId, name: "reports" }] });
    const listedFoldersCall = s3Calls.find(({ command, input }) => command instanceof ListObjectsV2Command && input.Delimiter === "/");
    assert.equal(listedFoldersCall.input.Prefix, prefix);
    assert.equal(listedFoldersCall.input.ExpectedBucketOwner, "444455556666");

    const metadataResponse = await metadataList(request(scoped + "/meta?folderId=root", owner), context);
    assert.equal(metadataResponse.status, 200);
    assert.deepEqual(await metadataResponse.json(), {
      files: [{ id: metaId, name: "100.meta", size: String(metadataBytes.byteLength), modifiedTime: modifiedTime.toISOString() }],
    });
    const breadcrumbs = await path(request(scoped + `/path?folderId=${reportsId}`, owner), context);
    assert.deepEqual((await breadcrumbs.json()).path, [
      { id: "root", name: "vaultdrive-test-bucket/vault/section" },
      { id: reportsId, name: "reports" },
    ]);

    const beforeInvalidIds = s3Calls.length;
    assert.equal((await folders(request(scoped + "/folders?parentId=s3_Li4v", owner), context)).status, 400);
    assert.equal((await folders(request(scoped + "/folders?parentId=s3_YR", owner), context)).status, 400);
    assert.equal(s3Calls.length, beforeInvalidIds);

    const metadataBytesResponse = await metadata(
      request(scoped + `/meta/${metaId}`, owner),
      { params: Promise.resolve({ sourceId, fileId: metaId }) },
    );
    assert.equal(metadataBytesResponse.status, 200);
    assert.deepEqual(new Uint8Array(await metadataBytesResponse.arrayBuffer()), metadataBytes);

    const payloadResponse = await payload(
      request(scoped + `/payload/${metaId}`, owner, { method: "POST" }),
      { params: Promise.resolve({ sourceId, metaFileId: metaId }) },
    );
    assert.equal(payloadResponse.status, 200);
    const payloadSession = await payloadResponse.json();
    assert.equal(payloadSession.transport, "s3");
    assert.equal(payloadSession.encryptedSize, 8192);
    assert.equal(payloadSession.partialDownloadAllowed, true);
    assert.equal(payloadSession.bucketOwner, "444455556666");
    assert.equal(payloadSession.etag, '"payload-etag"');
    assert.match(payloadSession.payloadFileId, /^[A-Za-z0-9_-]+$/);
    const signedUrl = new URL(payloadSession.downloadUri);
    assert.equal(signedUrl.origin, "https://s3.us-east-1.amazonaws.com");
    assert.equal(signedUrl.pathname, `/${bucket}/${prefix}100`);
    assert.equal(signedUrl.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.ok(signedUrl.searchParams.get("X-Amz-Credential").startsWith(accessKeyId + "/"));
    assert.match(signedUrl.searchParams.get("X-Amz-Signature"), /^[a-f0-9]{64}$/);
    const signedHeaders = signedUrl.searchParams.get("X-Amz-SignedHeaders");
    assert.ok(signedHeaders.includes("if-match"));
    assert.ok(signedHeaders.includes("x-amz-expected-bucket-owner"));
    assert.equal(signedUrl.searchParams.has("x-amz-expected-bucket-owner"), false);
    assert.equal(signedUrl.searchParams.has("if-match"), false);
    assert.doesNotMatch(JSON.stringify(payloadSession), /S3_SECRET_ACCESS_KEY_NEVER_LEAK/);
    assert.equal(Object.hasOwn(payloadSession, "SecretAccessKey"), false);
    assert.equal(Object.hasOwn(payloadSession, "SessionToken"), false);
    assert.ok(s3Calls.some(({ command, input }) => command instanceof HeadObjectCommand && input.Key === `${prefix}100.meta`));
    assert.ok(s3Calls.some(({ command, input }) => command instanceof HeadObjectCommand && input.Key === `${prefix}100`));

    const beforeMutations = s3Calls.length;
    const metadataContext = { params: Promise.resolve({ sourceId, fileId: metaId }) };
    assert.equal((await updateMetadata(request(scoped + `/meta/${metaId}`, owner, {
      method: "PUT", contentType: "application/octet-stream", body: Uint8Array.of(1),
    }), metadataContext)).status, 405);
    assert.equal((await trashMetadata(request(scoped + `/meta/${metaId}`, owner, {
      method: "DELETE",
      contentType: "application/json",
      body: JSON.stringify({ expectedMetaName: "100.meta", expectedModifiedTime: modifiedTime.toISOString() }),
    }), metadataContext)).status, 405);

    const uploadContext = (action) => ({ params: Promise.resolve({ sourceId, action }) });
    const uploadRequest = (action, data, method = "POST") => (method === "DELETE" ? cleanup : upload)(
      request(scoped + `/upload/${action}`, owner, {
        method,
        contentType: "application/json",
        body: JSON.stringify(data),
      }),
      uploadContext(action),
    );
    for (const [action, data] of [
      ["meta", { folderId: "root", encryptedMetaSize: 1 }],
      ["meta-complete", { metaFileId: metaId }],
      ["session", { metaFileId: metaId, encryptedSize: 1 }],
      ["complete", { metaFileId: metaId, payloadFileId: `s3_${Buffer.from("100").toString("base64url")}` }],
    ]) {
      assert.equal((await uploadRequest(action, data)).status, 405);
    }
    assert.equal((await uploadRequest("cleanup", { metaFileId: metaId }, "DELETE")).status, 405);
    assert.equal(s3Calls.length, beforeMutations);

    const deniedUploads = await activate(sourceId, owner, "allowUploads=on");
    assert.equal(new URL(deniedUploads.headers.get("location")).searchParams.get("notice"), "access-denied");
    assert.equal((await getS3Settings(owner.user.id, sourceId)).allowUploads, false);

    allowAwsWrites = true;
    const enabledUploads = await activate(sourceId, owner, "allowUploads=on");
    assert.equal(new URL(enabledUploads.headers.get("location")).pathname, "/sources");
    assert.equal((await getS3Settings(owner.user.id, sourceId)).allowUploads, true);
    assert.equal(multipart.size, 0, "permission verification aborts its probe");
    const checksum = createHash("sha256").update(metadataBytes).digest("base64");
    const beginUpload = async (opaqueId) => {
      const response = await uploadRequest("meta", { folderId: "root", opaqueId, encryptedMetaSize: 4, checksum });
      assert.equal(response.status, 200, await response.clone().text());
      const { metaFile: { id }, sessionUrl, transport } = await response.json();
      assert.equal(transport, "s3");
      return { id, sessionUrl };
    };
    const uploadFixturePart = (url, size) => {
      const signed = new URL(url);
      assert.equal(signed.origin, "https://s3.us-east-1.amazonaws.com");
      assert.equal(signed.searchParams.get("X-Amz-SignedHeaders"),
        "content-length;host;x-amz-checksum-sha256;x-amz-expected-bucket-owner");
      const number = Number(signed.searchParams.get("partNumber"));
      const pending = multipart.get(signed.searchParams.get("uploadId"));
      assert.equal(signed.pathname, `/${bucket}/${pending.key}`);
      pending.parts.push({ PartNumber: number, ETag: `"part-${number}"`, Size: size, ChecksumSHA256: checksum });
    };
    const newUpload = await beginUpload("555");
    const partRequest = (partNumber) => uploadRequest("part", { metaFileId: newUpload.id, partNumber, checksum });
    const finalize = () => uploadRequest("complete", { metaFileId: newUpload.id, payloadFileId: newUpload.id });
    assert.equal((await uploadRequest("session", { metaFileId: newUpload.id, encryptedSize: 8 })).status, 409);
    uploadFixturePart(newUpload.sessionUrl, 4);
    assert.equal((await uploadRequest("meta-complete", { metaFileId: newUpload.id })).status, 200);
    const startPayload = await uploadRequest("session", { metaFileId: newUpload.id, encryptedSize: 8 * 1024 * 1024 + 4 });
    assert.equal(startPayload.status, 200);
    const { partSize } = await startPayload.json();
    assert.equal((await partRequest(3)).status, 400);
    uploadFixturePart((await (await partRequest(1)).json()).url, partSize);
    const status = await uploadRequest("status", { metaFileId: newUpload.id });
    assert.deepEqual(await status.json(), { offset: partSize });
    assert.equal((await finalize()).status, 409);
    assert.deepEqual(committedKeys, []);
    uploadFixturePart((await (await partRequest(2)).json()).url, 4);
    assert.equal((await finalize()).status, 200);
    assert.equal((await finalize()).status, 200);
    assert.deepEqual(committedKeys, [prefix + "555", prefix + "555.meta"]);

    const conflictingUpload = await beginUpload("557");
    const conflictingId = { metaFileId: conflictingUpload.id };
    uploadFixturePart(conflictingUpload.sessionUrl, 4);
    assert.equal((await uploadRequest("meta-complete", conflictingId)).status, 200);
    assert.equal((await uploadRequest("session", { ...conflictingId, encryptedSize: 4 })).status, 200);
    const conflictingPart = await uploadRequest("part", { ...conflictingId, partNumber: 1, checksum });
    assert.equal(conflictingPart.status, 200);
    uploadFixturePart((await conflictingPart.json()).url, 4);
    const existingSidecar = { ContentLength: 4, ETag: '"existing-sidecar"' };
    objects.set(prefix + "557.meta", existingSidecar);
    assert.equal((await uploadRequest("complete", { ...conflictingId, payloadFileId: conflictingUpload.id })).status, 409);
    assert.equal(objects.has(prefix + "557"), false);
    assert.equal(objects.get(prefix + "557.meta"), existingSidecar);
    assert.equal((await uploadRequest("cleanup", conflictingId, "DELETE")).status, 204);

    const cancelledUpload = await beginUpload("556");
    assert.equal((await uploadRequest("cleanup", { metaFileId: cancelledUpload.id }, "DELETE")).status, 204);
    assert.equal((await uploadRequest("cleanup", { metaFileId: cancelledUpload.id }, "DELETE")).status, 204);
    assert.equal(multipart.size, 0);
    assert.equal((await activate(sourceId, owner, "")).status, 303);
    assert.equal((await getS3Settings(owner.user.id, sourceId)).allowUploads, false);
    assert.equal((await partRequest(1)).status, 405);
    console.log("PASS S3 upload permission checks, signed parts, resume offsets, commit ordering, and abort");

    const ignoredIdResponse = await connect(owner);
    const ignoredSetupPath = new URL(ignoredIdResponse.headers.get("location")).pathname;
    const ignoredSourceId = /^\/sources\/([a-f0-9-]{36})\/setup\/s3$/.exec(ignoredSetupPath)?.[1];
    assert.ok(ignoredSourceId);
    knownExternalIds.add(ignoredSourceId);
    acceptAnyExternalId = true;
    const ignoredRole = await activate(ignoredSourceId);
    assert.equal(ignoredRole.status, 303);
    assert.match(new URL(ignoredRole.headers.get("location")).search, /notice=access-denied/);
    assert.equal((await getOwnedSource(owner.user.id, ignoredSourceId)).rootFolderId, null);
    assert.equal(await getS3Settings(owner.user.id, ignoredSourceId), null);
    acceptAnyExternalId = false;

    process.env.VERCEL = "1";
    process.env.AWS_ACCESS_KEY_ID = "AWS_STATIC_FALLBACK_ACCESS_KEY";
    process.env.AWS_SECRET_ACCESS_KEY = "AWS_STATIC_FALLBACK_SECRET_KEY";
    process.env.AWS_SESSION_TOKEN = "AWS_STATIC_FALLBACK_SESSION_TOKEN";
    delete process.env.VERCEL_OIDC_TOKEN;
    delete process.env.VERCEL_OIDC_TOKEN_FILE;

    const missingTokenStarted = await connect(owner);
    const missingTokenSetupPath = new URL(missingTokenStarted.headers.get("location")).pathname;
    const missingTokenSourceId = /^\/sources\/([a-f0-9-]{36})\/setup\/s3$/.exec(missingTokenSetupPath)?.[1];
    assert.ok(missingTokenSourceId);
    knownExternalIds.add(missingTokenSourceId);
    const beforeMissingToken = {
      webIdentity: assumeRoleWithWebIdentityCalls.length,
      customerRole: assumeRoleCalls.length,
      s3: s3Calls.length,
    };
    const missingTokenResult = await activate(missingTokenSourceId);
    assert.equal(new URL(missingTokenResult.headers.get("location")).searchParams.get("notice"), "verification-failed");
    assert.equal((await getOwnedSource(owner.user.id, missingTokenSourceId)).rootFolderId, null);
    assert.equal(assumeRoleWithWebIdentityCalls.length, beforeMissingToken.webIdentity);
    assert.equal(assumeRoleCalls.length, beforeMissingToken.customerRole);
    assert.equal(s3Calls.length, beforeMissingToken.s3);

    process.env.VERCEL_OIDC_TOKEN = vercelOidcToken;
    const federatedStarted = await connect(owner);
    const federatedSetupPath = new URL(federatedStarted.headers.get("location")).pathname;
    const federatedSourceId = /^\/sources\/([a-f0-9-]{36})\/setup\/s3$/.exec(federatedSetupPath)?.[1];
    assert.ok(federatedSourceId);
    knownExternalIds.add(federatedSourceId);
    const beforeFederation = assumeRoleWithWebIdentityCalls.length;
    const federatedActivation = await activate(federatedSourceId);
    assert.equal(new URL(federatedActivation.headers.get("location")).pathname, `/sources/${federatedSourceId}/browse/root`);
    assert.equal(assumeRoleWithWebIdentityCalls.length, beforeFederation + 1);
    assert.ok(assumeRoleCalls.some(({ ExternalId, RoleSessionName }) =>
      ExternalId === federatedSourceId && RoleSessionName === `vaultdrive-${federatedSourceId}`));
    assert.deepEqual(await getS3Settings(owner.user.id, federatedSourceId), {
      roleArn: selectedRoleArn,
      bucket,
      region,
      prefix,
      allowUploads: false,
    });
    console.log("PASS Vercel OIDC workload federation, customer role chaining, and fail-closed missing token");

    const removed = await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context);
    assert.equal(removed.status, 303);
    assert.equal(await getOwnedSource(owner.user.id, sourceId), null);
    assert.equal(await getS3Settings(owner.user.id, sourceId), null);
    assert.equal((await folders(request(scoped + "/folders", owner), context)).status, 404);
    assert.equal((await payload(request(scoped + `/payload/${metaId}`, owner, { method: "POST" }), {
      params: Promise.resolve({ sourceId, metaFileId: metaId }),
    })).status, 404);

    console.log("PASS S3 pending setup ownership, external ID trust enforcement, caller identity, prefix-scoped reads, canonical object IDs, signed downloads, read-only writes, and disconnect");
  } finally {
    acceptAnyExternalId = false;
    restorePrototype(STSClient.prototype, "send", originalStsSend);
    restorePrototype(S3Client.prototype, "send", originalS3Send);
    for (const [key, value] of originalFederationEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

try {
  const login = await auth.api.signInSocial({
    headers: new Headers({ origin }),
    body: { provider: "google", callbackURL: "/sources", disableRedirect: true },
  });
  const signInUrl = new URL(login.url);
  assert.equal(signInUrl.searchParams.get("client_id"), process.env.AUTH_GOOGLE_ID);
  assert.equal(signInUrl.searchParams.get("redirect_uri"), origin + "/api/auth/callback/google");
  assert.deepEqual(signInUrl.searchParams.get("scope").split(" ").sort(), ["email", "openid", "profile"]);
  assert.notEqual(signInUrl.searchParams.get("access_type"), "offline");
  assert.equal(signInUrl.searchParams.get("include_granted_scopes"), "false");

  const legacyAuth = betterAuth({
    ...auth.options,
    session: { ...auth.options.session, cookieCache: { enabled: true, maxAge: 86_400 } },
  });
  for (const expired of [false, true]) {
    const actor = await newSession();
    const signedHeaders = new Headers({ Cookie: actor.cookie });
    const cached = await legacyAuth.api.getSession({ headers: signedHeaders, returnHeaders: true });
    assert.equal(cached.response?.user.id, actor.user.id);
    const sessionData = cached.headers.getSetCookie().find((cookie) => cookie.includes("session_data="));
    assert.ok(sessionData, "legacy session state should remain cached in the browser");
    if (expired) {
      await database.query(`UPDATE "session" SET "expiresAt" = now() - interval '1 minute' WHERE "userId" = $1`, [actor.user.id]);
    } else {
      await database.query('DELETE FROM "session" WHERE "userId" = $1', [actor.user.id]);
    }
    signedHeaders.set("Cookie", actor.cookie + "; " + sessionData.split(";", 1)[0]);
    assert.equal((await legacyAuth.api.getSession({ headers: signedHeaders }))?.user.id, actor.user.id);
    assert.equal(await auth.api.getSession({ headers: signedHeaders }), null);
  }
  console.log("PASS expired and missing database sessions ignore legacy cookie cache");

  const owner = await newSession();
  const outsider = await newSession();
  assert.deepEqual(await listStorageSources(owner.user.id), []);
  const connect = (actor, origin) => start(request("/api/sources/connect/google", actor, { method: "POST", origin }));
  const cancelled = new URL((await connect(owner)).headers.get("location")).searchParams.get("state");
  assert.match((await callback(request(`/api/sources/connect/google/callback?state=${cancelled}&error=access_denied`, owner)))
    .headers.get("location"), /notice=cancelled/);
  assert.deepEqual(await listStorageSources(owner.user.id), []);
  assert.equal((await connect(owner, "https://other.example")).status, 403);
  assert.equal((await connect(null)).status, 401);

  async function authorize() {
    const location = new URL((await connect(owner)).headers.get("location"));
    assert.equal(location.searchParams.get("client_id"), signInUrl.searchParams.get("client_id"));
    assert.equal(location.searchParams.get("redirect_uri"), origin + "/api/sources/connect/google/callback");
    assert.equal(location.searchParams.get("access_type"), "offline");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.deepEqual(location.searchParams.get("scope").split(" ").sort(), [scope, readScope, "email", "openid"].sort());
    assert.ok(location.searchParams.get("scope").split(" ").includes(readScope));
    challenge = location.searchParams.get("code_challenge");
    const state = location.searchParams.get("state");
    const callbackPath = `/api/sources/connect/google/callback?state=${state}&code=fixture`;
    assert.match((await callback(request(callbackPath, outsider))).headers.get("location"), /notice=invalid-request/);
    const result = await callback(request(callbackPath, owner));
    const sourceId = new URL(result.headers.get("location")).pathname.split("/")[2];
    assert.match(sourceId, /^[a-f0-9-]{36}$/);
    assert.match((await callback(request(callbackPath, owner))).headers.get("location"), /notice=invalid-request/);
    return sourceId;
  }

  const sourceId = await authorize();
  assert.equal(exchanges, 1);
  const pending = await getOwnedSource(owner.user.id, sourceId);
  assert.equal(pending.rootFolderId, null);
  assert.ok(!pending.credential.includes("fixture-storage-refresh-secret"));
  const context = { params: Promise.resolve({ sourceId }) };
  const scoped = `/api/sources/${sourceId}`;
  assert.equal((await folders(request(scoped + "/folders", owner), context)).status, 404);

  const activateSource = (id) => activate(request(`/api/sources/${id}/root`, owner, {
    method: "POST", body: "folderId=vaultRoot", contentType: "application/x-www-form-urlencoded",
  }), { params: Promise.resolve({ sourceId: id }) });
  assert.match((await activateSource(sourceId)).headers.get("location"), new RegExp(sourceId + "/browse/root$"));

  const before = driveCalls;
  assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
  assert.equal(driveCalls, before);
  const listing = await folders(request(scoped + "/folders", owner), context);
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).folders.map(({ id }) => id), ["vaultChild"]);
  const outside = await folders(request(scoped + "/folders?parentId=outside", owner), context);
  assert.equal(outside.status, 404);
  const crumbs = await path(request(scoped + "/path?folderId=vaultChild", owner), context);
  assert.deepEqual((await crumbs.json()).path.map(({ id }) => id), ["vaultRoot", "vaultChild"]);
  const meta = await metadata(request(scoped + "/meta/meta", owner), { params: Promise.resolve({ sourceId, fileId: "meta" }) });
  assert.deepEqual(new Uint8Array(await meta.arrayBuffer()), Uint8Array.of(1, 2, 3));
  const denied = await upload(request(scoped + "/upload/meta", owner, {
    method: "POST", contentType: "application/json", body: JSON.stringify({ folderId: "outside", encryptedMetaSize: 3 }),
  }), { params: Promise.resolve({ sourceId, action: "meta" }) });
  assert.equal(denied.status, 404);

  const uploadControl = (action, body, method = "POST") => (method === "DELETE" ? cleanup : upload)(
    request(scoped + "/upload/" + action, owner, { method, contentType: "application/json", body: JSON.stringify(body) }),
    { params: Promise.resolve({ sourceId, action }) },
  );
  const begin = await uploadControl("meta", { folderId: "vaultChild", encryptedMetaSize: 3, opaqueId: "200" });
  assert.equal(begin.status, 200);
  const { metaFile: { id: uploadedMeta }, sessionUrl } = await begin.json();
  assert.equal(new URL(sessionUrl).searchParams.get("upload_id"), "fixture-session");
  assert.deepEqual(drive.get(uploadedMeta).parents, ["vaultChild"]);
  assert.equal((await uploadControl("meta-complete", { metaFileId: uploadedMeta })).status, 409);
  drive.get(uploadedMeta).size = "3"; // Simulate Drive committing the browser's metadata PUT.
  assert.equal((await uploadControl("meta-complete", { metaFileId: uploadedMeta })).status, 200);
  const sessionResponse = await uploadControl("session", { metaFileId: uploadedMeta, encryptedSize: 1024 });
  assert.equal(sessionResponse.status, 200);
  const { payloadFileId, finalizationRequired } = await sessionResponse.json();
  assert.equal(finalizationRequired, false);
  assert.deepEqual(drive.get(payloadFileId).parents, ["vaultChild"]);
  assert.equal((await uploadControl("cleanup", { metaFileId: uploadedMeta }, "DELETE")).status, 204);
  assert.equal(drive.has(uploadedMeta), false);
  assert.equal(drive.has(payloadFileId), false);
  assert.equal((await uploadControl("cleanup", { metaFileId: uploadedMeta }, "DELETE")).status, 204);

  const openRead = () => payload(request(scoped + "/payload/meta", owner, { method: "POST" }),
    { params: Promise.resolve({ sourceId, metaFileId: "meta" }) });
  drive.get("meta").parents = ["outside"];
  assert.equal((await openRead()).status, 404);
  assert.equal(downloadSessions, 0);
  drive.get("meta").parents = ["vaultChild"];
  assert.equal((await (await openRead()).json()).accessToken, "read-only-token");
  incorrectReadScope = true;
  assert.equal((await openRead()).status, 502);
  incorrectReadScope = false;

  const reconnectId = await authorize();
  assert.notEqual(reconnectId, sourceId);
  assert.match((await activateSource(reconnectId)).headers.get("location"), new RegExp(sourceId + "/browse/root$"));
  assert.equal(await getOwnedSource(owner.user.id, reconnectId), null);
  assert.equal((await (await openRead()).json()).accessToken, "read-only-token");

  const removed = await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context);
  assert.equal(removed.status, 303);
  assert.equal((await openRead()).status, 404);
  console.log("PASS identity-only login, manual Drive OAuth, state ownership/replay, encrypted grants, source isolation, direct upload setup and cleanup, scoped download authorization, reconnect, and disconnect");

  await testS3Pilot(owner, outsider);
} finally {
  globalThis.fetch = originalFetch;
  for (const id of users) await (await auth.$context).internalAdapter.deleteUser(id);
  await database.end();
}
