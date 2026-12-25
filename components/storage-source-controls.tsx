"use client";

import { useState } from "react";
import Link from "next/link";
import { Cloud, Ellipsis, Pencil, Plus, Settings2, Unplug } from "lucide-react";
import { SourceNameForm } from "@/components/source-name-form";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type ProviderAvailability = {
  googleDrive: boolean;
  onedrive: boolean;
  dropbox: boolean;
  s3: boolean;
  gcs: boolean;
  azure: boolean;
};

const providerOptions = [
  {
    id: "google",
    name: "Google Drive",
    description: "Connect a Google account and choose a Drive folder.",
    availabilityKey: "googleDrive",
  },
  {
    id: "onedrive",
    name: "OneDrive",
    description: "Connect a Microsoft account and choose a OneDrive folder.",
    availabilityKey: "onedrive",
  },
  {
    id: "dropbox",
    name: "Dropbox",
    description: "Connect a Dropbox account and choose a folder.",
    availabilityKey: "dropbox",
  },
  {
    id: "s3",
    name: "Amazon S3",
    description: "Connect an S3 bucket with a workload role.",
    availabilityKey: "s3",
  },
  {
    id: "gcs",
    name: "Google Cloud Storage",
    description: "Connect a Cloud Storage bucket with workload federation.",
    availabilityKey: "gcs",
  },
  {
    id: "azure",
    name: "Azure Blob Storage",
    description: "Connect a blob container with workload federation.",
    availabilityKey: "azure",
  },
] as const;

export function ConnectStoragePicker({ providers }: { providers: ProviderAvailability }) {
  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button type="button">
            <Plus aria-hidden="true" className="size-4" />
            Connect storage
          </Button>
        }
      />
      <DialogContent className="max-h-[90dvh] overflow-y-auto max-w-lg border-white/10 bg-background/95 backdrop-blur-xl">
        <DialogHeader>
          <DialogTitle>Connect storage</DialogTitle>
          <DialogDescription>
            Choose a provider to connect a folder, bucket, or container to VaultDrive.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {providerOptions.map((provider) => {
            const available = providers[provider.availabilityKey];
            return (
              <form
                key={provider.id}
                action={`/api/sources/connect/${provider.id}`}
                method="post"
              >
                <Button
                  type="submit"
                  variant="outline"
                  disabled={!available}
                  className="h-auto w-full justify-start gap-3 whitespace-normal px-3 py-3 text-left"
                >
                  <Cloud aria-hidden="true" className="size-5 shrink-0 text-violet-400" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{provider.name}</span>
                    <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                      {provider.description}
                    </span>
                  </span>
                  <span className={available ? "text-xs text-emerald-400" : "text-xs text-muted-foreground"}>
                    {available ? "Available" : "Unavailable"}
                  </span>
                </Button>
              </form>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SourceActions({
  sourceId,
  sourceLabel,
  setupPath,
  showUploadSettings,
  canRename,
}: {
  sourceId: string;
  sourceLabel: string;
  setupPath: string;
  showUploadSettings: boolean;
  canRename: boolean;
}) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`Actions for ${sourceLabel}`}
        >
          <Ellipsis aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {showUploadSettings && (
            <>
              <DropdownMenuItem render={<Link href={setupPath} />}>
                <Settings2 aria-hidden="true" />
                Storage permissions
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {canRename && (
            <DropdownMenuItem onClick={() => setRenameOpen(true)} aria-haspopup="dialog">
              <Pencil aria-hidden="true" />
              Rename source
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            aria-haspopup="dialog"
            aria-expanded={disconnectOpen}
            aria-controls={`disconnect-source-dialog-${sourceId}`}
            onClick={() => setDisconnectOpen(true)}
          >
            <Unplug aria-hidden="true" />
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename source</DialogTitle>
            <DialogDescription>Only the name shown in VaultDrive changes.</DialogDescription>
          </DialogHeader>
          <SourceNameForm sourceId={sourceId} name={sourceLabel} onSaved={() => setRenameOpen(false)} />
        </DialogContent>
      </Dialog>

      <Dialog open={disconnectOpen} onOpenChange={setDisconnectOpen}>
        <DialogContent id={`disconnect-source-dialog-${sourceId}`} className="border-white/10 bg-background/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle>Disconnect this source?</DialogTitle>
            <DialogDescription>
              Disconnecting {sourceLabel} removes it from this account. Files in the storage provider are not deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>
              Cancel
            </DialogClose>
            <form action={`/api/sources/${sourceId}/disconnect`} method="post">
              <Button type="submit" variant="destructive">
                Disconnect source
              </Button>
            </form>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
