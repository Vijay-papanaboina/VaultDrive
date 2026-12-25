"use client";

import { sessionFetch } from "@/lib/session-fetch";
import React, {
  useCallback,
  createContext,
  useContext,
  useRef,
  useEffect,
  useState,
  ReactNode,
} from "react";
import { recoverIdentity, unlockIdentity, wrapIdentity } from "@/lib/vault-key";
import { parseVaultRecord, type VaultRecord } from "@/lib/vault-record";
import { useSession } from "@/lib/auth-client";

interface CryptoContextValue {
  vaultUrl: string;
  hasPassphrase: boolean;
  keyVersion: number;
  getPassphrase: () => string | null;
  setPassphrase: (pw: string, record: VaultRecord | null, recovery?: string, imported?: VaultRecord) => Promise<void>;
  backupWarning: string;
  vaultId: string | null;
  syncBackups: (verify?: boolean) => Promise<void>;
  exportVault: () => void;
  cancelPassphraseOperation: () => void;
  clearPassphrase: (errorMsg?: string) => void;
  passphraseError: string | null;
  clearPassphraseError: () => void;
  dismissedPassphraseError: boolean;
  setDismissedPassphraseError: (val: boolean) => void;
  isGateOpen: boolean;
  setIsGateOpen: (val: boolean) => void;
  registerSensitiveCleanup: (cleanup: () => void | Promise<void>) => () => void;
}

const CryptoContext = createContext<CryptoContextValue | null>(null);


