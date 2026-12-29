#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { unlockIdentity } from "../lib/vault-key.ts";
import { MAX_ENCRYPTED_METADATA_BYTES } from "../lib/metadata-limits.ts";
import readline from "readline";
import { Writable, Readable } from "stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";

// Load ES module dependencies from root
import { Decrypter } from "age-encryption";
import { unzipSync } from "fflate";

/**
 * Secure password input using terminal raw mode.
 */
function askPassphrase(query) {
  return new Promise((resolve) => {
    process.stdout.write(query);

    if (!process.stdin.isTTY) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: new Writable({ write: () => {} })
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
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener("data", onData);
        process.stdout.write("\n");
        if (char === "\u0003") {
          process.exit(0);
        }
        resolve(password);
      } else if (char === "\u007f" || char === "\b") {
        if (password.length > 0) {
          password = password.slice(0, -1);
          process.stdout.write("\b \b");
        }
      } else {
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
VaultDrive Decryption Tool
-----------------------------
Decrypts one or more encrypted files recursively.

Usage:
  node tools/decrypt-file.mjs [options]

Options:
  --file, -f        Path to an encrypted payload or .meta file. Keep the .meta beside the payload to restore its name.
  --dir, -d         Path to a directory containing encrypted files to scan recursively
  --output, -o      (Optional) Directory where mirrored decrypted structure is written.
                    If omitted, decrypts in-place inside 'decrypted/' folders.
  --vault-key, -k   Encrypted vault key file exported from VaultDrive
  --help, -h        Display this help message
`);
}

/**
 * Detects if a file is age-encrypted.
 */
function detectFileType(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const magicBuffer = Buffer.alloc(21);
    const bytesRead = fs.readSync(fd, magicBuffer, 0, 21, 0);
    if (bytesRead === 21 && magicBuffer.toString("utf8") === "age-encryption.org/v1") {
      return { isAge: true };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error detecting file type for ${filePath}: ${message}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Error closing file descriptor for ${filePath}: ${message}`);
      }
    }
  }
  return { isAge: false };
}

function safeName(name) {
  if (!name || name === "." || name === ".." || /[\\/:\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Unsafe decrypted filename.");
  }
  return name;
}

function payloadDetails(files) {
  const details = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(files["details.json"]));
  if (typeof details?.name !== "string") throw new Error("Missing metadata filename.");
  const size = details.extra?.size_bytes;
  if (size !== undefined && (!(typeof size === "number" || (typeof size === "string" && size.trim())) ||
      !Number.isSafeInteger(Number(size)) || Number(size) < 0)) {
    throw new Error("Invalid metadata file size.");
  }
  return { name: safeName(details.name), expectedSize: size === undefined ? undefined : Number(size) };
}

async function decryptSinglePassPayload(filePath, outputDir, identity, metadata) {
  const sidecar = filePath + ".meta";
  if (!metadata && fs.existsSync(sidecar)) metadata = payloadDetails(await readMetaZip(sidecar, identity));
  const { name, expectedSize } = metadata ?? { name: path.basename(filePath) };
  const outputPath = path.join(outputDir, safeName(name));
  const dec = new Decrypter();
  dec.addIdentity(identity);
  const input = fs.createReadStream(filePath);
  let temporary;
  try {
    const decrypted = await dec.decrypt(Readable.toWeb(input));
    const candidate = path.join(outputDir, randomUUID() + ".part");
    const file = await fs.promises.open(candidate, "wx", 0o600);
    temporary = candidate;
    await pipeline(Readable.fromWeb(decrypted), file.createWriteStream());
    if (expectedSize !== undefined && (await fs.promises.stat(temporary)).size !== expectedSize) {
      throw new Error("The decrypted file size does not match its metadata.");
    }
    await fs.promises.link(temporary, outputPath);
    return outputPath;
  } finally {
    input.destroy();
    if (temporary) await fs.promises.unlink(temporary);
  }
}

