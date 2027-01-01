import { createPendingAzureSource } from "@/lib/storage/server/azure-connections";
import { azureFederationConfig } from "@/lib/storage/server/azure-access";
import { NO_STORE, appOrigin, withStorageSession } from "@/lib/storage/server/request";

export async function POST(request: Request) {
  return withStorageSession(request, async ({ user }) => {
    const path = azureFederationConfig()
      ? `/sources/${await createPendingAzureSource(user.id)}/setup/azure`
      : "/sources?notice=azure-not-configured";
    return new Response(null, {
      status: 303,
      headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href },
    });
  });
}
