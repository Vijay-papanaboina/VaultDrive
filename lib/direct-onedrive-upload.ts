import { oneDriveUrl } from "@/lib/onedrive-url";

export const ONE_DRIVE_CHUNK_BYTES = 10 * 1024 * 1024;

// Adapt Graph's sequential ranges to the existing resumable upload loop.
export async function directOneDriveUpload(url: string, range: string, body: ArrayBuffer | undefined, signal: AbortSignal) {
  const status = range.startsWith("bytes */");
  const response = await fetch(oneDriveUrl(url, "upload"), {
    method: status ? "GET" : "PUT",
    ...(status ? {} : { headers: { "Content-Range": range, "Content-Type": "application/octet-stream" }, body }),
    credentials: "omit", mode: "cors", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal,
  });
  if (response.status !== (status ? 200 : 202)) return response;
  const data = await response.json();
  const ranges = data.nextExpectedRanges;
  const match = Array.isArray(ranges) && ranges.length === 1 && typeof ranges[0] === "string"
    ? /^(\d+)-$/.exec(ranges[0]) : null;
  const offset = Number(match?.[1]);
  if (!Number.isSafeInteger(offset) || offset % (320 * 1024) !== 0 || (!status && offset === 0)) {
    throw new Error("OneDrive returned an unexpected upload range.");
  }
  return new Response(null, { status: 308, headers: offset ? { Range: "bytes=0-" + (offset - 1) } : {} });
}
