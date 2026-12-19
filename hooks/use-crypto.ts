"use client";

import React, {
  useCallback,
  createContext,
  useContext,
  useRef,
  useEffect,
  useState,
  ReactNode,
} from "react";
import { deriveAgeIdentity } from "@/lib/crypto";
import { useSession } from "@/lib/auth-client";

interface CryptoContextValue {
  hasPassphrase: boolean;
  keyVersion: number;
  getPassphrase: () => string | null;
  setPassphrase: (pw: string) => Promise<void>;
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


export function CryptoProvider({ children }: { children: ReactNode }) {
  const { data: session } = useSession();
  // useRef keeps the derived private identity key in memory only — never written to storage
  const identityRef = useRef<{ userId: string; key: string } | null>(null);
  const passphraseOperationRef = useRef(0);
  // useState for reactivity (so UI re-renders when passphrase is set/cleared)
  const [unlockedUserId, setUnlockedUserId] = useState<string | null>(null);
  const userId = session?.user.id;
  const email = session?.user.email;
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

  async function setPassphrase(pw: string) {
    const operation = ++passphraseOperationRef.current;
    if (!userId || !email || !expiresAt || new Date(expiresAt).getTime() <= Date.now()) {
      throw new Error("Sign in again before unlocking the vault.");
    }
    const identity = await deriveAgeIdentity(pw, email);
    if (operation !== passphraseOperationRef.current) {
      throw new DOMException("Passphrase entry cancelled", "AbortError");
    }
    // A replacement key invalidates every plaintext view built with the old one.
    await runSensitiveCleanups();
    if (operation !== passphraseOperationRef.current) {
      throw new DOMException("Passphrase entry cancelled", "AbortError");
    }
    identityRef.current = { userId, key: identity };
    setUnlockedUserId(userId);
    setKeyVersion((version) => version + 1);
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
        hasPassphrase,
        keyVersion,
        getPassphrase,
        setPassphrase,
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
