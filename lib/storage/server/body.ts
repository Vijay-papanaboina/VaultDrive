import { readBoundedRequestBody } from "@/lib/bounded-request-body";
import { StorageError } from "./error";

export async function readStorageJson(request: Request, limit: number): Promise<Record<string, unknown>> {
  const format = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (format !== "application/json") throw new StorageError("This request must use JSON.", 415);
  const bytes = await readBoundedRequestBody(request, limit);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new StorageError("Invalid JSON request.", 400);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StorageError("Invalid JSON request.", 400);
  return value as Record<string, unknown>;
}
