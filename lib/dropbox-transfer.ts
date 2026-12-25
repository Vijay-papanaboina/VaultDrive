export const DROPBOX_CHUNK_BYTES = 4 * 1024 * 1024;

export function dropboxDownloadUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 32768) throw new Error("Invalid Dropbox download URL.");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
    !/^(?:[a-z0-9-]+\.)?dl(?:-eu|-au|-jp|-uk)?\.dropboxusercontent\.com$/.test(url.hostname) ||
    url.pathname === "/") throw new Error("Invalid Dropbox download URL.");
  return url.href;
}
