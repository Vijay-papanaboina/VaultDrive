"use client";

import { sessionFetch } from "@/lib/session-fetch";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCrypto } from "@/hooks/use-crypto";
import { useSession } from "@/lib/auth-client";
import { createRecoveryPhrase } from "@/lib/vault-key";
import { parseVaultRecord, type VaultRecord } from "@/lib/vault-record";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { KeyRound, Loader2 } from "lucide-react";

export function PassphraseGate({ children }: { children: React.ReactNode }) {
  const { vaultUrl, hasPassphrase, setPassphrase, cancelPassphraseOperation, isGateOpen, setIsGateOpen, registerSensitiveCleanup, backupWarning, syncBackups } = useCrypto();
  const { data: session } = useSession();
  const userId = session?.user.id;
  const open = !hasPassphrase || isGateOpen;
  const [loaded, setLoaded] = useState<{ userId: string; record: VaultRecord | null }>();
  const record = loaded?.userId === userId ? loaded?.record : undefined;
  const [mode, setMode] = useState<"default" | "create" | "recover" | "import">("default");
  const [phrase, setPhrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [value, setValue] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const clear = useCallback(() => {
    generation.current++;
    setValue("");
    setRepeat("");
    setPhrase("");
    setConfirmation("");
    setMode("default");
    setBusy(false);
    setError("");
    setLoaded(undefined);
  }, []);

  useEffect(() => {
    const operation = generation;
    const unregister = registerSensitiveCleanup(clear);
    return () => {
      operation.current++;
      cancelPassphraseOperation();
      unregister();
    };
  }, [clear, registerSensitiveCleanup, cancelPassphraseOperation]);

  useEffect(() => {
    if (!open || !userId) return;
    const controller = new AbortController();
    sessionFetch(vaultUrl, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setLoaded({ userId, record: data.record === null ? null : parseVaultRecord(data.record) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not load your vault. Check your connection and retry.");
      });
    return () => controller.abort();
  }, [open, userId, attempt, vaultUrl]);

  useEffect(() => {
    if (hasPassphrase) void syncBackups();
  }, [hasPassphrase, syncBackups]);

  const changing = hasPassphrase || mode === "recover" || mode === "create";
  const choose = async (next: typeof mode) => {
    clear();
    setLoaded(loaded);
    setMode(next);
    if (next === "create") {
      const current = generation.current;
      try {
        const words = await createRecoveryPhrase();
        if (generation.current === current) setPhrase(words);
      } catch {
        if (generation.current === current) setError("Could not generate the recovery phrase. Try again.");
      }
    }
  };

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || record === undefined) return;
    if (changing && value !== repeat) return setError("Passphrases do not match.");
    if (mode === "create" && (!phrase || confirmation.trim().split(/\s+/).join(" ") !== phrase)) {
      return setError("Re-enter the 24 words in their original order.");
    }
    const file = new FormData(event.currentTarget).get("backup");
    const current = generation.current;
    setBusy(true);
    setError("");
    try {
      let imported;
      if (mode === "import") {
        if (!(file instanceof File) || !file.size || file.size > 2048) throw new Error("Choose an encrypted vault key file.");
        imported = parseVaultRecord(JSON.parse(await file.text()));
      }
      if (current !== generation.current) return;
      await setPassphrase(value, record, mode === "create" ? phrase : mode === "recover" ? confirmation : undefined, imported);
      clear();
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : "Could not unlock your vault.");
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  const title = hasPassphrase ? "Change passphrase" : mode === "recover" ? "Recover vault"
    : mode === "import" ? "Restore encrypted key" : record === null ? "Create a vault" : "Unlock vault";
  return (
    <>
      <div className={hasPassphrase ? "" : "pointer-events-none select-none blur-sm brightness-50"} aria-hidden={!hasPassphrase}>
        {children}
      </div>
      {hasPassphrase && backupWarning && <div className="mx-auto max-w-3xl px-4 py-2 text-sm text-amber-300" role="alert">{backupWarning}</div>}
      <Dialog open={open} onOpenChange={next => {
        if (!next && hasPassphrase && !busy) {
          clear();
          setIsGateOpen(false);
        }
      }}>
        <DialogContent id="passphrase-gate-dialog" className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={hasPassphrase && !busy}>
          <DialogHeader>
            <KeyRound className="size-6 text-violet-400" />
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{record === null && mode === "default"
              ? "Create a new key for future files or restore an existing vault. A new key cannot open files encrypted with an earlier identity."
              : changing ? "Choose a passphrase of at least 12 characters. Keep your recovery words separate from your passphrase."
                : "Your passphrase unlocks the encrypted vault key on this device."}</DialogDescription>
          </DialogHeader>
          {record === undefined ? (
            error ? <Button onClick={() => { setError(""); setAttempt(n => n + 1); }}>Retry</Button> : <Loader2 className="animate-spin" />
          ) : record === null && mode === "default" ? (
            <div className="grid gap-2">
              <Button onClick={() => void choose("create")}>Create new vault</Button>
              <Button variant="outline" onClick={() => void choose("import")}>Import encrypted key file</Button>
              <Button variant="outline" onClick={() => void choose("recover")}>Use recovery phrase</Button>
            </div>
          ) : (
            <form onSubmit={submit} className="grid gap-3">
              {mode === "create" && <div className="space-y-2">
                <p className="text-sm">Write down these 24 words offline. Anyone with them can unlock the vault.</p>
                <p className="rounded-lg bg-muted p-3 font-mono text-sm leading-6">{phrase || "Generating…"}</p>
              </div>}
              {(mode === "create" || mode === "recover") && <label className="grid gap-1 text-sm">
                {mode === "create" ? "Confirm recovery phrase" : "Recovery phrase"}
                <textarea required autoComplete="off" spellCheck={false} disabled={busy} value={confirmation}
                  onChange={event => setConfirmation(event.target.value)} className="min-h-20 rounded-lg border bg-transparent p-2" />
              </label>}
              {mode === "import" && <Input name="backup" aria-label="Encrypted vault key" required type="file" accept=".dat,.key,.json" disabled={busy} />}
              <Input id="passphrase-input" type="password" aria-label={changing ? "New passphrase" : "Passphrase"} required
                autoComplete={changing ? "new-password" : "current-password"} disabled={busy} value={value}
                placeholder={changing ? "New passphrase" : "Passphrase"} onChange={event => setValue(event.target.value)} />
              {changing && <Input type="password" required autoComplete="new-password" aria-label="Confirm passphrase"
                placeholder="Confirm passphrase" value={repeat} disabled={busy} onChange={event => setRepeat(event.target.value)} />}
              <Button id="passphrase-submit-btn" type="submit" disabled={busy || (mode === "create" && !phrase)}>
                {busy ? <Loader2 className="animate-spin" /> : hasPassphrase ? "Save passphrase" : mode === "create" ? "Create vault" : "Unlock"}
              </Button>
              {mode !== "default" && <Button variant="ghost" type="button" disabled={busy} onClick={() => void choose("default")}>Back</Button>}
              {mode === "default" && !hasPassphrase && <Button variant="ghost" type="button" disabled={busy} onClick={() => void choose("recover")}>Use recovery phrase</Button>}
            </form>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </DialogContent>
      </Dialog>
    </>
  );
}
