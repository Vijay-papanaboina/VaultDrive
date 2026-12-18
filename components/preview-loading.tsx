import { Loader2 } from "lucide-react";

export function PreviewLoading({ message, progress }: { message: string; progress?: number }) {
  return (
    <div className="grid h-full min-h-0 place-items-center px-4">
      <div className="flex w-full max-w-56 flex-col items-center gap-3 text-center text-sm text-muted-foreground">
        <Loader2 aria-hidden="true" className="size-5 text-violet-400 motion-safe:animate-spin" />
        <span role="status">{message}</span>
        {progress !== undefined && (
          <div
            role="progressbar"
            aria-label="Download and decryption progress"
            aria-valuenow={Math.round(progress)}
            className="h-1 w-full overflow-hidden rounded-full bg-white/10"
          >
            <div className="h-full rounded-full bg-violet-400 motion-safe:transition-[width]" style={{ width: `${progress}%` }} />
          </div>
        )}
      </div>
    </div>
  );
}
