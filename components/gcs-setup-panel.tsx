"use client";

import { useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { gcsCorsRule, isGcsBucketName, isGcsProjectId } from "@/lib/storage/gcs-setup";

interface GcsSetupPanelProps {
  sourceId: string;
  account: string;
  brokerEmail: string | null;
  origin: string;
  settings: { projectId: string; bucket: string; prefix: string } | null;
  initialAllowUploads: boolean;
}

function Snippet({ title, value }: { title: string; value: string }) {
  const [copied, setCopied] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
      setCopyFailed(false);
    } catch {
      setCopied("");
      setCopyFailed(true);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <Button type="button" variant="outline" size="sm" onClick={copy} aria-label={`Copy ${title}`}>
          <Copy className="size-3.5" /> {copied === value ? "Copied" : "Copy"}
        </Button>
      </div>
      {copyFailed && <p role="status" className="text-xs text-muted-foreground">Clipboard unavailable. Select the text to copy it.</p>}
      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed"><code>{value}</code></pre>
    </div>
  );
}

export function GcsSetupPanel({ sourceId, account, brokerEmail, origin, settings, initialAllowUploads }: GcsSetupPanelProps) {
  const [project, setProject] = useState(settings?.projectId ?? "");
  const [bucket, setBucket] = useState(settings?.bucket ?? "");
  const [allowUploads, setAllowUploads] = useState(initialAllowUploads);
  const [mode, setMode] = useState<"console" | "cli">("console");
  const projectId = isGcsProjectId(project.trim()) ? project.trim() : "<PROJECT_ID>";
  const bucketName = isGcsBucketName(bucket.trim()) ? bucket.trim() : "<BUCKET_NAME>";
  const email = `${account}@${projectId}.iam.gserviceaccount.com`;
  const cors = JSON.stringify([gcsCorsRule(origin, allowUploads)], null, 2);

  return (
    <form method="post" action={`/api/sources/${sourceId}/gcs`} className="mt-6 space-y-5">
      <section className="space-y-4 rounded-xl border bg-card p-4">
        {settings ? (
          <p className="break-all font-mono text-sm">{settings.bucket}/{settings.prefix}</p>
        ) : (
          <>
            <label className="block space-y-2 text-sm">Google Cloud project ID
              <Input name="projectId" value={project} onChange={(e) => setProject(e.target.value)} placeholder="my-project" required maxLength={30} />
            </label>
            <label className="block space-y-2 text-sm">Bucket name
              <Input name="bucket" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="my-vault-bucket" required maxLength={222} />
            </label>
            <label className="block space-y-2 text-sm">Vault prefix (optional)
              <Input name="prefix" placeholder="vault/" maxLength={900} />
            </label>
          </>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="allowUploads" checked={allowUploads} onChange={(e) => setAllowUploads(e.target.checked)} />
          Allow encrypted uploads
        </label>
      </section>

      {brokerEmail && (
        <section className="space-y-4 rounded-xl border bg-card p-4">
          <fieldset className="flex flex-wrap gap-2">
            <legend className="mb-2 font-medium">Set up bucket access</legend>
            {(["console", "cli"] as const).map((option) => (
              <label key={option} className="cursor-pointer">
                <input type="radio" name="setupView" value={option} checked={mode === option} onChange={() => setMode(option)} className="peer sr-only" />
                <span className="block rounded-md border px-3 py-1.5 text-xs text-muted-foreground peer-checked:border-violet-400/50 peer-checked:bg-violet-500/15 peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                  {option === "console" ? "Cloud Console" : "gcloud CLI"}
                </span>
              </label>
            ))}
          </fieldset>
          <p className="text-sm text-muted-foreground">
            Use a private bucket with uniform bucket-level access. VaultDrive restricts browsing and transfers to the vault prefix. The IAM grants below cover the bucket.
          </p>
          {mode === "console" ? (
            <>
              <ol className="list-decimal space-y-2 pl-5 text-sm">
                <li>In IAM &amp; Admin → Service Accounts, create an account with ID <code>{account}</code> in the selected project. Reuse the account when updating this connection.</li>
                <li>Open the account&apos;s Permissions tab. Grant the VaultDrive broker <strong>Service Account Token Creator</strong> on this account.</li>
                <li>In the bucket&apos;s Permissions tab, grant the source service account <strong>Storage Object Viewer</strong>{allowUploads && <> and <strong>Storage Object User</strong></>}.</li>
                <li>In the bucket&apos;s Configuration tab, open <strong>Edit CORS configuration</strong> and add the values shown below.</li>
              </ol>
              <Snippet title="Source service account" value={email} />
              <Snippet title="VaultDrive broker" value={brokerEmail} />
              <Snippet title="Bucket CORS JSON" value={cors} />
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">Run in Bash or Zsh using the bucket owner&apos;s Google Cloud configuration. Replace values in angle brackets.</p>
              {!settings && <Snippet title="Create the source service account" value={`gcloud iam service-accounts create '${account}' --project='${projectId}'`} />}
              <Snippet title="Grant the broker access to the source account" value={`gcloud iam service-accounts add-iam-policy-binding '${email}' \\
  --project='${projectId}' --member='serviceAccount:${brokerEmail}' \\
  --role='roles/iam.serviceAccountTokenCreator' --condition=None`} />
              <Snippet title="Grant bucket read access" value={`gcloud storage buckets add-iam-policy-binding 'gs://${bucketName}' \\
  --member='serviceAccount:${email}' --role='roles/storage.objectViewer' --condition=None`} />
              {allowUploads && <Snippet title="Grant bucket upload access" value={`gcloud storage buckets add-iam-policy-binding 'gs://${bucketName}' \\
  --member='serviceAccount:${email}' --role='roles/storage.objectUser' --condition=None`} />}
              <Snippet title="View the existing CORS rules" value={`gcloud storage buckets describe 'gs://${bucketName}' --format='default(cors_config)'`} />
              <Snippet title="Write the CORS JSON file" value={`cat > vaultdrive-gcs-cors.json <<'VAULTDRIVE_CORS'
${cors}
VAULTDRIVE_CORS`} />
              <p className="text-sm text-muted-foreground">The next command replaces bucket CORS. Merge any rules you want to keep into the JSON array first.</p>
              <Snippet title="Apply the CORS file" value={`gcloud storage buckets update 'gs://${bucketName}' --cors-file=vaultdrive-gcs-cors.json`} />
            </>
          )}
          <a href="https://docs.cloud.google.com/storage/docs/using-cors" target="_blank" rel="noreferrer" className="inline-block text-sm text-violet-300 hover:underline">Google Cloud CORS guide</a>
        </section>
      )}

      <Button type="submit" disabled={!brokerEmail && !settings}>{settings ? "Save upload settings" : "Verify and connect"}</Button>
    </form>
  );
}
