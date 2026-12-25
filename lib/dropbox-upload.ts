import { DROPBOX_CHUNK_BYTES } from "@/lib/dropbox-transfer";

export function dropboxUploadUrl(url: unknown, sourceId: string, id: string, kind: "meta" | "payload") {
  const expected = `/api/sources/${encodeURIComponent(sourceId)}/upload/chunk?id=${id}&kind=${kind}`;
  if (url !== expected) throw new Error("Invalid Dropbox upload session.");
  return expected;
}

export async function directDropboxUpload(url: string, range: string, body: ArrayBuffer | undefined, signal: AbortSignal) {
  const status = range.startsWith("bytes */");
  const response = await fetch(url, {
    method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
    headers: { "Content-Type": "application/octet-stream", "Content-Range": range }, body,
  });
  if (!response.ok) return response;
  const { offset } = await response.json();
  const total = Number(range.split("/")[1]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total ||
    (offset !== total && offset % DROPBOX_CHUNK_BYTES !== 0) || (!status && offset === 0)) {
    throw new Error("Invalid Dropbox upload offset.");
  }
  return new Response(null, { status: offset === total ? 200 : 308, headers: offset ? { Range: "bytes=0-" + (offset - 1) } : {} });
}
