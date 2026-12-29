# Encrypted GDrive

VaultDrive is a client-side encrypted file browser for Google Drive, OneDrive, Dropbox, Amazon S3, Google Cloud Storage, and Azure Blob Storage. File contents and metadata are end-to-end encrypted using `age-encryption`.

All sensitive cryptographic operations, including vault key generation and wrapping and data decryption, occur strictly client-side in the browser. Encrypted payload downloads go directly to the browser. Dropbox uploads use a bounded server relay for encrypted chunks. The Next.js backend handles authentication, small control requests, and bounded metadata operations. It never sees your unencrypted data or encryption key.

## Core Features

- **Storage Sources**: Connect a Google Drive, OneDrive, or Dropbox folder, Amazon S3 bucket, Google Cloud Storage bucket, or Azure Blob container from Sources. Bucket uploads and deletion are separate permissions per connection. Use **Rename source** in the Sources menu or edit the name in bucket settings. Names are unique per account and leave the storage path intact.
- **End-to-End Encryption**: Files and their metadata (stored as encrypted `.meta` ZIP archives) are encrypted using `age-encryption`. Each account uses a random X25519 age identity. A separate passphrase-derived key protects that identity.
- **Passphrase Gating**: VaultDrive authenticates the encrypted identity before opening files. Create a vault, confirm your 24 recovery words and choose a passphrase of at least 12 characters.
- **Global, Local, and Recursive Search**:
  - **In-Folder Search**: Real-time filtering within the current directory with space-insensitive matching.
  - **Recursive Folder Search**: Open any folder in recursive search mode to crawl its subfolders, aggregate `.meta` files, and browse the entire subtree in one view.
  - **Loaded Files Search**: Use the global search dialog to find files already decrypted for the current source. Use recursive folder search to load a whole subtree.
- **Performance Optimized**:
  - Heavy cryptographic decryption is offloaded to a dynamic browser Web Worker pool, with a shared client-side decryption pipeline used by both normal and recursive views.
  - Local search and sort use a dedicated browser worker so large decrypted folders stay responsive during reordering and filtering, with search inputs debounced (350ms) to avoid redundant computations.
  - File grids utilize a paginated layout (32 items per page) with responsive pagination controls to avoid DOM overload and ensure rapid rendering.
- **Rclone Selection & Export**: Select specific files to export an ID list and fetch your raw encrypted data from Google Drive using Rclone command-line utilities.
- **Browser Downloads**: From the selection toolbar, choose between exporting `files.txt` or fetching encrypted payloads directly from the connected provider, decrypting, and saving the selected originals in the browser. Individual and selected-file downloads share configurable limits, defaulting to three active files and four ordered range requests per file, with per-file pause and resume controls. Paused files retain their progress and free a slot for waiting downloads. Recoverable read interruptions can Continue from the committed offset; write or integrity failures require discard and restart. Google Drive uses a short-lived read-only token. OneDrive and Dropbox use temporary download URLs. Bucket reads use short-lived signed GET URLs bound to an object revision. The browser holds these capabilities in memory.
- **Streaming Media Preview**: MP4 previews fetch encrypted ranges directly from the connected provider and decrypt authenticated age records into MP4Box/MSE. Optional disk caching stores encrypted MP4 ranges; the normal MP4 path does not write plaintext to disk. Native/fallback formats use a direct encrypted stream and temporary plaintext browser storage where needed. Unsupported formats fall back to Download.
- **Image, Audio, and PDF Previews**: The browser downloads and decrypts the full file in memory before opening PhotoSwipe, native audio controls, or the self-hosted PDF.js viewer. Set preview size limits in Download and preview settings. The defaults are 25 MiB for images, 100 MiB for audio, and 50 MiB for PDFs.
- **Encrypted Uploads**: Age payloads decrypt directly to the original file bytes. The encrypted `.meta` file supplies the download name. The browser sends encrypted payloads and metadata directly to Drive or Cloud Storage resumable sessions, S3 multipart sessions, or Azure block uploads. For Dropbox, the server forwards 4 MiB encrypted chunks to a resumable upload session and keeps the access token private. The encrypted payload limit is 350 GiB. Close the upload window to continue in the background. Once the payload session is ready, use **Transfers** to pause, resume or retry without picking the file again. The file reference and retry state stay in memory until completion, cancellation, leaving the source, reload or vault lock.
- **Encrypted Metadata Editing**: Edit the fields stored in `details.json` or the thumbnail. A separate confirmed Trash action moves the verified pair to Google Drive Trash, the OneDrive recycle bin, or Dropbox deleted files, including from a multi-selection.
- **Object deletion**: In **Sources → Storage permissions**, enable **Allow file deletion** for S3, Google Cloud Storage or Azure Blob. S3 requires `s3:DeleteObject` on the configured prefix. Google Cloud requires `storage.objects.delete` and Azure requires blob delete permission. VaultDrive checks both objects and deletes the payload before its metadata using conditional requests. Recovery depends on provider retention settings.
- **Modern UI/UX**: Built with Tailwind CSS v4 and Base UI, featuring custom scrollbars, micro-animations, and a highly polished dark mode.

