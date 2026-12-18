"use client";

import { useEffect, useRef, useState } from "react";
import { PreviewLoading } from "./preview-loading";

export function PdfPreview({ url, name, onError, onClose }: {
  url: string;
  name: string;
  onError(url: string, message: string): void;
  onClose(url: string): void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const controller = new AbortController();
    const previewId = crypto.randomUUID();
    let port: MessagePort | undefined;

    async function sendDocument(viewerPort: MessagePort) {
      const response = await fetch(url, { signal: controller.signal });
      const bytes = await response.arrayBuffer();
      if (controller.signal.aborted) {
        new Uint8Array(bytes).fill(0);
        return;
      }
      // The port belongs to the document that signaled readiness, even if
      // the iframe navigates while we read the blob.
      viewerPort.postMessage({ type: "vaultdrive-pdf-open", bytes, name }, [bytes]);
      URL.revokeObjectURL(url);
    }

    const timer = window.setTimeout(() => onError(url, "The PDF viewer timed out while opening this file."), 30_000);
    const handleViewerMessage = (event: MessageEvent) => {
      if (controller.signal.aborted) return;
      if (event.data === "vaultdrive-pdf-opened" || event.data === "vaultdrive-pdf-password") {
        window.clearTimeout(timer);
        setReady(true);
      } else if (event.data === "vaultdrive-pdf-error") {
        onError(url, "The browser could not open this PDF. It may be damaged or unsupported.");
      } else if (event.data === "vaultdrive-pdf-close-preview") {
        onClose(url);
      }
    };
    const connect = (event: MessageEvent) => {
      const viewer = frame.contentWindow;
      const viewerPort = event.ports[0];
      if (!viewer || port || event.source !== viewer || event.origin !== "null" || !viewerPort ||
        event.data?.type !== "vaultdrive-pdf-ready" || event.data.previewId !== previewId) return;
      port = viewerPort;
      port.onmessage = handleViewerMessage;
      void sendDocument(viewerPort).catch(() => {
        if (!controller.signal.aborted) onError(url, "The PDF viewer could not read the decrypted file.");
      });
    };
    window.addEventListener("message", connect);
    frame.src = `/pdf-viewer/web/viewer.html?preview=${previewId}`;
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("message", connect);
      port?.postMessage("vaultdrive-pdf-close");
      port?.close();
    };
  }, [name, onClose, onError, url]);

  return <div className="relative h-full min-h-0 w-full overflow-hidden bg-[#1c1c20]">
    <iframe ref={frameRef} title={`PDF preview of ${name}`} className="block h-full w-full border-0" sandbox="allow-scripts" referrerPolicy="no-referrer" />
    {!ready && <div className="pointer-events-none absolute inset-0 bg-[#1c1c20]"><PreviewLoading message="Opening PDF…" /></div>}
  </div>;
}
