import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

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
const { POST: activate } = await import("../app/api/sources/[sourceId]/root/route.ts");
const { POST: disconnect } = await import("../app/api/sources/[sourceId]/disconnect/route.ts");
const { GET: folders } = await import("../app/api/sources/[sourceId]/folders/route.ts");
const { GET: path } = await import("../app/api/sources/[sourceId]/path/route.ts");
const { GET: metadata } = await import("../app/api/sources/[sourceId]/meta/[fileId]/route.ts");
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
} finally {
  globalThis.fetch = originalFetch;
  for (const id of users) await (await auth.$context).internalAdapter.deleteUser(id);
  await database.end();
}
