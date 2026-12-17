export interface DownloadSettings {
  parallelDownloads: number;
  requestsPerDownload: number;
  imagePreviewMiB: number;
  audioPreviewMiB: number;
  pdfPreviewMiB: number;
}

export const DOWNLOAD_SETTINGS_STORAGE_KEY = "vaultdrive.download-settings.v1";
export const DOWNLOAD_SETTINGS_MIN_VALUE = 1;
export const DOWNLOAD_SETTINGS_MAX_VALUE = 6;
export const PREVIEW_SIZE_LIMITS_MIB = {
  imagePreviewMiB: { min: 1, max: 50 },
  audioPreviewMiB: { min: 1, max: 200 },
  pdfPreviewMiB: { min: 1, max: 100 },
} as const;

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  parallelDownloads: 3,
  requestsPerDownload: 4,
  imagePreviewMiB: 25,
  audioPreviewMiB: 100,
  pdfPreviewMiB: 50,
};

export function isDownloadSettingValue(value: unknown): value is number {
  return Number.isInteger(value) &&
    (value as number) >= DOWNLOAD_SETTINGS_MIN_VALUE &&
    (value as number) <= DOWNLOAD_SETTINGS_MAX_VALUE;
}

export function isPreviewSizeSettingValue(
  key: keyof typeof PREVIEW_SIZE_LIMITS_MIB,
  value: unknown,
): value is number {
  const { min, max } = PREVIEW_SIZE_LIMITS_MIB[key];
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

export function parseDownloadSettings(value: unknown): DownloadSettings {
  const fields = typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

  return {
    parallelDownloads: isDownloadSettingValue(fields.parallelDownloads)
      ? fields.parallelDownloads
      : DEFAULT_DOWNLOAD_SETTINGS.parallelDownloads,
    requestsPerDownload: isDownloadSettingValue(fields.requestsPerDownload)
      ? fields.requestsPerDownload
      : DEFAULT_DOWNLOAD_SETTINGS.requestsPerDownload,
    imagePreviewMiB: isPreviewSizeSettingValue("imagePreviewMiB", fields.imagePreviewMiB)
      ? fields.imagePreviewMiB
      : DEFAULT_DOWNLOAD_SETTINGS.imagePreviewMiB,
    audioPreviewMiB: isPreviewSizeSettingValue("audioPreviewMiB", fields.audioPreviewMiB)
      ? fields.audioPreviewMiB
      : DEFAULT_DOWNLOAD_SETTINGS.audioPreviewMiB,
    pdfPreviewMiB: isPreviewSizeSettingValue("pdfPreviewMiB", fields.pdfPreviewMiB)
      ? fields.pdfPreviewMiB
      : DEFAULT_DOWNLOAD_SETTINGS.pdfPreviewMiB,
  };
}

export function readDownloadSettings(): DownloadSettings {
  if (typeof window === "undefined") return { ...DEFAULT_DOWNLOAD_SETTINGS };
  try {
    const stored = window.localStorage.getItem(DOWNLOAD_SETTINGS_STORAGE_KEY);
    return stored === null
      ? { ...DEFAULT_DOWNLOAD_SETTINGS }
      : parseDownloadSettings(JSON.parse(stored));
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS };
  }
}
