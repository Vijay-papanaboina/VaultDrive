import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { EncryptedMetaCache } from "../lib/encrypted-meta-cache.ts";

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

const [
  { downloadMemoryPreview },
  { getPreviewFileType },
  settings,
  age,
  { matchesMetadataRevision, reconcileMetadataCache },
  { decryptMetaZip, encryptMetaZip },
  metadataLimits,
] = await Promise.all([
  import("../lib/memory-preview-download.ts"),
  import("../lib/preview-file-type.ts"),
  import("../lib/download-settings.ts"),
  import("age-encryption"),
  import("../lib/meta-decryption.ts"),
  import("../lib/crypto.ts"),
  import("../lib/metadata-limits.ts"),
]);

const { Encrypter, identityToRecipient } = age;
const { DEFAULT_DOWNLOAD_SETTINGS, parseDownloadSettings, isPreviewSizeSettingValue } = settings;
const {
  MAX_ENCRYPTED_METADATA_BYTES,
  MAX_METADATA_DETAILS_BYTES,
  MAX_METADATA_THUMBNAIL_BYTES,
  METADATA_THUMBNAIL_LIMIT_MESSAGE,
} = metadataLimits;
const MIB = 1024 * 1024;
const IDENTITY = await age.generateX25519Identity();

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

function makeCachedMetaFile(driveFile, thumbnailUrl, extra = {}) {
  return {
    driveFile,
    originalFileName: driveFile.name.replace(/\.meta$/i, ""),
    decrypted: true,
    status: "decrypted",
    details: { name: driveFile.name },
    thumbnailUrl,
    ...extra,
  };
}