## Tech Stack

- **Framework**: [Next.js 16](https://nextjs.org/) (App Router)
- **UI Library**: [React 19](https://react.dev/)
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/)
- **Components**: [Base UI](https://base-ui.com/) & custom themed components
- **Authentication**: [Better Auth](https://better-auth.com/) using Google OAuth and PostgreSQL through a standard `pg` pool
- **Storage**: [Google Drive API (v3)](https://developers.google.com/drive/api/v3/reference), [OneDrive via Microsoft Graph](https://learn.microsoft.com/en-us/graph/api/resources/onedrive), [Dropbox API](https://www.dropbox.com/developers/documentation/http/documentation), [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/API/Welcome.html), [Google Cloud Storage](https://docs.cloud.google.com/storage/docs), [Azure Blob Storage](https://learn.microsoft.com/en-us/azure/storage/blobs/)
- **Encryption**: [`age-encryption`](https://github.com/FiloSottile/age) & [`fflate`](https://github.com/101arrowz/fflate)
- **Search**: [`Fuse.js`](https://fusejs.io/)

## Documentation

For an in-depth look at how the system maintains zero-knowledge privacy while interacting with connected storage:

1. [Architecture & Decryption Flow](./docs/architecture.md) - Learn about session setup, direct encrypted data transfers, client-side decryption, the shared browser shell, and recursive search.
2. [Routes & Components](./docs/routes.md) - Understand the Next.js API endpoints, shared view components, and page-specific wiring.
3. [CLI Tools & Selection Export](./docs/tools.md) - Details on browser downloads, Rclone export, folder-flattening, and the local Node.js decryption/packaging script tools.

## Getting Started

Use Node.js 22.18 or newer for the app and local preview tests.

1. **Install Dependencies**:
   ```bash
   pnpm install --frozen-lockfile
   ```

2. **Setup Environment**:
   Create a `.env.local` file with the following variables:
   ```env
   DATABASE_URL=postgresql://vaultdrive:change_me@localhost:5432/vaultdrive
   BETTER_AUTH_URL=http://localhost:3000
   NEXT_PUBLIC_BETTER_AUTH_URL=http://localhost:3000
   BETTER_AUTH_SECRET=your_secret_here
   AUTH_GOOGLE_ID=your_google_oauth_client_id
   AUTH_GOOGLE_SECRET=your_google_oauth_client_secret
   STORAGE_CREDENTIAL_KEY=your_64_hex_digit_encryption_key
   ```
   Set `DATABASE_URL` to a standard PostgreSQL connection URI. For a TLS-required hosted database, include `sslmode=verify-full`, for example `postgresql://user:password@db.example.com:5432/vaultdrive?sslmode=verify-full`. Local PostgreSQL may omit the `sslmode` query parameter when its server does not require TLS.
   VaultDrive uses the same Google OAuth web client for identity-only sign-in and manual Drive consent. In Google Auth Platform, keep the existing `$BETTER_AUTH_URL/api/auth/callback/google` authorized redirect URI and add `$BETTER_AUTH_URL/api/sources/connect/google/callback` to the same client. Enable the Google Drive API for its project. VaultDrive requests Drive access when the user clicks **Connect Google Drive**. The backend issues a short-lived read-only Google access token for direct browser payload reads. Google grants that token account-wide read access, while VaultDrive restricts its own routes to the selected folder. Generate the storage encryption key with `openssl rand -hex 32`, keep it in deployment secrets, and retain it across deploys so existing storage grants remain readable.

3. **Initialize PostgreSQL Tables**:
   Set `DATABASE_URL` to a real PostgreSQL connection, then run:
   ```bash
   pnpm db:migrate
   ```
   The command applies Better Auth's schema first, then runs pending storage SQL in order. It records applied files and their checksums in `vaultdrive_schema_migrations`. Existing databases get their initial storage schema checked before those files are recorded. Rerunning the command skips recorded files.

   Run migrations as a deployment step before routing traffic to the new version. Use a direct PostgreSQL connection or a session-pooled connection for this command because it holds an advisory lock for the session. Keep applied migration files immutable and add a new numbered SQL file for each schema change. The runner owns the transaction for new files, so omit transaction wrappers.

4. **Run the Development Server**:
   ```bash
   npm run dev
   # or
   pnpm dev
   ```
   The first development run or production build downloads and verifies the pinned Mozilla PDF.js generic viewer release. The app serves the resulting assets locally from `public/pdf-viewer`.

5. Open [http://localhost:3000](http://localhost:3000) to sign in. From Sources, choose **Connect storage**, select **Google Drive**, authorize the connection, and pick an existing VaultDrive folder or My Drive. Open a source to create or restore the vault. Files encrypted with a previous identity cannot be opened by a new vault.

### Vault keys and recovery

Each connection has its own vault, passphrase, recovery words and encrypted key record in PostgreSQL. On unlock and passphrase change, VaultDrive syncs two encrypted files only to that connection's root, using two stable, opaque 32-character filenames with a `.dat` extension. Read-only sources are skipped. Use **Vault key and backups** to verify copies and export an offline key file.

Migration 010 archives the previous account-wide encrypted record. To keep opening files encrypted with that key, import its exported key file or a matching source backup into the intended connection before creating a new vault. A key can belong to only one active connection per account. Disconnecting a source removes its database record. Export the key before disconnecting a read-only source.

Keep the 24 recovery words offline. They grant access to the entire vault. Use **Use recovery phrase** to restore the identity with a new passphrase. If the database record is missing, you can also import a key file from a source or offline export and unlock it with its passphrase.

A passphrase change rewraps the same identity. Old copies remain usable with their old passphrases. The new architecture has no email-derived key fallback. Keep any earlier files and keys separately.

### Verification

Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build`. Set `VAULTDRIVE_STORAGE_TEST_DATABASE_URL` to a disposable PostgreSQL database and run `pnpm test:migrations` before `pnpm test:storage`. CI runs these checks with its own PostgreSQL service.

### Deployment

Deploy the frontend and backend together. In browser network tools, original payload GETs and preview Range requests should target the connected provider. If a Dropbox host blocks cross-origin range reads, VaultDrive relays the requested encrypted range. Dropbox uploads use the authenticated source chunk endpoint. Other providers receive upload PUTs directly. Session setup, metadata completion, and other control requests should target `/api/sources/{sourceId}/...`. See the [cloud storage guide](./docs/cloud-storage/README.md) for the connector architecture. Set `VAULTDRIVE_CSP_REPORT_ONLY=1` at build time to inspect trial content-policy violations in the browser console. No violation reports are collected by VaultDrive.

### OneDrive

Register a Microsoft Entra application for organizational and personal Microsoft accounts. Add a **Web** redirect URI matching `$BETTER_AUTH_URL/api/sources/connect/onedrive/callback` exactly. Configure delegated Microsoft Graph `Files.ReadWrite` and request `offline_access` for refresh. Set `STORAGE_MICROSOFT_ID` to the application client ID and `STORAGE_MICROSOFT_SECRET` to the client secret value in the server environment. Use the existing `STORAGE_CREDENTIAL_KEY` and run `pnpm db:migrate` before deploying.

Sign in with Google, choose **Connect storage → OneDrive**, authorize Microsoft access and select a folder. Microsoft grants access to the signed-in user's files. VaultDrive checks each request against the selected root and keeps the encrypted refresh grant on the server. Disconnect removes the grant from VaultDrive. To revoke consent at Microsoft, remove the app from your Microsoft account permissions.

### Dropbox

Create a scoped app in the [Dropbox App Console](https://www.dropbox.com/developers/apps) with **Full Dropbox** access for folder selection. Enable `files.metadata.read`, `files.content.read`, and `files.content.write` in Permissions. Register the exact redirect URI `$BETTER_AUTH_URL/api/sources/connect/dropbox/callback`. Set `STORAGE_DROPBOX_ID` to the app key and `STORAGE_DROPBOX_SECRET` to the app secret on the server. Keep the existing `STORAGE_CREDENTIAL_KEY` and run `pnpm db:migrate` before deployment.

Sign in with Google, choose **Connect storage → Dropbox**, approve access and select a folder. The app requests offline access and encrypts the refresh grant. VaultDrive checks folder membership for each operation and compares the Dropbox revision before edits and deletion. Disconnect removes the stored grant. You can also revoke the app in Dropbox connected apps.

### Amazon S3 pilot

VaultDrive can browse, preview, and download encrypted files from a private general purpose S3 bucket. To upload encrypted files, enable **Allow uploads** for the source after granting the role multipart permissions. Initialize the schema with `pnpm db:migrate`. See [Amazon S3 setup](./docs/cloud-storage/README.md#amazon-s3-pilot) for IAM, bucket CORS, and connection steps.

### Google Cloud Storage

Run `pnpm db:migrate` and configure the Vercel OIDC broker. From Sources, connect a private bucket for browsing, previews, and downloads. Uploads are optional and use the same browser-side encryption. See [Google Cloud Storage setup](./docs/cloud-storage/README.md#google-cloud-storage) for federation, IAM, and CORS.

### Azure Blob Storage

Run `pnpm db:migrate` and configure Vercel OIDC. Then connect a private container in Sources. See [Azure setup](./docs/cloud-storage/README.md#azure-blob-storage) for managed identity, Azure roles, and CORS.
