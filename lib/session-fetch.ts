// Only first-party API calls can invalidate the VaultDrive login.
export async function sessionFetch(url: string, init?: RequestInit, fetchImpl: typeof fetch = fetch) {
  const response = await fetchImpl(url, init);
  if (response.status === 401 && response.headers.get("X-VaultDrive-Session") === "expired" &&
    typeof window !== "undefined" && new URL(url, window.location.href).origin === window.location.origin) {
    window.location.replace("/");
  }
  return response;
}
