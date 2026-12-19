import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { HomeSignIn } from "@/components/home-sign-in";
import { auth } from "@/lib/auth";

export default async function HomePage() {
  const session = await auth.api.getSession({
    headers: await headers(),
    query: { disableCookieCache: true },
  });
  if (session) redirect("/sources");

  return <HomeSignIn />;
}
