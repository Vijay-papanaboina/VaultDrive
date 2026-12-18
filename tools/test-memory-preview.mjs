import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const projectRoot = path.resolve(import.meta.dirname, "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(projectRoot, `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const [{ downloadMemoryPreview }, { getPreviewFileType }, settings, age, { argon2id }, { bech32 }] = await Promise.all([
  import("../lib/memory-preview-download.ts"),
  import("../lib/preview-file-type.ts"),
  import("../lib/download-settings.ts"),
  import("age-encryption"),
  import("hash-wasm"),
  import("@scure/base"),
]);

const { Encrypter, identityToRecipient } = age;
const { DEFAULT_DOWNLOAD_SETTINGS, parseDownloadSettings, isPreviewSizeSettingValue } = settings;
const MIB = 1024 * 1024;
const TEST_FILE_NAME = "preview-fixture.bin";
const IDENTITY = bech32.encodeFromBytes(
  "AGE-SECRET-KEY-",
  await argon2id({
    password: "preview test passphrase",
    salt: "preview-test@example.invalid",
    iterations: 1,
    memorySize: 8192,
    hashLength: 32,
    parallelism: 1,
    outputType: "binary",
  }),
).toUpperCase();

function checkFileTypes() {
  const cases = [
    ["photo.jpg", undefined, { kind: "image", mime: "image/jpeg" }],
    ["photo.jpeg", "image/png", { kind: "image", mime: "image/png" }],
    ["photo.png", "application/octet-stream", { kind: "image", mime: "image/png" }],
    ["photo.webp", undefined, { kind: "image", mime: "image/webp" }],
    ["photo.gif", undefined, { kind: "image", mime: "image/gif" }],
    ["photo.avif", undefined, { kind: "image", mime: "image/avif" }],
    ["photo.bmp", undefined, { kind: "image", mime: "image/bmp" }],
    ["photo.svg", "audio/mpeg", { kind: "image", mime: "image/svg+xml" }],
    ["sound.wav", "audio/x-wav", { kind: "audio", mime: "audio/wav" }],
    ["sound.m4a", "audio/x-m4a", { kind: "audio", mime: "audio/mp4" }],
    ["sound.oga", "application/ogg", { kind: "audio", mime: "audio/ogg" }],
    ["sound.weba", undefined, { kind: "audio", mime: "audio/webm" }],
    ["sound.opus", undefined, { kind: "audio", mime: "audio/ogg" }],
    ["movie.ogv", "application/ogg", { kind: "video", mime: "video/ogg" }],
    ["movie.m4v", undefined, { kind: "video", mime: "video/mp4" }],
    ["movie.mov", undefined, { kind: "video", mime: "video/quicktime" }],
    ["report.pdf", "application/octet-stream", { kind: "pdf", mime: "application/pdf" }],
    ["unknown.bin", undefined, null],
    ["unknown.bin", "application/ogg", null],
  ];

  for (const [filename, mime, expected] of cases) {
    assert.deepEqual(getPreviewFileType(filename, mime), expected, `${filename} with ${mime || "no MIME"}`);
  }
}

function checkPreviewSettings() {
  assert.deepEqual(DEFAULT_DOWNLOAD_SETTINGS, {
    parallelDownloads: 3,
    requestsPerDownload: 4,
    imagePreviewMiB: 25,
    audioPreviewMiB: 100,
    pdfPreviewMiB: 50,
  });
  assert.deepEqual(parseDownloadSettings({ parallelDownloads: 5, requestsPerDownload: 2 }), {
    parallelDownloads: 5,
    requestsPerDownload: 2,
    imagePreviewMiB: 25,
    audioPreviewMiB: 100,
    pdfPreviewMiB: 50,
  });
  assert.deepEqual(parseDownloadSettings({
    parallelDownloads: 99,
    requestsPerDownload: 3,
    imagePreviewMiB: 40,
    audioPreviewMiB: 0,
    pdfPreviewMiB: 75,
  }), {
    parallelDownloads: 3,
    requestsPerDownload: 3,
    imagePreviewMiB: 40,
    audioPreviewMiB: 100,
    pdfPreviewMiB: 75,
  });
  assert.equal(isPreviewSizeSettingValue("imagePreviewMiB", 50), true);
  assert.equal(isPreviewSizeSettingValue("imagePreviewMiB", 51), false);
  assert.equal(isPreviewSizeSettingValue("audioPreviewMiB", 200), true);
  assert.equal(isPreviewSizeSettingValue("audioPreviewMiB", 201), false);
}

async function createAgePayload(content) {
  const filename = new TextEncoder().encode(TEST_FILE_NAME);
  const plaintext = new Uint8Array(4 + filename.byteLength + content.byteLength);
  new DataView(plaintext.buffer).setUint32(0, filename.byteLength, false);
  plaintext.set(filename, 4);
  plaintext.set(content, 4 + filename.byteLength);

  const recipient = await identityToRecipient(IDENTITY);
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const encrypted = await encrypter.encrypt(plaintext);
  plaintext.fill(0);
  return encrypted;
}

