import assert from "node:assert/strict";
import { generateX25519Identity, Decrypter } from "age-encryption";
import {
  createResumablePayloadContext,
  createResumableEncryptedPayloadStream,
  encryptedPayloadSize,
} from "../lib/resumable-payload.ts";
import { resumableStatus, validateRetryCompletion } from "../lib/resumable-status.ts";
import { directGcsUpload } from "../lib/direct-gcs-upload.ts";

const identity = await generateX25519Identity();
const context = await createResumablePayloadContext(identity);
const bytes = Uint8Array.from({ length: 200000 }, (_, i) => i % 251);
const file = new File([bytes], "fixture");
const stream = (offset = 0) => createResumableEncryptedPayloadStream(file, context, offset);
const collect = async (value) => new Uint8Array(await new Response(value).arrayBuffer());

// The complete stream decrypts with the standard age implementation.
const full = await collect(stream());
assert.equal(full.length, encryptedPayloadSize(file, context));
const decrypter = new Decrypter();
decrypter.addIdentity(identity);
const plain = await decrypter.decrypt(full);
assert.deepEqual(plain, bytes);
for (const length of [0, 1, 65536, 65537, 131072]) {
  const sample = new File([bytes.slice(0, length)], "sample");
  const encrypted = await collect(createResumableEncryptedPayloadStream(sample, context));
  assert.equal(encrypted.length, encryptedPayloadSize(sample, context));
  assert.deepEqual(await decrypter.decrypt(encrypted), bytes.slice(0, length));
  assert.deepEqual(await collect(createResumableEncryptedPayloadStream(sample, context, encrypted.length - 1)), encrypted.slice(-1));
}

// Resume works within the prefix and records, at a record boundary, and at EOF.
const prefixSize = context.header.length + 16;
for (const offset of [0, 1, prefixSize, prefixSize + 65536, prefixSize + 65552, full.length - 1, full.length]) {
  assert.deepEqual(await collect(stream(offset)), full.subarray(offset));
}
for (const offset of [-1, 0.5, NaN, Infinity, full.length + 1]) {
  assert.throws(() => stream(offset));
}

// Reading and cancellation do not cause eager reads of the source file.
let slices = 0;
const tracked = {
  size: file.size,
  slice(...args) {
    slices++;
    return file.slice(...args);
  },
};
const reader = createResumableEncryptedPayloadStream(tracked, context).getReader();
await reader.read();
assert.equal(slices, 0);
await reader.read();
assert.equal(slices, 1);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(slices, 1);
await reader.cancel();
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(slices, 1);

// Only explicit completion statuses and valid incomplete ranges are accepted.
for (const status of [200, 201]) {
  assert.equal(resumableStatus(new Response(null, { status }), 10, "test").complete, true);
}
for (const status of [202, 204]) {
  assert.throws(() => resumableStatus(new Response(null, { status }), 10, "test"));
}
assert.equal(resumableStatus(new Response(null, { status: 308 }), 10, "test").offset, 0);
assert.equal(resumableStatus(new Response(null, { status: 308, headers: { Range: "bytes=0-8" } }), 10, "test").offset, 9);
for (const range of ["bytes=0-9", "bytes=0-9007199254740991", "bad"]) {
  const response = new Response(null, { status: 308, headers: { Range: range } });
  assert.throws(() => resumableStatus(response, 10, "test"));
}
assert.throws(() => validateRetryCompletion(true, 9, 10, "test"));
validateRetryCompletion(true, 10, 10, "test");

// GCS redirects are rejected while its 308 without Location remains visible.
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.redirect, "error");
    return new Response(null, { status: 308 });
  };
  const response = await directGcsUpload(
    "https://storage.googleapis.com/bucket/object?upload_id=abc",
    "bytes */10",
    undefined,
    new AbortController().signal,
  );
  assert.equal(response.status, 308);
} finally {
  globalThis.fetch = originalFetch;
}
console.log("Resumable upload tests passed");
