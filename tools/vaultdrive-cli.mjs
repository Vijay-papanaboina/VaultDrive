#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { MAX_ENCRYPTED_METADATA_BYTES, MAX_METADATA_DETAILS_BYTES, MAX_METADATA_THUMBNAIL_BYTES } from "../lib/metadata-limits.ts";
import { unlockIdentity } from "../lib/vault-key.ts";
import readline from "readline";
import { Writable, Readable } from "stream";
import { pipeline } from "stream/promises";


// Load ES module dependencies from root
import * as fflate from "fflate";
import { Encrypter, identityToRecipient } from "age-encryption";

/**
 * Secure password input using terminal raw mode.
 * Resolves the issue where readline control keys were converted into extra asterisks.
 */
function askPassphrase(query) {
  return new Promise((resolve) => {
    process.stdout.write(query);

    if (!process.stdin.isTTY) {
      // Fallback for non-TTY piped streams (like test scripts)
      const rl = readline.createInterface({
        input: process.stdin,
        output: new Writable({ write: () => {} }) // discard echo
      });
      rl.on("line", (line) => {
        rl.close();
        resolve(line);
      });
      return;
    }

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    let password = "";
    const onData = (char) => {
      if (char === "\n" || char === "\r" || char === "\u0003") {
        // Enter or Ctrl+C
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener("data", onData);
        process.stdout.write("\n");
        if (char === "\u0003") {
          process.exit(0);
        }
        resolve(password);
      } else if (char === "\u007f" || char === "\b") {
        // Backspace
        if (password.length > 0) {
          password = password.slice(0, -1);
          process.stdout.write("\b \b");
        }
      } else {
        // Character input
        password += char;
        process.stdout.write("*");
      }
    };

    process.stdin.on("data", onData);
  });
}

async function unlockVault(keyFile) {
  if (!keyFile || fs.statSync(keyFile).size > 2048) throw new Error("Provide an encrypted vault key with --vault-key.");
  const record = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  return unlockIdentity(record, await askPassphrase("Enter vault passphrase: "));
}

function printUsage() {
  console.log(`
VaultDrive CLI Packaging Tool (.mjs)
-----------------------------
Scans a folder recursively for .webp thumbnails, pairs them with original files,
creates metadata zips, and encrypts them to numbered ID files.

Usage:
  node tools/vaultdrive-cli.mjs [options]

Options:
  --input, -i       Directory with original files and .webp images
  --output, -o      (Optional) Directory where mirrored encrypted structure is written.
                    If omitted, encrypts in-place inside 'encrypted/' folders.
  --start-id, -s    Starting ID number for file naming (increments globally for each file)
  --vault-key, -k   Encrypted vault key file exported from VaultDrive
  --help, -h        Display this help message
`);
}

async function main() {
  const args = process.argv.slice(2);
  let inputDir = "";
  let outputDir = "";
  let startIdStr = "";
  let keyFile = "";
  let showHelp = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input" || args[i] === "-i") {
      inputDir = args[++i];
    } else if (args[i] === "--output" || args[i] === "-o") {
      outputDir = args[++i];
    } else if (args[i] === "--start-id" || args[i] === "-s") {
      startIdStr = args[++i];
    } else if (args[i] === "--vault-key" || args[i] === "-k") {
      keyFile = args[++i];
    } else if (args[i] === "--help" || args[i] === "-h") {
      showHelp = true;
    }
  }

  // 1. Handle help message
  if (showHelp) {
    printUsage();
    process.exit(0);
  }

  // 3. Normal packaging run: check required flags
  if (!inputDir || !startIdStr) {
    console.error("Error: Missing required arguments for encryption packaging. --input (-i) and --start-id (-s) are required.");
    printUsage();
    process.exit(1);
  }

  const currentId = Number(startIdStr);
  if (!/^\d+$/.test(startIdStr) || !Number.isSafeInteger(currentId) || currentId <= 0) {
    console.error("Error: --start-id must be a positive safe integer.");
    process.exit(1);
  }

  if (!fs.existsSync(inputDir)) {
    console.error(`Error: Input directory does not exist: ${inputDir}`);
    process.exit(1);
  }

  // Resolve outputDir relative to inputDir if it's not an absolute path and is provided
  let resolvedOutputDir = "";
  if (outputDir) {
    resolvedOutputDir = path.isAbsolute(outputDir)
      ? outputDir
      : path.resolve(inputDir, outputDir);
  }

  const recipient = await identityToRecipient(await unlockVault(keyFile));

  console.log(`Scanning directory recursively: ${inputDir}`);
  const state = { currentId };
  await processDir(inputDir, inputDir, resolvedOutputDir, recipient, state);

  console.log(`\nSuccess! Processing finished. Ending ID: ${state.currentId}`);
}

