import fs from "fs";
import { tmpdir } from "node:os";
import path from "path";
import { registerHooks } from "node:module";
import { spawn, spawnSync } from "child_process";
import assert from "node:assert/strict";


// Core crypto libraries used to verify output
import * as fflate from "fflate";
import { Decrypter, Encrypter } from "age-encryption";

const testRoot = fs.mkdtempSync(path.join(tmpdir(), "vaultdrive-cli-"));
const TEST_DIR = path.join(testRoot, "test-input");
const MIRROR_OUTPUT_DIR = path.join(testRoot, "encrypted-output");
const DECRYPTED_DIR = path.join(testRoot, "decrypted-output");
const PASSPHRASE = "test-secure-passphrase-12345";
const KEY_PATH = path.join(testRoot, "fixture-vault.key");
const START_ID = 100;

// Test cases grouped by directory level
const TEST_LEVELS = {
  ".": [
    { name: "file1.mp4", content: "mock mp4 file content bytes", thumb: "file1.webp", thumbContent: "fake-webp-image-bytes-1" },
    { name: "file4.mkv", content: "correct original file content here", thumb: "file4.webp", thumbContent: "original-thumbnail-bytes-here", isIntentionalFailure: true },
  ],
  "subfolder": [
    { name: "some-extremely-long-filename-to-verify-that-the-cli-tool-properly-handles-long-paths-without-crashing-or-truncating-buffers.txt", content: "simple text details file content", thumb: "some-extremely-long-filename-to-verify-that-the-cli-tool-properly-handles-long-paths-without-crashing-or-truncating-buffers.webp", thumbContent: "fake-webp-image-bytes-2" },
    { name: "file3.bin", content: "random binary content mock data 12345", thumb: "file3.webp", thumbContent: "fake-webp-image-bytes-3" },
  ]
};

const verificationState = {
  file4ExpectedSize: 0,
  file4ExpectedThumb: ""
};

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
// Use the app's browser implementation to verify the CLI's encrypted output.
const { createRecoveryPhrase, recoverIdentity, wrapIdentity, unlockIdentity } = await import("../lib/vault-key.ts");

