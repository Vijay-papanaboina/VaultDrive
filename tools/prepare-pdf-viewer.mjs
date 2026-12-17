import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDirectory = path.join(root, "public");
const outputDirectory = path.join(publicDirectory, "pdf-viewer");
const bridgeFile = path.join(root, "tools", "pdf-viewer", "vaultdrive.mjs");
const release = "6.5.438";
const archiveUrl = "https://github.com/mozilla/pdf.js/releases/download/v6.5.438/pdfjs-6.5.438-dist.zip";
const archiveApiUrl = "https://api.github.com/repos/mozilla/pdf.js/releases/assets/699100208";
const archiveSha256 = "fcbe9ba21d9911843e3502adc178a7f549a524a4055f887bedc942e5490c6ba1";
const markerName = ".vaultdrive-assets.json";
const require = createRequire(import.meta.url);
const pdfPackagePath = require.resolve("pdfjs-dist/package.json");
const packageInfo = JSON.parse(await readFile(pdfPackagePath, "utf8"));
if (packageInfo.version !== release) {
  throw new Error(`The PDF.js viewer and pdfjs-dist must both be version ${release}.`);
}
const pdfPackageDirectory = path.dirname(pdfPackagePath);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const requiredFiles = [
  "LICENSE",
  "build/pdf.mjs",
  "build/pdf.worker.mjs",
  "build/pdf.renderer.mjs",
  "build/pdf.sandbox.mjs",
  "web/viewer.css",
  "web/viewer.html",
  "web/viewer.mjs",
  "web/vaultdrive.mjs",
  "web/locale/locale.json",
];

async function isPrepared() {
  try {
    const marker = JSON.parse(await readFile(path.join(outputDirectory, markerName), "utf8"));
    if (marker.release !== release || marker.archiveSha256 !== archiveSha256 || marker.assetLayout !== 2) {
      return false;
    }
    await Promise.all(requiredFiles.map((file) => access(path.join(outputDirectory, file))));
    const viewer = await readFile(path.join(outputDirectory, "web/viewer.html"), "utf8");
    return /<script type="module" src="\.\/vaultdrive\.mjs"><\/script>\s*<script src="viewer\.mjs" type="module"><\/script>/.test(viewer);
  } catch {
    return false;
  }
}

async function downloadArchive() {
  let response;
  try {
    response = await fetch(archiveUrl, { signal: AbortSignal.timeout(30_000) });
  } catch {
    response = null;
  }
  if (!response?.ok) {
    response = await fetch(archiveApiUrl, {
      headers: { Accept: "application/octet-stream", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(30_000),
    });
  }
  if (!response.ok) throw new Error(`Could not download the official PDF.js release (HTTP ${response.status}).`);
  const archive = new Uint8Array(await response.arrayBuffer());
  if (sha256(archive) !== archiveSha256) throw new Error("The downloaded PDF.js release did not match its expected SHA-256 hash.");
  return archive;
}

function validateArchivePath(name) {
  const normalized = name.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "..") ||
    !(normalized === "LICENSE" || normalized.startsWith("build/") || normalized.startsWith("web/"))
  ) {
    throw new Error(`The PDF.js release contains an unexpected path: ${name}`);
  }
  return normalized;
}

async function prepare(bridge) {
  const stageDirectory = await mkdtemp(path.join(publicDirectory, ".pdf-viewer-stage-"));
  const backupDirectory = `${outputDirectory}.backup-${process.pid}`;
  let movedOldDirectory = false;
  try {
    const files = unzipSync(await downloadArchive());
    for (const file of ["build/pdf.worker.mjs", "build/pdf.renderer.mjs", "build/pdf.sandbox.mjs"]) {
      const installed = await readFile(path.join(pdfPackageDirectory, file));
      if (!files[file] || sha256(installed) !== sha256(files[file])) {
        throw new Error(`The installed pdfjs-dist asset ${file} does not match the official viewer release.`);
      }
      files[file] = installed;
    }
    const writes = [];
    for (const [archivePath, bytes] of Object.entries(files)) {
      if (archivePath.endsWith("/")) continue;
      if (archivePath === "web/compressed.tracemonkey-pldi-09.pdf") continue;
      const relativePath = validateArchivePath(archivePath);
      const destination = path.join(stageDirectory, relativePath);
      writes.push((async () => {
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, bytes);
      })());
    }
    await Promise.all(writes);

    const viewerFile = path.join(stageDirectory, "web", "viewer.html");
    const viewer = await readFile(viewerFile, "utf8");
    const viewerTag = '<script src="viewer.mjs" type="module"></script>';
    const workerDirective = "worker-src 'self' blob:;";
    if (!viewer.includes(viewerTag) || !viewer.includes(workerDirective)) {
      throw new Error("The PDF.js release viewer entry point changed unexpectedly.");
    }
    await writeFile(viewerFile, viewer
      .replace(workerDirective, "worker-src 'self' data:;")
      .replace(viewerTag, '<script type="module" src="./vaultdrive.mjs"></script>\n  ' + viewerTag));
    await writeFile(path.join(stageDirectory, "web", "vaultdrive.mjs"), bridge);
    const marker = {
      release,
      archiveSha256,
      assetLayout: 2,
    };
    await writeFile(path.join(stageDirectory, markerName), `${JSON.stringify(marker, null, 2)}\n`);
    await Promise.all(requiredFiles.map((file) => access(path.join(stageDirectory, file))));

    await rm(backupDirectory, { recursive: true, force: true });
    try {
      await rename(outputDirectory, backupDirectory);
      movedOldDirectory = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(stageDirectory, outputDirectory);
    } catch (error) {
      if (movedOldDirectory) await rename(backupDirectory, outputDirectory);
      movedOldDirectory = false;
      throw error;
    }
    await rm(backupDirectory, { recursive: true, force: true });
  } finally {
    await rm(stageDirectory, { recursive: true, force: true });
    if (movedOldDirectory) await rm(backupDirectory, { recursive: true, force: true });
  }
}

await mkdir(publicDirectory, { recursive: true });
let bridge;
try {
  bridge = await readFile(bridgeFile, "utf8");
} catch {
  throw new Error("The PDF.js viewer bridge is missing at tools/pdf-viewer/vaultdrive.mjs.");
}
if (await isPrepared()) {
  const outputBridge = path.join(outputDirectory, "web", "vaultdrive.mjs");
  if (bridge !== await readFile(outputBridge, "utf8")) await writeFile(outputBridge, bridge);
} else {
  await prepare(bridge);
}
