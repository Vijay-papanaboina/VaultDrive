export class UploadProtocolError extends Error {}

export function parseReceivedOffset(response: Response, allowMissing = false): number {
  const range = response.headers.get("Range");
  if (range === null && allowMissing) return 0;
  const match = range === null ? null : /^bytes=0-(\d+)$/.exec(range);
  const end = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(end) || end < 0) {
    throw new UploadProtocolError("The storage provider did not confirm the uploaded byte range.");
  }
  return end + 1;
}

export function resumableStatus(response: Response, total: number, provider: string) {
  if (response.status === 200 || response.status === 201) return { complete: true, offset: total };
  if (response.status !== 308) throw new UploadProtocolError(`${provider} rejected the upload status check (HTTP ${response.status}).`);
  const offset = parseReceivedOffset(response, true);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) {
    throw new UploadProtocolError(`${provider} returned an invalid upload offset.`);
  }
  return { complete: false, offset };
}

export function validateRetryCompletion(complete: boolean, chunkEnd: number, total: number, provider: string) {
  if (complete && chunkEnd !== total) throw new UploadProtocolError(`${provider} completed a non-final encrypted payload chunk.`);
}
