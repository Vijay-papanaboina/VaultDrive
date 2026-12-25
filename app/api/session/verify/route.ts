import { checkSession, attachSessionCookies } from "@/lib/server-session";

export async function GET(request: Request) {
  const { session, cookies } = await checkSession(request.headers, true);
  const response = new Response(null, {
    status: 303,
    headers: { Location: session ? "/sources" : "/", "Cache-Control": "private, no-store" },
  });
  return attachSessionCookies(response, cookies);
}
