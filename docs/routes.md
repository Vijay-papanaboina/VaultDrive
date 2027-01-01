# Routes and Components

VaultDrive uses the Next.js App Router. Authenticated routes handle folder and metadata operations and create small JSON upload/download sessions. Original encrypted payload downloads, preview Range reads, and resumable upload chunks then move directly between the browser and the connected provider.

## Page Routes

- `/app/sources/[sourceId]/browse/layout.tsx` mounts a separate CryptoProvider for each connection. Leaving the source clears the unlocked key.
- `/`: Validates the session against PostgreSQL before redirecting to `/sources`. The sign-in page stays visible for expired or revoked sessions. Google sign-in requests only identity scopes.
- `/sources`: Lists storage connections and starts Google Drive, OneDrive, or Dropbox authorization or bucket setup.
- `/sources/[sourceId]/setup`: Lets a signed-in user choose a Google Drive, OneDrive, or Dropbox folder for a new source.
- `/sources/[sourceId]/setup/azure`: Shows the source-specific Azure federation, role, CORS, and upload and deletion settings.
- `/sources/[sourceId]/setup/gcs`: Shows the broker and per-source service account setup, CORS, and upload and deletion settings.
- `/sources/[sourceId]/setup/s3`: Shows the External ID and configures the bucket, region, prefix, and IAM role. After connecting, use this page to enable or disable uploads and deletion independently.
- `/drive`: Redirects to Sources. Old folder and search URLs redirect into the sole active Drive source when one exists.
- `/sources/[sourceId]/browse/[folderId]`: The folder browser page that mounts `FolderView` to fetch, decrypt, and display `.meta` items in a specific directory.
- `/sources/[sourceId]/browse/[folderId]/search`: Recursive search page that mounts `SearchView` to recursively fetch, decrypt, and display all files under a selected folder and its subdirectories.

## API Routes (Auth, Control, and Metadata)

Better Auth stores application sessions and identity accounts in PostgreSQL through the `pg` pool. Storage connections and their encrypted refresh grants are stored separately. Google refresh and write credentials remain server-side. For payload reads, the server requests a separate token with exactly the `drive.readonly` scope and returns it only with a validated JSON download session. Browser-facing Better Auth access-token and refresh-token paths are disabled, while server-side auth APIs remain available.

