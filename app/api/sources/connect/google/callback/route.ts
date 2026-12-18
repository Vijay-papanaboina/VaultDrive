import { createHash } from "node:crypto";
import { database } from "@/lib/database";
import { createPendingDriveSource } from "@/lib/storage/server/connections";
import { exchangeDriveAuthorization, sealDriveCredential } from "@/lib/storage/server/google-credentials";
import { appOrigin, NO_STORE, requireStorageSession } from "@/lib/storage/server/request";

function go(path: string) {
  return new Response(null, {
    status: 303,
    headers: { ...NO_STORE, Location: new URL(path, appOrigin()).href, "Referrer-Policy": "no-referrer" },
  });
}

export async function GET(request: Request) {
  try {
    const { user, session } = await requireStorageSession(request.headers);
    const query = new URL(request.url).searchParams;
    const states = query.getAll("state");
    const state = states[0];
    if (states.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(state)) return go("/sources?notice=invalid-request");
    const digest = createHash("sha256").update(state).digest("hex");
    const attempt = await database.query<{ verifier: string }>(
      `DELETE FROM storage_oauth_attempts
       WHERE state_hash = $1 AND owner_id = $2 AND session_id = $3 AND expires_at > now()
       RETURNING verifier`,
      [digest, user.id, session.id],
    );
    const verifier = attempt.rows[0]?.verifier;
    if (!verifier) return go("/sources?notice=invalid-request");
    if (query.has("error")) return go("/sources?notice=cancelled");
    const codes = query.getAll("code");
    if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) return go("/sources?notice=invalid-request");
    const grant = await exchangeDriveAuthorization(codes[0], verifier);
    const sourceId = await createPendingDriveSource(user.id, grant.subject, grant.label, (id) =>
      sealDriveCredential(grant.refreshToken, user.id, id));
    return go(`/sources/${sourceId}/setup`);
  } catch {
    return go("/sources?notice=connection-failed");
  }
}
