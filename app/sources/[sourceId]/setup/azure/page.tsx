import Link from "next/link";
import { SourceNameForm } from "@/components/source-name-form";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { AzureSetupPanel } from "@/components/azure-setup-panel";
import { auth } from "@/lib/auth";
import { getOwnedSource } from "@/lib/storage/server/connections";
import { azureFederationConfig } from "@/lib/storage/server/azure-access";
import { getAzureSettings } from "@/lib/storage/server/azure-connections";
import { appOrigin } from "@/lib/storage/server/request";

const notices: Record<string, string> = {
  cors: "Azure did not allow browser transfers from this VaultDrive origin. Apply the Blob service CORS rule below and verify again.",
  "invalid-config": "Check the tenant, managed identity client ID, storage account, container, and prefix.",
  "access-denied": "Azure denied access. Check the exact federated credential and the storage role assignments.",
  "verification-failed": "VaultDrive could not verify Azure Blob access. Check your setup and try again.",
  "not-configured": "Ask your VaultDrive administrator to configure Azure workload federation.",
};

export default async function AzureSetupPage({ params, searchParams }: {
  params: Promise<{ sourceId: string }>;
  searchParams: Promise<{ notice?: string; uploads?: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
  if (!session) redirect("/");
  const { sourceId } = await params;
  const source = await getOwnedSource(session.user.id, sourceId);
  if (source?.provider !== "azure") redirect("/sources");
  const settings = source.rootFolderId ? await getAzureSettings(session.user.id, source.id) : null;
  if (source.rootFolderId && !settings) redirect("/sources");
  const trust = azureFederationConfig();
  const { notice, uploads } = await searchParams;
  const message = typeof notice === "string" && Object.hasOwn(notices, notice) ? notices[notice] : undefined;
  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-8 sm:px-6 sm:py-12">
      <Link href="/sources" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Sources
      </Link>
      <h1 className="text-2xl font-semibold">{settings ? "Azure Blob Storage upload settings" : "Connect Azure Blob Storage"}</h1>
      {message && <p role="alert" className="mt-5 rounded-lg border border-amber-400/25 bg-amber-400/5 p-3 text-sm">{message}</p>}
      {!trust && <p className="mt-5 text-sm text-muted-foreground">{notices["not-configured"]}</p>}
      {source.rootFolderId && (
        <div className="mt-6">
          <SourceNameForm sourceId={source.id} name={source.displayName} />
        </div>
      )}
      <AzureSetupPanel
        sourceId={source.id}
        trust={trust}
        origin={appOrigin()}
        settings={settings}
        initialAllowUploads={Boolean(message && uploads === "1") || Boolean(settings?.allowUploads)}
      />
    </main>
  );
}
