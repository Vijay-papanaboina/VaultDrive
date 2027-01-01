import assert from "node:assert/strict";
import { mock } from "node:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListPartsCommand, PutObjectCommand, S3Client,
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
const { POST: metadataBatch } = await import("../app/api/sources/[sourceId]/meta/batch/route.ts");
const { fetchMetaBatch } = await import("../lib/drive-client.ts");
const { decryptMetadataBatch } = await import("../lib/metadata-batch.ts");
const { EncryptedMetaCache } = await import("../lib/encrypted-meta-cache.ts");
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
  const id = url.pathname.split("/")[url.pathname.startsWith("/upload/") ? 5 : 4];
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
  if (!id && init.method === "POST" && url.searchParams.get("uploadType") === "multipart") {
    const parts = init.body.split("\r\n\r\n");
    const fields = JSON.parse(parts[1].split("\r\n")[0]);
    const created = { ...fields, id: randomUUID(), trashed: false, bytes: new TextEncoder().encode(parts[2].split("\r\n")[0]) };
    drive.set(created.id, created);
    return Response.json({ id: created.id });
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
  if (init.method === "PATCH" && url.searchParams.get("uploadType") === "media") {
    assert.equal(init.headers.Authorization, "Bearer write-token");
    drive.get(id).bytes = new Uint8Array(init.body);
    return Response.json({ id });
  }
  if (init.method === "PATCH") {
    const changes = JSON.parse(init.body);
    Object.assign(drive.get(id), changes);
    return Response.json(drive.get(id));
  }
  if (init.method === "DELETE") {
    drive.delete(id);
    return new Response(null, { status: 204 });
  }
  if (url.searchParams.get("alt") === "media" && drive.get(id).bytes) return new Response(drive.get(id).bytes);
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

async function testDropbox(owner, outsider) {
  const { POST: connect } = await import("../app/api/sources/connect/dropbox/route.ts");
  const { GET: confirm } = await import("../app/api/sources/connect/dropbox/callback/route.ts");
  const { directDropboxUpload, dropboxUploadUrl } = await import("../lib/dropbox-upload.ts");
  const { DROPBOX_CHUNK_BYTES, dropboxDownloadUrl } = await import("../lib/dropbox-transfer.ts");
  const { createDirectPayloadSource } = await import("../lib/direct-payload-source.ts");
  const previous = globalThis.fetch;
  process.env.STORAGE_DROPBOX_ID = "fixture-app";
  process.env.STORAGE_DROPBOX_SECRET = "fixture-secret";
  const files = new Map();
  const sessions = new Map();
  const date = "2026-01-01T00:00:00Z";
  const add = (id, path, size) => {
    const item = { id: "id:" + id, name: path.split("/").at(-1), path_lower: path,
      ...(size === undefined ? { ".tag": "folder" } : { ".tag": "file", size, rev: randomUUID(), server_modified: date }) };
    files.set(item.id, item);
    return item;
  };
  add("vault", "/vault");
  add("child", "/vault/child");
  add("outside", "/vault-other");
  add("foreign", "/vault-other/99.meta", 4);
  add("other", "/vault/report.docx.meta", 4);
  const lookup = path => [...files.values()].find(item => item.id === path || item.path_lower === path || "rev:" + item.rev === path);
  const missing = () => Response.json({ error: { ".tag": "path", path: { ".tag": "not_found" } } }, { status: 409 });
  let challenge;
  let lostReply = false;
  let failPublish = false;
  let sourceId;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input, origin);
    const headers = new Headers(init.headers);
    if (url.origin === origin) {
      const chunk = request(url, owner, { method: "POST", body: init.body, contentType: headers.get("Content-Type") });
      chunk.headers.set("Content-Range", headers.get("Content-Range"));
      return upload(chunk, { params: Promise.resolve({ sourceId, action: "chunk" }) });
    }
    if (url.pathname === "/oauth2/token") {
      const token = { token_type: "bearer", expires_in: 14400, access_token: "dropbox-access" };
      if (init.body.get("grant_type") === "refresh_token") {
        assert.equal(init.body.get("refresh_token"), "dropbox-refresh");
        return Response.json(token);
      }
      assert.equal(createHash("sha256").update(init.body.get("code_verifier")).digest("base64url"), challenge);
      return Response.json({ ...token, account_id: "dbid:fixture", refresh_token: "dropbox-refresh",
        scope: "files.metadata.read files.content.read files.content.write" });
    }
    if (url.hostname === "uc123.dl.dropboxusercontent.com") {
      assert.equal(headers.has("Authorization"), false);
      assert.equal(headers.get("Range"), "bytes=0-3");
      return new Response(new Uint8Array(4), { status: 206, headers: { "Content-Length": "4" } });
    }
    assert.ok(["api.dropboxapi.com", "content.dropboxapi.com"].includes(url.hostname));
    assert.equal(headers.get("Authorization"), "Bearer dropbox-access");
    const arg = JSON.parse(headers.get("Dropbox-API-Arg") ?? init.body);
    const endpoint = url.pathname.slice("/2/files/".length);
    const item = lookup(arg.path);
    if (endpoint === "get_metadata") return item ? Response.json(item) : missing();
    if (endpoint === "list_folder") return Response.json({ entries: [], has_more: true, cursor: arg.path });
    if (endpoint === "list_folder/continue") return Response.json({ entries: [...files.values()].filter(
      x => x.path_lower.slice(0, x.path_lower.lastIndexOf("/")) === arg.cursor), has_more: false });
    if (endpoint === "upload_session/start") {
      const id = randomUUID();
      sessions.set(id, 0);
      return Response.json({ session_id: id });
    }
    if (endpoint === "upload_session/append_v2") {
      const { offset, session_id } = arg.cursor;
      const actual = sessions.get(session_id);
      if (offset !== actual) return Response.json({ error: { ".tag": "incorrect_offset", incorrect_offset: { correct_offset: actual } } }, { status: 409 });
      sessions.set(session_id, actual + init.body.byteLength);
      if (lostReply) {
        lostReply = false;
        throw new TypeError("Connection lost");
      }
      return Response.json(null);
    }
    if (endpoint === "upload_session/finish") {
      const size = sessions.get(arg.cursor.session_id);
      assert.equal(size, arg.cursor.offset);
      assert.equal(arg.commit.mode, "add");
      assert.equal(arg.commit.autorename, false);
      assert.equal(lookup(arg.commit.path), undefined);
      return Response.json(add(randomUUID(), arg.commit.path, size));
    }
    if (endpoint === "move_v2") {
      if (failPublish && arg.to_path.endsWith(".meta")) return new Response(null, { status: 503 });
      const file = lookup(arg.from_path);
      file.name = arg.to_path.split("/").at(-1);
      file.path_lower = arg.to_path;
      return Response.json({ metadata: file });
    }
    if (endpoint === "get_temporary_link") return Response.json({ metadata: item, link: "https://uc123.dl.dropboxusercontent.com/cd/0/get/fixture" });
    if (endpoint === "download" && headers.has("Range")) {
      assert.equal(headers.get("Range"), "bytes=0-3");
      return new Response(new Uint8Array(4), { status: 206, headers: { "Content-Range": "bytes 0-3/" + item.size } });
    }
    if (endpoint === "download") return new Response(new Uint8Array(item.size));
    if (endpoint === "upload") {
      assert.equal(arg.mode.update, item.rev);
      item.rev = randomUUID();
      return Response.json(item);
    }
    if (endpoint === "delete_v2") {
      assert.equal(arg.parent_rev, item.rev);
      files.delete(item.id);
      return Response.json({ metadata: item });
    }
    throw new Error("Unexpected Dropbox API call");
  };
  try {
    const authUrl = new URL((await connect(request("/api/sources/connect/dropbox", owner, { method: "POST" }))).headers.get("location"));
    assert.equal(authUrl.searchParams.get("token_access_type"), "offline");
    challenge = authUrl.searchParams.get("code_challenge");
    const callbackPath = "/api/sources/connect/dropbox/callback?code=fixture&state=" + authUrl.searchParams.get("state");
    assert.match((await confirm(request(callbackPath, outsider))).headers.get("location"), /invalid-request/);
    const result = await confirm(request(callbackPath, owner));
    sourceId = new URL(result.headers.get("location")).pathname.split("/")[2];
    assert.match((await confirm(request(callbackPath, owner))).headers.get("location"), /invalid-request/);
    const pending = await getOwnedSource(owner.user.id, sourceId);
    assert.equal(pending.provider, "dropbox");
    assert.ok(!pending.credential.includes("dropbox-refresh"));
    const scoped = "/api/sources/" + sourceId;
    const context = { params: Promise.resolve({ sourceId }) };
    const post = { method: "POST", contentType: "application/x-www-form-urlencoded", body: "folderId=vault" };
    assert.equal((await activate(request(scoped + "/root", owner, post), context)).status, 303);
    assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
    assert.equal((await folders(request(scoped + "/folders?parentId=outside", owner), context)).status, 404);
    assert.equal((await (await folders(request(scoped + "/folders", owner), context)).json()).folders[0].id, "child");
    const fileContext = fileId => ({ params: Promise.resolve({ sourceId, fileId }) });
    for (const id of ["foreign", "other"]) {
      assert.equal((await metadata(request(scoped + "/meta", owner), fileContext(id))).status, 404);
    }
    const control = (action, body, actor = owner) => upload(request(scoped + "/upload/" + action, actor, {
      method: "POST", contentType: "application/json", body: JSON.stringify(body),
    }), { params: Promise.resolve({ sourceId, action }) });
    const begin = () => control("meta", { folderId: "root", encryptedMetaSize: 4, opaqueId: "123" });
    const meta = await (await begin()).json();
    const metaFileId = meta.metaFile.id;
    assert.equal((await begin()).status, 409);
    assert.equal((await control("meta-complete", { metaFileId }, outsider)).status, 404);
    const signal = AbortSignal.timeout(30_000);
    assert.throws(() => dropboxUploadUrl("https://example.com", sourceId, metaFileId, "meta"));
    assert.throws(() => dropboxDownloadUrl("https://dl.dropboxusercontent.com.example.com/fixture"));
    assert.equal((await directDropboxUpload(meta.sessionUrl, "bytes 0-3/4", new ArrayBuffer(4), signal)).status, 200);
    assert.equal((await control("meta-complete", { metaFileId })).status, 200);
    const size = DROPBOX_CHUNK_BYTES + 4;
    const session = await (await control("session", { metaFileId, encryptedSize: size })).json();
    const chunk = () => directDropboxUpload(session.sessionUrl, "bytes 0-" + (size - 5) + "/" + size, new ArrayBuffer(size - 4), signal);
    lostReply = true;
    assert.equal((await chunk()).status, 500);
    assert.equal((await chunk()).status, 308);
    const status = await directDropboxUpload(session.sessionUrl, "bytes */" + size, undefined, signal);
    assert.equal(status.headers.get("Range"), "bytes=0-" + (size - 5));
    assert.equal((await directDropboxUpload(session.sessionUrl, "bytes " + (size - 4) + "-" + (size - 1) + "/" + size, new ArrayBuffer(4), signal)).status, 200);
    const complete = () => control("complete", { metaFileId, payloadFileId: session.payloadFileId });
    failPublish = true;
    assert.equal((await complete()).status, 502);
    assert.deepEqual((await (await metadataList(request(scoped + "/meta", owner), context)).json()).files, []);
    failPublish = false;
    const { file } = await (await complete()).json();
    assert.equal(file.name, "123.meta");
    assert.equal((await complete()).status, 200);
    const read = await payload(request(scoped + "/payload", owner, { method: "POST" }), { params: Promise.resolve({ sourceId, metaFileId: file.id }) });
    const link = await read.json();
    assert.equal(link.transport, "dropbox");
    assert.equal(link.accessToken, undefined);
    const source = createDirectPayloadSource(file.id, {
      sessionUrl: scoped + "/payload/" + file.id,
      fetchImpl: (input, init) => String(input).startsWith("/api/") ? Response.json(link) : fetch(input, init),
    });
    assert.equal((await source.fetch({ start: 0, end: 3 })).status, 206);
    source.close();
    const fallback = createDirectPayloadSource(file.id, {
      sessionUrl: scoped + "/payload/" + file.id,
      fetchImpl: (input, init) => {
        if (!String(input).startsWith("/api/")) throw new TypeError("Blocked by CORS");
        const req = request(input, owner, { method: "POST" });
        for (const [key, value] of new Headers(init.headers)) req.headers.set(key, value);
        return payload(req, { params: Promise.resolve({ sourceId, metaFileId: file.id }) });
      },
    });
    assert.equal((await fallback.fetch({ start: 0, end: 3 })).status, 206);
    lookup("/vault/123").rev = randomUUID();
    await assert.rejects(fallback.fetch({ start: 0, end: 3 }), /HTTP 409/);
    fallback.close();
    assert.equal((await metadata(request(scoped + "/meta", owner), fileContext(file.id))).status, 200);
    const edit = () => {
      const req = request(scoped + "/meta", owner, { method: "PUT", contentType: "application/octet-stream", body: new Uint8Array(4) });
      req.headers.set("If-Unmodified-Since", date);
      req.headers.set("X-VaultDrive-Revision", file.revision);
      return updateMetadata(req, fileContext(file.id));
    };
    const saved = await edit();
    assert.equal(saved.status, 200);
    const updated = (await saved.json()).file;
    assert.equal(updated.modifiedTime, file.modifiedTime);
    assert.notEqual(updated.revision, file.revision);
    assert.equal((await edit()).status, 409);
    const trash = revision => trashMetadata(request(scoped + "/meta", owner, { method: "DELETE", contentType: "application/json",
      body: JSON.stringify({ expectedMetaName: file.name, expectedModifiedTime: date, expectedRevision: revision }) }), fileContext(file.id));
    assert.equal((await trash(file.revision)).status, 409);
    assert.ok(lookup("/vault/123"));
    assert.equal((await trash(updated.revision)).status, 200);
    assert.equal(lookup("/vault/123"), undefined);
    const abandoned = await (await begin()).json();
    await directDropboxUpload(abandoned.sessionUrl, "bytes 0-3/4", new ArrayBuffer(4), signal);
    assert.equal((await control("meta-complete", { metaFileId: abandoned.metaFile.id })).status, 200);
    const staged = "/vault/vaultdrive-" + abandoned.metaFile.id + "-meta.uploading";
    assert.ok(lookup(staged));
    await database.query("UPDATE storage_dropbox_uploads SET created_at = now() - interval '8 days' WHERE id = $1", [abandoned.metaFile.id]);
    const cancel = await (await begin()).json();
    assert.notEqual(cancel.metaFile.id, abandoned.metaFile.id);
    assert.equal(lookup(staged), undefined);
    assert.equal((await control("meta-complete", { metaFileId: abandoned.metaFile.id })).status, 409);
    assert.equal((await cleanup(request(scoped + "/upload/cleanup", owner, { method: "DELETE", contentType: "application/json",
      body: JSON.stringify({ metaFileId: cancel.metaFile.id }) }), { params: Promise.resolve({ sourceId, action: "cleanup" }) })).status, 204);
    assert.equal((await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context)).status, 303);
    console.log("PASS Dropbox PKCE, source isolation, pagination, encrypted chunk recovery, publication, reads, revision checks, expiry and cancellation");
  } finally {
    globalThis.fetch = previous;
  }
}

