"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ChevronRight, Copy, X } from "lucide-react";
import { Button } from "@/components/ui/button";

type SnippetTab = "web" | "cli";
type SetupStep = "trust" | "permissions" | "cors";

export interface SavedS3Settings {
  bucket: string;
  region: string;
  prefix: string;
  roleArn: string;
  allowUploads: boolean;
  allowDeletes: boolean;
}

interface S3SetupPanelProps {
  sourceId: string;
  externalId: string;
  principalArn: string | null;
  appOrigin: string;
  isActive: boolean;
  savedSettings: SavedS3Settings | null;
}

function CopyButton({
  value,
  label,
  copied,
  onCopy,
}: {
  value: string;
  label: string;
  copied: boolean;
  onCopy: (text: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onCopy(value)}
      aria-label={label}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
    >
      {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function S3SetupPanel({
  sourceId,
  externalId,
  principalArn,
  appOrigin,
  isActive,
  savedSettings,
}: S3SetupPanelProps) {
  const [bucket, setBucket] = useState("");
  const [region, setRegion] = useState("");
  const [prefix, setPrefix] = useState("");
  const [allowDeletes, setAllowDeletes] = useState(savedSettings?.allowDeletes ?? false);
  const [allowUploads, setAllowUploads] = useState(savedSettings?.allowUploads ?? false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SnippetTab>("web");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  function handleCopy(key: string, text: string) {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1800);
      }).catch(() => undefined);
    }
  }

  const selectedBucket = savedSettings?.bucket ?? bucket.trim();
  const effectiveBucket = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(selectedBucket)
    ? selectedBucket
    : "<BUCKET_NAME>";
  const selectedRegion = savedSettings?.region ?? region.trim();
  const effectiveRegion = /^[a-z]{2}-[a-z]+-\d+$/.test(selectedRegion) ? selectedRegion : "<AWS_REGION>";
  const enteredPrefix = savedSettings?.prefix ?? prefix.trim();
  const normalizedPrefix = enteredPrefix.replace(/\/$/, "");
  const invalidPrefix = Boolean(enteredPrefix && (
    /[\\*?$]/.test(normalizedPrefix) ||
    Array.from(normalizedPrefix).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    normalizedPrefix.split("/").some((part) => !part || part === "." || part === "..")
  ));
  const prefixPattern = enteredPrefix ? `${invalidPrefix ? "<VAULT_PREFIX>" : normalizedPrefix}/*` : "";
  const bucketArn = `arn:aws:s3:::${effectiveBucket}`;
  const roleName = savedSettings?.roleArn.split("/").at(-1) ?? "<CUSTOMER_ROLE_NAME>";
  const accountId = savedSettings?.roleArn.split(":")[4] ?? "<BUCKET_OWNER_ACCOUNT_ID>";
  const trustPolicy = {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: { AWS: principalArn ?? "<VAULTDRIVE_ROLE_ARN>" },
      Action: "sts:AssumeRole",
      Condition: { StringEquals: { "sts:ExternalId": externalId } },
    }],
  };
  const permissionsPolicy = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: bucketArn,
        ...(prefixPattern ? { Condition: { StringLike: { "s3:prefix": prefixPattern } } } : {}),
      },
      {
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          ...(allowUploads ? ["s3:PutObject", "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload"] : []),
          ...(allowDeletes ? ["s3:DeleteObject"] : []),
        ],
        Resource: `${bucketArn}/${prefixPattern || "*"}`,
      },
    ],
  };
  const corsRules = [{
    AllowedOrigins: [appOrigin],
    AllowedMethods: allowUploads ? ["GET", "PUT"] : ["GET"],
    AllowedHeaders: allowUploads
      ? ["Range", "If-Match", "X-Amz-Expected-Bucket-Owner", "X-Amz-Checksum-Sha256"]
      : ["Range", "If-Match", "X-Amz-Expected-Bucket-Owner"],
    ExposeHeaders: ["Content-Range"],
    MaxAgeSeconds: 300,
  }];

  const stepJson: Record<SetupStep, string> = {
    trust: JSON.stringify(trustPolicy, null, 2),
    permissions: JSON.stringify(permissionsPolicy, null, 2),
    cors: JSON.stringify(corsRules, null, 2),
  };
  const cliCommands: Record<SetupStep, string[]> = {
    trust: isActive ? [
      "aws iam update-assume-role-policy",
      '--profile "<AWS_PROFILE>"',
      `--role-name "${roleName}"`,
      "--policy-document file://vaultdrive-trust.json",
    ] : [
      "aws iam create-role",
      '--profile "<AWS_PROFILE>"',
      `--role-name "${roleName}"`,
      "--assume-role-policy-document file://vaultdrive-trust.json",
      "--query Role.Arn --output text",
    ],
    permissions: [
      "aws iam put-role-policy",
      '--profile "<AWS_PROFILE>"',
      `--role-name "${roleName}"`,
      "--policy-name VaultDriveS3Access",
      "--policy-document file://vaultdrive-permissions.json",
    ],
    cors: [
      "aws s3api put-bucket-cors",
      '--profile "<AWS_PROFILE>"',
      `--region "${effectiveRegion}"`,
      `--bucket "${effectiveBucket}"`,
      `--expected-bucket-owner "${accountId}"`,
      "--cors-configuration file://vaultdrive-cors.json",
    ],
  };
  const cliFiles: Record<SetupStep, string> = {
    trust: "vaultdrive-trust.json",
    permissions: "vaultdrive-permissions.json",
    cors: "vaultdrive-cors.json",
  };
  const stepCli = (["trust", "permissions", "cors"] as const).reduce(
    (acc, step) => {
      const fileJson = step === "cors"
        ? JSON.stringify({ CORSRules: corsRules }, null, 2)
        : stepJson[step];
      acc[step] = `cat > ${cliFiles[step]} <<'VAULTDRIVE_JSON'\n${fileJson}\nVAULTDRIVE_JSON\n\n${cliCommands[step].join(" \\\n  ")}`;
      return acc;
    },
    {} as Record<SetupStep, string>,
  );

  const permissionsNote = invalidPrefix
    ? "Enter a valid vault prefix to generate the matching resource policy."
    : prefixPattern
      ? "This policy limits access to the selected prefix. The upload and deletion checkboxes control the object actions."
      : "The vault prefix is empty, so this policy covers the whole bucket.";

  const orderedSteps: Array<{
    id: SetupStep;
    title: string;
    copyLabel: string;
    note: React.ReactNode;
  }> = [
    {
      id: "trust",
      title: "1. Trust policy",
      copyLabel: activeTab === "web" ? "Copy trust policy JSON" : "Copy trust policy CLI command",
      note: activeTab === "web"
        ? "Use this as the customer role’s trust policy. For an existing role, add the statement to its trust policy."
        : isActive
          ? "This command replaces the role's trust policy. Include any statements you want to keep before applying it."
          : null,
    },
    {
      id: "permissions",
      title: "2. Permissions",
      copyLabel: activeTab === "web" ? "Copy permissions policy JSON" : "Copy permissions CLI command",
      note: <>
        {permissionsNote} {allowDeletes
          ? "Conditional deletion needs s3:GetObject and s3:DeleteObject. Apply the updated role policy before saving."
          : "Enable Allow file deletion to include s3:DeleteObject."} Deletion runs on the server and needs no browser DELETE rule.
      </>,
    },
    {
      id: "cors",
      title: "3. Bucket CORS",
      copyLabel: activeTab === "web" ? "Copy bucket CORS JSON" : "Copy bucket CORS CLI command",
      note: activeTab === "web"
        ? "Use this array in the S3 console. Merge the rule into any existing bucket CORS configuration before applying it."
        : <>AWS CLI replaces the bucket&apos;s CORS configuration. Include any rules you want to keep in <code>CORSRules</code> before applying.</>,
    },
  ];

  return (
    <>
      <section className="mt-6 space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
        <h2 className="font-medium">AWS role setup</h2>
        <p className="text-muted-foreground">
          {isActive
            ? "The connected role must trust the VaultDrive role below and require this connection's external ID."
            : "Ask an AWS administrator to create a role with read access to the chosen bucket and optional prefix. Its trust policy must allow the VaultDrive role below and require this connection's external ID."}
        </p>
        <dl className="grid gap-2">
          <div>
            <dt className="text-muted-foreground">VaultDrive role ARN</dt>
            <dd className="mt-1 flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 font-mono text-xs">
              <span className="min-w-0 break-all">{principalArn ?? "AWS workload role is not configured"}</span>
              {principalArn && (
                <CopyButton
                  value={principalArn}
                  label="Copy VaultDrive role ARN"
                  copied={copiedKey === "arn"}
                  onCopy={(text) => handleCopy("arn", text)}
                />
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">External ID</dt>
            <dd className="mt-1 flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 font-mono text-xs">
              <span className="min-w-0 break-all">{externalId}</span>
              <CopyButton
                value={externalId}
                label="Copy External ID"
                copied={copiedKey === "externalId"}
                onCopy={(text) => handleCopy("externalId", text)}
              />
            </dd>
          </div>
        </dl>
        {savedSettings && (
          <dl className="grid gap-2">
            <div><dt className="text-muted-foreground">Bucket</dt><dd className="mt-1 break-all font-mono text-xs">{savedSettings.bucket}</dd></div>
            <div><dt className="text-muted-foreground">Region</dt><dd className="mt-1 font-mono text-xs">{savedSettings.region}</dd></div>
            <div><dt className="text-muted-foreground">Prefix</dt><dd className="mt-1 break-all font-mono text-xs">{savedSettings.prefix || "(bucket root)"}</dd></div>
            <div><dt className="text-muted-foreground">Customer role ARN</dt><dd className="mt-1 break-all font-mono text-xs">{savedSettings.roleArn}</dd></div>
          </dl>
        )}

        <div className="pt-1">
          <button
            type="button"
            onClick={() => setSnippetsOpen((open) => !open)}
            aria-expanded={snippetsOpen}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-violet-300 transition-colors hover:text-violet-200 cursor-pointer"
          >
            {snippetsOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            <span>{snippetsOpen ? "Hide IAM & CORS examples" : "Show IAM & CORS examples"}</span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
              {allowDeletes ? (allowUploads ? "Read + Upload + Delete" : "Read + Delete") : allowUploads ? "Read + Upload" : "Read-only"}
            </span>
          </button>

          {snippetsOpen && (
            <div className="mt-3 rounded-lg border border-border bg-background/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                <div role="tablist" aria-label="AWS setup instructions" className="flex flex-wrap items-center gap-1">
                  {([
                    ["web", "Web"],
                    ["cli", "CLI"],
                  ] as const).map(([id, tabLabel]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === id}
                      onClick={() => setActiveTab(id)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                        activeTab === id
                          ? "bg-violet-500/20 text-violet-200"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      {tabLabel}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setSnippetsOpen(false)}
                  aria-label="Close policy snippets"
                  className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
                >
                  <X className="size-3.5" />
                </button>
              </div>

              {activeTab === "cli" && (
                <p className="mt-2.5 text-xs text-muted-foreground">
                  Run in Bash or Zsh. Replace values in angle brackets and use a profile for the bucket owner&apos;s account.
                </p>
              )}

              <div className="mt-3 space-y-4">
                {orderedSteps.map((step) => {
                  const content = activeTab === "web" ? stepJson[step.id] : stepCli[step.id];
                  const copyKey = `${activeTab}-${step.id}`;
                  return (
                    <div key={step.id} className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-medium text-foreground">{step.title}</h3>
                        <CopyButton
                          value={content}
                          label={step.copyLabel}
                          copied={copiedKey === copyKey}
                          onCopy={(text) => handleCopy(copyKey, text)}
                        />
                      </div>
                      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
                        <code>{content}</code>
                      </pre>
                      {step.note && (
                        <p className="text-xs text-muted-foreground">{step.note}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <p className="text-muted-foreground">The bucket must belong to the AWS account that owns the role. VaultDrive does not accept AWS access keys.</p>
        <Link
          href="https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html"
          target="_blank"
          rel="noreferrer"
          className="inline-block text-violet-300 underline-offset-4 hover:underline"
        >
          AWS guide to granting access through IAM roles
        </Link>
      </section>

      <form action={`/api/sources/${sourceId}/s3`} method="post" className="mt-6 space-y-4">
        {isActive ? (
          <label className="block rounded-xl border border-border bg-card p-4 text-sm">
            <span className="flex items-start gap-3">
              <input
                type="checkbox"
                name="allowUploads"
                value="on"
                checked={allowUploads}
                onChange={(event) => setAllowUploads(event.target.checked)}
                className="mt-0.5 size-4 accent-violet-500"
              />
              <span>
                <span className="block font-medium">Allow encrypted uploads</span>
                <span className="mt-1 block text-muted-foreground">When enabled, the AWS role must allow s3:PutObject, s3:ListMultipartUploadParts, and s3:AbortMultipartUpload for this bucket prefix.</span>
              </span>
            </span>
          </label>
        ) : (
          <>
            <label className="block space-y-1.5 text-sm">
              <span>Bucket name</span>
              <input
                name="bucket"
                required
                maxLength={63}
                autoComplete="off"
                value={bucket}
                onChange={(event) => setBucket(event.target.value)}
                className="h-10 w-full rounded-md border border-input bg-background px-3"
                placeholder="my-vault-bucket"
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span>AWS region</span>
              <input name="region" required maxLength={32} autoComplete="off" value={region} onChange={(event) => setRegion(event.target.value)} className="h-10 w-full rounded-md border border-input bg-background px-3" placeholder="us-east-1" />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span>Vault prefix <span className="text-muted-foreground">(optional)</span></span>
              <input
                name="prefix"
                maxLength={1024}
                autoComplete="off"
                value={prefix}
                onChange={(event) => setPrefix(event.target.value)}
                className="h-10 w-full rounded-md border border-input bg-background px-3"
                placeholder="vault/"
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span>Customer role ARN</span>
              <input name="roleArn" required maxLength={2048} autoComplete="off" className="h-10 w-full rounded-md border border-input bg-background px-3 font-mono text-xs" placeholder="arn:aws:iam::123456789012:role/VaultDriveReadOnly" />
            </label>
            <label className="block rounded-xl border border-border bg-card p-4 text-sm">
              <span className="flex items-start gap-3">
                <input
                  type="checkbox"
                  name="allowUploads"
                  value="on"
                  checked={allowUploads}
                  onChange={(event) => setAllowUploads(event.target.checked)}
                  className="mt-0.5 size-4 accent-violet-500"
                />
                <span>
                  <span className="block font-medium">Allow encrypted uploads</span>
                  <span className="mt-1 block text-muted-foreground">When enabled, the AWS role must allow s3:PutObject, s3:ListMultipartUploadParts, and s3:AbortMultipartUpload for this bucket prefix.</span>
                </span>
              </span>
            </label>
          </>
        )}
        <label className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 text-sm">
          <input type="checkbox" name="allowDeletes" checked={allowDeletes} onChange={event => setAllowDeletes(event.target.checked)} />
          <span>Allow file deletion
            <span className="mt-1 block text-muted-foreground">Requires s3:DeleteObject for this prefix. Deleted pairs may be unrecoverable.</span>
          </span>
        </label>
        <Button type="submit" disabled={!isActive && !principalArn}>
          {isActive ? "Save permissions" : "Verify and connect bucket"}
        </Button>
      </form>
    </>
  );
}
