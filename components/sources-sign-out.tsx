"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useCrypto } from "@/hooks/use-crypto";
import { signOut } from "@/lib/auth-client";

export function SourcesSignOut() {
  const router = useRouter();
  const { clearPassphrase } = useCrypto();

  return <Button variant="ghost" onClick={() => void signOut({
    fetchOptions: { onSuccess: () => {
      clearPassphrase();
      router.replace("/");
      router.refresh();
    } },
  })}>Sign out</Button>;
}