async function testOneDrive(owner, outsider) {
  const { POST: connect } = await import("../app/api/sources/connect/onedrive/route.ts");
  const { GET: confirm } = await import("../app/api/sources/connect/onedrive/callback/route.ts");
  const { directOneDriveUpload, ONE_DRIVE_CHUNK_BYTES } = await import("../lib/direct-onedrive-upload.ts");
  const { createDirectPayloadSource } = await import("../lib/direct-payload-source.ts");
  const { encodeId } = await import("../lib/storage/server/onedrive-graph.ts");
  const previous = globalThis.fetch;
  process.env.STORAGE_MICROSOFT_ID = "fixture-app";
  process.env.STORAGE_MICROSOFT_SECRET = "fixture-secret";
  const items = new Map();
  const sessions = new Map();
  const date = "2026-01-01T00:00:00Z";
  const driveId = "fixture-drive";
  const add = (id, name, parent, size) => {
    const item = {
      id, name, size: size ?? 0, parentReference: { driveId, id: parent }, lastModifiedDateTime: date,
      eTag: '"revision-1"', ...(size ? { file: {}, "@microsoft.graph.downloadUrl": "https://a.files.1drv.com/" + id } : { folder: {} }),
    };
    items.set(id, item);
    return item;
  };
  add("root!1", "OneDrive", undefined);
  add("root!2", "Vault", "root!1");
  add("root!3", "Outside", "root!1");
  add("root!4", "88.meta", "root!3", 4);
  add("root!5", "report.docx", "root!2", 4);
  add("root!6", "report.docx.meta", "root!2", 4);
  const missing = () => new Response(null, { status: 404 });
  let challenge;
  let failPublish = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    if (url.hostname === "login.microsoftonline.com") {
      const form = init.body;
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), challenge);
      } else assert.equal(form.get("refresh_token"), "microsoft-refresh");
      return Response.json({ token_type: "Bearer", scope: "Files.ReadWrite", expires_in: 3600,
        access_token: "microsoft-access", refresh_token: "microsoft-refresh" });
    }
    if (url.hostname === "a.files.1drv.com") {
      assert.equal(headers.has("Authorization"), false);
      const item = items.get(url.pathname.slice(1));
      const range = headers.get("Range");
      if (range) return new Response(new Uint8Array(4), { status: 206, headers: { "Content-Length": "4", "Content-Range": "bytes 0-3/" + item.size } });
      return new Response(new Uint8Array(item.size));
    }
    if (url.hostname === "a.up.1drv.com") {
      assert.equal(headers.has("Authorization"), false);
      const stage = sessions.get(url.href);
      if (!stage) return missing();
      if (init.method === "GET") return Response.json({ nextExpectedRanges: [stage.offset + "-"] });
      const [, start, end, size] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers.get("Content-Range"));
      assert.equal(Number(start), stage.offset);
      stage.offset = Number(end) + 1;
      if (stage.offset < Number(size)) return Response.json({ nextExpectedRanges: [stage.offset + "-"] }, { status: 202 });
      sessions.delete(url.href);
      return Response.json(add(randomUUID(), stage.name, stage.parent, Number(size)), { status: 201 });
    }
    assert.equal(url.hostname, "graph.microsoft.com");
    assert.equal(headers.get("Authorization"), "Bearer microsoft-access");
    const path = decodeURIComponent(url.pathname).slice("/v1.0/me/drive".length);
    if (!path) return Response.json({ id: driveId, owner: { user: { displayName: "Fixture" } } });
    const [, id, suffix] = /^\/items\/([^/:]+)(.*)$/.exec(path) ?? ["", "root!1", ""];
    const item = items.get(id);
    if (!item) return missing();
    const children = [...items.values()].filter(x => x.parentReference.id === id);
    if (suffix === "/children") return Response.json({ value: children });
    if (suffix.endsWith(":/createUploadSession")) {
      const name = JSON.parse(init.body).item.name;
      const uploadUrl = "https://a.up.1drv.com/up/" + randomUUID();
      sessions.set(uploadUrl, { name, parent: id, offset: 0 });
      return Response.json({ uploadUrl });
    }
    if (suffix.startsWith(":/")) {
      const child = children.find(child => child.name === suffix.slice(2));
      return child ? Response.json(child) : missing();
    }
    if (init.method === "PATCH" || init.method === "PUT" || init.method === "DELETE") {
      assert.equal(headers.get("If-Match"), item.eTag);
      if (init.method === "DELETE") {
        items.delete(id);
        return new Response(null, { status: 204 });
      }
      if (init.method === "PATCH") {
        const { name } = JSON.parse(init.body);
        if (failPublish && name.endsWith(".meta")) return new Response(null, { status: 503 });
        item.name = name;
      }
      item.eTag = '"revision-2"';
    }
    return Response.json(item);
  };
  try {
    const begin = await connect(request("/api/sources/connect/onedrive", owner, { method: "POST" }));
    const authUrl = new URL(begin.headers.get("location"));
    assert.equal(authUrl.searchParams.get("scope"), "offline_access Files.ReadWrite");
    challenge = authUrl.searchParams.get("code_challenge");
    const redirect = "/api/sources/connect/onedrive/callback?code=fixture&state=" + authUrl.searchParams.get("state");
    assert.match((await confirm(request(redirect, outsider))).headers.get("location"), /invalid-request/);
    const result = await confirm(request(redirect, owner));
    const sourceId = new URL(result.headers.get("location")).pathname.split("/")[2];
    assert.match((await confirm(request(redirect, owner))).headers.get("location"), /invalid-request/);
    const pending = await getOwnedSource(owner.user.id, sourceId);
    assert.equal(pending.provider, "onedrive");
    assert.ok(!pending.credential.includes("microsoft-refresh"));
    const scoped = "/api/sources/" + sourceId;
    const context = { params: Promise.resolve({ sourceId }) };
    const post = { method: "POST", contentType: "application/x-www-form-urlencoded", body: "folderId=" + encodeId("root!2") };
    assert.equal((await activate(request(scoped + "/root", owner, post), context)).status, 303);
    assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
    assert.equal((await folders(request(scoped + "/folders?parentId=" + encodeId("root!3"), owner), context)).status, 404);
    const fileContext = fileId => ({ params: Promise.resolve({ sourceId, fileId }) });
    assert.equal((await metadata(request(scoped + "/meta", owner), fileContext(encodeId("root!4")))).status, 404);
    const unrelated = request(scoped + "/meta", owner, { method: "DELETE", contentType: "application/json",
      body: JSON.stringify({ expectedMetaName: "report.docx.meta", expectedModifiedTime: date }) });
    assert.equal((await trashMetadata(unrelated, fileContext(encodeId("root!6")))).status, 404);
    assert.ok(items.has("root!5") && items.has("root!6"));
    const control = (action, body) => upload(request(scoped + "/upload/" + action, owner, {
      method: "POST", contentType: "application/json", body: JSON.stringify(body),
    }), { params: Promise.resolve({ sourceId, action }) });
    const meta = await (await control("meta", { folderId: "root", encryptedMetaSize: 4, opaqueId: "123" })).json();
    const metaFileId = meta.metaFile.id;
    const signal = AbortSignal.timeout(10_000);
    assert.equal((await directOneDriveUpload(meta.sessionUrl, "bytes 0-3/4", new ArrayBuffer(4), signal)).status, 201);
    assert.equal((await control("meta-complete", { metaFileId })).status, 200);
    const size = ONE_DRIVE_CHUNK_BYTES + 4;
    const session = await (await control("session", { metaFileId, encryptedSize: size })).json();
    const chunk = await directOneDriveUpload(session.sessionUrl, "bytes 0-" + (size - 5) + "/" + size, new ArrayBuffer(size - 4), signal);
    assert.equal(chunk.status, 308);
    const status = await directOneDriveUpload(session.sessionUrl, "bytes */" + size, undefined, signal);
    assert.equal(status.headers.get("Range"), chunk.headers.get("Range"));
    assert.equal((await directOneDriveUpload(session.sessionUrl, "bytes " + (size - 4) + "-" + (size - 1) + "/" + size, new ArrayBuffer(4), signal)).status, 201);
    assert.equal((await (await control("status", { metaFileId })).json()).offset, size);
    const complete = () => control("complete", { metaFileId, payloadFileId: session.payloadFileId });
    failPublish = true;
    assert.equal((await complete()).status, 502);
    assert.deepEqual((await (await metadataList(request(scoped + "/meta", owner), context)).json()).files, []);
    failPublish = false;
    const { file } = await (await complete()).json();
    assert.equal(file.name, "123.meta");
    assert.equal((await complete()).status, 200);
    assert.equal((await control("meta", { folderId: "root", encryptedMetaSize: 4, opaqueId: "123" })).status, 409);
    const read = await payload(request(scoped + "/payload", owner, { method: "POST" }), { params: Promise.resolve({ sourceId, metaFileId: file.id }) });
    const link = await read.json();
    assert.equal(link.transport, "onedrive");
    assert.equal(link.accessToken, undefined);
    const source = createDirectPayloadSource(file.id, {
      sessionUrl: scoped + "/payload/" + file.id,
      fetchImpl: (input, init) => String(input).startsWith("/api/") ? Response.json(link) : fetch(input, init),
    });
    assert.equal((await source.fetch({ start: 0, end: 3 })).status, 206);
    source.close();
    const metaResponse = await metadata(request(scoped + "/meta", owner), fileContext(file.id));
    assert.equal((await metaResponse.arrayBuffer()).byteLength, 4);
    const edit = request(scoped + "/meta", owner, { method: "PUT", contentType: "application/octet-stream", body: new Uint8Array(4) });
    edit.headers.set("If-Unmodified-Since", date);
    assert.equal((await updateMetadata(edit, fileContext(file.id))).status, 200);
    const trash = request(scoped + "/meta", owner, { method: "DELETE", contentType: "application/json",
      body: JSON.stringify({ expectedMetaName: file.name, expectedModifiedTime: date }) });
    assert.equal((await trashMetadata(trash, fileContext(file.id))).status, 200);
    assert.equal((await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context)).status, 303);
    console.log("PASS OneDrive OAuth, folder isolation, resumable transfers, recovery, metadata edits, recycle bin and disconnect");
  } finally {
    globalThis.fetch = previous;
  }
}

