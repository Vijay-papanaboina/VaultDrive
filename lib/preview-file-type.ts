export type PreviewFileType =
  | { kind: "image"; mime: string }
  | { kind: "audio"; mime: string }
  | { kind: "pdf"; mime: string }
  | { kind: "video"; mime: string };

export type MemoryPreviewKind = "image" | "audio" | "pdf";

const EXTENSION_TYPES: Record<string, PreviewFileType> = {
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  png: { kind: "image", mime: "image/png" },
  apng: { kind: "image", mime: "image/png" },
  webp: { kind: "image", mime: "image/webp" },
  gif: { kind: "image", mime: "image/gif" },
  avif: { kind: "image", mime: "image/avif" },
  bmp: { kind: "image", mime: "image/bmp" },
  svg: { kind: "image", mime: "image/svg+xml" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  wav: { kind: "audio", mime: "audio/wav" },
  aac: { kind: "audio", mime: "audio/aac" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  flac: { kind: "audio", mime: "audio/flac" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  oga: { kind: "audio", mime: "audio/ogg" },
  opus: { kind: "audio", mime: "audio/ogg" },
  weba: { kind: "audio", mime: "audio/webm" },
  pdf: { kind: "pdf", mime: "application/pdf" },
  mp4: { kind: "video", mime: "video/mp4" },
  m4v: { kind: "video", mime: "video/mp4" },
  mov: { kind: "video", mime: "video/quicktime" },
  webm: { kind: "video", mime: "video/webm" },
  ogv: { kind: "video", mime: "video/ogg" },
};

const IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/svg+xml",
]);

function extensionFor(filename: string) {
  const offset = filename.lastIndexOf(".");
  return offset < 0 ? "" : filename.slice(offset + 1).toLowerCase();
}

function normalizeDeclaredMime(value: unknown, extension: string): string | null {
  if (typeof value !== "string") return null;
  const mime = value.split(";", 1)[0].trim().toLowerCase();
  if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream") return null;
  if (mime === "audio/x-wav" || mime === "audio/wave" || mime === "audio/vnd.wave") return "audio/wav";
  if (mime === "audio/x-m4a") return "audio/mp4";
  if (mime === "audio/x-aac") return "audio/aac";
  if (mime === "audio/x-flac") return "audio/flac";
  if (mime === "audio/opus" && extension === "opus") return "audio/ogg";
  if (mime === "image/jpg") return "image/jpeg";
  if (mime === "image/apng") return "image/png";
  if (mime === "application/ogg") {
    if (extension === "ogv") return "video/ogg";
    if (extension === "ogg" || extension === "oga" || extension === "opus") return "audio/ogg";
    return null;
  }
  return mime;
}

function fromMime(mime: string): PreviewFileType | null {
  if (IMAGE_MIMES.has(mime)) {
    return { kind: "image", mime };
  }
  if (mime === "application/pdf") return { kind: "pdf", mime };
  if (mime.startsWith("audio/") && !mime.endsWith("mpegurl")) return { kind: "audio", mime };
  if (mime.startsWith("video/")) return { kind: "video", mime };
  return null;
}

export function getPreviewFileType(filename: string, storedMime?: unknown): PreviewFileType | null {
  const extension = extensionFor(filename);
  const extensionType = Object.hasOwn(EXTENSION_TYPES, extension) ? EXTENSION_TYPES[extension] : null;

  // SVGs are always identified as images so their caller can apply SVG-specific
  // sandboxing even when stored metadata contains a stale or incorrect MIME.
  if (extension === "svg") return { kind: "image", mime: "image/svg+xml" };

  const declaredMime = normalizeDeclaredMime(storedMime, extension);
  if (declaredMime) {
    const declaredType = fromMime(declaredMime);
    if (declaredType) {
      // Keep codec parameters on existing video preview targets.
      if (declaredType.kind === "video" && typeof storedMime === "string" && storedMime.startsWith("video/")) {
        return { ...declaredType, mime: storedMime };
      }
      return declaredType;
    }
  }

  return extensionType;
}

export function inferMimeType(filename: string): string | undefined {
  return getPreviewFileType(filename)?.mime;
}
