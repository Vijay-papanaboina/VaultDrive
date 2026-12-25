# VaultDrive cloud storage plan

VaultDrive should let a user connect several storage sources, see them on one dashboard, and open any of them in the existing folder browser. The new connectors target **object storage**: Amazon S3 general-purpose buckets, Azure Blob Storage block blobs, and Google Cloud Storage buckets. Google Drive, OneDrive, and Dropbox support folder-based vaults. A source points to a specific vault root in one account, bucket, or container. Users can connect multiple sources from the same provider.

**Recommended first release:** make sign-in independent of storage, add manual Google Drive connection, and extract the common storage contract. Ship S3 as the first new connector, then implement GCS and Azure Blob against the same contract. Use temporary workload credentials on the server and narrowly scoped transfer URLs or upload sessions in the browser. Keep passphrase derivation, file encryption, and file decryption in the browser.

## Google Drive implementation

Sources now opens after identity-only sign-in. Users connect Drive through separate consent and select a My Drive root. Source-scoped API routes resolve the signed-in user's connection and dispatch to the [storage connector](../../lib/storage/server/connector.ts). Download and preview use [one encrypted read entry point](../../lib/storage-read.ts). Upload control, metadata, and folder operations share the same source routes. The browser uses the Drive transport for Range GETs and resumable PUTs.