- `/api/auth/[...all]/route.ts`: Better Auth endpoints managing Google OAuth, session cookies, and PostgreSQL connections. HTTP access-token and refresh-token paths are disabled.
- Browsing and metadata reads use Better Auth’s encrypted one-hour session cookie. The home page, connection setup, vault key operations, writes and credential issuance check PostgreSQL directly. When the cached cookie expires, the next API request checks the session token against PostgreSQL. A valid session receives a new encrypted cookie in the response. A revoked session can still serve cached reads until the cookie expires or a fresh check clears it.
- `GET /api/session/verify` rechecks the session for page redirects and forwards Better Auth’s cookie updates. Missing or expired sessions clear the token and cached session cookies and return to sign-in. API callers receive a marked 401 so the browser can return to sign-in without treating provider access errors as account failures.
- `GET /api/vault?sourceId=<id>` returns the encrypted key record for the signed-in user's active connection. `PUT` at the same URL creates the record or replaces it with the next revision for that vault.
- `POST /api/vault/backups?sourceId=<id>` syncs both encrypted copies only to that writable source. Add `&verify=1` to recheck previously synced copies.
- `POST /api/sources/connect/google` begins manual PKCE authorization, and `GET /api/sources/connect/google/callback` consumes the one-time state for the same session.
- `POST /api/sources/connect/onedrive` starts Microsoft PKCE consent. `GET /api/sources/connect/onedrive/callback` consumes the session-bound state and creates a pending source.
- `POST /api/sources/connect/dropbox` begins scoped PKCE consent. `GET /api/sources/connect/dropbox/callback` exchanges the code for an encrypted offline grant and creates a pending source.
- `POST /api/sources/{sourceId}/upload/chunk` validates Dropbox upload ownership, stage, total size and offset before forwarding up to 4 MiB of encrypted data. An empty status request returns the confirmed offset.
- `POST /api/sources/connect/azure` starts Azure Blob setup. `POST /api/sources/{sourceId}/azure` verifies the managed identity, container and CORS or updates upload and deletion settings.
- `POST /api/sources/connect/gcs` starts Cloud Storage setup. `POST /api/sources/{sourceId}/gcs` verifies the bucket and saves the connection or upload and deletion settings.
- `POST /api/sources/connect/s3` creates a pending connection, and `POST /api/sources/{sourceId}/s3` verifies its IAM trust and access before activation or before enabling uploads on an existing source.
- `PATCH /api/sources/{sourceId}/name` saves a unique display name for an active source owned by the signed-in user. The provider label stays separate.
- `POST /api/sources/{sourceId}/root` activates the source, and `POST /api/sources/{sourceId}/disconnect` removes it from VaultDrive.
- `/api/sources/{sourceId}/folders/route.ts`: Lists child Drive folders or object prefixes through the active connector.
- `/api/sources/{sourceId}/meta/route.ts`: Queries the list of `.meta` files inside a given parent folder and hides incomplete metadata uploads.
- `POST /api/sources/{sourceId}/meta/batch`: Folder browsing and recursive search send up to 20 uncached IDs per request. The server resolves the source once and streams encrypted metadata as each file finishes, with up to four concurrent provider reads. A failed file leaves the other results available.
- `/api/sources/{sourceId}/meta/[fileId]/route.ts`: `GET` fetches bounded encrypted `.meta` bytes. `PUT` remains a separate bounded proxy operation that accepts an already encrypted `application/octet-stream` body and replaces only that metadata file's content after checking the optional `If-Unmodified-Since` value. Dropbox also requires the listed revision in `X-VaultDrive-Revision` for edits and `expectedRevision` for deletion. `DELETE` moves the verified `.meta` and original pair to Google Drive Trash, the OneDrive recycle bin, or Dropbox deleted files after explicit confirmation; For S3, Cloud Storage and Azure Blob, deletion requires the source’s explicit deletion permission and the listed metadata revision. Both objects are deleted conditionally. Clearing transfer history does not delete stored files.
- `/api/sources/{sourceId}/payload/[metaFileId]/route.ts`: Authenticated `POST` resolves the paired payload. Drive returns a validated download URI and short-lived `drive.readonly` token. OneDrive and Dropbox return temporary download URLs with pinned item revisions. S3 returns a presigned GET URL bound to the bucket owner and ETag. Google Cloud Storage returns a signed GET URL bound to the object generation. Azure returns a per-blob user delegation SAS with a pinned ETag. The browser fetches payload bytes directly. Dropbox can retry blocked ranges via authenticated POST with `Range` and `X-VaultDrive-Revision`. `GET` returns 405.
- `/api/sources/{sourceId}/path/route.ts`: Returns breadcrumbs from the Drive parent tree or the object prefix.

## Shared Client Utilities

Several client-side helpers are now shared across both the normal folder view and recursive search view:

- `lib/drive-client.ts`: Shared `fetchBreadcrumbs`, `fetchSubfolders`, and `fetchMetaList` helpers used by page hooks/components.
- `lib/drive-path.ts`: Shared breadcrumb-to-relative-path formatter.
- `lib/meta-decryption.ts`: Shared worker/decrypt/cache-update helpers used by both decryption hooks.
- `lib/crypto.ts`: Decrypts metadata archives and rebuilds/encrypts edited `details.json` plus the thumbnail entirely in the browser.
- `lib/storage/server/google-credentials.ts`: Uses the source's encrypted server-side refresh grant to request exactly `https://www.googleapis.com/auth/drive.readonly`, then checks the returned scope. The token is not persisted or returned from broad access-token APIs.
- `lib/direct-payload-source.ts`: Keeps one download session in a per-source memory closure, fetches payload data directly from the provider, and renews expiring capabilities. It pins payload ID and size across renewal and also pins the ETag for S3.
- `lib/random-access-age-reader.ts`: Uses the direct payload source for bounded encrypted ranges and retains strict 206, byte-count, and content-range validation. When Google CORS hides `Content-Range`, the source checks `Content-Length` against the requested range and pinned encrypted size, then synthesizes the header locally.
- `lib/direct-drive-upload.ts`: Validates Google resumable upload capability URLs and sends bounded chunks directly to Google Drive without a browser write bearer token. It requests `X-GUploader-No-308: yes` and normalizes Google's exposed status override locally so incomplete uploads cannot become browser redirects.
- `hooks/use-drive-file-browser-state.ts`: Shared inline search and sort state for the file browser shell.
- `hooks/use-decryption-error-prompt.ts`: Shared modal-open / dismiss / stop / re-enter behavior for decryption failures.

