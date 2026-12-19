export function isGcsProjectId(value: string) {
  return /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value);
}

export function isGcsBucketName(value: string) {
  return /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(value) &&
    value.length >= 3 && value.length <= (value.includes(".") ? 222 : 63) &&
    value.split(".").every((part) => part.length > 0 && part.length <= 63) &&
    !/^\d+(\.\d+){3}$/.test(value);
}

export function gcsCorsRule(origin: string, uploads: boolean) {
  return {
    origin: [origin],
    method: uploads ? ["GET", "PUT", "DELETE"] : ["GET"],
    responseHeader: uploads ? ["Range", "Content-Range", "Content-Type"] : ["Range", "Content-Range"],
    maxAgeSeconds: 300,
  };
}
