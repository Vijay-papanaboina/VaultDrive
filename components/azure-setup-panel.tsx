"use client";

import { useState } from "react";
import { SetupSnippet } from "@/components/storage-setup-snippet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AZURE_ACCOUNT, AZURE_CONTAINER, azureAudience, azureCors } from "@/lib/storage/azure-setup";

interface Props {
  sourceId: string;
  trust: { issuer: string; subject: string } | null;
  origin: string;
  settings: { account: string; container: string; prefix: string; allowDeletes: boolean } | null;
  initialAllowUploads: boolean;
}

export function AzureSetupPanel({ sourceId, trust, origin, settings, initialAllowUploads }: Props) {
  const [account, setAccount] = useState(settings?.account ?? "");
  const [container, setContainer] = useState(settings?.container ?? "");
  const [allowDeletes, setAllowDeletes] = useState(settings?.allowDeletes ?? false);
  const [allowUploads, setAllowUploads] = useState(initialAllowUploads);
  const [mode, setMode] = useState<"portal" | "cli">("portal");
  const accountName = AZURE_ACCOUNT.test(account.trim()) ? account.trim() : "<STORAGE_ACCOUNT>";
  const containerName = AZURE_CONTAINER.test(container.trim()) ? container.trim() : "<CONTAINER_NAME>";
  const identity = "vaultdrive-" + sourceId;
  const audience = azureAudience(sourceId);
  const cors = azureCors(allowUploads);
  const scope = `/subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<STORAGE_RESOURCE_GROUP>/providers/Microsoft.Storage/storageAccounts/${accountName}`;

  return (
    <form method="post" action={`/api/sources/${sourceId}/azure`} className="mt-6 space-y-5">
      <section className="space-y-4 rounded-xl border bg-card p-4">
        {settings ? <p className="break-all font-mono text-sm">{settings.account}/{settings.container}/{settings.prefix}</p> : (
          <>
            <label className="block space-y-2 text-sm">Storage account
              <Input name="account" value={account} onChange={(e) => setAccount(e.target.value)} placeholder="myvaultstorage" maxLength={24} required />
            </label>
            <label className="block space-y-2 text-sm">Private container
              <Input name="container" value={container} onChange={(e) => setContainer(e.target.value)} placeholder="vault" maxLength={63} required />
            </label>
            <label className="block space-y-2 text-sm">Vault prefix (optional)
              <Input name="prefix" placeholder="vault/" maxLength={900} />
            </label>
            <label className="block space-y-2 text-sm">Tenant ID
              <Input name="tenantId" maxLength={36} required />
            </label>
            <label className="block space-y-2 text-sm">Managed identity client ID
              <Input name="clientId" maxLength={36} required />
            </label>
          </>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="allowUploads" checked={allowUploads} onChange={(e) => setAllowUploads(e.target.checked)} />
          Allow encrypted uploads
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="allowDeletes" checked={allowDeletes} onChange={e => setAllowDeletes(e.target.checked)} />
          Allow file deletion. Deleted pairs may be unrecoverable.
        </label>
      </section>

      {trust && (
        <section className="space-y-4 rounded-xl border bg-card p-4">
          <fieldset className="flex flex-wrap gap-2">
            <legend className="mb-2 font-medium">Set up Azure access</legend>
            {(["portal", "cli"] as const).map((option) => (
              <label key={option} className="cursor-pointer">
                <input type="radio" name="setupView" value={option} checked={mode === option} onChange={() => setMode(option)} className="peer sr-only" />
                <span className="block rounded-md border px-3 py-1.5 text-xs text-muted-foreground peer-checked:border-violet-400/50 peer-checked:bg-violet-500/15 peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                  {option === "portal" ? "Azure portal" : "Azure CLI"}
                </span>
              </label>
            ))}
          </fieldset>
          <p className="text-sm text-muted-foreground">
            Use a private container in a public-cloud storage account with a reachable Blob HTTPS endpoint. Grant the roles to the managed identity for this connection.
          </p>
          <p className="text-sm text-muted-foreground">
            Storage Blob Data Contributor grants blob read and delete access at the container scope.
            {allowDeletes ? " Assign it to the connection’s managed identity before saving." : " Enable Allow file deletion to show the write grant."}
            {" "}Deletion runs on the server and needs no browser DELETE rule.
          </p>
          {mode === "portal" ? (
            <>
              <ol className="list-decimal space-y-2 pl-5 text-sm">
                <li>Create the user-assigned managed identity <code>{identity}</code>. Use the tenant ID and client ID from its Overview page.</li>
                <li>In the identity&apos;s Federated credentials page, choose Other issuer. Enter the exact issuer, subject, and audience below. Use the Azure CLI tab if the portal cannot edit the audience.</li>
                <li>At the storage account scope, assign <strong>Storage Blob Delegator</strong>.</li>
                <li>At the container scope, assign <strong>Storage Blob Data Reader</strong>{(allowUploads || allowDeletes) && <> and <strong>Storage Blob Data Contributor</strong></>}.</li>
                <li>In the storage account&apos;s Resource sharing (CORS) page, add the settings below to the Blob service.</li>
              </ol>
              <SetupSnippet title="Federated credential values" value={JSON.stringify({ ...trust, audiences: [audience] }, null, 2)} />
              <SetupSnippet title="Blob service CORS values" value={JSON.stringify({
                allowedOrigins: [origin], allowedMethods: cors.methods,
                allowedHeaders: cors.allowedHeaders, exposedHeaders: cors.exposedHeaders, maxAgeInSeconds: 300,
              }, null, 2)} />
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">Run in Bash or Zsh with Azure CLI signed in as an administrator. Replace each value in angle brackets.</p>
              {!settings && <>
                <SetupSnippet title="Create the source identity" value={`az identity create --name '${identity}' \\
  --resource-group '<IDENTITY_RESOURCE_GROUP>' --location '<AZURE_REGION>' \\
  --subscription '<SUBSCRIPTION_ID>' --query '{tenantId:tenantId,clientId:clientId,principalId:principalId}'`} />
                <SetupSnippet title="Add the Vercel federated credential" value={`az identity federated-credential create --name 'vaultdrive-vercel' \\
  --identity-name '${identity}' --resource-group '<IDENTITY_RESOURCE_GROUP>' --subscription '<SUBSCRIPTION_ID>' \\
  --issuer '${trust.issuer}' --subject '${trust.subject}' --audiences '${audience}'`} />
              </>}
              <SetupSnippet title="Grant delegation and read access" value={`az role assignment create --assignee-object-id '<IDENTITY_PRINCIPAL_ID>' \\
  --assignee-principal-type ServicePrincipal --role 'Storage Blob Delegator' \\
  --scope '${scope}'
az role assignment create --assignee-object-id '<IDENTITY_PRINCIPAL_ID>' \\
  --assignee-principal-type ServicePrincipal --role 'Storage Blob Data Reader' \\
  --scope '${scope}/blobServices/default/containers/${containerName}'`} />
              {(allowUploads || allowDeletes) && <SetupSnippet title={allowDeletes ? "Grant container access for deletion" : "Grant write access"} value={`az role assignment create --assignee-object-id '<IDENTITY_PRINCIPAL_ID>' \\
  --assignee-principal-type ServicePrincipal --role 'Storage Blob Data Contributor' \\
  --scope '${scope}/blobServices/default/containers/${containerName}'`} />}
              <p className="text-sm text-muted-foreground">If the origin already has a rule, update that rule in the portal so Azure uses the intended allowed and exposed headers.</p>
              <SetupSnippet title="Add the Blob service CORS rule" value={`az storage account blob-service-properties cors-rule add \\
  --account-name '${accountName}' --resource-group '<STORAGE_RESOURCE_GROUP>' --subscription '<SUBSCRIPTION_ID>' \\
  --allowed-origins '${origin}' --allowed-methods ${cors.methods.join(" ")} \\
  --allowed-headers ${cors.allowedHeaders.join(" ")} --exposed-headers ${cors.exposedHeaders.join(" ")} --max-age 300`} />
            </>
          )}
        </section>
      )}

      <Button type="submit" disabled={!trust && !settings}>{settings ? "Save permissions" : "Verify and connect"}</Button>
    </form>
  );
}
