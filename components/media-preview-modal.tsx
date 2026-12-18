"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { AudioLines, FileText, ImageIcon, Loader2, Video, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useMediaPreview } from "@/components/media-preview-provider";
import { FileDownloadButton } from "@/components/file-download-button";
import { ImagePreview } from "./image-preview";
import { PdfPreview } from "./pdf-preview";
import { PreviewLoading } from "./preview-loading";

export function MediaPreviewModal() {
  const { preview, closePreview, updateBufferedRanges, requestReplay, setMediaElement, reportMediaError, reportViewerError, closeViewer } = useMediaPreview();
  const [mountedMedia, setMountedMedia] = useState<HTMLMediaElement | null>(null);
  const previewId = preview?.target.metaFileId;
  const memoryKind = preview?.memoryKind;
  const isVideo = !memoryKind && (preview?.target.mimeType?.startsWith("video/") || /\.(mp4|m4v|webm|ogv|mov)$/i.test(preview?.target.originalFileName || ""));
  const audioUrl = preview?.memoryKind === "audio" ? preview.mediaUrl : null;
  const attachAudio = useCallback((element: HTMLAudioElement | null) => {
    if (!element || !audioUrl) return;
    if (element.src !== audioUrl) element.src = audioUrl;
    return () => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [audioUrl]);

  useEffect(() => {
    const media = mountedMedia;
    if (!media || !previewId) return;
    setMediaElement(media);
    if (media.error) reportMediaError(media);
    const sync = () => {
      const ranges = Array.from({ length: media.buffered.length }, (_, index) => ({ start: media.buffered.start(index), end: media.buffered.end(index) }));
      updateBufferedRanges(ranges);
    };
    media.addEventListener("progress", sync);
    media.addEventListener("timeupdate", sync);
    media.addEventListener("waiting", sync);
    return () => {
      media.removeEventListener("progress", sync);
      media.removeEventListener("timeupdate", sync);
      media.removeEventListener("waiting", sync);
      setMediaElement(null);
    };
  }, [mountedMedia, previewId, reportMediaError, setMediaElement, updateBufferedRanges]);

  function handleSeeking({ currentTarget: media }: SyntheticEvent<HTMLMediaElement>) {
    const time = media.currentTime;
    for (let index = 0; index < media.buffered.length; index++) {
      if (time >= media.buffered.start(index) && time <= media.buffered.end(index)) return;
    }
    void requestReplay(time);
  }

  const PreviewIcon = memoryKind === "image" ? ImageIcon : memoryKind === "pdf" ? FileText : isVideo ? Video : AudioLines;
  const loading = preview?.stage === "preparing" || preview?.stage === "downloading" || preview?.stage === "buffering";
  const playbackPending = preview?.mediaUrl && !memoryKind && (loading || preview.stage === "replaying");
  const progress = preview?.stage === "downloading" && preview.expectedSize && preview.expectedSize > 0
    ? Math.min(100, 100 * preview.downloadedBytes / preview.expectedSize)
    : undefined;
  const content = preview && !preview.fallbackDownload && preview.mediaUrl ? (
    memoryKind === "image" ? (
      <ImagePreview key={preview.mediaUrl} url={preview.mediaUrl} mime={preview.memoryMime} name={preview.target.displayName} onError={reportViewerError} />
    ) : memoryKind === "pdf" ? (
      <PdfPreview key={preview.mediaUrl} url={preview.mediaUrl} name={preview.target.displayName} onError={reportViewerError} onClose={closeViewer} />
    ) : isVideo ? (
      <video
        ref={setMountedMedia}
        className="block h-full w-full bg-black object-contain"
        src={preview.mediaUrl}
        controls
        playsInline
        preload="metadata"
        onError={(event) => reportMediaError(event.currentTarget)}
        onSeeking={handleSeeking}
      />
    ) : (
      <div className="grid h-full place-items-center px-4">
        <audio
          key={audioUrl ?? undefined}
          ref={audioUrl ? attachAudio : setMountedMedia}
          className="w-full max-w-2xl"
          src={preview.mediaUrl}
          controls
          preload="metadata"
          onError={(event) => reportMediaError(event.currentTarget)}
          onSeeking={audioUrl ? undefined : handleSeeking}
        />
      </div>
    )
  ) : preview?.error ? (
    <div role="alert" className="grid h-full place-items-center px-4 text-center text-sm text-muted-foreground">{preview.error}</div>
  ) : (
    <PreviewLoading message={preview?.stage === "downloading" ? "Downloading and decrypting…" : "Preparing preview…"} progress={progress} />
  );

  return (
    <Dialog open={!!preview} onOpenChange={(open) => { if (!open) void closePreview(); }}>
      <DialogContent
        showCloseButton={false}
        className="top-0 left-0 h-dvh w-full max-w-none translate-x-0 translate-y-0 grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden rounded-none bg-[#0f0f13] p-0 ring-0 sm:max-w-none data-open:animate-none data-closed:animate-none"
      >
        {preview && <>
          <DialogHeader className="min-w-0 flex-row items-center justify-between gap-3 border-b border-white/10 px-3 py-1.5 sm:px-4">
            <DialogTitle className="flex min-w-0 items-center gap-2 font-mono text-sm">
              <PreviewIcon aria-hidden="true" className="size-4 shrink-0 text-violet-400" />
              <span className="truncate" title={preview.target.displayName}>{preview.target.displayName}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">
              {memoryKind ? "Decrypted locally in memory." : "Decrypted locally. Temporary cache is removed on lock or expiry."}
            </DialogDescription>
            <div className="flex shrink-0 items-center gap-1.5">
              {playbackPending && (
                <span role="status" className="flex items-center gap-1.5 px-1.5 text-xs text-muted-foreground">
                  <Loader2 aria-hidden="true" className="size-3.5 text-violet-400 motion-safe:animate-spin" />
                  <span className="sr-only sm:not-sr-only">Buffering…</span>
                </span>
              )}
              <FileDownloadButton target={{ metaFileId: preview.target.metaFileId, fallbackName: preview.target.displayName, expectedSize: preview.expectedSize }} showLabel={preview.fallbackDownload} />
              <Button variant="ghost" size="icon-sm" onClick={() => void closePreview()} aria-label={loading ? "Cancel preview" : "Close preview"}>
                <X className="size-4" />
              </Button>
            </div>
          </DialogHeader>
          <div className="relative min-h-0 min-w-0 overflow-hidden bg-[#141418]">
            {content}
          </div>
        </>}
      </DialogContent>
    </Dialog>
  );
}