function withMockedDrive(encrypted, onRange) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "/api/sources/preview-storage/payload/preview-meta") {
      assert.equal(init.method, "POST");
      return Response.json({
        downloadUri: "https://www.googleapis.com/drive/v3/files/preview-payload",
        partialDownloadAllowed: true,
        payloadFileId: "preview-payload",
        encryptedSize: encrypted.byteLength,
        accessToken: "mock-read-only-token",
        scope: "https://www.googleapis.com/auth/drive.readonly",
        expiresAt: Date.now() + 60_000,
      });
    }

    assert.equal(url, "https://www.googleapis.com/drive/v3/files/preview-payload");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer mock-read-only-token");
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get("Range") || "");
    assert.ok(match, "Drive requests should use a bounded Range header");
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), encrypted.byteLength - 1);
    const request = { start, end, signal: init.signal };
    calls.push(request);
    if (onRange) {
      const response = await onRange(request, calls.length);
      if (response) return response;
    }
    const bytes = encrypted.slice(start, end + 1);
    return new Response(bytes, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${encrypted.byteLength}`,
        "Content-Length": String(bytes.byteLength),
      },
    });
  };

  return {
    calls,
    restore() { globalThis.fetch = originalFetch; },
  };
}

function createOptions({ signal, maxBytes, onProgress }) {
  return {
    identity: IDENTITY,
    sourceId: "preview-storage",
    metaFileId: "preview-meta",
    mime: "application/octet-stream",
    maxBytes,
    requestsPerDownload: 4,
    signal,
    onProgress,
  };
}

async function testDecryptedBlobAndProgress() {
  const content = Uint8Array.from({ length: 190_000 }, (_, index) => (index * 31 + 7) & 0xff);
  const encrypted = await createAgePayload(content);
  const drive = withMockedDrive(encrypted);
  const progress = [];
  try {
    const blob = await downloadMemoryPreview(createOptions({
      signal: new AbortController().signal,
      maxBytes: MIB,
      onProgress: (downloaded, total) => progress.push([downloaded, total]),
    }));
    assert.equal(blob.type, "application/octet-stream");
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), content);
    assert.deepEqual(progress, [[0, content.byteLength], [content.byteLength, content.byteLength]]);
    assert.ok(drive.calls.length >= 3, "the test should fetch encrypted age records by range");
  } finally {
    drive.restore();
  }
}

async function testOversizedSkipsPayloadRanges() {
  const content = Uint8Array.from({ length: MIB + 100_000 }, (_, index) => index & 0xff);
  const encrypted = await createAgePayload(content);
  const drive = withMockedDrive(encrypted);
  try {
    await assert.rejects(
      downloadMemoryPreview(createOptions({
        signal: new AbortController().signal,
        maxBytes: MIB,
        onProgress: () => assert.fail("oversize check must run before progress or full download"),
      })),
      /exceeds the 1 MiB preview limit/,
    );
    assert.equal(drive.calls.length, 2, "only the age header probe and filename record should be fetched");
    assert.equal(drive.calls[0].start, 0);
    assert.ok(drive.calls[1].end < 3 * MIB);
  } finally {
    drive.restore();
  }
}

async function testAbortDuringRead() {
  const content = Uint8Array.from({ length: 190_000 }, (_, index) => (index * 13) & 0xff);
  const encrypted = await createAgePayload(content);
  const controller = new AbortController();
  let signalReadStarted;
  const readStarted = new Promise((resolve) => { signalReadStarted = resolve; });
  const drive = withMockedDrive(encrypted, async (request, count) => {
    if (count < 3) return null;
    signalReadStarted();
    return new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException("Mock range cancelled", "AbortError"));
      if (request.signal.aborted) abort();
      else request.signal.addEventListener("abort", abort, { once: true });
    });
  });
  const progress = [];
  try {
    const preview = downloadMemoryPreview(createOptions({
      signal: controller.signal,
      maxBytes: MIB,
      onProgress: (downloaded, total) => progress.push([downloaded, total]),
    }));
    await readStarted;
    controller.abort();
    await assert.rejects(preview, { name: "AbortError" });
    const progressAtAbort = progress.length;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(progress.length, progressAtAbort, "progress must stop after cancellation");
    assert.deepEqual(progress, [[0, content.byteLength]]);
  } finally {
    controller.abort();
    drive.restore();
  }
}

async function testCorruptCiphertext() {
  const content = Uint8Array.from({ length: 190_000 }, (_, index) => index & 0xff);
  const encrypted = await createAgePayload(content);
  const marker = new TextEncoder().encode("\n--- ");
  const markerStart = Buffer.from(encrypted).indexOf(marker);
  assert.ok(markerStart >= 0, "fixture should contain an age header separator");
  const headerEnd = encrypted.indexOf(10, markerStart + marker.byteLength);
  assert.ok(headerEnd > markerStart, "fixture should contain the age header line ending");
  encrypted[headerEnd + 1 + 16 + 24] ^= 0x80;
  const drive = withMockedDrive(encrypted);
  try {
    await assert.rejects(
      downloadMemoryPreview(createOptions({
        signal: new AbortController().signal,
        maxBytes: MIB,
        onProgress: () => undefined,
      })),
      /failed authentication/,
    );
  } finally {
    drive.restore();
  }
}

checkFileTypes();
checkPreviewSettings();
await testDecryptedBlobAndProgress();
await testOversizedSkipsPayloadRanges();
await testAbortDuringRead();
await testCorruptCiphertext();
console.log("PASS memory preview download, byte progress, size gate, cancellation, age authentication, MIME detection, and settings migration");
