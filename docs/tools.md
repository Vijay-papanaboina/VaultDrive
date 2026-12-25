# Command Line Tools & Selection Export

This document explains the browser file-selection/download workflow, integration with Rclone, and the suite of Node.js scripts in the [tools/](../tools/) directory.

---

## 1. UI File Selection & Rclone Bulk Download

Files are stored in Google Drive as opaque, end-to-end encrypted payloads (named with numeric IDs) alongside `.meta` description sidecars. VaultDrive supports both direct browser downloads and an encrypted-file export workflow.

VaultDrive can also create new pairs in the browser. It preserves the CLI payload layout (`[4-byte filename length][filename][file bytes]` inside an age stream), so browser uploads remain decryptable with `decrypt-file.mjs`.

To download files, VaultDrive provides a bulk-download helper pipeline:

### Workflow
1. **Select Files**: Click the **Select Files** button in the [DriveHeader](../components/drive-header.tsx) to activate selection checkboxes.
2. **Select Target Files**: Click on individual file cards or use global search to select files across multiple visited folders.
3. **Choose a download mode** from the header:
   - **Download Original Files** fetches each paired payload, stream-decrypts it in the browser, and saves the plaintext using the filename embedded in the payload. Chromium browsers with File System Access support write chunks directly to disk; other browsers use a Blob fallback. Individual and selected-file downloads share a FIFO queue, defaulting to three active files and four ordered range requests per file.
   - **Download File List** downloads a local `files.txt` containing a line-separated list of relative folder paths and numeric payload filenames.
4. **Fetch Using Rclone** (for the file-list mode): An interactive dialog displays the rclone commands to copy the encrypted files to your machine using the downloaded `files.txt`:
   ```bash
   rclone copy "mygdrive:" ./encrypted-files --files-from files.txt
   ```
5. **Flatten Directory (Optional)**: If you want to pull files out of their subfolders into the root destination folder:
   ```bash
   find . -mindepth 1 -type f -exec mv -t . {} +
   ```
6. **Decrypt Locally** (for the Rclone workflow): Run the local decryption utility `decrypt-file.mjs` against the downloaded directory to reconstruct the original filenames and unencrypted file payloads.

### Individual Card Downloads

Every successfully decrypted card exposes a download icon on hover, and the same action is available in the card detail modal. The browser resolves the matching payload by using the `.meta` Drive file ID, the `.meta` file's parent folder, and the metadata filename without `.meta`. Encrypted bytes come directly from Google Drive, not through an app proxy. Downloads support pause and resume; recoverable read interruptions can Continue from the committed offset, while write or integrity failures require discard and restart. The navbar's Downloads button shows each file's current stage and byte progress.

Audio and video cards also expose **Preview**. MP4 previews fetch encrypted ranges directly from Google Drive and decrypt authenticated age records in the browser for MP4Box/MSE. Seeks can request ranges not yet fetched. Data stays in memory by default, with an optional encrypted disk cache. Native and fallback playback may use temporary plaintext browser storage; unsupported formats fall back to Download.

## Editing metadata

Open a decrypted card and choose **Edit** to change the fields stored in `details.json` (`name`, `description`, `date`, and `extra`) or replace/remove its thumbnail. The browser rebuilds and age-encrypts the metadata ZIP, then sends the ciphertext to `PUT /api/sources/{sourceId}/meta/{fileId}`. Only the existing `.meta` file content is replaced; the paired encrypted original payload, Drive filename, parent folder, and other Drive metadata are not changed.

The web OAuth configuration uses Drive write access so the authenticated server proxy can update existing vault sidecars. Users with an older read-only session must sign in again to grant the new permission.

---

## 2. CLI Tools Suite

VaultDrive provides command-line scripts inside the `tools/` directory. These tools are built using native Node.js ESM and depend on shared packages in the repository (e.g. `@scure/base`, `age-encryption`, and `fflate`). Make sure dependencies are installed first:
```bash
pnpm install
```

### A. VaultDrive CLI Packaging Tool
* **File Path**: [tools/vaultdrive-cli.mjs](../tools/vaultdrive-cli.mjs)
* **Purpose**: Scans a local folder recursively for original files and webp/image thumbnails, packages them into encrypted `.meta` zip archives, and encrypts the files to numbered ID files ready for upload.

#### Options
* `--input`, `-i`: (Required) Input directory containing the original unencrypted files and their `.webp` thumbnails.
* `--start-id`, `-s`: (Required) Starting positive safe integer ID for encrypted output. IDs increment globally.
* `--output`, `-o`: (Optional) Directory where the encrypted output structure is saved. If omitted, saves inside `encrypted/` subfolders within the input directory.
* `--vault-key`, `-k`: (Required) Encrypted key file from **Vault key and backups**. Enter the passphrase when prompted.

The packager skips symlinks and its output subtree. Each stem must identify one original and one thumbnail; for two images, a single WebP is selected as the thumbnail. Ambiguous matches are rejected. Thumbnails are limited to 24 MiB.

The packager refuses to replace an existing payload or sidecar. It writes each pair to a staging directory and publishes the payload before the sidecar. Use an output filesystem that supports hard links.

#### Usage Example
```bash
# Package a folder starting with ID 100
node tools/vaultdrive-cli.mjs -k ./export.dat -i /path/to/my-photos -s 100 -o /path/to/upload-package
```

---

### B. VaultDrive Decryption Utility
* **File Path**: [tools/decrypt-file.mjs](../tools/decrypt-file.mjs)
* **Purpose**: Decrypts downloaded age-encrypted payloads and `.meta` packages locally using a passphrase, restoring the original filenames and directory hierarchy.

Payload files produced by the packager decrypt to a four-byte big-endian filename length, a UTF-8 filename, and the original file bytes. The browser download path uses the same format and the same unlocked age identity, but consumes the payload as a stream and writes chunks to the selected destination instead of first creating a complete decrypted output file.

#### Options
* `--vault-key`, `-k`: (Required) Encrypted key file for the vault.
* `--file`, `-f`: Path to a single encrypted payload or `.meta` file.
* `--dir`, `-d`: Path to a directory containing encrypted files to scan and decrypt recursively.
* `--output`, `-o`: (Optional) Directory where the decrypted mirror structure is written. If omitted, decrypts in-place inside `decrypted/` folders.

Restores refuse to overwrite existing files. Metadata thumbnails are named `<ID>.thumbnail.<ext>`, and publication requires a filesystem supporting hard links.

#### Usage Example
```bash
# Decrypt an entire directory of downloaded files
node tools/decrypt-file.mjs -k ./export.dat -d ./encrypted-files -o ./my-restored-files
```

---

### C. CLI Integration Test Suite
* **File Path**: [tools/test-cli.mjs](../tools/test-cli.mjs)
* **Purpose**: Performs local end-to-end integration tests to verify the cryptographic packaging and decryption scripts. 

#### What it tests
1. Generates mock file types (videos, text files, thumbnails).
2. Spawns `vaultdrive-cli.mjs` to package the test files.
3. Spawns `decrypt-file.mjs` to decrypt the packaged files.
4. Programmatically verifies decryption success, zip decompression integrity, schema validations, thumbnail checksums, and payload byte parity.

#### Usage
```bash
node tools/test-cli.mjs
```
