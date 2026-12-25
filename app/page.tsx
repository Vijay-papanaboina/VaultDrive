import { redirect } from "next/navigation";
import { HomeSignIn } from "@/components/home-sign-in";
import { getPageSession } from "@/lib/page-session";

export default async function HomePage() {
  const session = await getPageSession(true);
  if (session) redirect("/sources");

  return <HomeSignIn />;
}