const IMAGE_EXTS = /\.(webp|jpg|jpeg|png|gif|avif|bmp|svg)$/i;

async function processDir(currentDir, inputDir, resolvedOutputDir, recipient, state) {
  // Read all items in the current directory
  const items = fs.readdirSync(currentDir, { withFileTypes: true });

  // Separate files and directories
  const files = [];
  const dirs = [];

  for (const entry of items) {
    const item = entry.name;
    const fullPath = path.join(currentDir, item);
    if (resolvedOutputDir && path.resolve(fullPath) === path.resolve(resolvedOutputDir)) continue;
    if (entry.isDirectory()) {
      // Ignore directory named 'encrypted'
      if (item === "encrypted" || item.startsWith(".vaultdrive-cli-")) continue;
      // Also ignore standard ignorable directories
      if (item === ".git" || item === "node_modules" || item === ".next") continue;
      dirs.push(fullPath);
    } else if (entry.isFile()) {
      files.push(item);
    }
  }

  // Filter for image preview files in the current folder
  const imageFiles = files.filter((f) => IMAGE_EXTS.test(f));

  let targetOutputDir = "";
  let hasEncryptedFiles = false;

  if (imageFiles.length > 0) {
    // Determine output directory for this level
    if (resolvedOutputDir) {
      const relPath = path.relative(inputDir, currentDir);
      targetOutputDir = path.join(resolvedOutputDir, relPath);
    } else {
      targetOutputDir = path.join(currentDir, "encrypted");
    }

    const groups = new Map();
    for (const name of files) {
      const stem = path.parse(name).name;
      groups.set(stem, [...(groups.get(stem) ?? []), name]);
    }
    const pairs = [];
    for (const [stem, group] of groups) {
      const images = group.filter((name) => IMAGE_EXTS.test(name));
      if (!images.length || group.length < 2) continue;
      let imageFile;
      if (group.length === 2 && images.length === 1) imageFile = images[0];
      else if (group.length === 2 && images.length === 2) {
        const webpImages = images.filter((name) => /\.webp$/i.test(name));
        if (webpImages.length === 1) imageFile = webpImages[0];
      }
      if (!imageFile) throw new Error(`Ambiguous thumbnail matches for ${stem} in ${currentDir}.`);
      pairs.push([imageFile, group.find((name) => name !== imageFile)]);
    }
    for (const [imageFile, origFile] of pairs) {
      const imagePath = path.join(currentDir, imageFile);

      if (!hasEncryptedFiles) {
        // Create directory on first write at this level
        if (!fs.existsSync(targetOutputDir)) {
          fs.mkdirSync(targetOutputDir, { recursive: true });
        }
        hasEncryptedFiles = true;
      }

      const origPath = path.join(currentDir, origFile);
      const origStat = fs.statSync(origPath);
      const origSize = origStat.size;

      const currentId = state.currentId;
      if (!Number.isSafeInteger(currentId) || currentId <= 0) {
        throw new Error("The next output ID is outside the positive safe integer range.");
      }
      console.log(`[ID ${currentId}] Processing pair in ${path.relative(inputDir, currentDir) || "."}: ${origFile} <-> ${imageFile} (${(origSize / 1024).toFixed(1)} KB)`);

      const metaFileName = `${currentId}.meta`;
      const metaPath = path.join(targetOutputDir, metaFileName);
      const payloadFileName = `${currentId}`;
      const payloadPath = path.join(targetOutputDir, payloadFileName);
      assertOutputPathAvailable(payloadPath);
      assertOutputPathAvailable(metaPath);

      // 1. Create details JSON
      const details = {
        name: origFile,
        date: new Date().toISOString(),
        extra: {
          size_bytes: origSize,
        },
      };

      // 2. Read preview image bytes
      if (fs.statSync(imagePath).size > MAX_METADATA_THUMBNAIL_BYTES) throw new Error("Thumbnail exceeds 24 MiB.");
      if (Buffer.byteLength(JSON.stringify(details)) > MAX_METADATA_DETAILS_BYTES) throw new Error("File details exceed 1 MiB.");
      const imageBytes = new Uint8Array(fs.readFileSync(imagePath));

      // 3. Zip files in-memory preserving original image filename
      const zipData = fflate.zipSync(
        {
          "details.json": fflate.strToU8(JSON.stringify(details)),
          [imageFile]: imageBytes,
        },
        { level: 0 }
      );

      // 4. Encrypt zip bytes using Derived Recipient Key
      const enc = new Encrypter();
      enc.addRecipient(recipient);
      const encryptedBytes = await enc.encrypt(zipData);

      if (encryptedBytes.byteLength > MAX_ENCRYPTED_METADATA_BYTES) throw new Error("Encrypted metadata exceeds 25 MiB.");

      // 5. Encrypt single-pass combined stream: [4-byte len] + [filename] + [file contents] -> age -> <ID>
      const filenameBytes = Buffer.from(origFile, "utf8");
      const lenBuffer = Buffer.alloc(4);
      lenBuffer.writeUInt32BE(filenameBytes.length, 0);
      const headerBuffer = Buffer.concat([lenBuffer, filenameBytes]);

      const nodeFileStream = fs.createReadStream(origPath);
      const combinedNodeStream = Readable.from((async function* () {
        yield headerBuffer;
        for await (const chunk of nodeFileStream) {
          yield chunk;
        }
      })());

      const webCombinedStream = Readable.toWeb(combinedNodeStream);
      const payloadEnc = new Encrypter();
      payloadEnc.addRecipient(recipient);

      const encryptedWebStream = await payloadEnc.encrypt(webCombinedStream);
      const nodeEncryptedReadStream = Readable.fromWeb(encryptedWebStream);

      const stagingDir = fs.mkdtempSync(path.join(targetOutputDir, ".vaultdrive-cli-"));
      const stagedMetaPath = path.join(stagingDir, metaFileName);
      const stagedPayloadPath = path.join(stagingDir, payloadFileName);
      let payloadPublished = false;
      let metaPublished = false;

      try {
        fs.writeFileSync(stagedMetaPath, encryptedBytes, { flag: "wx" });
        await pipeline(
          nodeEncryptedReadStream,
          fs.createWriteStream(stagedPayloadPath, { flags: "wx" })
        );

        // Hard links publish each complete staged file without replacing an existing path.
        publishWithoutOverwrite(stagedPayloadPath, payloadPath);
        payloadPublished = true;
        publishWithoutOverwrite(stagedMetaPath, metaPath);
        metaPublished = true;
      } catch (error) {
        if (payloadPublished && !metaPublished) {
          try {
            unlinkIfSameFile(stagedPayloadPath, payloadPath);
            payloadPublished = false;
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              `Failed to publish metadata and roll back payload ${payloadPath}`
            );
          }
        }
        throw error;
      } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }

      state.currentId++;
    }
  }

  // Recursively process directories
  for (const dir of dirs) {
    await processDir(dir, inputDir, resolvedOutputDir, recipient, state);
  }
}

function assertOutputPathAvailable(outputPath) {
  try {
    fs.lstatSync(outputPath);
    throw new Error(`Refusing to overwrite existing output: ${outputPath}`);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

function publishWithoutOverwrite(stagedPath, outputPath) {
  try {
    fs.linkSync(stagedPath, outputPath);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing output: ${outputPath}`);
    }
    throw error;
  }
}

function unlinkIfSameFile(stagedPath, outputPath) {
  const stagedStat = fs.statSync(stagedPath);
  const publishedStat = fs.lstatSync(outputPath);
  if (
    publishedStat.isFile() &&
    stagedStat.dev === publishedStat.dev &&
    stagedStat.ino === publishedStat.ino
  ) {
    fs.unlinkSync(outputPath);
  }
}

main().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
