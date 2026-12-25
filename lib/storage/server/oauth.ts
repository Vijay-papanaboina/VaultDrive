import { createHash, randomBytes } from "node:crypto";
import { database } from "@/lib/database";
import { StorageError } from "./error";

export async function startOAuth(ownerId: string, sessionId: string, provider: string) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const stateHash = createHash("sha256").update(provider + ":" + state).digest("hex");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  await database.query(
    `WITH expired AS (DELETE FROM storage_oauth_attempts WHERE expires_at <= now())
       INSERT INTO storage_oauth_attempts (state_hash, owner_id, session_id, verifier, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
    [stateHash, ownerId, sessionId, verifier],
  );
  return { state, challenge };
}

export async function consumeOAuth(request: Request, ownerId: string, sessionId: string, provider: string) {
  const query = new URL(request.url).searchParams;
  const states = query.getAll("state");
  const state = states[0];
  if (states.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new StorageError("Invalid state.", 400);
  const digest = createHash("sha256").update(provider + ":" + state).digest("hex");
  const attempt = await database.query<{ verifier: string }>(
    `DELETE FROM storage_oauth_attempts
     WHERE state_hash = $1 AND owner_id = $2 AND session_id = $3 AND expires_at > now()
     RETURNING verifier`,
    [digest, ownerId, sessionId],
  );
  const verifier = attempt.rows[0]?.verifier;
  if (!verifier) throw new StorageError("Expired state.", 400);
  if (query.has("error")) return null;
  const codes = query.getAll("code");
  if (codes.length !== 1 || !codes[0] || codes[0].length > 8192) throw new StorageError("Invalid code.", 400);
  return { code: codes[0], verifier };
}
