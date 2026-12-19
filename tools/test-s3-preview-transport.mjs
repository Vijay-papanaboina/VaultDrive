import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { createDirectPayloadSource } = await import("../lib/direct-payload-source.ts");

const sessionPath = "/api/sources/s3-source/payload/preview-meta";
const range = { start: 2, end: 5 };
const rangeBytes = Uint8Array.of(11, 22, 33, 44);
const payloadSize = 16;
const expectedEtag = '"fixture-etag-1"';
const expectedOwner = "123456789012";
const signedHeaders = "host;if-match;x-amz-expected-bucket-owner";

function signedUrl({
  hostname = "s3.us-east-1.amazonaws.com",
  headers = signedHeaders,
  signature = "fixture-signature",
} = {}) {
  const url = new URL(`https://${hostname}/vault-bucket/opaque-payload`);
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  url.searchParams.set("X-Amz-Credential", "fixture-access-key/20261218/us-east-1/s3/aws4_request");
  url.searchParams.set("X-Amz-Date", "20261218T000000Z");
  url.searchParams.set("X-Amz-Expires", "180");
  url.searchParams.set("X-Amz-SignedHeaders", headers);
  url.searchParams.set("X-Amz-Signature", signature);
  return url.href;
}

function sessionBody(overrides = {}) {
  return {
    transport: "s3",
    downloadUri: signedUrl(),
    partialDownloadAllowed: true,
    payloadFileId: "s3-fixture-payload",
    encryptedSize: payloadSize,
    etag: expectedEtag,
    bucketOwner: expectedOwner,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function makeSource({ session = sessionBody(), status = 206 } = {}) {
  const calls = [];
  const source = createDirectPayloadSource("preview-meta", {
    sessionUrl: sessionPath,
    fetchImpl: async (input, init = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      if (url === sessionPath) {
        assert.equal(init.method, "POST");
        return Response.json(session);
      }
      assert.equal(url, session.downloadUri);
      return new Response(status === 206 ? rangeBytes : null, {
        status,
        headers: status === 206 ? {
          "Content-Range": `bytes ${range.start}-${range.end}/${payloadSize}`,
          "Content-Length": String(rangeBytes.byteLength),
          ETag: expectedEtag,
        } : {},
      });
    },
  });
  return { source, calls };
}

async function testS3RangeTransport() {
  const { source, calls } = makeSource();
  try {
    const response = await source.fetch(range);
    assert.equal(response.status, 206);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), rangeBytes);
    assert.equal(calls.length, 2);

    const [{ url: sessionUrl }, { url: requestUrl, init }] = calls;
    assert.equal(sessionUrl, sessionPath);
    const signed = new URL(requestUrl);
    assert.equal(signed.protocol, "https:");
    assert.equal(signed.hostname, "s3.us-east-1.amazonaws.com");
    assert.ok(signed.pathname.endsWith("/vault-bucket/opaque-payload"));
    assert.equal(signed.searchParams.get("X-Amz-Signature"), "fixture-signature");
    assert.equal(signed.searchParams.get("X-Amz-SignedHeaders"), signedHeaders);

    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), null);
    assert.equal(headers.get("If-Match"), expectedEtag);
    assert.equal(headers.get("X-Amz-Expected-Bucket-Owner"), expectedOwner);
    assert.equal(headers.get("Range"), `bytes=${range.start}-${range.end}`);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
  } finally {
    source.close();
  }
}

async function testRejectsOffProviderUrl() {
  const { source } = makeSource({
    session: sessionBody({ downloadUri: signedUrl({ hostname: "attacker.example" }) }),
  });
  try {
    await assert.rejects(source.fetch(range), /S3 download session is invalid/);
  } finally {
    source.close();
  }
}

async function testRejectsUnsignedConditionalHeaders() {
  const { source } = makeSource({
    session: sessionBody({
      downloadUri: signedUrl({ headers: "host;if-match" }),
    }),
  });
  try {
    await assert.rejects(source.fetch(range), /S3 download session is invalid/);
  } finally {
    source.close();
  }
}

async function testRejectsChangedPayload() {
  const { source, calls } = makeSource({ status: 412 });
  try {
    await assert.rejects(source.fetch(range), /encrypted payload changed while downloading/i);
    assert.equal(calls.length, 2);
  } finally {
    source.close();
  }
}

await testS3RangeTransport();
await testRejectsOffProviderUrl();
await testRejectsUnsignedConditionalHeaders();
await testRejectsChangedPayload();
console.log("PASS S3 signed range transport, request headers, URL validation, and changed-object rejection");
