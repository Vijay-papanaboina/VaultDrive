"use client";

import { useState, useEffect, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { signOut, useSession } from "@/lib/auth-client";
import { useCrypto } from "@/hooks/use-crypto";
import {
  DropdownMenuCheckboxItem,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { KeyRound, Copy, Check, LogOut, Shield, SlidersHorizontal } from "lucide-react";
import { useMediaPreview } from "@/components/media-preview-provider";
import { useStorageSource } from "@/hooks/use-storage-source";
import { DownloadSettingsDialog } from "@/components/download-settings-dialog";

function VaultKeyDialog({ onClose }: { onClose: () => void }) {
  const { vaultId, exportVault, syncBackups, backupWarning } = useCrypto();
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Vault key</DialogTitle>
          <DialogDescription>Use the encrypted key file with the CLI or to restore your vault.</DialogDescription>
        </DialogHeader>
        <label className="text-sm">Public age recipient
          <span className="mt-1 flex items-center gap-2">
            <input readOnly value={vaultId ?? ""} className="min-w-0 flex-1 rounded-lg border bg-transparent p-2 font-mono text-xs" />
            <button aria-label="Copy public recipient" onClick={() => {
              if (vaultId) void navigator.clipboard.writeText(vaultId).then(() => setCopied(true)).catch(() => setCopied(false));
            }}>{copied ? <Check className="size-4" /> : <Copy className="size-4" />}</button>
          </span>
        </label>
        <Button onClick={exportVault}>Export encrypted vault key</Button>
        <Button variant="outline" disabled={syncing} onClick={async () => {
          setSyncing(true);
          try { await syncBackups(true); } finally { setSyncing(false); }
        }}>{syncing ? "Checking backups…" : "Verify and sync key backups"}</Button>
        {backupWarning && <p role="alert" className="text-sm text-amber-300">{backupWarning}</p>}
      </DialogContent>
    </Dialog>
  );
}

export function UserMenu() {
  const router = useRouter();
  const source = useStorageSource();
  const { data: session } = useSession();
  const { hasPassphrase, clearPassphrase, registerSensitiveCleanup } = useCrypto();
  const { encryptedPreviewDiskCacheEnabled, setEncryptedPreviewDiskCacheEnabled } = useMediaPreview();
  const mounted = useSyncExternalStore(() => () => {}, () => true, () => false);
  const [isKeysOpen, setIsKeysOpen] = useState(false);
  const [isDownloadSettingsOpen, setIsDownloadSettingsOpen] = useState(false);
  const user = session?.user;
  useEffect(() => registerSensitiveCleanup(() => setIsKeysOpen(false)), [registerSensitiveCleanup]);

  if (!mounted || !user) return null;

  const initials = user.name
    ? user.name.split(" ").map((n) => n[0]).join("").toUpperCase().slice(0, 2)
    : "?";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          id="user-menu-trigger"
          className="flex items-center gap-2 rounded-full p-0.5 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
          aria-label="User menu"
        >
          <Avatar className="h-8 w-8 border border-white/10">
            <AvatarImage src={user.image ?? undefined} alt={user.name ?? "User"} />
            <AvatarFallback className="bg-violet-600 text-xs text-white">
              {initials}
            </AvatarFallback>
          </Avatar>
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="w-56">
          <div className="px-2 py-1.5">
            <p className="text-sm font-medium">{user.name}</p>
            <p className="text-xs text-muted-foreground">{user.email}</p>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="gap-2 text-muted-foreground" disabled>
            <Shield className="h-3.5 w-3.5" />
            {source.readOnly
              ? source.canUpload && source.canDelete ? "Uploads and deletion enabled" : source.canDelete ? "Deletion enabled" : source.canUpload ? "Encrypted uploads enabled" : "Read-only storage access"
              : source.provider === "dropbox" ? "Dropbox access" : source.provider === "onedrive" ? "OneDrive access" : "Google Drive access"}
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem
            id="encrypted-preview-disk-cache-toggle"
            checked={encryptedPreviewDiskCacheEnabled}
            className="cursor-pointer gap-2 text-foreground focus:text-foreground"
            onCheckedChange={(checked) => setEncryptedPreviewDiskCacheEnabled(checked === true)}
          >
            Cache encrypted MP4 preview ranges on disk
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            id="download-settings-btn"
            className="gap-2 text-foreground focus:text-foreground cursor-pointer"
            onClick={() => setIsDownloadSettingsOpen(true)}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
            Download and preview settings
          </DropdownMenuItem>
          {hasPassphrase && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                id="view-keys-btn"
                className="gap-2 text-foreground focus:text-foreground cursor-pointer"
                onClick={() => setIsKeysOpen(true)}
              >
                <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                Vault key and backups
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            id="sign-out-btn"
            className="gap-2 text-destructive focus:text-destructive cursor-pointer"
            onClick={() => signOut({ fetchOptions: { onSuccess: () => {
              clearPassphrase();
              router.replace("/");
            } } })}
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {hasPassphrase && isKeysOpen && <VaultKeyDialog onClose={() => setIsKeysOpen(false)} />}
      <DownloadSettingsDialog
        isOpen={isDownloadSettingsOpen}
        onClose={() => setIsDownloadSettingsOpen(false)}
      />
    </>
  );
}
