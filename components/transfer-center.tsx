"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDownUp, Loader2 } from "lucide-react";
import { useFileDownload, type DownloadStage } from "@/components/file-download-provider";
import { useFileUpload, type UploadStage } from "@/components/file-upload-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCrypto } from "@/hooks/use-crypto";
import { useStorageSource } from "@/hooks/use-storage-source";

const downloadLabels: Record<DownloadStage, string> = {
  queued: "Queued", paused: "Paused", resolving: "Preparing", downloading: "Downloading encrypted payload",
  streaming: "Decrypting and saving", finalizing: "Finalizing", complete: "Complete", failed: "Failed",
};

const uploadLabels: Record<UploadStage, string> = {
  preparing: "Preparing", meta: "Uploading encrypted metadata", encrypting: "Encrypting",
  uploading: "Uploading encrypted payload", retrying: "Checking resume point", finalizing: "Finalizing",
  paused: "Paused", complete: "Complete", failed: "Failed",
};

function formatBytes(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(index === 0 || value >= 10 ? 0 : 1)} ${units[index]}`;
}

function TransferRow({ name, status, done, total, active, complete, error, children }: {
  name: string;
  status: string;
  done: number;
  total?: number;
  active: boolean;
  complete: boolean;
  error?: string;
  children?: ReactNode;
}) {
  const progress = complete ? 100 : total ? Math.min(100, done * 100 / total) : active ? undefined : 0;
  return (
    <li className="space-y-2 rounded-xl border border-border bg-card p-3">
      <div className="flex items-center gap-2">
        {active && <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin text-violet-400" />}
        <p className="min-w-0 truncate text-sm font-medium" title={name}>{name}</p>
      </div>
      <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
        <span>{status}</span>
        <span>{formatBytes(done)}{total ? ` / ${formatBytes(total)}` : ""}</span>
      </div>
      <progress max={100} value={progress} aria-label={`Transfer progress for ${name}`} className="block h-1.5 w-full overflow-hidden rounded-full accent-emerald-400" />
      {error && <p className="text-xs text-amber-200">{error}</p>}
      {children && <div className="flex flex-wrap gap-1">{children}</div>}
    </li>
  );
}

export function TransferCenter() {
  const { canUpload, readOnly } = useStorageSource();
  const { hasPassphrase, registerSensitiveCleanup } = useCrypto();
  const {
    downloadItems, pauseDownload, resumeDownload, continueDownload, discardDownload, restartDownload, clearDownloadHistory,
  } = useFileDownload();
  const { uploadItems, resumeUpload, cancelUpload, clearUploadHistory } = useFileUpload();
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"download" | "upload">("download");
  const [actionError, setActionError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const resumeTarget = useRef<string | null>(null);
  const actionGeneration = useRef(0);
  const downloads = Object.values(downloadItems).sort((a, b) => b.startedAt - a.startedAt);
  const uploads = Object.values(uploadItems).sort((a, b) => b.startedAt - a.startedAt);
  const visibleDirection = canUpload ? direction : "download";
  const active = downloads.some((item) => !["paused", "complete", "failed"].includes(item.stage))
    || uploads.some((item) => !["paused", "complete", "failed"].includes(item.stage));

  const reset = useCallback(() => {
    actionGeneration.current++;
    setOpen(false);
    setActionError("");
    resumeTarget.current = null;
    if (fileInput.current) fileInput.current.value = "";
  }, []);
  useEffect(() => registerSensitiveCleanup(reset), [registerSensitiveCleanup, reset]);

  const run = async (action: () => void | Promise<unknown>, fallback: string) => {
    const generation = ++actionGeneration.current;
    setActionError("");
    try {
      await action();
    } catch (error) {
      if (generation !== actionGeneration.current || (error instanceof DOMException && error.name === "AbortError")) return;
      setActionError(error instanceof Error ? error.message : fallback);
    }
  };

  if (!hasPassphrase) return null;
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => {
        if (!downloads.length && uploads.length && canUpload) setDirection("upload");
        else if (!uploads.length) setDirection("download");
        setOpen(true);
      }}>
        {active ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <ArrowDownUp aria-hidden className="size-4" />}
        Transfers
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (next) setOpen(true); else reset(); }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Transfers</DialogTitle>
            <DialogDescription>View progress, pause downloads, and resume interrupted transfers.</DialogDescription>
          </DialogHeader>
          {canUpload && <fieldset className="flex gap-2">
            <legend className="sr-only">Transfer type</legend>
            {(["download", "upload"] as const).map((option) => (
              <label key={option} className="cursor-pointer">
                <input type="radio" name="transfer-direction" value={option} className="peer sr-only"
                  checked={visibleDirection === option} onChange={() => { setDirection(option); setActionError(""); }} />
                <span className="block rounded-md border px-3 py-1.5 text-xs peer-checked:border-violet-400/50 peer-checked:bg-violet-500/15 peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                  {option === "download" ? `Downloads (${downloads.length})` : `Uploads (${uploads.length})`}
                </span>
              </label>
            ))}
          </fieldset>}
          <input ref={fileInput} type="file" className="hidden" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            const id = resumeTarget.current;
            event.currentTarget.value = "";
            resumeTarget.current = null;
            if (file && id) void run(() => resumeUpload(id, file), "The upload could not resume.");
          }} />
          <ul className="max-h-[55vh] space-y-2 overflow-y-auto pr-1">
            {visibleDirection === "download" ? downloads.map((item) => (
              <TransferRow key={item.metaFileId} name={item.filename} status={downloadLabels[item.stage]}
                done={item.bytesWritten} total={item.expectedSize} error={item.error}
                complete={item.stage === "complete"} active={!["queued", "paused", "failed", "complete"].includes(item.stage)}>
                {item.stage === "paused" && <Button type="button" size="sm" variant="ghost" onClick={() => resumeDownload(item.metaFileId)}>Resume</Button>}
                {["queued", "resolving", "downloading", "streaming"].includes(item.stage) &&
                  <Button type="button" size="sm" variant="ghost" onClick={() => pauseDownload(item.metaFileId)}>Pause</Button>}
                {item.stage === "failed" && <>
                  {item.canContinue && <Button type="button" size="sm" variant="ghost" onClick={() => void run(() => continueDownload(item.metaFileId), "The download could not continue.")}>Continue</Button>}
                  <Button type="button" size="sm" variant="ghost" onClick={() => void run(() => restartDownload({
                    metaFileId: item.metaFileId, fallbackName: item.filename, expectedSize: item.expectedSize,
                  }), "The download could not restart.")}>Discard and restart</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void run(() => discardDownload(item.metaFileId), "The download could not be discarded.")}>Discard</Button>
                </>}
              </TransferRow>
            )) : uploads.map((item) => {
              const uploadActive = !["paused", "complete", "failed"].includes(item.stage);
              return <TransferRow key={item.id} name={item.filename} status={uploadLabels[item.stage]}
                done={item.bytesUploaded} total={item.encryptedSize} error={item.error}
                complete={item.stage === "complete"} active={uploadActive}>
                {item.resumable && !uploadActive && <>
                  <Button type="button" size="sm" variant="ghost" onClick={() => {
                    resumeTarget.current = item.id;
                    fileInput.current?.click();
                  }}>Resume</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void run(() => cancelUpload(item.id), "The upload could not be cancelled.")}>
                    {readOnly ? "Cancel upload" : "Cancel and remove encrypted pair"}
                  </Button>
                </>}
              </TransferRow>;
            })}
          </ul>
          {(visibleDirection === "download" ? !downloads.length : !uploads.length) &&
            <p className="py-5 text-center text-sm text-muted-foreground">No {visibleDirection === "download" ? "downloads" : "uploads"} in this session.</p>}
          {actionError && <p role="alert" className="text-xs text-amber-200">{actionError}</p>}
          {(visibleDirection === "download" ? downloads.length > 0 : uploads.length > 0) && <div className="flex justify-end">
            <Button type="button" variant="outline" size="sm" onClick={() => void run(
              visibleDirection === "download" ? clearDownloadHistory : clearUploadHistory, "Transfer history could not be cleared.",
            )}>Clear history</Button>
          </div>}
        </DialogContent>
      </Dialog>
    </>
  );
}