async function runPackager(args, expectedFailureMessage = null) {
  return new Promise((resolve, reject) => {
    console.log(`\n🚀 Spawning vaultdrive-cli.mjs with args: ${args.join(" ")}`);
    const child = spawn("node", [
      "tools/vaultdrive-cli.mjs",
      "-k", KEY_PATH,
      ...args
    ], { stdio: ["pipe", "pipe", "pipe"] });

    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      output += data;
      process.stdout.write(data);
      if (data.includes("Enter vault passphrase:")) {
        child.stdin.write(PASSPHRASE + "\n");
        child.stdin.end();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data) => {
      output += data;
      process.stderr.write(data);
    });

    child.on("close", (code) => {
      if (expectedFailureMessage !== null) {
        if (code !== 0 && output.includes(expectedFailureMessage)) {
          resolve();
        } else {
          reject(new Error(`Packager did not fail with ${expectedFailureMessage}. Exit code: ${code}\n${output}`));
        }
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Packager exited with code ${code}\n${output}`));
      }
    });
  });
}

async function verifyStartIdValidation() {
  for (const invalidId of ["0", "-1", "1.5", "100junk", "9007199254740992"]) {
    await runPackager([
      "-i", TEST_DIR,
      "-s", invalidId
    ], "Error: --start-id must be a positive safe integer.");
  }
}

async function verifyCollisionProtection() {
  const outputDir = path.join(MIRROR_OUTPUT_DIR, ".");
  const collisions = [
    { id: 9000, existingExtension: "", marker: "preserve-existing-payload" },
    { id: 9001, existingExtension: ".meta", marker: "preserve-existing-metadata" }
  ];

  for (const collision of collisions) {
    const existingPath = path.join(outputDir, `${collision.id}${collision.existingExtension}`);
    const companionExtension = collision.existingExtension ? "" : ".meta";
    const companionPath = path.join(outputDir, `${collision.id}${companionExtension}`);
    const marker = Buffer.from(collision.marker);
    fs.writeFileSync(existingPath, marker, { flag: "wx" });

    try {
      await runPackager([
        "-i", TEST_DIR,
        "-o", MIRROR_OUTPUT_DIR,
        "-s", String(collision.id)
      ], "Refusing to overwrite existing output:");

      assert.deepEqual(fs.readFileSync(existingPath), marker, "Existing output bytes must remain unchanged");
      assert.equal(fs.existsSync(companionPath), false, "A failed package must not leave its companion output");
    } finally {
      fs.rmSync(existingPath, { force: true });
      fs.rmSync(companionPath, { force: true });
    }
  }
}

async function verifyInputSafety() {
  const input = path.join(testRoot, "input-safety");
  const output = path.join(input, "output");
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(input, "photo.jpg"), "original");
  fs.writeFileSync(path.join(input, "photo.webp"), "thumbnail");
  fs.writeFileSync(path.join(output, "ignored.txt"), "not an input");
  fs.writeFileSync(path.join(output, "ignored.webp"), "not a thumbnail");
  fs.symlinkSync(input, path.join(input, "loop"), "dir");
  await runPackager(["-i", input, "-o", output, "-s", "5000"]);
  assert.ok(fs.existsSync(path.join(output, "5000")));
  assert.equal(fs.existsSync(path.join(output, "output")), false);
  assert.equal(fs.existsSync(path.join(output, "5001")), false);

  fs.writeFileSync(path.join(input, "photo.png"), "ambiguous");
  await runPackager(["-i", input, "-o", output, "-s", "5002"], "Ambiguous thumbnail matches");
  fs.unlinkSync(path.join(input, "photo.png"));
  const image = fs.openSync(path.join(input, "photo.webp"), "w");
  fs.ftruncateSync(image, 24 * 1024 * 1024 + 1);
  fs.closeSync(image);
  await runPackager(["-i", input, "-o", output, "-s", "5003"], "Thumbnail exceeds 24 MiB");
}

async function verifyLevel(outputLevelDir, refLevelDir, testCases, identity) {
  console.log(`\n🧪 Verifying files in output level: ${outputLevelDir}`);

  if (!fs.existsSync(outputLevelDir)) {
    throw new Error(`Output directory does not exist: ${outputLevelDir}`);
  }

  const filesInDir = fs.readdirSync(outputLevelDir);
  const metaFiles = filesInDir.filter((f) => f.toLowerCase().endsWith(".meta"));

  if (metaFiles.length !== testCases.length) {
    throw new Error(`Expected ${testCases.length} meta files, but found ${metaFiles.length} at ${outputLevelDir}`);
  }

  let failedIntentionalCount = 0;
  let hasRealFailures = false;

  // Sort metaFiles numerically by their ID
  const sortedMetaFiles = metaFiles.sort((a, b) => {
    const aId = Number(path.parse(a).name);
    const bId = Number(path.parse(b).name);
    return aId - bId;
  });

  for (const metaFile of sortedMetaFiles) {
    const fileId = path.parse(metaFile).name;
    const metaPath = path.join(outputLevelDir, metaFile);

    const report = {
      decryption: { status: "pending", details: "" },
      unzip: { status: "pending", details: "" },
      detailsJson: { status: "pending", details: "" },
      thumbnail: { status: "pending", details: "" },
      payload: { status: "pending", details: "" }
    };

    const printStep = (stepName, stepData) => {
      const icon = stepData.status === "passed" ? "✓" : "✗";
      const color = stepData.status === "passed" ? "\x1b[32m" : "\x1b[31m";
      const reset = "\x1b[0m";
      console.log(`  [${color}${icon}${reset}] ${stepName}: ${stepData.details}`);
    };

    let originalName = "";
    let testCase = null;
    let isIntentionalFailure = false;

    try {
      // 1. Decrypt meta file bytes using age
      let zipBytes;
      try {
        const encryptedBytes = new Uint8Array(fs.readFileSync(metaPath));
        const dec = new Decrypter();
        dec.addIdentity(identity);
        zipBytes = await dec.decrypt(encryptedBytes);
        report.decryption = { status: "passed", details: "Decrypted successfully using unlocked vault identity" };
      } catch (decErr) {
        report.decryption = { status: "failed", details: `Decryption failed: ${decErr.message}` };
        throw decErr;
      }

      // 2. Unzip contents in-memory
      let unzipped;
      try {
        unzipped = fflate.unzipSync(zipBytes);
        report.unzip = { status: "passed", details: "Zip archive decompressed successfully" };
      } catch (unzipErr) {
        report.unzip = { status: "failed", details: `Decompression failed: ${unzipErr.message}` };
        throw unzipErr;
      }

      // 3. Verify details.json structure and values
      const detailsBytes = unzipped["details.json"];
      if (!detailsBytes) {
        report.detailsJson = { status: "failed", details: "details.json file missing from the decrypted package" };
        throw new Error("details.json missing");
      }

      let details;
      try {
        details = JSON.parse(fflate.strFromU8(detailsBytes));
      } catch (jsonErr) {
        report.detailsJson = { status: "failed", details: `JSON parse failed: ${jsonErr.message}` };
        throw jsonErr;
      }

      originalName = details.name;
      testCase = testCases.find((tc) => tc.name === originalName);
      if (!testCase) {
        report.detailsJson = { status: "failed", details: `Filename in JSON "${originalName}" does not match any test case.` };
        throw new Error(`Filename in JSON "${originalName}" not found in test suite.`);
      }
      isIntentionalFailure = testCase.isIntentionalFailure ?? false;

      console.log(`\nChecking ${metaFile} (${originalName})${isIntentionalFailure ? " [Intentional Failure Case]" : ""}...`);

      const expectedSize = isIntentionalFailure ? verificationState.file4ExpectedSize : Buffer.byteLength(testCase.content);
      if (details.extra?.size_bytes !== expectedSize) {
        report.detailsJson = { status: "failed", details: `Size mismatch! Expected: ${expectedSize} bytes, Decrypted: ${details.extra?.size_bytes} bytes` };
        throw new Error("JSON Size mismatch");
      }
      report.detailsJson = { status: "passed", details: `Valid schema. Matches name "${details.name}" and size ${details.extra.size_bytes} bytes` };

      // 4. Verify thumbnail image bytes
      const thumbEntry = Object.entries(unzipped).find(([name]) => name !== "details.json");
      if (!thumbEntry) {
        report.thumbnail = { status: "failed", details: "Thumbnail image missing from decrypted package" };
        throw new Error("Thumbnail missing");
      }

      const thumbBytes = thumbEntry[1];
      const expectedThumb = isIntentionalFailure ? verificationState.file4ExpectedThumb : testCase.thumbContent;
      const thumbContent = fflate.strFromU8(thumbBytes);
      if (thumbContent !== expectedThumb) {
        report.thumbnail = { status: "failed", details: `Byte mismatch! Image bytes did not match the original webp file.` };
        throw new Error("Thumbnail mismatch");
      }
      report.thumbnail = { status: "passed", details: `Image bytes ("${thumbEntry[0]}") match the original webp thumbnail perfectly` };

      // 5. Verify original file payload
      const payloadPath = path.join(outputLevelDir, String(fileId));
      if (!fs.existsSync(payloadPath)) {
        report.payload = { status: "failed", details: `Payload file not found on disk at ${payloadPath}` };
        throw new Error("Payload file not found");
      }

      let decryptedPayload;
      try {
        const rawBuffer = new Uint8Array(fs.readFileSync(payloadPath));
        const dec = new Decrypter();
        dec.addIdentity(identity);
        decryptedPayload = await dec.decrypt(rawBuffer);
      } catch (payErr) {
        report.payload = { status: "failed", details: `Payload verification failed: ${payErr.message}` };
        throw payErr;
      }

      const expectedPayload = Buffer.from(testCase.content);
      const isPayloadMatch = Buffer.compare(Buffer.from(decryptedPayload), expectedPayload) === 0;
      if (!isPayloadMatch) {
        report.payload = { status: "failed", details: "Byte mismatch! Decrypted payload does not match original file." };
        throw new Error("Payload content mismatch");
      }
      report.payload = { status: "passed", details: `Payload bytes match the original file "${originalName}" perfectly` };

      // Write decrypted payload file to disk for inspection
      const decryptedFilePath = path.join(DECRYPTED_DIR, originalName);
      fs.mkdirSync(path.dirname(decryptedFilePath), { recursive: true });
      fs.writeFileSync(decryptedFilePath, decryptedPayload);

      // Print all passed steps
      printStep("Age Decryption", report.decryption);
      printStep("Zip Decompression", report.unzip);
      printStep("details.json Verification", report.detailsJson);
      printStep("thumbnail.webp Verification", report.thumbnail);
      printStep("Payload Verification", report.payload);

      if (isIntentionalFailure) {
        throw new Error(`Intentional failure case succeeded when it was expected to fail.`);
      }

    } catch (err) {
      if (isIntentionalFailure) {
        failedIntentionalCount++;
        if (report.decryption.status !== "pending") printStep("Age Decryption", report.decryption);
        if (report.unzip.status !== "pending") printStep("Zip Decompression", report.unzip);
        if (report.detailsJson.status !== "pending") printStep("details.json Verification", report.detailsJson);
        if (report.thumbnail.status !== "pending") printStep("thumbnail.webp Verification", report.thumbnail);
        if (report.payload.status !== "pending") printStep("Payload Verification", report.payload);
        
        console.log(`  \x1b[33m⚠️ Verification failed as expected!\x1b[0m`);
      } else {
        hasRealFailures = true;
        if (report.decryption.status !== "pending") printStep("Age Decryption", report.decryption);
        if (report.unzip.status !== "pending") printStep("Zip Decompression", report.unzip);
        if (report.detailsJson.status !== "pending") printStep("details.json Verification", report.detailsJson);
        if (report.thumbnail.status !== "pending") printStep("thumbnail.webp Verification", report.thumbnail);
        if (report.payload.status !== "pending") printStep("Payload Verification", report.payload);
        
        console.log(`  \x1b[31m❌ Verification failed!\x1b[0m error: ${err.message}`);
      }
    }
  }

  if (hasRealFailures) {
    throw new Error("One or more real verification checks failed.");
  }

  return failedIntentionalCount;
}

async function verifyAllLevels(outputBaseDir, isMirrorMode) {
  const identity = await unlockIdentity(JSON.parse(fs.readFileSync(KEY_PATH)), PASSPHRASE);

  let totalFailedIntentional = 0;

  for (const [level, testCases] of Object.entries(TEST_LEVELS)) {
    const levelOutputDir = isMirrorMode
      ? path.join(outputBaseDir, level)
      : path.join(TEST_DIR, level, "encrypted");

    const refLevelDir = path.join(TEST_DIR, level);
    const failedIntentionalCount = await verifyLevel(levelOutputDir, refLevelDir, testCases, identity);
    totalFailedIntentional += failedIntentionalCount;
  }

  if (totalFailedIntentional !== 1) {
    throw new Error(`Intentional failure checks did not fail properly. Expected 1 failure, got ${totalFailedIntentional}`);
  }
}

function recreateCleanTestDir() {
  for (const directory of [TEST_DIR, MIRROR_OUTPUT_DIR, DECRYPTED_DIR]) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(MIRROR_OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(DECRYPTED_DIR, { recursive: true });

  console.log("📦 Creating mock files in the temporary folder...");
  for (const [level, testCases] of Object.entries(TEST_LEVELS)) {
    const levelDir = path.join(TEST_DIR, level);
    fs.mkdirSync(levelDir, { recursive: true });
    testCases.forEach((tc) => {
      fs.writeFileSync(path.join(levelDir, tc.name), tc.content);
      fs.writeFileSync(path.join(levelDir, tc.thumb), tc.thumbContent);
    });
  }

  // Set reference verification values for intentional failure (searching all levels)
  const file4Case = Object.values(TEST_LEVELS).flat().find(tc => tc.isIntentionalFailure);
  verificationState.file4ExpectedSize = Buffer.byteLength(file4Case.content);
  verificationState.file4ExpectedThumb = file4Case.thumbContent;
}

async function run() {
  try {
    // === PHASE 1: TEST MIRROR MODE (-o flag set) ===
    console.log("\n==================================================");
    console.log("🚀 PHASE 1: Testing Mirrored Structure Mode (-o)");
    console.log("==================================================");
    recreateCleanTestDir();

    const phrase = await createRecoveryPhrase();
    const identity = recoverIdentity(phrase);
    assert.equal(phrase.split(" ").length, 24);
    const record = await wrapIdentity(identity, PASSPHRASE);
    assert.equal(await unlockIdentity(record, PASSPHRASE), identity);
    await assert.rejects(unlockIdentity(record, "wrong passphrase"));
    await assert.rejects(unlockIdentity({ ...record, revision: 2 }, PASSPHRASE));
    const next = await wrapIdentity(identity, "new test passphrase", 2);
    assert.equal(next.vaultId, record.vaultId);
    assert.notEqual(next.salt, record.salt);
    assert.equal(await unlockIdentity(next, "new test passphrase"), identity);
    assert.throws(() => recoverIdentity("invalid phrase"));
    fs.writeFileSync(KEY_PATH, JSON.stringify(record));
    await verifyStartIdValidation();

    await runPackager([
      "-i", TEST_DIR,
      "-o", MIRROR_OUTPUT_DIR,
      "-s", String(START_ID)
    ]);

    // Corrupt reference values for verify level intentional check
    verificationState.file4ExpectedSize = 999999;
    verificationState.file4ExpectedThumb = "original-thumbn";

    await verifyAllLevels(MIRROR_OUTPUT_DIR, true);
    const output = path.join(testRoot, "cli-output");
    const meta = fs.readdirSync(MIRROR_OUTPUT_DIR).find(name => name.endsWith(".meta"));
    for (const [index, args] of [["-f", path.join(MIRROR_OUTPUT_DIR, meta)], ["-d", MIRROR_OUTPUT_DIR]].entries()) {
      const destination = index === 0 ? path.join(testRoot, "single-output") : output;
      const result = spawnSync(process.execPath, [
        "tools/decrypt-file.mjs", "-k", KEY_PATH, ...args, "-o", destination,
      ], { input: PASSPHRASE + "\n", encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(path.join(destination, "meta", path.parse(meta).name + ".details.json")));
    }
    assert.equal(fs.readFileSync(path.join(output, "file1.mp4"), "utf8"), TEST_LEVELS["."][0].content);
    const encrypt = new Encrypter();
    encrypt.addRecipient(record.vaultId);
    const name = Buffer.from("../escape.txt");
    const unsafe = await encrypt.encrypt(name);
    const unsafeMetadata = await encrypt.encrypt(fflate.zipSync({ "details.json": Buffer.from(JSON.stringify({ name: "../escape.txt" })) }));
    fs.writeFileSync(path.join(testRoot, "unsafe.meta"), unsafeMetadata);
    const archive = await encrypt.encrypt(fflate.zipSync({ "../../escape.txt": name }));
    const wrongSize = await encrypt.encrypt(fflate.zipSync({
      "details.json": Buffer.from(JSON.stringify({ name: "wrong-size.txt", extra: { size_bytes: 0 } })),
    }));
    fs.writeFileSync(path.join(testRoot, "mismatch.meta"), wrongSize);
    const valid = fs.readFileSync(path.join(MIRROR_OUTPUT_DIR, path.parse(meta).name));
    for (const [file, bytes] of [["unsafe", unsafe], ["mismatch", unsafe], ["bad-archive.meta", archive], ["truncated", valid.subarray(0, -1)]]) {
      const input = path.join(testRoot, file);
      fs.writeFileSync(input, bytes);
      const result = spawnSync(process.execPath, [
        "tools/decrypt-file.mjs", "-k", KEY_PATH, "-f", input, "-o", output,
      ], { input: PASSPHRASE + "\n", encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.ok(!fs.existsSync(path.join(testRoot, "escape.txt")));
      assert.ok(!fs.existsSync(path.join(output, "wrong-size.txt")));
      assert.ok(!fs.readdirSync(output).some(name => name.endsWith(".part")));
    }
    assert.equal(fs.readFileSync(path.join(output, "file1.mp4"), "utf8"), TEST_LEVELS["."][0].content);
    assert.equal(fs.readFileSync(path.join(output, "file4.mkv"), "utf8"), TEST_LEVELS["."][1].content);
    const standalone = path.join(testRoot, "standalone");
    fs.writeFileSync(standalone, valid);
    const restored = spawnSync(process.execPath, [
      "tools/decrypt-file.mjs", "-k", KEY_PATH, "-f", standalone, "-o", output,
    ], { input: PASSPHRASE + "\n", encoding: "utf8" });
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(fs.readFileSync(path.join(output, "standalone")), fs.readFileSync(path.join(output, "file1.mp4")));
    await verifyCollisionProtection();
    await verifyInputSafety();
    const existing = fs.readFileSync(path.join(output, "file1.mp4"));
    const collision = spawnSync(process.execPath, ["tools/decrypt-file.mjs", "-k", KEY_PATH, "-f", path.join(MIRROR_OUTPUT_DIR, path.parse(meta).name), "-o", output], { input: PASSPHRASE + "\n", encoding: "utf8" });
    assert.equal(collision.status, 1);
    assert.deepEqual(fs.readFileSync(path.join(output, "file1.mp4")), existing);
    assert.ok(!fs.readdirSync(output).some(name => name.endsWith(".part")));
    console.log("🟢 Phase 1 (Mirror Mode) Passed.");

    // === PHASE 2: TEST IN-PLACE MODE (no -o flag) ===
    console.log("\n==================================================");
    console.log("🚀 PHASE 2: Testing In-Place Mode (no -o)");
    console.log("==================================================");
    recreateCleanTestDir();

    await runPackager([
      "-i", TEST_DIR,
      "-s", String(START_ID)
    ]);

    // Corrupt reference values for verify level intentional check
    verificationState.file4ExpectedSize = 999999;
    verificationState.file4ExpectedThumb = "original-thumbn";

    await verifyAllLevels(TEST_DIR, false);
    console.log("🟢 Phase 2 (In-Place Mode) Passed.");

    fs.rmSync(testRoot, { recursive: true, force: true });
    console.log("\n🎉 ALL TEST PHASES SUCCEEDED!");
  } catch (err) {
    fs.rmSync(testRoot, { recursive: true, force: true });
    console.error("\n❌ TEST FAILED:", err);
    process.exit(1);
  }
}

run();