## Key React Components

The UI is broken down into specific interactive client components ensuring optimal performance and scoped reactivity.

1. `PassphraseGate`: 
   - A modal interface guarding the connected source browser.
   - Creates or restores the vault and unlocks its age identity in memory.
   - Authenticates the encrypted record before opening files.

2. `DriveHeader`: 
   - Global navigation header.
   - Contains the global search trigger, breadcrumb navigation, and user session menu.
   - The Change passphrase button rewraps the identity. The user menu exports the encrypted key and verifies backups.
   - When files are selected, offers original downloads, `files.txt` export, and confirmed bulk deletion.

3. `DriveFileBrowser`:
   - Shared browser shell used by both the normal folder page and recursive search page.
   - Owns the inline search box, sort controls, refresh button, empty states, and `MetaGrid` rendering.
   - Delegates page-specific data fetching and relative-path logic to the parent page component.

4. `GlobalSearchModal`: 
   - Triggered globally, using `Fuse.js` to execute fuzzy matching over the `React Query` cache of decrypted files.
   - Features a clean custom scrollbar UI and keyboard navigation.

5. `FolderView`:
   - Mounts on `/sources/[sourceId]/browse/[folderId]`.
   - Fetches subfolders and breadcrumbs for the current folder.
   - Uses `useMetaFiles` for `.meta` list fetching and decryption, then passes the results into `DriveFileBrowser`.

6. `SearchView`:
   - Mounts on `/sources/[sourceId]/browse/[folderId]/search`.
   - Fetches breadcrumbs for the root folder.
   - Uses `useRecursiveMetaFiles` to discover and list folders in bounded breadth-first batches. Results appear progressively as each batch decrypts.

7. `DecryptionErrorDialog`:
   - Shared modal used by both `FolderView` and `SearchView`.
   - Provides `Cancel`, `Stop`, and `Re-enter` actions when a file is damaged or belongs to another vault.

8. `MetaGrid`:
   - Shared grid surface for both page modes.
   - Renders a paginated grid of `MetaCard` elements (32 items per page), empty states, error states, and the detail modal.

9. `FileDownloadProvider` and `FileDownloadButton`:
   - Share one FIFO download queue across cards, detail modals, and the header, defaulting to three active files and four ordered range requests per file. Both limits are configurable from one to six.
   - Request session JSON from the app, then fetch encrypted payload bytes directly from the connected provider. Read tokens and signed URLs stay in the source's memory closure.
   - Display queued, paused, preparing, decrypting/writing, finalizing, success, and retry states. Pause retains the committed plaintext offset, and resume continues from that point. Recoverable read or connection failures can Continue from the committed offset; write or integrity failures require discard and restart. Supported browsers write decrypted chunks directly to disk; other browsers use a Blob fallback.

10. `MediaPreviewProvider` and the random-access age reader:
   - Request session JSON from the app, then make Range requests directly to the connected provider. `partialDownloadAllowed` must be true, and a real 206 response plus exposed `Content-Length` must match the requested range and pinned encrypted size. The Drive source can synthesize `Content-Range` when CORS hides it. S3 CORS must expose `Content-Range`.
   - Existing MP4Box/MSE seek, preload, and playback loops are unchanged. MP4 preview uses bounded in-memory ranges and the optional encrypted preview cache. Native and fallback playback can use temporary plaintext browser caching where needed.

11. `MetaDetailModal`:
   - Displays decrypted metadata and provides an edit mode for all current `details.json` fields plus thumbnail replacement/removal.
   - Uploads only the new encrypted `.meta` bytes; it never renames or updates the paired original payload.

