import { AZURE_BLOB_HOST } from "@/lib/storage/azure-setup";

export function azureBlobUrl(value: unknown, mode: "r" | "w") {
  if (typeof value !== "string" || value.length > 16_384) throw new Error("Invalid Azure blob URL.");
  const url = new URL(value);
  if (url.protocol !== "https:" || !AZURE_BLOB_HOST.test(url.hostname) || url.port || url.username || url.password || url.hash ||
      !/^\/[a-z0-9-]+\/.+/.test(url.pathname) || url.searchParams.get("sr") !== "b" ||
      url.searchParams.get("sp") !== mode || url.searchParams.get("spr") !== "https" ||
      !["sig", "se", "sv", "skoid", "sktid"].every((key) => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key))) {
    throw new Error("Invalid Azure blob capability.");
  }
  return url;
}

export function directAzureBlockUpload(value: unknown, data: Uint8Array, signal: AbortSignal) {
  const url = azureBlobUrl(value, "w");
  if (url.searchParams.get("comp") !== "block" ||
      url.searchParams.getAll("comp").length !== 1 || url.searchParams.getAll("blockid").length !== 1 ||
      !/^[A-Za-z0-9+/]{7}=$/.test(url.searchParams.get("blockid") ?? "")) {
    throw new Error("Invalid Azure block upload URL.");
  }
  const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return fetch(url, {
    method: "PUT",
    body,
    headers: { "Content-Type": "application/octet-stream" },
    signal,
    mode: "cors",
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  });
}