async function readMetaZip(filePath, identity) {
  if (fs.statSync(filePath).size > MAX_ENCRYPTED_METADATA_BYTES) throw new Error("Metadata file is too large.");

  const dec = new Decrypter();
  dec.addIdentity(identity);

  const nodeReadStream = fs.createReadStream(filePath);
  const chunks = [];
  try {
    const decrypted = await dec.decrypt(Readable.toWeb(nodeReadStream));
    for await (const chunk of Readable.fromWeb(decrypted)) chunks.push(chunk);
  } finally {
    nodeReadStream.destroy();
  }
  const zipBytes = Buffer.concat(chunks);

  // Unzip in-memory
  let expanded = 0;
  const files = unzipSync(zipBytes, {
    filter(entry) {
      safeName(entry.name);
      expanded += entry.originalSize;
      if (expanded > MAX_ENCRYPTED_METADATA_BYTES) throw new Error("Metadata archive is too large.");
      return true;
    },
  });

  if (!files["details.json"]) throw new Error("Missing details.json.");
  return files;
}

async function decryptMetaZip(filePath, outputDir, identity, metadata) {
  const files = await readMetaZip(filePath, identity);
  if (metadata) metadata.set(filePath, payloadDetails(files));
  const metaId = path.basename(filePath).replace(/\.meta$/i, "");
  // Ensure flattened meta folder exists at target output level
  const metaOutputDir = path.join(outputDir, "meta");
  if (!fs.existsSync(metaOutputDir)) {
    fs.mkdirSync(metaOutputDir, { recursive: true });
  }

  const extractedPaths = [];

  for (const [entryName, entryBytes] of Object.entries(files)) {
    let targetFileName = entryName;
    if (entryName === "details.json") {
      targetFileName = `${metaId}.details.json`;
    } else {
      targetFileName = `${metaId}.thumbnail${path.extname(entryName)}`;
    }
    const targetPath = path.join(metaOutputDir, safeName(targetFileName));
    const temporary = path.join(metaOutputDir, randomUUID() + ".part");
    fs.writeFileSync(temporary, entryBytes, { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(temporary, targetPath);
    } finally {
      fs.unlinkSync(temporary);
    }
    extractedPaths.push(targetFileName);
  }

  return `meta/ [${extractedPaths.join(", ")}]`;
}

async function processDir(currentDir, baseInputDir, resolvedOutputDir, identity, state) {
  const items = fs.readdirSync(currentDir, { withFileTypes: true });
  const files = [];
  const dirs = [];

  for (const item of items) {
    const fullPath = path.join(currentDir, item.name);
    if (item.isDirectory()) {
      if (item.name === "node_modules" || item.name === ".git") {
        continue;
      }
      dirs.push(fullPath);
    } else if (item.isFile()) {
      files.push(fullPath);
    }
  }

  // Filter files that are age files
  const ageFiles = [];
  for (const filePath of files) {
    const info = detectFileType(filePath);
    if (info.isAge) {
      ageFiles.push({ filePath, info });
    }
  }

  if (ageFiles.length > 0) {
    let targetOutputDir = "";
    if (resolvedOutputDir) {
      const relPath = path.relative(baseInputDir, currentDir);
      targetOutputDir = path.join(resolvedOutputDir, relPath);
    } else {
      targetOutputDir = path.join(currentDir, "decrypted");
    }

    if (!fs.existsSync(targetOutputDir)) {
      fs.mkdirSync(targetOutputDir, { recursive: true });
    }

    const metadata = new Map();
    const isSidecar = file => /\.meta$/i.test(file.filePath);
    ageFiles.sort((a, b) => Number(isSidecar(b)) - Number(isSidecar(a)));
    for (const { filePath } of ageFiles) {
      state.totalFiles++;
      const fileName = path.basename(filePath);
      console.log(`Processing file: ${fileName}...`);
      try {
        let resolvedOutputPath = "";
        if (fileName.toLowerCase().endsWith(".meta")) {
          resolvedOutputPath = await decryptMetaZip(filePath, targetOutputDir, identity, metadata);
        } else {
          resolvedOutputPath = await decryptSinglePassPayload(filePath, targetOutputDir, identity, metadata.get(filePath + ".meta"));
        }
        console.log(`  \x1b[32m✓ Decrypted:\x1b[0m ${fileName} -> ${resolvedOutputPath}`);
        state.successCount++;
      } catch (err) {
        console.error(`  \x1b[31m✗ Failed:\x1b[0m ${fileName} - ${err.message}`);
      }
    }
  }

  // Process subdirectories recursively
  for (const dir of dirs) {
    if (path.basename(dir) === "decrypted") {
      continue;
    }
    await processDir(dir, baseInputDir, resolvedOutputDir, identity, state);
  }
}

async function main() {
  const args = process.argv.slice(2);
  let filePath = "";
  let dirPath = "";
  let outputDir = "";
  let keyFile = "";
  let showHelp = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" || args[i] === "-f") {
      filePath = args[++i];
    } else if (args[i] === "--dir" || args[i] === "-d") {
      dirPath = args[++i];
    } else if (args[i] === "--output" || args[i] === "-o") {
      outputDir = args[++i];
    } else if (args[i] === "--vault-key" || args[i] === "-k") {
      keyFile = args[++i];
    } else if (args[i] === "--help" || args[i] === "-h") {
      showHelp = true;
    }
  }

  if (showHelp) {
    printUsage();
    process.exit(0);
  }

  if (!filePath && !dirPath) {
    console.error("Error: Missing required argument --file (-f) or --dir (-d).");
    printUsage();
    process.exit(1);
  }

  if (filePath && dirPath) {
    console.error("Error: Cannot specify both --file and --dir.");
    process.exit(1);
  }

  if (filePath) {
    if (!fs.existsSync(filePath)) {
      console.error(`Error: Encrypted file does not exist at ${filePath}`);
      process.exit(1);
    }
    const info = detectFileType(filePath);
    if (!info.isAge) {
      console.error(`Error: File at ${filePath} is not a valid age-encrypted file.`);
      process.exit(1);
    }

    const identity = await unlockVault(keyFile);

    const destDir = outputDir || ".";
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    console.log(`Processing file: ${path.basename(filePath)}...`);
    try {
      let resolvedOutputPath = "";
      if (path.basename(filePath).toLowerCase().endsWith(".meta")) {
        resolvedOutputPath = await decryptMetaZip(filePath, destDir, identity);
      } else {
        resolvedOutputPath = await decryptSinglePassPayload(filePath, destDir, identity);
      }
      console.log(`  \x1b[32m✓ Decrypted:\x1b[0m ${path.basename(filePath)} -> ${resolvedOutputPath}`);
    } catch (err) {
      console.error(`  \x1b[31m✗ Failed:\x1b[0m ${path.basename(filePath)} - ${err.message}`);
      process.exit(1);
    }
  }

  if (dirPath) {
    if (!fs.existsSync(dirPath)) {
      console.error(`Error: Directory does not exist at ${dirPath}`);
      process.exit(1);
    }

    const identity = await unlockVault(keyFile);

    const resolvedOutputDir = outputDir ? path.resolve(outputDir) : "";
    const baseInputDir = path.resolve(dirPath);

    console.log(`Scanning directory recursively: ${dirPath}`);
    const state = { totalFiles: 0, successCount: 0 };
    await processDir(baseInputDir, baseInputDir, resolvedOutputDir, identity, state);

    if (state.totalFiles === 0) {
      console.error(`\nError: No age-encrypted files found in directory ${dirPath}`);
      process.exit(1);
    }

    console.log(`\n🎉 Decryption finished. Successfully decrypted: ${state.successCount}/${state.totalFiles} file(s).`);
    if (state.successCount !== state.totalFiles) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
