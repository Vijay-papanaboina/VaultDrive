export function validateGcsUploadUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Cloud Storage returned an invalid resumable upload URL.");
  }
  const uploadId = url.searchParams.get("upload_id");
  if (url.origin !== "https://storage.googleapis.com" || url.username || url.password || url.hash ||
      !/^\/[a-z0-9._-]+\/.+/.test(url.pathname) ||
      url.searchParams.getAll("upload_id").length !== 1 || !uploadId || !/^[\w-]{1,2048}$/.test(uploadId) ||
      [...url.searchParams.keys()].some((key) => key !== "upload_id")) {
    throw new Error("Cloud Storage returned an invalid resumable upload URL.");
  }
  return url.href;
}

export function directGcsUpload(url: string, contentRange: string, body: ArrayBuffer | undefined, signal: AbortSignal) {
  return fetch(validateGcsUploadUrl(url), {
    method: "PUT",
    body: body ?? new ArrayBuffer(0),
    headers: { "Content-Range": contentRange, "Content-Type": "application/octet-stream" },
    credentials: "omit",
    mode: "cors",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    // Cloud Storage returns 308 without Location until all bytes are received.
    redirect: "follow",
    signal,
  }).then(async (response) => {
    if (response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Cloud Storage unexpectedly redirected the upload.");
    }
    return response;
  });
}

export async function cancelGcsUpload(url: string, signal: AbortSignal) {
  const response = await fetch(validateGcsUploadUrl(url), {
    method: "DELETE",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok && ![404, 410, 499].includes(response.status)) {
    throw new Error("Cloud Storage could not cancel its upload session.");
  }
}