async function testObjectDeletion(owner, sourceId, fileId, modifiedTime, revision, enable) {
  const remove = (expectedRevision) => trashMetadata(request("/api/sources/" + sourceId + "/meta/" + fileId, owner, {
    method: "DELETE", contentType: "application/json",
    body: JSON.stringify({ expectedMetaName: "100.meta", expectedModifiedTime: modifiedTime, expectedRevision }),
  }), { params: Promise.resolve({ sourceId, fileId }) });
  assert.equal((await remove(revision)).status, 405);
  assert.equal((await enable()).status, 303);
  assert.equal((await remove("stale")).status, 409);
  assert.equal((await remove(undefined)).status, 409);
  const result = await remove(revision);
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal((await result.json()).metaFileId, fileId);
  console.log("PASS object deletion permission, stale revision and conditional pair removal");
}

async function testAzure(owner, outsider) {
  const { BlobClient, BlobServiceClient, BlockBlobClient, ContainerClient } = await import("@azure/storage-blob");
  const { POST: startAzure } = await import("../app/api/sources/connect/azure/route.ts");
  const { POST: activateAzure } = await import("../app/api/sources/[sourceId]/azure/route.ts");
  const { directAzureBlockUpload } = await import("../lib/direct-azure-upload.ts");
  const { createDirectPayloadSource } = await import("../lib/direct-payload-source.ts");
  const { azureAudience } = await import("../lib/storage/azure-setup.ts");
  const { Readable } = await import("node:stream");
  const tenantId = randomUUID();
  const clientId = randomUUID();
  const storage = "https://vaultfixture.blob.core.windows.net";
  const root = "vault/";
  const blobs = new Map();
  const blocks = new Map();
  const uploads = [];
  const methods = new Set(["GET"]);
  const restores = [];
  const fetchBefore = globalThis.fetch;
  const env = {
    VERCEL: "1", VERCEL_OIDC_TOKEN: "eyJhbGciOiJSUzI1NiJ9." +
      Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7200 })).toString("base64url") + ".fixture",
    VAULTDRIVE_AZURE_VERCEL_TEAM: "fixture-team", VAULTDRIVE_AZURE_VERCEL_PROJECT: "fixture-project",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let sourceId;
  let exchanges = 0;
  const forbidden = () => Object.assign(new Error("Forbidden"), { statusCode: 403 });
  const missing = () => Object.assign(new Error("Not found"), { statusCode: 404 });
  const collision = () => Object.assign(new Error("Precondition failed"), { statusCode: 412 });
  let number = 0;
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const save = (name, contentLength, metadata = {}, extras = {}) => {
    const value = { contentLength, metadata, etag: `"0x${++number}"`, lastModified: new Date(), ...extras };
    blobs.set(name, value);
    return value;
  };
  save(root + "nested/100.meta", 4);
  save(root + "nested/100", 4);
  let writes = false;

  function mock(klass, key, implementation) {
    const prior = klass.prototype[key];
    restores.push(() => { klass.prototype[key] = prior; });
    klass.prototype[key] = implementation;
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    if (url.href === "https://oidc.vercel.com/~token") {
      const body = JSON.parse(init.body);
      assert.equal(body.token, env.VERCEL_OIDC_TOKEN);
      assert.equal(body.aud, azureAudience(sourceId));
      exchanges++;
      return Response.json({ token: "source-specific-azure-assertion", expiry: Math.floor(Date.now() / 1000) + 60 });
    }
    if (url.href === `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`) {
      assert.equal(init.body.get("client_assertion"), "source-specific-azure-assertion");
      assert.equal(init.body.get("client_id"), clientId);
      assert.equal(init.body.get("scope"), "https://storage.azure.com/.default");
      assert.equal(init.body.has("client_secret"), false);
      return Response.json({ access_token: "azure-fixture-access", expires_in: 1200 });
    }
    assert.equal(url.origin, storage);
    if (init.method === "OPTIONS") {
      assert.equal(headers.get("origin"), origin);
      const method = headers.get("access-control-request-method");
      if (!methods.has(method)) return new Response(null, { status: 403 });
      return new Response(null, { headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": method,
        "Access-Control-Allow-Headers": headers.get("access-control-request-headers"),
      } });
    }
    assert.equal(headers.get("authorization"), null);
    assert.equal(url.searchParams.get("sr"), "b");
    assert.equal(url.searchParams.get("spr"), "https");
    if (init.method === "PUT") {
      assert.equal(url.searchParams.get("comp"), "block");
      assert.equal(url.searchParams.get("sp"), "w");
      const key = decodeURIComponent(url.pathname.slice("/private-vault/".length));
      assert.match(key, /^vault\/\.vaultdrive-azure-staging\/[a-f0-9-]+\.(meta|payload)\.pending$/);
      const list = blocks.get(key) ?? new Map();
      list.set(url.searchParams.get("blockid"), init.body.byteLength);
      blocks.set(key, list);
      return new Response(null, { status: 201 });
    }
    assert.equal(url.pathname, "/private-vault/vault/nested/100");
    assert.equal(url.searchParams.get("sp"), "r");
    assert.equal(headers.get("if-match"), blobs.get(root + "nested/100").etag);
    assert.equal(headers.get("range"), "bytes=1-2");
    return new Response(bytes.slice(1, 3), { status: 206, headers: { "Content-Length": "2", "Content-Range": "bytes 1-2/4" } });
  };

  mock(BlobServiceClient, "getUserDelegationKey", async function (start, expires) {
    assert.equal(this.url, storage + "/");
    assert.equal((await this.credential.getToken()).token, "azure-fixture-access");
    return {
      signedObjectId: randomUUID(), signedTenantId: tenantId, signedStartsOn: start, signedExpiresOn: expires,
      signedService: "b", signedVersion: "2023-11-03", value: Buffer.alloc(32, 9).toString("base64"),
    };
  });
  mock(ContainerClient, "listBlobsByHierarchy", function (delimiter, options) {
    assert.equal(this.containerName, "private-vault");
    assert.equal(delimiter, "/");
    assert.ok(options.prefix.startsWith(root));
    return {
      async *byPage() {
        yield { segment: {
          blobPrefixes: options.prefix === root ? [{ name: root + "nested/" }, { name: root + ".vaultdrive-azure-staging/" }] : [],
          blobItems: [...blobs].filter(([name]) => name.startsWith(options.prefix) && !name.slice(options.prefix.length).includes("/"))
            .map(([name, properties]) => ({ name, properties })),
        } };
      },
    };
  });
  mock(BlobClient, "getProperties", async function () {
    const blob = blobs.get(this.name);
    if (!blob) throw missing();
    return blob;
  });
  mock(BlobClient, "download", async function (offset, count, options) {
    assert.equal(this.name, root + "nested/100.meta");
    assert.equal(offset, 0);
    assert.equal(count, 4);
    assert.equal(options.conditions.ifMatch, blobs.get(this.name).etag);
    return { readableStreamBody: Readable.from([bytes]) };
  });
  mock(BlockBlobClient, "upload", async function (_body, length, options) {
    if (!writes) throw forbidden();
    assert.equal(options.conditions.ifNoneMatch, "*");
    assert.match(this.name, /^vault\/\.vaultdrive-azure-staging\//);
    return save(this.name, length);
  });
  mock(BlockBlobClient, "getBlockList", async function () {
    const staged = blocks.get(this.name);
    if (!staged) throw missing();
    return { uncommittedBlocks: [...staged].reverse().map(([name, size]) => ({ name, size })) };
  });
  mock(BlockBlobClient, "commitBlockList", async function (ids, options) {
    assert.equal(options.conditions.ifNoneMatch, "*");
    if (blobs.has(this.name)) throw collision();
    const staged = blocks.get(this.name);
    assert.deepEqual(ids, [...staged.keys()]);
    blocks.delete(this.name);
    return save(this.name, ids.reduce((size, id) => size + staged.get(id), 0), options.metadata);
  });

  const copy = (destination, value, options, asyncCopy) => {
    const source = new URL(value);
    assert.equal(source.search, "", "copy source URLs must contain no signed capability");
    assert.equal(options.sourceAuthorization?.value, asyncCopy ? undefined : "azure-fixture-access");
    const staged = blobs.get(decodeURIComponent(source.pathname.slice("/private-vault/".length)));
    assert.equal(options.sourceConditions.ifMatch, staged.etag);
    assert.equal(options.conditions.ifNoneMatch, "*");
    if (blobs.has(destination)) throw collision();
    uploads.push(destination);
    return save(destination, staged.contentLength, options.metadata, asyncCopy ? { copyStatus: "success" } : {});
  };
  mock(BlobClient, "beginCopyFromURL", async function (source, options) {
    copy(this.name, source, options, true);
  });
  mock(BlockBlobClient, "syncUploadFromURL", async function (source, options) {
    return copy(this.name, source, options, false);
  });
  mock(BlobClient, "delete", async function (options) {
    const blob = blobs.get(this.name);
    assert.equal(options.conditions.ifMatch, blob.etag);
    blobs.delete(this.name);
  });
  mock(BlobClient, "deleteIfExists", async function () {
    blobs.delete(this.name);
    blocks.delete(this.name);
  });

  try {
    const started = await startAzure(request("/api/sources/connect/azure", owner, { method: "POST" }));
    assert.equal(started.status, 303);
    sourceId = new URL(started.headers.get("location")).pathname.split("/")[2];
    const scoped = "/api/sources/" + sourceId;
    const args = { params: Promise.resolve({ sourceId }) };
    const setup = (user, enable = false, allowDeletes = false) => activateAzure(request(scoped + "/azure", user, {
      method: "POST", contentType: "application/x-www-form-urlencoded",
      body: new URLSearchParams({ tenantId, clientId, account: "vaultfixture", container: "private-vault", prefix: "vault",
        ...(enable ? { allowUploads: "on" } : {}), ...(allowDeletes ? { allowDeletes: "on" } : {}) }).toString(),
    }), args);
    assert.equal((await setup(outsider)).status, 404);
    assert.equal(exchanges, 0);
    assert.match((await setup(owner)).headers.get("location"), /\/browse\/root$/);
    assert.equal(exchanges, 1);
    assert.equal((await getOwnedSource(owner.user.id, sourceId)).credential, null);
    assert.equal((await folders(request(scoped + "/folders", outsider), args)).status, 404);
    const folderId = "az_" + Buffer.from("nested").toString("base64url");
    assert.deepEqual((await (await folders(request(scoped + "/folders", owner), args)).json()).folders, [{ id: folderId, name: "nested" }]);
    assert.equal((await folders(request(scoped + "/folders?parentId=az_" + Buffer.from("../outside").toString("base64url"), owner), args)).status, 400);
    const metaFileId = "az_" + Buffer.from("nested/100.meta").toString("base64url");
    const meta = await metadata(request(scoped + "/meta/" + metaFileId, owner), { params: Promise.resolve({ sourceId, fileId: metaFileId }) });
    assert.deepEqual(new Uint8Array(await meta.arrayBuffer()), bytes);
    const openRead = () => payload(request(scoped + "/payload/" + metaFileId, owner, { method: "POST" }),
      { params: Promise.resolve({ sourceId, metaFileId }) });
    const transport = createDirectPayloadSource(metaFileId, {
      sessionUrl: scoped + "/payload/" + metaFileId,
      fetchImpl: (input, init) => input === scoped + "/payload/" + metaFileId ? openRead() : fetch(input, init),
    });
    assert.deepEqual(new Uint8Array(await (await transport.fetch({ start: 1, end: 2 })).arrayBuffer()), bytes.slice(1, 3));
    transport.close();

    const control = (action, body, method = "POST") => (method === "DELETE" ? cleanup : upload)(
      request(scoped + "/upload/" + action, owner, { method, contentType: "application/json", body: JSON.stringify(body) }),
      { params: Promise.resolve({ sourceId, action }) },
    );
    const input = { folderId, encryptedMetaSize: 4, opaqueId: "200" };
    assert.equal((await control("meta", input)).status, 405);
    assert.match((await setup(owner, true)).headers.get("location"), /notice=cors&uploads=1$/);
    methods.add("PUT");
    assert.match((await setup(owner, true)).headers.get("location"), /notice=access-denied&uploads=1$/);
    writes = true;
    assert.equal(new URL((await setup(owner, true)).headers.get("location")).pathname, "/sources");
    const pending = await control("meta", input);
    assert.equal(pending.status, 200, await pending.clone().text());
    const { metaFile: { id }, sessionUrl, transport: type } = await pending.json();
    assert.equal(type, "azure");
    const signal = AbortSignal.timeout(20_000);
    assert.equal((await directAzureBlockUpload(sessionUrl, bytes, signal)).status, 201);
    assert.equal((await control("meta-complete", { metaFileId: id })).status, 200);
    assert.equal(blobs.has(root + "nested/200.meta"), false);
    const session = await control("session", { metaFileId: id, encryptedSize: 8 * 1024 * 1024 + 4 });
    assert.equal(session.status, 200, await session.clone().text());
    const { partSize } = await session.json();
    const first = await (await control("part", { metaFileId: id, partNumber: 1 })).json();
    assert.equal((await directAzureBlockUpload(first.url, new Uint8Array(partSize), signal)).status, 201);
    assert.equal((await (await control("status", { metaFileId: id })).json()).offset, partSize);
    assert.equal((await control("complete", { metaFileId: id, payloadFileId: id })).status, 409);
    const second = await (await control("part", { metaFileId: id, partNumber: 2 })).json();
    assert.equal((await directAzureBlockUpload(second.url, bytes, signal)).status, 201);
    const finalize = await control("complete", { metaFileId: id, payloadFileId: id });
    assert.equal(finalize.status, 200, await finalize.clone().text());
    assert.equal((await control("complete", { metaFileId: id, payloadFileId: id })).status, 200);
    assert.deepEqual(uploads, [root + "nested/200", root + "nested/200.meta"]);
    assert.equal([...blobs.keys()].some((key) => key.includes(".vaultdrive-azure-staging/")), false);

    const cancelled = await (await control("meta", { ...input, opaqueId: "201" })).json();
    assert.equal((await directAzureBlockUpload(cancelled.sessionUrl, bytes, signal)).status, 201);
    assert.equal((await control("cleanup", { metaFileId: cancelled.metaFile.id }, "DELETE")).status, 204);
    assert.equal(blocks.size, 0);
    const tampered = await (await control("meta", { ...input, opaqueId: "202" })).json();
    assert.equal((await directAzureBlockUpload(tampered.sessionUrl, bytes, signal)).status, 201);
    assert.equal((await control("meta-complete", { metaFileId: tampered.metaFile.id })).status, 200);
    const stagedMeta = decodeURIComponent(new URL(tampered.sessionUrl).pathname.slice("/private-vault/".length));
    save(stagedMeta, 4, blobs.get(stagedMeta).metadata);
    assert.equal((await control("session", { metaFileId: tampered.metaFile.id, encryptedSize: 4 })).status, 200);
    const stagedPart = await (await control("part", { metaFileId: tampered.metaFile.id, partNumber: 1 })).json();
    assert.equal((await directAzureBlockUpload(stagedPart.url, bytes, signal)).status, 201);
    assert.equal((await control("complete", { metaFileId: tampered.metaFile.id, payloadFileId: tampered.metaFile.id })).status, 409);
    assert.equal(blobs.has(root + "nested/202"), false, "a changed sidecar must block payload publication");
    assert.equal((await control("cleanup", { metaFileId: tampered.metaFile.id }, "DELETE")).status, 204);
    assert.equal((await setup(owner)).status, 303);
    assert.equal((await control("meta", { ...input, opaqueId: "201" })).status, 405);
    const sidecar = blobs.get(root + "nested/100.meta");
    await testObjectDeletion(owner, sourceId, metaFileId, sidecar.lastModified.toISOString(), sidecar.etag, () => setup(owner, false, true));
    assert.equal(blobs.has(root + "nested/100.meta"), false);
    assert.equal(blobs.has(root + "nested/100"), false);
    assert.equal((await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), args)).status, 303);
    assert.equal((await openRead()).status, 404);
    console.log("PASS Azure source-specific workload federation, CORS and IAM gates, signed ranges, block resume, conditional promotion, and cleanup");
  } finally {
    globalThis.fetch = fetchBefore;
    for (const restore of restores.reverse()) restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function testGcs(owner, outsider) {
  const { POST: startGcs } = await import("../app/api/sources/connect/gcs/route.ts");
  const { POST: activateGcs } = await import("../app/api/sources/[sourceId]/gcs/route.ts");
  const { directGcsUpload, cancelGcsUpload } = await import("../lib/direct-gcs-upload.ts");
  const { createDirectPayloadSource } = await import("../lib/direct-payload-source.ts");
  const { gcsAccountName } = await import("../lib/storage/server/gcs-connections.ts");
  const broker = "vaultdrive-broker@broker-project.iam.gserviceaccount.com";
  const audience = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/vaultdrive/providers/vercel";
  const env = {
    VAULTDRIVE_GCS_BROKER_EMAIL: broker, VAULTDRIVE_GCS_WIF_AUDIENCE: audience,
    VERCEL: "1", VERCEL_OIDC_TOKEN: "fixture-gcs-vercel-token",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const fetchBefore = globalThis.fetch;
  const objectPath = "/storage/v1/b/vault-fixture/o";
  const uploadPath = "/upload" + objectPath;
  const objects = new Map();
  const sessions = new Map();
  let sequence = 0;
  let sourceId;
  let exchanges = 0;
  const corsMethods = new Set();
  const preflights = [];
  const account = () => gcsAccountName(sourceId) + "@customer-project.iam.gserviceaccount.com";
  const save = (name, size, metadata = {}) => {
    const object = { name, size: String(size), generation: String(++sequence), updated: new Date().toISOString(), metadata };
    objects.set(name, object);
    return object;
  };
  const listPath = (key) => encodeURIComponent(key);
  const bytes = Uint8Array.of(1, 2, 3, 4);
  save("vault/nested/100.meta", bytes.length);
  save("vault/nested/100", bytes.length);
  save("outside/100.meta", bytes.length);

  Object.assign(process.env, env);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const bearer = headers.get("authorization");
    const method = init.method ?? "GET";
    if (url.href === "https://sts.googleapis.com/v1/token") {
      assert.equal(bearer, null);
      assert.equal(init.body.get("audience"), audience);
      assert.equal(init.body.get("subject_token"), env.VERCEL_OIDC_TOKEN);
      exchanges++;
      return Response.json({ access_token: "federated" });
    }
    if (url.origin === "https://iamcredentials.googleapis.com") {
      const target = decodeURIComponent(url.pathname.split("/").at(-1));
      const body = JSON.parse(init.body);
      if (target === broker + ":generateAccessToken") {
        assert.equal(bearer, "Bearer federated");
        return Response.json({ accessToken: "broker", expireTime: new Date(Date.now() + 900_000).toISOString() });
      }
      assert.equal(bearer, "Bearer broker");
      if (target === account() + ":signBlob") {
        const toSign = Buffer.from(body.payload, "base64").toString().split("\n");
        assert.equal(toSign[0], "GOOG4-RSA-SHA256");
        assert.match(toSign[3], /^[a-f0-9]{64}$/);
        return Response.json({ signedBlob: Buffer.alloc(256, 10).toString("base64") });
      }
      assert.equal(target, account() + ":generateAccessToken");
      assert.match(body.scope[0], /devstorage\.read_(only|write)$/);
      assert.equal(body.lifetime, "900s");
      return Response.json({
        accessToken: body.scope[0].endsWith("read_write") ? "write" : "read",
        expireTime: new Date(Date.now() + 900_000).toISOString(),
      });
    }
    assert.equal(url.origin, "https://storage.googleapis.com");
    if (method === "OPTIONS") {
      assert.equal(bearer, null);
      assert.equal(url.pathname, "/vault-fixture/vault/0");
      assert.equal(headers.get("origin"), origin);
      const method = headers.get("access-control-request-method");
      preflights.push(method);
      if (method === "PUT") assert.equal(headers.get("access-control-request-headers"), "content-range, content-type, range");
      if (!corsMethods.has(method)) return new Response(null);
      return new Response(null, { headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": Array.from(corsMethods).join(", "),
        "Access-Control-Allow-Headers": "Content-Range, Content-Type, Range",
      } });
    }
    if (url.searchParams.has("X-Goog-Signature")) {
      assert.equal(bearer, null);
      assert.equal(url.pathname, "/vault-fixture/vault/nested/100");
      assert.equal(url.searchParams.get("generation"), objects.get("vault/nested/100").generation);
      assert.equal(headers.get("Range"), "bytes=1-2");
      return new Response(bytes.slice(1, 3), {
        status: 206, headers: { "Content-Length": "2", "Content-Range": "bytes 1-2/4" },
      });
    }

    if (url.pathname.startsWith("/vault-fixture/") && url.searchParams.has("upload_id")) {
      assert.equal(bearer, null);
      const id = url.searchParams.get("upload_id");
      const session = sessions.get(id);
      if (!session) return new Response(null, { status: 404 });
      assert.equal(decodeURIComponent(url.pathname.slice("/vault-fixture/".length)), session.key);
      if (method === "DELETE") {
        sessions.delete(id);
        return new Response(null, { status: 499 });
      }
      assert.equal(method, "PUT");
      const range = headers.get("Content-Range");
      if (range.startsWith("bytes */")) {
        return new Response(null, { status: 308, headers: session.received ? { Range: "bytes=0-" + (session.received - 1) } : {} });
      }
      const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      assert.equal(Number(start), session.received);
      session.total ??= Number(total);
      assert.equal(Number(total), session.total);
      assert.equal(init.body.byteLength, Number(end) + 1 - Number(start));
      session.received = Number(end) + 1;
      if (session.received < session.total) {
        return new Response(null, { status: 308, headers: { Range: "bytes=0-" + end } });
      }
      if (objects.has(session.key)) return new Response(null, { status: 412 });
      return Response.json(save(session.key, session.total, session.metadata));
    }
    assert.match(bearer, /^Bearer (read|write)$/);
    if (url.pathname.startsWith("/vault-fixture/")) {
      assert.equal(method, "POST");
      assert.equal(bearer, "Bearer write");
      assert.equal(headers.get("origin"), origin);
      assert.equal(headers.get("X-Goog-Resumable"), "start");
      assert.equal(headers.get("X-Goog-If-Generation-Match"), "0");
      const key = decodeURIComponent(url.pathname.slice("/vault-fixture/".length));
      assert.match(key, /^vault\//);
      const uploadId = randomUUID();
      sessions.set(uploadId, { key, metadata: { "vaultdrive-upload": headers.get("X-Goog-Meta-vaultdrive-upload") }, received: 0 });
      url.searchParams.set("upload_id", uploadId);
      return new Response(null, { status: 201, headers: { Location: url.href } });
    }
    if (url.pathname === uploadPath) {
      assert.equal(bearer, "Bearer write");
      assert.equal(method, "POST");
      assert.equal(headers.get("origin"), origin);
      assert.equal(url.searchParams.get("ifGenerationMatch"), "0");
      const key = url.searchParams.get("name");
      assert.match(key, /^vault\//);
      assert.equal(url.searchParams.get("uploadType"), "media");
      return Response.json(save(key, 0));
    }
    if (url.pathname === objectPath) {
      const prefix = url.searchParams.get("prefix");
      assert.ok(prefix.startsWith("vault/"));
      assert.equal(url.searchParams.get("delimiter"), "/");
      return Response.json(prefix === "vault/" ? { prefixes: ["vault/nested/"] } : {
        items: [...objects.values()].filter(({ name }) => name.startsWith(prefix)),
      });
    }
    if (url.pathname.startsWith("/download" + objectPath + "/")) {
      assert.equal(bearer, "Bearer read");
      assert.equal(url.pathname, "/download" + objectPath + "/" + listPath("vault/nested/100.meta"));
      assert.equal(url.searchParams.get("alt"), "media");
      assert.equal(url.searchParams.get("generation"), objects.get("vault/nested/100.meta").generation);
      return new Response(bytes);
    }
    assert.ok(url.pathname.startsWith(objectPath + "/"));
    const [encodedKey, rewriteTarget] = url.pathname.slice(objectPath.length + 1).split("/rewriteTo/b/vault-fixture/o/");
    const key = decodeURIComponent(encodedKey);
    assert.match(key, /^vault\//);
    const obj = objects.get(key);
    if (rewriteTarget) {
      assert.equal(method, "POST");
      assert.equal(bearer, "Bearer write");
      assert.equal(url.searchParams.get("ifGenerationMatch"), "0");
      assert.equal(url.searchParams.get("ifSourceGenerationMatch"), obj.generation);
      const dest = decodeURIComponent(rewriteTarget);
      if (objects.has(dest)) return new Response(null, { status: 412 });
      assert.ok(objects.has(dest.slice(0, -5)), "payload is published first");
      return Response.json({ done: true, resource: save(dest, obj.size, obj.metadata) });
    }
    if (!obj) return new Response(null, { status: 404 });
    if (method === "DELETE") {
      assert.equal(bearer, "Bearer write");
      assert.equal(url.searchParams.get("ifGenerationMatch"), obj.generation);
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return Response.json(obj);
  };

  try {
    const connect = await startGcs(request("/api/sources/connect/gcs", owner, { method: "POST" }));
    assert.equal(connect.status, 303);
    sourceId = new URL(connect.headers.get("location")).pathname.split("/")[2];
    const scoped = "/api/sources/" + sourceId;
    const context = { params: Promise.resolve({ sourceId }) };
    const setup = (user, enable = false, allowDeletes = false) => activateGcs(request(scoped + "/gcs", user, {
      method: "POST", contentType: "application/x-www-form-urlencoded",
      body: "projectId=customer-project&bucket=vault-fixture&prefix=vault" + (enable ? "&allowUploads=on" : "") + (allowDeletes ? "&allowDeletes=on" : ""),
    }), context);
    assert.equal((await setup(outsider)).status, 404);
    assert.equal(exchanges, 0);
    assert.match((await setup(owner)).headers.get("location"), /notice=cors$/);
    corsMethods.add("GET");
    assert.match((await setup(owner)).headers.get("location"), /\/browse\/root$/);
    assert.deepEqual(preflights, ["GET", "GET"]);
    assert.equal(exchanges, 1);
    const record = await getOwnedSource(owner.user.id, sourceId);
    assert.equal(record.credential, null);
    assert.equal(record.googleSubject, null);
    assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
    const folderList = await (await folders(request(scoped + "/folders", owner), context)).json();
    const folderId = "gcs_" + Buffer.from("nested").toString("base64url");
    assert.deepEqual(folderList.folders, [{ id: folderId, name: "nested" }]);
    assert.equal((await folders(request(scoped + "/folders?parentId=gcs_" + Buffer.from("../outside").toString("base64url"), owner), context)).status, 400);
    const listing = await (await metadataList(request(scoped + "/meta?folderId=" + folderId, owner), context)).json();
    const metaId = "gcs_" + Buffer.from("nested/100.meta").toString("base64url");
    assert.equal(listing.files[0].id, metaId);
    const meta = await metadata(request(scoped + "/meta/" + metaId, owner), { params: Promise.resolve({ sourceId, fileId: metaId }) });
    assert.deepEqual(new Uint8Array(await meta.arrayBuffer()), bytes);

    const openRead = () => payload(request(scoped + "/payload/" + metaId, owner, { method: "POST" }),
      { params: Promise.resolve({ sourceId, metaFileId: metaId }) });
    const transport = createDirectPayloadSource(metaId, {
      sessionUrl: scoped + "/payload/" + metaId,
      fetchImpl: (input, init) => input === scoped + "/payload/" + metaId ? openRead() : fetch(input, init),
    });
    assert.deepEqual(new Uint8Array(await (await transport.fetch({ start: 1, end: 2 })).arrayBuffer()), bytes.slice(1, 3));
    transport.close();

    const control = (action, body, method = "POST") => (method === "DELETE" ? cleanup : upload)(
      request(scoped + "/upload/" + action, owner, { method, contentType: "application/json", body: JSON.stringify(body) }),
      { params: Promise.resolve({ sourceId, action }) },
    );
    const metadataInput = { folderId, encryptedMetaSize: 4, opaqueId: "200" };
    assert.equal((await control("meta", metadataInput)).status, 405);
    assert.match((await setup(owner, true)).headers.get("location"), /notice=cors&uploads=1$/);
    assert.equal((await listStorageSources(owner.user.id)).find(({ id }) => id === sourceId).allowUploads, false);
    corsMethods.add("PUT");
    corsMethods.add("DELETE");
    assert.equal(new URL((await setup(owner, true)).headers.get("location")).pathname, "/sources");
    assert.equal((await listStorageSources(owner.user.id)).find(({ id }) => id === sourceId).allowUploads, true);
    const start = await control("meta", metadataInput);
    assert.equal(start.status, 200, await start.clone().text());
    const { metaFile: { id }, sessionUrl, transport: type } = await start.json();
    assert.equal(type, "gcs");
    const signal = AbortSignal.timeout(15_000);
    assert.equal((await directGcsUpload(sessionUrl, "bytes 0-3/4", bytes.buffer, signal)).status, 200);
    assert.equal(objects.has("vault/nested/200.meta"), false);
    assert.equal((await control("meta-complete", { metaFileId: id })).status, 200);
    const beginPayload = await control("session", { metaFileId: id, encryptedSize: 8 });
    assert.equal(beginPayload.status, 200, await beginPayload.clone().text());
    const { sessionUrl: payloadUrl } = await beginPayload.json();
    assert.equal((await directGcsUpload(payloadUrl, "bytes 0-3/8", bytes.buffer, signal)).status, 308);
    const status = await directGcsUpload(payloadUrl, "bytes */8", undefined, signal);
    assert.equal(status.headers.get("Range"), "bytes=0-3");
    assert.equal((await control("complete", { metaFileId: id, payloadFileId: id })).status, 409);
    assert.equal((await directGcsUpload(payloadUrl, "bytes 4-7/8", bytes.buffer, signal)).status, 200);
    assert.equal((await control("complete", { metaFileId: id, payloadFileId: id })).status, 200);
    assert.equal((await control("complete", { metaFileId: id, payloadFileId: id })).status, 200);
    assert.ok(objects.has("vault/nested/200.meta"));
    assert.equal([...objects.keys()].some((key) => key.endsWith(".vaultdrive-pending")), false);
    assert.equal((await control("meta", metadataInput)).status, 409);
    const cancel = await (await control("meta", { ...metadataInput, opaqueId: "201" })).json();
    await cancelGcsUpload(cancel.sessionUrl, signal);
    assert.equal((await control("cleanup", { metaFileId: cancel.metaFile.id }, "DELETE")).status, 204);
    assert.equal((await setup(owner)).status, 303);
    assert.equal((await control("meta", { ...metadataInput, opaqueId: "201" })).status, 405);
    const sidecar = objects.get("vault/nested/100.meta");
    await testObjectDeletion(owner, sourceId, metaId, sidecar.updated, sidecar.generation, () => setup(owner, false, true));
    assert.equal(objects.has("vault/nested/100.meta"), false);
    assert.equal(objects.has("vault/nested/100"), false);
    assert.equal((await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context)).status, 303);
    assert.equal((await openRead()).status, 404);
    console.log("PASS GCS workload federation, source isolation, generation-bound ranges, resumable upload, finalization and cancellation");
  } finally {
    globalThis.fetch = fetchBefore;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
        const deletion = policy.Statement[1].Action?.includes("s3:DeleteObject");
        const requestedWrites = Array.isArray(policy.Statement[1].Action);
        assert.deepEqual(policy, requestedWrites ? {
          ...expectedPolicy, Statement: [expectedPolicy.Statement[0], { ...expectedPolicy.Statement[1], Action: deletion ? ["s3:GetObject", "s3:DeleteObject"] : writeActions }],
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
        if (input.Key.endsWith(".dat")) {
          throw Object.assign(new Error("NotFound"), { $metadata: { httpStatusCode: 404 } });
        }
        assert.equal(input.Key, `${prefix}100.meta`);
        assert.equal(input.Range, "bytes=0-26214400");
        return {
          ContentLength: metadataBytes.byteLength,
          Body: { transformToWebStream: () => new Response(metadataBytes).body },
        };
      }

      if (command instanceof PutObjectCommand) {
        assert.ok(input.Key.startsWith(prefix));
        assert.equal(input.IfNoneMatch, "*");
        return {};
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
      if (command instanceof DeleteObjectCommand) {
        assert.equal(input.IfMatch, objects.get(input.Key).ETag);
        objects.delete(input.Key);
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
      allowDeletes: false,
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
    const batch = await metadataBatch(request(scoped + "/meta/batch", owner, {
      method: "POST", contentType: "application/json", body: JSON.stringify({ ids: ["invalid", metaId] }),
    }), context);
    assert.equal(batch.status, 200);
    const frames = Buffer.from(await batch.arrayBuffer());
    assert.equal(frames.readUInt32BE(0), 0);
    assert.equal(frames.readUInt32BE(4), 0);
    assert.equal(frames.readUInt32BE(8), 1);
    assert.equal(frames.readUInt32BE(12), metadataBytes.byteLength);
    assert.deepEqual(new Uint8Array(frames.subarray(16)), metadataBytes);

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
    const { s3Connector } = await import("../lib/storage/server/s3-connector.ts");
    const { forgetS3Access } = await import("../lib/storage/server/s3-access.ts");
    const { createRecoveryPhrase, recoverIdentity, wrapIdentity } = await import("../lib/vault-key.ts");
    const record = await wrapIdentity(recoverIdentity(await createRecoveryPhrase()), "test vault passphrase");
    const settings = await getS3Settings(owner.user.id, sourceId);
    const connector = s3Connector(sourceId, "S3 fixture", settings);
    forgetS3Access(sourceId);
    const beforeBackup = assumeRoleCalls.length;
    await connector.saveVaultKey("0123456789abcdef0123456789abcdef.dat", record, AbortSignal.timeout(15000));
    assert.deepEqual(JSON.parse(assumeRoleCalls[beforeBackup].Policy).Statement[1].Action, writeActions);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(s3Calls.at(-1).input.Body)), record);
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
    objects.set(prefix + "100.meta", { ETag: '"sidecar"', LastModified: modifiedTime });
    objects.set(prefix + "100", { ETag: '"payload"', LastModified: modifiedTime });
    await testObjectDeletion(owner, sourceId, metaId, modifiedTime.toISOString(), '"sidecar"', () => activate(sourceId, owner, "allowDeletes=on"));
    assert.equal(objects.has(prefix + "100.meta"), false);
    assert.equal(objects.has(prefix + "100"), false);
    assert.equal((await getS3Settings(owner.user.id, sourceId)).allowUploads, false);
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
      allowDeletes: false,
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

  const { GET: verifySession } = await import("../app/api/session/verify/route.ts");
  const { checkSession } = await import("../lib/server-session.ts");
  for (const expired of [false, true]) {
    const actor = await newSession();
    const signedHeaders = new Headers({ Cookie: actor.cookie });
    const cached = await auth.api.getSession({ headers: signedHeaders, returnHeaders: true });
    assert.equal(cached.response?.user.id, actor.user.id);
    const sessionData = cached.headers.getSetCookie().find(cookie => cookie.includes("session_data="));
    assert.match(sessionData, /Max-Age=3600/i);
    if (expired) {
      await database.query(`UPDATE "session" SET "expiresAt" = now() - interval '1 minute' WHERE "userId" = $1`, [actor.user.id]);
    } else {
      await database.query('DELETE FROM "session" WHERE "userId" = $1', [actor.user.id]);
    }
    actor.cookie += "; " + sessionData.split(";", 1)[0];
    signedHeaders.set("Cookie", actor.cookie);
    assert.equal((await checkSession(signedHeaders, false)).session.user.id, actor.user.id);
    const rejected = await start(request("/api/sources/connect/google", actor, { method: "POST" }));
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get("x-vaultdrive-session"), "expired");
    const cleared = rejected.headers.getSetCookie();
    for (const name of ["session_token", "session_data"]) {
      assert.ok(cleared.some(cookie => cookie.includes(name + "=") && /Max-Age=0/i.test(cookie)));
    }
    const verify = await verifySession(request("/api/session/verify", actor));
    assert.equal(verify.status, 303);
    assert.equal(verify.headers.get("location"), "/");
    assert.ok(verify.headers.getSetCookie().some(cookie => cookie.includes("session_token=") && /Max-Age=0/i.test(cookie)));
    const navigation = request("/api/sources/connect/google", actor, { method: "POST" });
    navigation.headers.set("sec-fetch-mode", "navigate");
    const redirected = await start(navigation);
    assert.equal(redirected.status, 303);
    assert.equal(redirected.headers.get("location"), "/");
    assert.ok(redirected.headers.getSetCookie().some(cookie => cookie.includes("session_data=") && /Max-Age=0/i.test(cookie)));
  }
  console.log("PASS one-hour cookie cache, fresh session checks, logout and redirects for expired or deleted sessions");

  const owner = await newSession();
  const outsider = await newSession();
  assert.deepEqual(await listStorageSources(owner.user.id), []);
  const connect = (actor, origin) => start(request("/api/sources/connect/google", actor, { method: "POST", origin }));
  const started = await connect(owner);
  assert.ok(started.headers.getSetCookie().some(cookie => cookie.includes("session_data=")));
  const cancelled = new URL(started.headers.get("location")).searchParams.get("state");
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
  assert.ok(pending.displayName);
  assert.equal(pending.rootFolderId, null);
  assert.ok(!pending.credential.includes("fixture-storage-refresh-secret"));
  const context = { params: Promise.resolve({ sourceId }) };
  const scoped = `/api/sources/${sourceId}`;
  assert.equal((await folders(request(scoped + "/folders", owner), context)).status, 404);

  const activateSource = (id) => activate(request(`/api/sources/${id}/root`, owner, {
    method: "POST", body: "folderId=vaultRoot", contentType: "application/x-www-form-urlencoded",
  }), { params: Promise.resolve({ sourceId: id }) });
  assert.match((await activateSource(sourceId)).headers.get("location"), new RegExp(sourceId + "/browse/root$"));

  const { PATCH: rename } = await import("../app/api/sources/[sourceId]/name/route.ts");
  const changeName = (name, actor = owner, sender = origin) => rename(request(scoped + "/name", actor, {
    method: "PATCH", origin: sender, contentType: "application/json", body: JSON.stringify({ name }),
  }), context);
  const original = await getOwnedSource(owner.user.id, sourceId);
  assert.equal(original.displayName, original.label);
  assert.equal((await changeName("Private", outsider)).status, 404);
  assert.equal((await changeName("Private", owner, "https://example.invalid")).status, 403);
  for (const name of ["  ", "a".repeat(81), "bad\u0000name", "bad\u202ename", 42]) {
    assert.equal((await changeName(name)).status, 400);
  }
  assert.equal((await changeName("  Private vault  ")).status, 200);
  const renamed = await getOwnedSource(owner.user.id, sourceId);
  assert.equal(renamed.displayName, "Private vault");
  assert.equal(renamed.label, original.label);
  assert.equal(renamed.rootFolderId, original.rootFolderId);
  assert.equal(renamed.credential, original.credential);
  const otherId = randomUUID();
  await database.query("INSERT INTO storage_connections (id, owner_id, provider, label, root_folder_id) VALUES ($1, $2, 's3', 'Other', 'root')", [otherId, owner.user.id]);
  assert.equal((await rename(request("/api/sources/" + otherId + "/name", owner, {
    method: "PATCH", contentType: "application/json", body: JSON.stringify({ name: "PRIVATE VAULT" }),
  }), { params: Promise.resolve({ sourceId: otherId }) })).status, 409);
  await database.query("DELETE FROM storage_connections WHERE id = $1", [otherId]);
  const before = driveCalls;
  assert.equal((await folders(request(scoped + "/folders", outsider), context)).status, 404);
  assert.equal(driveCalls, before);
  const listing = await folders(request(scoped + "/folders", owner), context);
  const renewed = listing.headers.getSetCookie().find(cookie => cookie.includes("session_data="));
  assert.match(renewed, /Max-Age=3600/i);
  assert.match(renewed, /HttpOnly/i);
  const cachedOwner = { ...owner, cookie: owner.cookie + "; " + renewed.split(";", 1)[0] };
  const cachedRead = await folders(request(scoped + "/folders", cachedOwner), context);
  assert.equal(cachedRead.status, 200);
  assert.deepEqual(cachedRead.headers.getSetCookie(), []);
  // Simulate a browser sending an expired JWE while the database session remains valid.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_700_000 });
  try {
    const responses = await Promise.all(Array.from({ length: 20 }, () =>
      folders(request(scoped + "/folders", cachedOwner), context)));
    for (const response of responses) {
      assert.equal(response.status, 200);
      const replacement = response.headers.getSetCookie().find(cookie =>
        cookie.includes("session_data=") && /Max-Age=3600/i.test(cookie));
      assert.ok(replacement);
      assert.notEqual(replacement, renewed);
    }
  } finally {
    mock.timers.reset();
  }
  const fresh = await verifySession(request("/api/session/verify", owner));
  assert.equal(fresh.status, 303);
  assert.equal(fresh.headers.get("location"), "/sources");
  assert.ok(fresh.headers.getSetCookie().some(cookie => cookie.includes("session_data=") && /Max-Age=3600/i.test(cookie)));
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).folders.map(({ id }) => id), ["vaultChild"]);
  const outside = await folders(request(scoped + "/folders?parentId=outside", owner), context);
  assert.equal(outside.status, 404);
  assert.ok(outside.headers.getSetCookie().some(cookie => cookie.includes("session_data=")));
  const crumbs = await path(request(scoped + "/path?folderId=vaultChild", owner), context);
  assert.deepEqual((await crumbs.json()).path.map(({ id }) => id), ["vaultRoot", "vaultChild"]);
  const meta = await metadata(request(scoped + "/meta/meta", owner), { params: Promise.resolve({ sourceId, fileId: "meta" }) });
  assert.deepEqual(new Uint8Array(await meta.arrayBuffer()), Uint8Array.of(1, 2, 3));
  const batchRoute = scoped + "/meta/batch";
  const batchRequest = (actor, ids, sender = origin) => metadataBatch(request(batchRoute, actor, {
    method: "POST", contentType: "application/json", body: JSON.stringify({ ids }), origin: sender,
  }), context);
  assert.equal((await batchRequest(outsider, ["meta"])).status, 404);
  assert.equal((await batchRequest(cachedOwner, ["meta"], "https://other.example")).status, 403);
  for (const invalid of [[], ["meta", "meta"], ["../meta"], Array(21).fill("meta")]) {
    assert.equal((await batchRequest(cachedOwner, invalid)).status, 400);
  }
  const ids = Array.from({ length: 20 }, (_, index) => "batch" + index);
  for (const [index, id] of ids.entries()) {
    drive.set(id, file(id, index + ".meta", "application/octet-stream", ["vaultChild"], "3"));
  }
  const previousFetch = globalThis.fetch;
  const query = mock.method(database, "query");
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (url !== batchRoute) return previousFetch(url, init);
    requests.push(JSON.parse(init.body).ids);
    return metadataBatch(new Request(origin + url, {
      ...init, headers: { ...init.headers, Cookie: cachedOwner.cookie, Origin: origin },
    }), context);
  };
  try {
    const signal = new AbortController().signal;
    const received = new Map();
    for await (const { id, bytes } of fetchMetaBatch(sourceId, ids, signal)) received.set(id, bytes);
    assert.deepEqual(requests, [ids]);
    assert.equal(query.mock.callCount(), 1);
    assert.match(query.mock.calls[0].arguments[0], /FROM storage_connections/);
    for (const id of ids) assert.deepEqual(received.get(id), Uint8Array.of(1, 2, 3));
    const mixed = new Map();
    for await (const { id, bytes } of fetchMetaBatch(sourceId, [...ids, "outside", "meta"], signal)) mixed.set(id, bytes);
    assert.equal(requests.length, 3);
    assert.equal(mixed.get("outside"), undefined);
    assert.deepEqual(mixed.get("meta"), Uint8Array.of(1, 2, 3));

    const cache = new EncryptedMetaCache();
    cache.set(drive.get(ids[0]), received.get(ids[0]));
    const worker = new EventTarget();
    worker.postMessage = ({ fileId, encryptedData }) => {
      assert.deepEqual(encryptedData, Uint8Array.of(1, 2, 3));
      queueMicrotask(() => worker.dispatchEvent(new MessageEvent("message", {
        data: { fileId, success: true, result: { details: { name: fileId } } },
      })));
    };
    const resolved = [];
    const files = ids.slice(0, 3).map(id => drive.get(id));
    const decrypt = () => decryptMetadataBatch(sourceId, cache, files, [worker], "fixture", signal, file => {
      if (file.decrypted) resolved.push(file.driveFile.id);
    });
    await decrypt();
    assert.deepEqual(requests.at(-1), ids.slice(1, 3));
    await decrypt();
    assert.equal(requests.length, 4);
    assert.equal(resolved.length, 6);
    console.log("PASS metadata batching, one connection lookup, source isolation, partial failures and cache reuse");
  } finally {
    query.mock.restore();
    globalThis.fetch = previousFetch;
    for (const id of ids) drive.delete(id);
  }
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
  assert.equal((await getOwnedSource(owner.user.id, sourceId)).displayName, "Private vault");
  console.log("PASS source names, account isolation, validation, duplicate rejection and reconnect");
  assert.equal((await (await openRead()).json()).accessToken, "read-only-token");

  const { GET: getVault, PUT: saveVault } = await import("../app/api/vault/route.ts");
  const { POST: backup } = await import("../app/api/vault/backups/route.ts");
  const { createRecoveryPhrase, recoverIdentity, wrapIdentity, unlockIdentity } = await import("../lib/vault-key.ts");
  const identity = recoverIdentity(await createRecoveryPhrase());
  const record = await wrapIdentity(identity, "test vault passphrase");
  const vaultPath = id => "/api/vault?sourceId=" + id;
  const write = (record, previous, id = sourceId) => saveVault(request(vaultPath(id), owner, {
    method: "PUT", contentType: "application/json", body: JSON.stringify({ record, previous }),
  }));
  const sync = (verify = false, id = sourceId) => backup(request("/api/vault/backups?sourceId=" + id + (verify ? "&verify=1" : ""), owner, { method: "POST" }));
  assert.equal((await getVault(request("/api/vault", owner))).status, 404);
  assert.equal((await write({ ...record, identity }, 0)).status, 400);
  assert.equal((await write(record, 0)).status, 200);
  assert.equal((await write(record, 0)).status, 409);
  assert.equal((await getVault(request(vaultPath(sourceId), outsider))).status, 404);
  assert.deepEqual((await (await getVault(request(vaultPath(sourceId), owner))).json()).record, record);
  const secondId = randomUUID();
  await database.query("INSERT INTO storage_connections (id, owner_id, provider, label, root_folder_id) VALUES ($1, $2, 's3', 'Separate source', 'root')", [secondId, owner.user.id]);
  assert.equal((await (await getVault(request(vaultPath(secondId), owner))).json()).record, null);
  assert.equal((await write(record, 0, secondId)).status, 409);
  const second = await wrapIdentity(recoverIdentity(await createRecoveryPhrase()), "other vault passphrase");
  assert.equal((await write(second, 0, secondId)).status, 200);
  assert.deepEqual((await (await getVault(request(vaultPath(secondId), owner))).json()).record, second);
  assert.deepEqual(await (await sync()).json(), { failed: [], skipped: [] });
  assert.equal((await database.query("SELECT count(*) FROM vault_key_backups WHERE source_id = $1", [secondId])).rows[0].count, "0");
  assert.equal((await write({ ...record, revision: 2 }, 1, secondId)).status, 409);
  await database.query("DELETE FROM storage_connections WHERE id = $1", [secondId]);
  const copies = [...drive.values()].filter(item => /^[a-f0-9]{32}\.dat$/.test(item.name));
  assert.equal(copies.length, 2);
  assert.equal(new Set(copies.map(item => item.name)).size, 2);
  const replacement = await wrapIdentity(identity, "new test vault passphrase", 2);
  assert.equal((await write(replacement, 1)).status, 200);
  assert.equal((await write(replacement, 1)).status, 409);
  for (const response of await Promise.all([sync(), sync()])) {
    assert.deepEqual(await response.json(), { failed: [], skipped: [] });
  }
  for (const copy of copies) {
    assert.deepEqual(copy.parents, ["vaultRoot"]);
    const envelope = JSON.parse(new TextDecoder().decode(copy.bytes));
    assert.deepEqual(envelope, replacement);
    assert.equal(await unlockIdentity(envelope, "new test vault passphrase"), identity);
  }
  const main = copies[1];
  main.bytes = new TextEncoder().encode("invalid");
  assert.equal((await (await sync(true)).json()).failed.length, 1);
  assert.equal(new TextDecoder().decode(main.bytes), "invalid");
  drive.delete(main.id);
  assert.deepEqual(await (await sync()).json(), { failed: [], skipped: [] });
  const recreated = [...drive.values()].find(item => item.name === main.name);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(recreated.bytes)), replacement);
  console.log("PASS vault isolation, revision checks, two encrypted backups, rotation and retry");

  const removed = await disconnect(request(scoped + "/disconnect", owner, { method: "POST" }), context);
  assert.equal(removed.status, 303);
  assert.equal((await openRead()).status, 404);
  console.log("PASS identity-only login, manual Drive OAuth, state ownership/replay, encrypted grants, source isolation, direct upload setup and cleanup, scoped download authorization, reconnect, and disconnect");

  await testDropbox(owner, outsider);
  await testOneDrive(owner, outsider);
  await testS3Pilot(owner, outsider);
  await testGcs(owner, outsider);
  await testAzure(owner, outsider);
} finally {
  globalThis.fetch = originalFetch;
  for (const id of users) await (await auth.$context).internalAdapter.deleteUser(id);
  await database.end();
}