function testMetadataCacheReconciliation() {
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const revokedUrls = [];
  URL.revokeObjectURL = (url) => revokedUrls.push(url);

  try {
    const cachedDriveFile = {
      id: "revision-file",
      name: "revision-file.meta",
      size: "1200",
      modifiedTime: "2026-12-19T00:00:00.000Z",
      revision: "provider-revision-1",
    };
    const cached = makeCachedMetaFile(cachedDriveFile, "blob:retained-thumbnail");
    const unchanged = { ...cachedDriveFile };
    assert.equal(matchesMetadataRevision(cachedDriveFile, unchanged), true);
    const retained = reconcileMetadataCache([unchanged], [cached])[0];
    assert.notStrictEqual(retained, cached, "reconciliation should return an updated immutable cache entry");
    assert.deepEqual(retained.driveFile, unchanged);
    assert.equal(retained.thumbnailUrl, cached.thumbnailUrl);
    assert.deepEqual(revokedUrls, [], "a matching metadata revision should retain its thumbnail URL");

    const changedRevision = { ...cachedDriveFile, revision: "provider-revision-2" };
    const encrypted = new EncryptedMetaCache();
    const bytes = new Uint8Array([1, 2, 3]);
    encrypted.set(cachedDriveFile, bytes);
    structuredClone(bytes, { transfer: [bytes.buffer] });
    const workerInput = encrypted.get(unchanged);
    assert.deepEqual([...workerInput], [1, 2, 3]);
    structuredClone(workerInput, { transfer: [workerInput.buffer] });
    assert.deepEqual([...encrypted.get(unchanged)], [1, 2, 3]);
    assert.equal(encrypted.get(changedRevision), undefined);
    encrypted.set(changedRevision, new Uint8Array([4]));
    encrypted.clear();
    assert.equal(encrypted.get(changedRevision), undefined);
    assert.equal(changedRevision.size, cachedDriveFile.size, "the provider revision fixture keeps the same size");
    assert.equal(matchesMetadataRevision(cachedDriveFile, changedRevision), false);
    const refreshed = reconcileMetadataCache([changedRevision], [cached]);
    assert.equal(refreshed[0].decrypted, false, "changed provider revisions must be decrypted again");
    assert.equal(refreshed[0].status, "pending");
    assert.deepEqual(revokedUrls, ["blob:retained-thumbnail"], "obsolete thumbnail URLs should be revoked");

    revokedUrls.length = 0;
    const oldFiles = [
      makeCachedMetaFile({ id: "old-a", name: "old-a.meta", size: "1", modifiedTime: "t1", revision: "r1" }, "blob:old-a"),
      makeCachedMetaFile({ id: "old-b", name: "old-b.meta", size: "2", modifiedTime: "t2", revision: "r2" }, "blob:old-b"),
    ];
    const sameCountNewListing = [
      { id: "new-a", name: "new-a.meta", size: "1", modifiedTime: "t1", revision: "r1" },
      { id: "new-b", name: "new-b.meta", size: "2", modifiedTime: "t2", revision: "r2" },
    ];
    const replacedIds = reconcileMetadataCache(sameCountNewListing, oldFiles);
    assert.equal(replacedIds.length, oldFiles.length, "the listing and cache should have the same count");
    assert.deepEqual(replacedIds.map((file) => file.driveFile.id), ["new-a", "new-b"]);
    assert.ok(replacedIds.every((file) => !file.decrypted && file.status === "pending"));
    assert.deepEqual(revokedUrls, ["blob:old-a", "blob:old-b"]);

    revokedUrls.length = 0;
    const failedCache = makeCachedMetaFile(
      unchanged,
      "blob:failed-thumbnail",
      { status: "error", decryptError: "previous decryption failed" },
    );
    const retry = reconcileMetadataCache([unchanged], [failedCache]);
    assert.notStrictEqual(retry[0], failedCache, "failed decrypted entries must not be reused");
    assert.equal(retry[0].decrypted, false);
    assert.equal(retry[0].status, "pending");
    assert.equal("decryptError" in retry[0], false);
    assert.deepEqual(revokedUrls, ["blob:failed-thumbnail"]);
  } finally {
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
}

async function testMetadataLimitsAndRoundTrip() {
  assert.equal(MAX_METADATA_THUMBNAIL_BYTES, 24 * MIB);
  assert.equal(MAX_METADATA_DETAILS_BYTES, MIB);
  assert.equal(MAX_ENCRYPTED_METADATA_BYTES, 25 * MIB);

  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("metadata validation must finish before network access");
  };

  try {
    await assert.rejects(
      encryptMetaZip(IDENTITY, {
        details: { name: "large-thumbnail.bin" },
        thumbnailBytes: new Uint8Array(MAX_METADATA_THUMBNAIL_BYTES + 1),
        thumbnailFilename: "large.webp",
      }),
      new RegExp(METADATA_THUMBNAIL_LIMIT_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    assert.equal(networkCalls, 0, "oversized thumbnail rejection should precede network access");

    await assert.rejects(
      encryptMetaZip(IDENTITY, {
        details: { name: "large-details.bin", extra: { text: "x".repeat(MAX_METADATA_DETAILS_BYTES) } },
        thumbnailBytes: null,
        thumbnailFilename: null,
      }),
      /File details exceed 1 MiB\./,
    );
    assert.equal(networkCalls, 0, "oversized details rejection should precede network access");

    for (const bad of [
      { name: "bad", description: {} },
      { name: "bad", date: null },
      { name: "bad", extra: [] },
      { name: "bad", extra: { size_bytes: "NaN" } },
    ]) {
      await assert.rejects(encryptMetaZip(IDENTITY, { details: bad, thumbnailBytes: null, thumbnailFilename: null }));
      const enc = new Encrypter();
      enc.addRecipient(await age.identityToRecipient(IDENTITY));
      const { zipSync, strToU8 } = await import("fflate");
      const payload = await enc.encrypt(zipSync({ "details.json": strToU8(JSON.stringify(bad)) }));
      await assert.rejects(decryptMetaZip(IDENTITY, payload));
    }
    await encryptMetaZip(IDENTITY, { details: { name: "ok", extra: { size_bytes: "321", other: true } }, thumbnailBytes: null, thumbnailFilename: null });

    const details = {
      name: "ordinary-fixture.bin",
      description: "metadata round trip",
      extra: { size_bytes: 321, category: "fixture" },
    };
    const thumbnailBytes = Uint8Array.from([0, 1, 2, 127, 128, 254, 255]);
    const encrypted = await encryptMetaZip(IDENTITY, {
      details,
      thumbnailBytes,
      thumbnailFilename: "preview.png",
    });
    const decrypted = await decryptMetaZip(IDENTITY, encrypted);
    assert.deepEqual(decrypted.details, details);
    assert.equal(decrypted.thumbnailFilename, "preview.png");
    assert.equal(decrypted.thumbnailMimeType, "image/png");
    assert.deepEqual(decrypted.thumbnailBytes, thumbnailBytes);
    assert.equal(networkCalls, 0, "local ZIP and age metadata encryption should not access the network");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function createAgePayload(content) {
  const recipient = await identityToRecipient(IDENTITY);
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  return encrypter.encrypt(content);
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
    assert.ok(drive.calls.length >= 2, "the test should fetch encrypted age records by range");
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
    assert.equal(drive.calls.length, 1, "only the age header probe should be fetched");
    assert.equal(drive.calls[0].start, 0);
  } finally {
    drive.restore();
  }
}

async function testPayloadBoundaries() {
  const { openRandomAccessAgeReader } = await import("../lib/random-access-age-reader.ts");
  const { openStorageRead } = await import("../lib/storage-read.ts");
  const open = () => openRandomAccessAgeReader({
    identity: IDENTITY,
    source: openStorageRead("preview-storage", "preview-meta"),
  });
  const bytes = Uint8Array.from({ length: 131072 }, (_, i) => i % 251);
  const drive = withMockedDrive(await createAgePayload(bytes));
  try {
    const reader = await open();
    try {
      assert.equal(reader.originalSize, bytes.length);
      assert.deepEqual(await reader.read(65530, 21), bytes.slice(65530, 65551));
      assert.deepEqual(await reader.read(bytes.length - 1, 1), bytes.slice(-1));
      await assert.rejects(reader.read(bytes.length, 1), /outside/);
    } finally {
      reader.close();
    }
    await assert.rejects(downloadMemoryPreview({
      ...createOptions({ signal: new AbortController().signal, maxBytes: MIB, onProgress: () => {} }),
      expectedSize: bytes.length - 1,
    }), /does not match its metadata/);
  } finally {
    drive.restore();
  }
  const empty = await createAgePayload(new Uint8Array());
  const emptyDrive = withMockedDrive(empty);
  try {
    const reader = await open();
    assert.equal(reader.originalSize, 0);
    reader.close();
    empty[empty.length - 1] ^= 1;
    await assert.rejects(open(), /failed authentication/);
  } finally {
    emptyDrive.restore();
  }
}

async function testAbortDuringRead() {
  const content = Uint8Array.from({ length: 190_000 }, (_, index) => (index * 13) & 0xff);
  const encrypted = await createAgePayload(content);
  const controller = new AbortController();
  let signalReadStarted;
  const readStarted = new Promise((resolve) => { signalReadStarted = resolve; });
  const drive = withMockedDrive(encrypted, async (request, count) => {
    if (count < 2) return null;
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
testMetadataCacheReconciliation();
await testMetadataLimitsAndRoundTrip();
await testDecryptedBlobAndProgress();
await testOversizedSkipsPayloadRanges();
await testPayloadBoundaries();
await testAbortDuringRead();
await testCorruptCiphertext();
console.log("PASS metadata cache reconciliation, metadata limits and round trip, memory preview download, byte progress, size gate, cancellation, age authentication, MIME detection, and settings migration");
