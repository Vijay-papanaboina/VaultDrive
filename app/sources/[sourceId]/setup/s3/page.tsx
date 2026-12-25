import Link from "next/link";
import { SourceNameForm } from "@/components/source-name-form";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { S3SetupPanel } from "@/components/s3-setup-panel";
import { auth } from "@/lib/auth";
import { appOrigin } from "@/lib/storage/server/request";
import { s3WorkloadRoleArn } from "@/lib/storage/server/s3-access";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { getS3Settings } from "@/lib/storage/server/s3-connections";

const notices: Record<string, string> = {
  "invalid-config": "Check the bucket, region, prefix, and role ARN, then try again.",
  "access-denied": "AWS denied access. Check the role trust policy and bucket permissions.",
  "verification-failed": "VaultDrive could not verify the bucket access. Check the bucket, region, role, and prefix.",
  "not-configured": "Amazon S3 connections are unavailable. Ask your VaultDrive administrator to configure the AWS workload role.",
};

export default async function S3SetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ sourceId: string }>;
  searchParams: Promise<{ notice?: string }>;
}) {
  const session = await auth.api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true },
  });
  if (!session) redirect("/");

  const { sourceId } = await params;
  const ownedSource = await getOwnedSource(session.user.id, sourceId);
  if (!ownedSource || ownedSource.provider !== "s3") redirect("/sources");

  const isActive = Boolean(ownedSource.rootFolderId);
  const savedSettings = isActive ? await getS3Settings(session.user.id, sourceId) : null;
  if (isActive && !savedSettings) redirect("/sources");

  const query = await searchParams;
  const notice = typeof query.notice === "string" && Object.hasOwn(notices, query.notice)
    ? notices[query.notice]
    : null;
  const principalArn = s3WorkloadRoleArn();
  let origin = "<VAULTDRIVE_ORIGIN>";
  try {
    origin = appOrigin();
  } catch {
    // Keep the policy example available before the deployment origin is configured.
  }

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-8 sm:px-6 sm:py-12">
      <Link href="/sources" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Sources
      </Link>
      <h1 className="text-2xl font-semibold">{isActive ? "Amazon S3 upload settings" : "Connect an Amazon S3 bucket"}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {isActive
          ? "Manage optional encrypted uploads for this connected bucket. Bucket settings cannot be changed here."
          : "Configure access to an existing VaultDrive folder in a general purpose S3 bucket."}
      </p>

      {notice && <p role="alert" className="mt-5 rounded-lg border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-sm text-amber-100">{notice}</p>}

      {ownedSource.rootFolderId && (
        <div className="mt-6">
          <SourceNameForm sourceId={ownedSource.id} name={ownedSource.displayName} />
        </div>
      )}
      <S3SetupPanel
        sourceId={ownedSource.id}
        externalId={ownedSource.id}
        principalArn={principalArn}
        appOrigin={origin}
        isActive={isActive}
        savedSettings={savedSettings}
      />
    </main>
  );
}
