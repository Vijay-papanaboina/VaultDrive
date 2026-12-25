import Link from "next/link";
import { SourceNameForm } from "@/components/source-name-form";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { GcsSetupPanel } from "@/components/gcs-setup-panel";
import { auth } from "@/lib/auth";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { gcsBrokerConfig } from "@/lib/storage/server/gcs-access";
import { gcsAccountName, getGcsSettings } from "@/lib/storage/server/gcs-connections";
import { appOrigin } from "@/lib/storage/server/request";

const notices: Record<string, string> = {
  cors: "Cloud Storage did not allow browser transfers from this VaultDrive origin. Apply the bucket CORS rule below and verify again.",
  "invalid-config": "Check the Google Cloud project ID, bucket, and prefix.",
  "access-denied": "Google Cloud denied access. Check the broker federation, service account permissions, and bucket grants.",
  "verification-failed": "VaultDrive could not verify Cloud Storage access. Check your setup and try again.",
  "not-configured": "Ask your VaultDrive administrator to configure Google Cloud workload federation.",
};

export default async function GcsSetupPage({ params, searchParams }: {
  params: Promise<{ sourceId: string }>;
  searchParams: Promise<{ notice?: string; uploads?: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");
  const { sourceId } = await params;
  const source = await getOwnedSource(session.user.id, sourceId);
  if (source?.provider !== "gcs") redirect("/sources");
  const settings = source.rootFolderId ? await getGcsSettings(session.user.id, source.id) : null;
  if (source.rootFolderId && !settings) redirect("/sources");
  const broker = gcsBrokerConfig();
  const { notice, uploads } = await searchParams;
  const message = typeof notice === "string" && Object.hasOwn(notices, notice) ? notices[notice] : undefined;
  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-8 sm:px-6 sm:py-12">
      <Link href="/sources" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Sources
      </Link>
      <h1 className="text-2xl font-semibold">{settings ? "Google Cloud Storage upload settings" : "Connect Google Cloud Storage"}</h1>
      {message && <p role="alert" className="mt-5 rounded-lg border border-amber-400/25 bg-amber-400/5 p-3 text-sm">{message}</p>}
      {!broker && <p className="mt-5 text-sm text-muted-foreground">{notices["not-configured"]}</p>}
      {source.rootFolderId && (
        <div className="mt-6">
          <SourceNameForm sourceId={source.id} name={source.displayName} />
        </div>
      )}
      <GcsSetupPanel
        sourceId={source.id}
        account={gcsAccountName(source.id)}
        brokerEmail={broker?.broker ?? null}
        origin={appOrigin()}
        settings={settings}
        initialAllowUploads={Boolean(message && uploads === "1") || Boolean(settings?.allowUploads)}
      />
    </main>
  );
}