12. Upload routes:
   - `POST /api/sources/{sourceId}/upload/meta` accepts JSON containing the folder ID, encrypted metadata size, and optional opaque ID. It creates an empty `<id>.meta` file and returns its Google resumable session URL, without receiving metadata bytes.
   - The browser uploads encrypted `.meta` chunks directly to Google Drive, then calls `POST /api/sources/{sourceId}/upload/meta-complete`. The server verifies the exact expected size and marks metadata ready before any payload session can be created.
   - `POST /api/sources/{sourceId}/upload/session` creates the opaque payload and returns its resumable Google session. The browser age-encrypts the original in bounded chunks and sends direct PUT requests without a write bearer token.
   - For an upload-enabled S3 source, `POST /api/sources/{sourceId}/upload/part` signs an encrypted part and `POST /api/sources/{sourceId}/upload/status` returns the confirmed byte offset for resume. The same metadata and payload setup routes issue multipart sessions.
   - Azure uses the same part and status routes to stage encrypted blocks and resume from confirmed offsets. Complete promotes the payload and sidecar through conditional Azure copy operations.
   - `POST /api/sources/{sourceId}/upload/complete` finalizes legacy Drive uploads or completes the S3 payload and then publishes its metadata. `DELETE /api/sources/{sourceId}/upload/cleanup` aborts unfinished S3 multipart sessions or cleans up known unfinished Drive targets.
   - Upload control calls accept JSON bodies of at most 8 KiB. Encrypted chunks go directly to the connected provider. Original names and plaintext never reach these routes.
   - Upload session state, the original file reference and sealed age context are held in provider memory only. Closing the modal keeps the upload running. Transfers can pause and resume an established payload session. Reload, reopening the site, or locking the vault ends the ability to resume; clearing upload history leaves stored files in place.

## Data Hooks

- `useMetaFiles`:
  Fetches one folder's `.meta` file list, decrypts entries with a worker pool, progressively updates cards, and supports cancellation.
- `useRecursiveMetaFiles`:
  Crawls the folder tree, aggregates many `.meta` file lists, reuses the same worker/decrypt pipeline, and stores `folderId -> path` for per-card relative paths.

## Application Hierarchy

```mermaid
graph TD
    Root[app/layout.tsx] --> CryptoProvider
    
    CryptoProvider --> DriveLayout[Source browse layout]
    
    DriveLayout --> SourceQueryProvider[Source query cache]
    SourceQueryProvider --> SelectionProvider
    SourceQueryProvider --> FileDownloadProvider
    SelectionProvider --> DriveHeader
    SelectionProvider --> PassphraseGate
    
    PassphraseGate -->|On Success| GatedContent
    GatedContent --> FolderPage[Source folder]
    GatedContent --> SearchPage[Source search]
    
    FolderPage --> FolderView
    SearchPage --> SearchView
    
    DriveHeader --> Breadcrumbs
    DriveHeader --> GlobalSearchModal
    DriveHeader --> UserMenu
    
    FolderView --> FolderList
    FolderView --> DriveFileBrowser
    SearchView --> DriveFileBrowser
    FolderView --> DecryptionErrorDialog
    SearchView --> DecryptionErrorDialog
    
    DriveFileBrowser --> MetaGrid
    MetaGrid --> MetaCard
    MetaCard --> MetaDetailModal
    MetaCard --> FileDownloadButton
    MetaDetailModal --> FileDownloadButton
    
    NextAPI[Next.js API Routes] -.->|Checks session| BetterAuth[Better Auth]
    NextAPI -.->|Lists folders and proxies bounded metadata| GoogleDrive[Google Drive API]
    FolderView -.->|Requests Data| NextAPI
    SearchView -.->|Requests Data| NextAPI
    FileDownloadProvider -.->|Requests session JSON| NextAPI
    FileDownloadProvider -.->|Direct encrypted GET| GoogleDrive
    MediaPreviewProvider -.->|Direct encrypted Range GET| GoogleDrive
    FileUploadProvider -.->|Requests upload session JSON| NextAPI
    FileUploadProvider -.->|Direct encrypted PUT| GoogleDrive
```
