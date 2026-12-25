export function oneDriveUrl(value: unknown, mode: "read" | "upload") {
  if (typeof value !== "string" || value.length > 32768) throw new Error("Invalid OneDrive URL.");
  const url = new URL(value);
  const host = url.hostname;
  const personal = mode === "read" ? host.endsWith(".files.1drv.com") : host.endsWith(".up.1drv.com");
  const business = /^[a-z0-9-]+-my\.sharepoint\.com$/.test(host);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
    (!personal && !business) || url.pathname === "/") {
    throw new Error("Invalid OneDrive URL.");
  }
  return url.href;
}