[Setup](../../README.md#getting-started) covers the shared Google OAuth client, Drive callback, and credential key. Apply the storage migrations in order to a disposable database, then run `VAULTDRIVE_STORAGE_TEST_DATABASE_URL=<test-database-url> node tools/test-storage-connections.mjs` with Node.js 22.18 or later. The suite uses PostgreSQL with mocked Google and AWS API responses.

## OneDrive

Follow the [Microsoft app setup](../../README.md#onedrive). The OneDrive connector checks parent folders against the selected root and skips shared shortcuts. The browser downloads encrypted ranges from temporary URLs and sends sequential 10 MiB fragments to Microsoft upload sessions. The server verifies sizes and publishes the payload before its metadata. Migration 006 tracks pending pairs and allows finalization to resume after an interrupted rename.

## Dropbox

Follow the [Dropbox app setup](../../README.md#dropbox). Dropbox uses temporary URLs for encrypted reads. The browser sends 4 MiB encrypted fragments through the authenticated upload route. The backend holds the Dropbox token, verifies the selected folder and advances the upload cursor. Migration 007 tracks the encrypted session ID, confirmed byte count and staged file IDs. VaultDrive publishes the payload before its metadata.

## Original Drive coupling

| Before the Drive connector | Migration |
| --- | --- |
| [Better Auth](../../lib/auth.ts) and the old Drive landing page coupled Google sign-in, Drive consent, and browsing the Drive root. | Keep Better Auth and PostgreSQL. Separate application sign-in from each storage connection. |
| Drive routes handled folders, metadata, paired originals, uploads, and trash directly. | [Source routes](../../app/api/sources) authorize the connection before delegating to the Drive adapter. |
| [Drive fetch helpers](../../lib/drive-client.ts), [folder listing](../../hooks/use-meta-files.ts), and [recursive search](../../hooks/use-recursive-meta-files.ts) carry Drive IDs into the UI. | Use source-scoped IDs and keep the folder browser, decrypted metadata, and search UX. |
| [Direct payload reads](../../lib/direct-payload-source.ts) and [resumable uploads](../../lib/direct-drive-upload.ts) contain Drive-specific request rules. The [age reader](../../lib/random-access-age-reader.ts) already accepts an injected payload source. | Inject a connector-neutral encrypted byte source and a small set of upload protocol drivers. Reuse age, parallel reads, resume state, and the existing preview players. |

## Amazon S3 pilot

1. Run `pnpm db:migrate`. Set `VAULTDRIVE_AWS_PRINCIPAL_ARN` to VaultDrive's AWS broker role ARN. On Vercel, VaultDrive exchanges the deployment's OIDC token for temporary broker credentials using `sts:AssumeRoleWithWebIdentity`. The broker then calls `sts:AssumeRole` with the source's External ID to access the customer role. This uses Vercel Functions and requires no AWS access keys. Other hosts can use the AWS SDK default credential provider chain. [AWS SDK credential providers](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html)

   For a production Vercel deployment:

   - Enable OIDC Federation in the Vercel project settings and select the Team issuer. In the AWS account that contains the broker role, add an IAM OpenID Connect provider with URL `https://oidc.vercel.com/[TEAM_SLUG]` and the default audience `https://vercel.com/[TEAM_SLUG]`. Replace `[TEAM_SLUG]` with the slug from the Vercel team URL. [Vercel AWS OIDC setup](https://vercel.com/docs/oidc/aws)
   - Create the broker role with this trust policy. Replace the placeholders with the AWS account ID that owns the broker role, the Vercel team slug, and the exact Vercel project name. The `sub` condition allows only this project's production deployment.

     ```json
     {
       "Version": "2012-10-17",
       "Statement": [{
         "Effect": "Allow",
         "Principal": {
           "Federated": "arn:aws:iam::[BROKER_AWS_ACCOUNT_ID]:oidc-provider/oidc.vercel.com/[TEAM_SLUG]"
         },
         "Action": "sts:AssumeRoleWithWebIdentity",
         "Condition": {
           "StringEquals": {
             "oidc.vercel.com/[TEAM_SLUG]:sub": "owner:[TEAM_SLUG]:project:[VERCEL_PROJECT_NAME]:environment:production",
             "oidc.vercel.com/[TEAM_SLUG]:aud": "https://vercel.com/[TEAM_SLUG]"
           }
         }
       }]
     }
     ```

   - Attach a permissions policy to the broker role that allows `sts:AssumeRole` only on the customer role ARNs VaultDrive is allowed to connect. Enumerate those role ARNs in `Resource`; do not use a wildcard.

     ```json
     {
       "Version": "2012-10-17",
       "Statement": [{
         "Effect": "Allow",
         "Action": "sts:AssumeRole",
         "Resource": [
           "arn:aws:iam::[CUSTOMER_ACCOUNT_ID]:role/[CUSTOMER_ROLE_NAME]"
         ]
       }]
     }
     ```

   - Set `VAULTDRIVE_AWS_PRINCIPAL_ARN` in the Vercel production environment to the broker role ARN. In the bucket owner's account, the customer role must trust this broker role and require the source's exact External ID as described in step 2.
2. From **Sources**, select **Connect Amazon S3**. In the bucket owner's AWS account, create a customer role that trusts the workload role ARN shown in the setup page and requires the exact External ID displayed for this connection. Use `sts:ExternalId` under a `StringEquals` condition. VaultDrive verifies the caller identity and rejects trust policies that accept a missing or incorrect External ID. [AWS cross-account trust](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html)

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "AWS": "VAULTDRIVE_WORKLOAD_ROLE_ARN" },
       "Action": "sts:AssumeRole",
       "Condition": { "StringEquals": { "sts:ExternalId": "VAULTDRIVE_EXTERNAL_ID" } }
     }]
   }
   ```

3. Allow the customer role `s3:ListBucket` on the bucket ARN and `s3:GetObject` on the allowed object ARNs. For a vault under `vault/`, limit listing with `StringLike` on `s3:prefix` set to `vault/*` and limit reads to `arn:aws:s3:::BUCKET/vault/*`. The bucket must be owned by the same account as the customer role. Enter the bucket, its region, optional prefix, and customer role ARN, then verify the connection. [S3 prefix permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/amazon-s3-policy-keys.html)
4. For uploads, add `s3:PutObject`, `s3:ListMultipartUploadParts`, and `s3:AbortMultipartUpload` on the same permitted object ARNs. Select **Allow encrypted uploads** during setup, or open **Storage permissions** on an existing S3 source. VaultDrive verifies the write permissions by creating, listing, and aborting an empty multipart upload. [S3 multipart permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html#multipart-upload-and-permissions)
5. To enable deletion, select **Allow file deletion** and apply the updated **Permissions** JSON or CLI command. The role needs both `s3:GetObject` and `s3:DeleteObject` on the selected object prefix to delete by ETag. The server sends the delete requests. [S3 conditional deletes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-deletes.html)
6. Configure bucket CORS for direct browser previews, downloads, and uploads. The setup page provides copyable IAM and CORS JSON and equivalent AWS CLI commands. Substitute the exact VaultDrive origin, including the port for local development. Read-only sources only require `GET` and its headers. [S3 CORS configuration](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html)

   ```json
   [
     {
       "AllowedOrigins": ["https://vaultdrive.example.com"],
       "AllowedMethods": ["GET", "PUT"],
       "AllowedHeaders": ["Range", "If-Match", "X-Amz-Expected-Bucket-Owner", "X-Amz-Checksum-Sha256"],
       "ExposeHeaders": ["Content-Range", "Content-Length"],
       "MaxAgeSeconds": 300
     }
   ]
   ```

The pilot uses the existing VaultDrive pair layout, such as `folder/42.meta` and `folder/42`. Use S3-managed encryption (SSE-S3). The server signs reads against the object ETag and signs upload parts against their SHA-256 checksum and length. VaultDrive completes the encrypted payload before publishing its sidecar, and S3 rejects overwrites. The browser can resume an upload in the current unlocked session, up to 10,000 parts of 8 MiB each.

Configure an S3 lifecycle rule to abort incomplete multipart uploads under the vault prefix. A failed sidecar commit can leave a completed encrypted payload without its sidecar. Resume the upload to publish the sidecar, or remove the orphan through AWS once the upload is abandoned. Aborting multipart uploads requires `s3:AbortMultipartUpload`. Deleting published objects requires the separate deletion grant. Live cross-account IAM and browser CORS verification are required before rollout. [S3 multipart lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html)

## Google Cloud Storage

Run `pnpm db:migrate`. This connector uses Vercel OIDC, Google Workload Identity Federation, and short-lived service account impersonation. The deployment and user setup use different service accounts. VaultDrive stores connection identifiers and upload progress, while tokens and resumable URLs stay in memory.

### One-time Vercel deployment setup

1. Enable OIDC Federation for the Vercel project with the **Team** issuer. Enable Security Token Service and IAM Service Account Credentials APIs in the broker project. Use a dedicated workload identity pool and a broker service account with no direct bucket access.
2. Create an OIDC provider in the pool. Configure the issuer as `https://oidc.vercel.com/<TEAM_SLUG>`, allowed audience as `https://vercel.com/<TEAM_SLUG>`, and mapping as `google.subject=assertion.sub`. Restrict the provider with this attribute condition using your actual team slug and Vercel project name.

   ```text
   assertion.sub == 'owner:<TEAM_SLUG>:project:<VERCEL_PROJECT>:environment:production'
     && assertion.owner_id == '<VERCEL_TEAM_ID>'
     && assertion.project_id == '<VERCEL_PROJECT_ID>'
   ```

   Grant `roles/iam.workloadIdentityUser` on the broker service account to this exact production principal. Use the numerical project number of the pool.

   ```text
   principal://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/<POOL_ID>/subject/owner:<TEAM_SLUG>:project:<VERCEL_PROJECT>:environment:production
   ```

3. Set these variables in the Vercel production environment and redeploy. The STS audience names the Google provider resource, while the allowed OIDC audience from step 2 matches the Vercel token.

   ```dotenv
   VAULTDRIVE_GCS_BROKER_EMAIL=<BROKER_ACCOUNT>@<BROKER_PROJECT_ID>.iam.gserviceaccount.com
   VAULTDRIVE_GCS_WIF_AUDIENCE=//iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/<POOL_ID>/providers/<PROVIDER_ID>
   ```

   Use separate brokers and trust conditions for preview or local development. Local testing can use a temporary Vercel OIDC token issued for that environment. [Vercel GCP federation](https://vercel.com/docs/oidc/gcp) · [Google workload federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)

### Connect a bucket

1. Select **Connect Google Cloud Storage** in Sources. Use the setup page's Cloud Console instructions or run its gcloud commands in the bucket owner's project to create the displayed source-specific service account and grant the broker impersonation and signing permissions on that account. Grant that account access to a private general-purpose bucket with uniform bucket-level access. Prefer a dedicated bucket per vault. VaultDrive restricts browsing and transfers to the chosen prefix, while the example IAM grants apply to the bucket.
2. Merge the setup page's CORS rule into the bucket's existing rules. Use the exact VaultDrive origin. Read-only sources use GET. Upload-enabled sources also use PUT and DELETE. Cloud Storage's XML API serves these browser requests. The CORS rule exposes the Range header used to resume an interrupted upload. [Cloud Storage CORS](https://docs.cloud.google.com/storage/docs/cross-origin)
3. Enter the source service account's Google Cloud project ID, the bucket name, and the optional vault prefix. Select **Verify and connect**. VaultDrive checks IAM access and whether bucket CORS allows the browser methods for this connection. To enable uploads later, select **Allow encrypted uploads** under **Storage permissions**, apply the shown write grant and updated CORS rule, then save. Turning off uploads in VaultDrive stops new upload sessions. For deletion, enable **Allow file deletion** and grant Storage Object User to the source service account. This role includes `storage.objects.get` and `storage.objects.delete`. The server uses generation preconditions to delete the pair. [Cloud Storage roles](https://cloud.google.com/storage/docs/access-control/iam-roles) To remove the cloud-side write grant, remove the Storage Object User binding in Google Cloud and keep Storage Object Viewer for reads. Upload verification creates and deletes a zero-byte probe.

The connector browses the existing numeric payload and `.meta` pairs. Signed read URLs expire after three minutes and pin the object generation. Encrypted uploads resume while the unlocked browser session remains open. VaultDrive creates the payload before publishing metadata and uses generation preconditions to guard overwrites. Consider a bucket lifecycle rule for objects ending in `.vaultdrive-pending` after at least two days to clean up abandoned sidecars. If finalization is abandoned after the payload commits, check for an orphaned encrypted payload before removing it through Google Cloud. Disconnect stops new VaultDrive requests. Revoke the broker's access and manage any previously issued upload sessions in Google Cloud when removing a connection. [Resumable upload lifecycle](https://docs.cloud.google.com/storage/docs/resumable-uploads)

## Azure Blob Storage

Run `pnpm db:migrate`. Enable Vercel OIDC Federation with the **Team** issuer. Configure the exact Vercel team slug and production project name and redeploy.

```dotenv
VAULTDRIVE_AZURE_VERCEL_TEAM=<VERCEL_TEAM_SLUG>
VAULTDRIVE_AZURE_VERCEL_PROJECT=<VERCEL_PROJECT_NAME>
```

These settings describe the workload identity. Azure trusts the exact issuer, production subject and audience shown for each connection. VaultDrive requests that connection's custom audience from Vercel, exchanges it for an Entra access token, and requests an Azure user delegation key. Tokens and delegation keys are temporary and held in server memory. The database stores resource identifiers and upload state. [Vercel Azure federation](https://vercel.com/docs/oidc/azure) · [Vercel custom audiences](https://vercel.com/changelog/custom-oidc-token-audiences)

### Connect a container

1. Select **Connect Azure Blob Storage**. Use the **Azure portal** or **Azure CLI** tab to provision the source's user-assigned managed identity and add its exact federated credential. Use the identity's **Client ID** and **Tenant ID** in VaultDrive. Use its **Principal ID** for role assignments. For a custom audience, use the Azure CLI command if the portal restricts its audience field.
2. Assign **Storage Blob Delegator** at the storage account scope and **Storage Blob Data Reader** at the private container scope. For uploads or deletion also assign **Storage Blob Data Contributor** at the container scope. Role assignment propagation can take time. Prefer a dedicated container per vault. Azure grants cover the selected container, while VaultDrive restricts browsing and transfers to its configured prefix. [Azure Blob roles](https://learn.microsoft.com/en-us/azure/storage/blobs/authorize-access-azure-active-directory)
3. Add the Blob service CORS rule from the setup page, using the exact deployment origin. Read mode requires GET with If-Match and Range. Upload mode also requires PUT with Content-Type. If the same origin already has a CORS rule, update it to include these settings. Use an Azure public-cloud endpoint reachable by both the browser and Vercel. [Azure Storage CORS](https://learn.microsoft.com/en-us/rest/api/storageservices/cross-origin-resource-sharing--cors--support-for-the-azure-storage-services)
4. Select **Verify and connect**. Verification checks federation, listing, user delegation, and CORS. If uploads are enabled, it also creates and removes a zero-byte staging probe. Use **Storage permissions** to configure uploads and deletion independently. The Storage Blob Data Contributor role includes blob read and delete permissions. [Azure storage roles](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/storage)

Reads use three-minute per-blob user delegation SAS URLs and a pinned ETag. For writes, the browser stages encrypted blocks to temporary blobs and can resume from confirmed blocks within the current unlocked session. VaultDrive pins the staged metadata revision before publishing the payload and sidecar. The server authorizes copies through Entra and uses source revision and destination overwrite conditions. Staging cleanup starts after the completed upload is recorded. Uploads use up to 10,000 blocks of 8 MiB each. Azure deletion uses conditional blob requests. Recovery depends on the container retention settings. [User delegation SAS](https://learn.microsoft.com/en-us/azure/storage/blobs/storage-blob-user-delegation-sas-create-javascript) · [Azure Copy Blob](https://learn.microsoft.com/en-us/rest/api/storageservices/copy-blob)

Consider a container lifecycle rule for committed blobs under the vault prefix's `.vaultdrive-azure-staging/` directory, with an age greater than VaultDrive's one-day upload reservation. Payload and metadata promotion are separate operations. Resume a failed finalization while the upload session is available. If the upload is abandoned after payload promotion, check for orphaned ciphertext in Azure. Disabling uploads stops new write URLs. Remove the Contributor grant in Azure to revoke cloud-side write access. Disconnect stops new VaultDrive requests. Previously issued SAS URLs can last until expiry. [Azure lifecycle management](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-overview)

## How users connect

Expose a **Sources** dashboard outside the vault passphrase gate. Show a card for each connection with its label, provider, root, status, and last successful check. Start with **Add source → provider → vault location → grant access → verify → open**. Provider setup should be a focused wizard with a copyable configuration and an admin handoff link that carries setup instructions and no secrets. Offer reviewed Terraform or native deployment templates after the manual setup works. Keep the wizard pending when the storage administrator is a different person.

### Google Drive is a manual connection

1. **Sign in to VaultDrive.** Keep Better Auth and use only the Google identity scopes `openid`, `email`, and `profile` if the user chooses Google sign-in. Remove the Drive scope, forced consent, and offline access from the login flow. First sign-in opens Sources with a **Connect Google Drive** button and no connected storage. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
2. **Select Connect Google Drive.** Only this action starts the separate Drive authorization flow. Reuse the Google sign-in client and register the Drive callback on it. The server exchanges the authorization code and uses short-lived, single-use OAuth state bound to the signed-in VaultDrive session. The user can choose a different Google account for storage. Bind the confirmed Drive account's provider subject to the connection, store its grant in the server credential store, and verify the selected vault root before enabling the source. This callback links storage to the current VaultDrive user. VaultDrive's login session and vault key derivation remain tied to the original app account. Cancelled consent returns to Sources with the app session intact. [Google web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
3. **Existing users connect explicitly too.** Keep their files, existing VaultDrive account, and original age salt. Use **Connect Google Drive** and choose the folder containing the existing vault. Preserve old `/drive` links by routing them to the confirmed Drive connection when one resolves unambiguously, or to Sources with a connection prompt otherwise. Keep old sign-in grants out of the new connector credential store. Handle retirement of legacy grants independently of file migration and login so connecting or disconnecting a source cannot change the user's app identity.

| Source | What the user or admin grants | What VaultDrive uses |
| --- | --- | --- |
| **Google Drive** | Manually connect from Sources, grant access in a separate Google OAuth consent screen, and select a vault root. Validate a narrower `drive.file` flow against the actual descendants and transfers it needs before making it the default. Existing CLI-created files may require broader consent in the manual connection flow. | Keep the storage refresh grant in the server credential store. Preserve the current read-only download-token path for compatible grants. A `drive.readonly` token can read beyond one vault root, so disclose that exception and enforce root checks on all app routes. Verify direct reads against each supported scope before enabling that mode. [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Drive downloads](https://developers.google.com/workspace/drive/api/guides/manage-downloads) |
| **Amazon S3** | Create a role in the customer's account and trust the VaultDrive production workload role. Require a VaultDrive-generated, unique external ID per connection. Collect the role ARN, region, bucket, and optional vault prefix. Grant `s3:ListBucket` against the bucket with the required `s3:prefix` constraint and grant the necessary object actions against that prefix. | Assume the customer role with AWS STS. Keep temporary role credentials server-side. Presign individual reads or multipart parts, and complete or abort uploads on the server. Include version and KMS permissions only when the selected setup requires them. [Third-party roles](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html) · [S3 prefix policies](https://docs.aws.amazon.com/AmazonS3/latest/userguide/amazon-s3-policy-keys.html) · [Presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) |
| **Azure Blob Storage** | Use a dedicated vault container. In hosted VaultDrive, provision the published multitenant Entra application's service principal in the customer tenant and assign data permissions at container scope. Grant the separate user-delegation-key action at storage-account scope, for example with Storage Blob Delegator. Collect the tenant, storage account, and container. | Use tenant-specific client credentials with VaultDrive's federated workload identity, or a deployment-managed certificate where federation is unavailable. For same-tenant self-hosting, use managed identity where available. Issue HTTPS-only, blob-scoped user delegation SAS URLs. Start with standard block blob containers. [Entra tenant service principals](https://learn.microsoft.com/en-us/entra/identity-platform/app-objects-and-service-principals) · [Workload federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation) · [User delegation SAS](https://learn.microsoft.com/en-us/azure/storage/blobs/storage-blob-create-user-delegation-sas-javascript) |
| **Google Cloud Storage** | Create a dedicated private bucket with uniform bucket-level access and a dedicated customer service account. Grant that account only the bucket data permissions needed for the selected mode. Allow a specifically identified VaultDrive workload to impersonate and sign through that service account. A bucket is the first-release IAM boundary because ordinary object-name IAM conditions do not restrict bucket-level listing. | Use keyless impersonation. For a hosted first release, a VaultDrive-owned GCP broker identity can use attached identity or workload federation and receive the required `iam.serviceAccounts.getAccessToken` and `iam.serviceAccounts.signBlob` permissions on the dedicated account. If customers require direct federation later, use their Workload Identity Federation pool with an exact trusted issuer and immutable tenant/workload mapping. Use keyless V4 signed reads against the XML endpoint and start object-specific resumable uploads on the server. [Cloud Storage IAM](https://docs.cloud.google.com/storage/docs/access-control/iam) · [Service account authentication](https://docs.cloud.google.com/iam/docs/service-account-permissions) · [SaaS federation](https://docs.cloud.google.com/iam/docs/use-workload-identity-federation-to-let-customers-access-their-cloud-resources) · [Signed URLs](https://docs.cloud.google.com/storage/docs/access-control/signed-urls) |

A provider account administrator must approve access. Signing into VaultDrive alone cannot grant it. Offer **Read only** and **Read and write** templates, keep deletion a separate capability, and enable actions based on the connection's verified permissions. There should be no form fields for AWS access keys, Azure storage account keys, or GCP service account key files. Keep the first release to documented provider endpoints. Custom S3-compatible servers, Azure Files, and ADLS Gen2 can be considered separately.

The verification step checks the exact account and root, tests a bounded listing, and reports IAM, network, and CORS errors separately. With explicit write-mode setup, use a disposable encrypted test object to verify upload, range read, and cleanup where authorized. Show actionable provider-specific remediation. Opening or retrying one failing source should leave the others usable.

## Shared architecture

```mermaid
flowchart LR
    B[Browser: Sources, folders, search, previews]
    A[Next.js: session and source authorization]
    DB[(PostgreSQL: connections and operation state)]
    K[Credential broker and KMS]
    P[Server connector registry]
    S[Drive, S3, Azure Blob, GCS]
    B -->|List, metadata, transfer setup| A
    A --> DB
    A --> P
    P --> K
    P --> S
    B -->|Direct encrypted reads and uploads| S
```

### Sources and access control

Add a proposed `storage_connections` table with an opaque source ID, owner ID, provider, display label, validated resource settings, status, capability flags, and a credential reference. Keep external identity settings separate from secrets. Use a managed KMS-backed secret store or envelope encryption for any stored OAuth refresh grant. A deployment workload identity is a server configuration, independent of the signed-in user. Persist active write operations with source ID, owner, expected object revision, idempotency key, state, and expiry. Encrypt any resumable session secret that must survive a server restart.

Add proposed pages `/sources` and `/sources/[sourceId]/browse`. An opaque folder reference in the route or query string identifies the current location. The dashboard can show connection cards before unlock. Browsing decrypted contents still uses the vault passphrase gate. Reuse the existing breadcrumbs, selection, search, upload, and preview views. Keep recursive search scoped to the open source. A future dashboard-wide search can combine only explicitly selected or previously loaded sources and must display each result's source.

Every server operation authenticates Better Auth, looks up the source **by owner and source ID**, checks its status and capability, then resolves the folder or file inside the configured root. Derive provider endpoints and cloud identifiers from validated configuration. Treat request IDs, cursors, filenames, upload IDs, and finalization receipts as untrusted. Bind opaque cursors and transfer operations to the source, folder or object, operation type, and expiry. Drive ancestry checks must cover every entry point, including transfers and mutations. Object keys must stay within the configured namespace. Canonicalize only according to the adapter's format and reject ambiguous or unsupported inputs before sending a provider request.

Use `(sourceId, entryId)` for selection, search, React Query, progress, and preview/cache keys. Include the resolved revision when cached bytes must stay tied to one file version. Changing source clears selection and closes the current preview. Queue items, if kept visible across sources, continue to use their original source ID. Lock and logout cancel sensitive work and clear decrypted state across all sources. Preserve the exact legacy email salt used to derive the age identity. Connecting a different cloud account must not change that salt or require re-encryption.

### Connector contract and transfer path

Use **one application method per operation**. Pages and components use a shared storage service and pass a source-scoped reference. The server selects a connector from its registry using the authorized connection record. Browser transport drivers handle the limited set of signed-read and upload protocols returned by the server. Both layers can use TypeScript interfaces implemented by classes or plain objects. Keep inheritance optional. Share validation, retry policy, transfer progress, and decryption at the common layer. Keep provider-specific response parsing and error translation behind the interface.

| Application entry point | What happens behind it |
| --- | --- |
| `storage.listChildren(folderRef, options)` and `storage.getBreadcrumbs(folderRef)` | The adapter uses Drive parent IDs or cloud prefixes and delimiters, then normalizes entries and continuation cursors for the same folder UI. |
| `storage.download(fileRef, options)` and `storage.preview(fileRef, options)` | Both call `storage.openRead(fileRef, options)` for the same pinned encrypted file. Download selects the destination and decrypts into it. Preview selects the existing viewer and uses its streaming or whole-file policy. |
| `byteSource.readRange(offset, length, signal)` and `byteSource.openStream(signal)` | One byte-source interface handles direct reads. The server creates or renews a capability for the pinned object. The transport attaches a Drive bearer token or uses a signed S3, Azure, or GCS URL. It normalizes range responses, checks the returned byte count and revision, and surfaces a common error. Each connector must verify or declare its range support. |
| `storage.upload(folderRef, file, metadata, options)` | One browser job encrypts, reports progress, and tracks cancellation. The selected driver translates the upload into Drive and GCS resumable offsets, S3 multipart parts, or Azure block IDs. The server verifies and publishes the pair through the same completion contract. |
| `storage.updateMetadata(fileRef, encryptedBytes, expectedRevision)` and `storage.trash(fileRef, expectedRevision)` | The connector applies the provider's conditional update or trash operation. Capability flags decide whether each action is available. |

```text
Download / preview button
  -> shared transfer pipeline -> storage.openRead(sourceId, entryId)
  -> shared Sources API -> authorize source/object -> connector.openRead
  <- pinned revision, size and short-lived transfer instructions
  -> shared byte source -> transport.readRange or transport.openStream
  -> common age decryption -> disk or existing viewer
```

For example, `POST /api/sources/{sourceId}/transfers/read` takes the entry ID and returns the same normalized capability shape for all four sources. It returns a supported transport kind plus the object identity, expiry, range support and any required request headers. Providers can require separate credentials and native request formats without introducing separate app read routes, preview code, or upload queues. Upload setup, completion, abort, and status likewise use shared source-scoped routes. Normalize errors such as reconnect required, access denied, revision changed, throttled, and retryable outage. Keep the provider SDKs, credentials, pagination tokens, and URL construction out of UI components.

Proposed module boundaries:

| Location | Responsibility |
| --- | --- |
| `lib/storage/contracts.ts` | Public source, folder, entry, capability and transfer shapes shared by client and server. |
| `lib/storage/server/` | Source repository, credential broker, common authorization, provider registry, and one adapter per provider. |
| `lib/storage/client/` | Source-scoped API calls and encrypted read/write protocol drivers. Keep these independent of the cloud SDKs. |
| `app/api/sources/` | Connection lifecycle and nested source-scoped browse, metadata, and transfer routes. Existing Drive routes remain a compatibility surface during rollout. |
| Existing views and providers | Feed source context through the existing folder, selection, transfer, and preview components. Provider-specific setup belongs in the Add source wizard. |

- **Browse.** Drive retains folder IDs and its current pairing rules. S3, Azure Blob, and GCS use prefix and delimiter listings with opaque folder references. Use a reserved, versioned vault namespace, an explicit encrypted folder descriptor for empty folders, and opaque path segments if folder names should remain private. Keep staged objects out of listings. Continue pagination across filtered pages and bound recursive listing concurrency.
- **Read.** Resolve the metadata/original pair on the server. Return a short-lived capability for that object, including pinned size and revision, allowed method and headers, and expiry. Use a version ID or generation where available, or a conditional read tied to a strong provider revision. Renew without changing the identity or revision. Validate status, range length, and authenticated age records. Keep Drive-specific hidden-header handling in its adapter. Capabilities go directly to the provider, stay in memory, and are excluded from logs, analytics, URLs shown to the user, and persistent browser caches. [S3 presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) · [GCS request preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions)
- **Upload.** Keep the existing age payload format and encrypted `.meta` sidecar. Drivers handle S3 multipart parts, Azure block staging, and GCS resumable offsets. The backend chooses opaque keys and verifies the provider's completed object, length, and available checksum before publishing the sidecar. For Azure, a valid write SAS can still mutate its staging blob. Promote the verified staging revision via a conditional provider-side copy to a final key that the browser SAS cannot write. Treat a GCS session URI as a bearer credential and pass the approved browser origin during server-side initiation. Retries reconcile incomplete operations and abandoned staging is cleaned by a bounded worker and provider lifecycle rules. [S3 multipart](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html) · [Azure SAS](https://learn.microsoft.com/en-us/azure/storage/common/storage-sas-overview/) · [GCS resumable uploads](https://docs.cloud.google.com/storage/docs/resumable-uploads)
- **Edit and delete.** Conditionally replace encrypted metadata using the provider revision. Keep Drive's existing Trash flow. For object storage, explicitly enable deletion per connection. VaultDrive checks the metadata revision and conditionally deletes the payload followed by the metadata. Provider versioning and soft delete can support recovery, but they do not make two object operations atomic.

For hosted deployments, provision separate production and test workload principals. Require HTTPS, exact allowed browser origins, and only the methods and exposed headers the drivers use. A private bucket can accept signed browser requests over a public provider endpoint without public object access. Sources behind private networking or tenant policies that prevent direct browser access should surface a setup error in the first release. Keep the control API responses private and non-cacheable, validate origins and redirects, throttle by tenant/source, and audit connection, credential-refresh, and mutation events without logging signed URLs, OAuth tokens, plaintext names, or file contents. Disconnect blocks new capabilities immediately and aborts app-side jobs. Already issued URLs and resumable sessions may remain usable until expiry or explicit provider-side cancellation, so choose short renewable lifetimes and document admin revocation per provider.

## Implementation order and release gates

1. **Manual Drive and shared storage.** Separate identity-only sign-in from storage consent, add the Sources dashboard, and implement the manual Drive connector first. Add the connection model, server registry, shared entry points, and source-scoped routes around the existing Drive implementations. Verify that fresh login requests no Drive permissions, users who cancel consent remain signed in, existing users connect explicitly, and their original vault still unlocks after reconnecting. Run parity tests for existing folders, nested search, metadata edits, preview, upload, download, and trash. Verify that the same Drive file works through both the shared download and preview entry points.
2. **S3 pilot.** Use the role setup form, browser range reads, and shared dashboard. Enable multipart uploads per source after its role passes the upload permission check. Verify CORS, resume, finalization, and cleanup against a real cross-account bucket before rollout.
3. **GCS and Azure Blob.** Reuse the same contract and UI. Exercise real GCS signed reads and resumable recovery. Validate Azure customer-tenant consent, container-scoped access, user delegation SAS renewal, block upload, and conditional staging promotion in a different tenant. Enable each capability independently once tested.
4. **Recovery and general availability.** Add object-storage trash/restore and operational alerts. Publish admin guides for setup, egress and storage costs, revocation, abandoned uploads, and incident response. Source flags should disable a connector without deleting its records or customer objects.

Use contract tests for pagination, empty folders, source collisions, authorization and root escapes, version pinning, throttling, cancellation, and failed finalization. Use real provider test environments for IAM, expiry, revocation, browser CORS, Range/206 responses, retries after partial upload, and forbidden operations outside the root. Run browser playback and seeking on every enabled connector, plus lock/logout tests, because server API tests cannot establish the browser transfer behavior. Confirm that bulk data flows directly to the provider and that logs and network traces contain no plaintext or leaked capabilities. Make private network support, cross-source copies, and additional provider families separate decisions.
