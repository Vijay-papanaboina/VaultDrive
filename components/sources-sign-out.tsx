"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { signOut } from "@/lib/auth-client";

export function SourcesSignOut() {
  const router = useRouter();

  return <Button variant="ghost" onClick={() => void signOut({
    fetchOptions: { onSuccess: () => {
      router.replace("/");
      router.refresh();
    } },
  })}>Sign out</Button>;
}