export function CryptoProvider({ children, sourceId }: { children: ReactNode; sourceId: string }) {
  const vaultUrl = "/api/vault?sourceId=" + encodeURIComponent(sourceId);
  const { data: session } = useSession();
  // Keep the unlocked identity in memory only.
  const identityRef = useRef<{ userId: string; key: string } | null>(null);
  const passphraseOperationRef = useRef(0);
  // useState for reactivity (so UI re-renders when passphrase is set/cleared)
  const [unlockedUserId, setUnlockedUserId] = useState<string | null>(null);
  const userId = session?.user.id;
  const [unlockedRecord, setUnlockedRecord] = useState<VaultRecord | null>(null);
  const syncRef = useRef<AbortController | null>(null);
  const [backupWarning, setBackupWarning] = useState("");
  const expiresAt = session?.session.expiresAt;
  const hasPassphrase = Boolean(userId && unlockedUserId === userId);
  const [keyVersion, setKeyVersion] = useState(0);
  const [passphraseError, setPassphraseError] = useState<string | null>(null);
  const [dismissedPassphraseError, setDismissedPassphraseError] = useState(false);
  const [isGateOpen, setIsGateOpen] = useState(false);
  const cleanupRef = useRef(new Set<() => void | Promise<void>>());

  const runSensitiveCleanups = useCallback(async () => {
    const pending = Array.from(cleanupRef.current, async (cleanup) => cleanup());
    await Promise.allSettled(pending);
  }, []);

  const getPassphrase = useCallback(() => {
    const current = identityRef.current;
    return userId && current?.userId === userId ? current.key : null;
  }, [userId]);

  const syncBackups = useCallback(async (verify = false) => {
    syncRef.current?.abort();
    const controller = new AbortController();
    syncRef.current = controller;
    try {
      const url = "/api/vault/backups?sourceId=" + encodeURIComponent(sourceId) + (verify ? "&verify=1" : "");
      const response = await sessionFetch(url, { method: "POST", signal: controller.signal });
      if (!response.ok) throw new Error();
      const { failed, skipped } = await response.json();
      if (controller.signal.aborted) return;
      setBackupWarning([
        failed.length ? "Key backup failed for " + failed.join(", ") : "",
        skipped.length ? "Read-only sources skipped: " + skipped.join(", ") : "",
      ].filter(Boolean).join(". "));
    } catch {
      if (!controller.signal.aborted) setBackupWarning("Could not sync key backups. Retry from the vault menu.");
    }
  }, [sourceId]);

  function exportVault() {
    const record = unlockedRecord;
    if (!record || !getPassphrase()) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(record)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = crypto.randomUUID().replaceAll("-", "") + ".dat";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function setPassphrase(pw: string, record: VaultRecord | null, recovery?: string, imported?: VaultRecord) {
    const operation = ++passphraseOperationRef.current;
    const ensureCurrent = () => {
      if (operation !== passphraseOperationRef.current) throw new DOMException("Passphrase entry cancelled", "AbortError");
    };
    if (!userId || !expiresAt || new Date(expiresAt).getTime() <= Date.now()) {
      throw new Error("Sign in again before unlocking the vault.");
    }
    const current = getPassphrase();
    if (current && (!record || record.vaultId !== unlockedRecord?.vaultId ||
      record.revision !== unlockedRecord.revision)) throw new Error("Vault changed. Lock and unlock again.");
    const identity = recovery ? recoverIdentity(recovery) : current ?? await unlockIdentity(imported ?? record, pw);
    ensureCurrent();
    let next = imported ?? record;
    if (recovery || current || imported) {
      if (imported && record) throw new Error("This vault already exists.");
      next = imported ?? await wrapIdentity(identity, pw, (record?.revision ?? 0) + 1);
      if (record && next.vaultId !== record.vaultId) throw new Error("This recovery phrase belongs to a different vault.");
      ensureCurrent();
      const result = await sessionFetch(vaultUrl, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ record: next, previous: record?.revision ?? 0 }),
      });
      if (!result.ok) throw new Error(result.status === 409 ? "Vault changed. Reload and unlock again." : "Could not save the encrypted vault key.");
    } else {
      // Another tab may have rotated the passphrase while this gate was open.
      const response = await sessionFetch(vaultUrl, { cache: "no-store" });
      if (!response.ok) throw new Error("Could not verify the current vault. Try again.");
      const latest = (await response.json()).record;
      ensureCurrent();
      if (!latest || JSON.stringify(parseVaultRecord(latest)) !== JSON.stringify(parseVaultRecord(record))) {
        throw new Error("Vault changed. Reload and unlock again.");
      }
    }
    ensureCurrent();
    if (!current) await runSensitiveCleanups();
    ensureCurrent();
    setUnlockedRecord(parseVaultRecord(next));
    if (current) void syncBackups();
    identityRef.current = { userId, key: identity };
    setUnlockedUserId(userId);
    if (!current) setKeyVersion((version) => version + 1);
    setPassphraseError(null);
    setDismissedPassphraseError(false);
    setIsGateOpen(false);
  }

  const cancelPassphraseOperation = useCallback(() => {
    passphraseOperationRef.current += 1;
  }, []);

  const clearPassphrase = useCallback((errorMsg?: string) => {
    passphraseOperationRef.current += 1;
    identityRef.current = null;
    setUnlockedRecord(null);
    syncRef.current?.abort();
    setBackupWarning("");
    void runSensitiveCleanups();
    setUnlockedUserId(null);
    setKeyVersion((version) => version + 1);
    setIsGateOpen(false);
    if (typeof errorMsg === "string") {
      setPassphraseError(errorMsg);
    } else {
      setPassphraseError(null);
    }
  }, [runSensitiveCleanups]);

  useEffect(() => {
    return () => {
      if (userId) clearPassphrase();
    };
  }, [userId, clearPassphrase]);

  useEffect(() => {
    if (!expiresAt) return;
    const deadline = new Date(expiresAt).getTime();
    if (!Number.isFinite(deadline)) return;
    const timeout = setTimeout(() => clearPassphrase(), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timeout);
  }, [expiresAt, clearPassphrase]);

  const registerSensitiveCleanup = useCallback((cleanup: () => void | Promise<void>) => {
    cleanupRef.current.add(cleanup);
    return () => cleanupRef.current.delete(cleanup);
  }, []);

  function clearPassphraseError() {
    setPassphraseError(null);
  }

  return React.createElement(
    CryptoContext.Provider,
    {
      value: {
        vaultUrl,
        hasPassphrase,
        keyVersion,
        getPassphrase,
        setPassphrase,
        backupWarning,
        vaultId: hasPassphrase ? unlockedRecord?.vaultId ?? null : null,
        syncBackups,
        exportVault,
        cancelPassphraseOperation,
        clearPassphrase,
        passphraseError,
        clearPassphraseError,
        dismissedPassphraseError,
        setDismissedPassphraseError,
        isGateOpen,
        setIsGateOpen,
        registerSensitiveCleanup,
      },
    },
    children
  );
}

export function useCrypto() {
  const ctx = useContext(CryptoContext);
  if (!ctx) throw new Error("useCrypto must be used within CryptoProvider");
  return ctx;
}
