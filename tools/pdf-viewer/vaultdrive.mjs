const parentOrigin = window.location.origin;
const assetRoot = new URL("../", window.location.href);
const previewId = new URLSearchParams(window.location.search).get("preview");
let worker;
let pdfWorker;
let closed = false;

// Limit PDF.js fetches to this installation's static assets. Keep the iframe
// sandboxed and use a private port to transfer opaque document bytes.
const policy = document.createElement("meta");
policy.httpEquiv = "Content-Security-Policy";
policy.content = `connect-src ${assetRoot.href}; img-src ${assetRoot.href} blob: data:; font-src ${assetRoot.href} data:`;
document.head.append(policy);

function disposeWorker() {
  pdfWorker?.destroy();
  worker?.terminate();
  worker = null;
  pdfWorker = null;
}

window.addEventListener("pagehide", disposeWorker, { once: true });

document.addEventListener("webviewerloaded", () => {
  const app = window.PDFViewerApplication;
  window.PDFViewerApplicationOptions.setAll({
    defaultUrl: "",
    disablePreferences: true,
    disableHistory: true,
    enableScripting: false,
    enableAutoLinking: false,
    enableXfa: false,
    enableAltTextModelDownload: false,
    annotationEditorMode: -1,
    annotationMode: 1,
    viewerCssTheme: 2,
    maxCanvasPixels: 3_145_728,
    maxCanvasDim: 4096,
    maxImageSize: 25_000_000,
    canvasMaxAreaInBytes: 64 * 1024 * 1024,
    enableDetailCanvas: false,
    enableHWA: false,
    enableWebGPU: false,
  });

  if (!previewId || window.parent === window) return;
  void app.initializedPromise.then(() => {
    // The generic viewer's link service removes external destinations while
    // retaining internal page and outline links.
    app.pdfLinkService.externalLinkEnabled = false;
    for (const id of ["secondaryOpenFile", "printButton", "secondaryPrint", "downloadButton", "secondaryDownload", "viewBookmark", "presentationMode"]) {
      document.getElementById(id)?.setAttribute("inert", "");
      document.getElementById(id)?.style.setProperty("display", "none");
    }
    for (const event of ["dragover", "drop"]) {
      document.addEventListener(event, (input) => {
        input.preventDefault();
        input.stopImmediatePropagation();
      }, { capture: true });
    }

    const { port1: port, port2: parentPort } = new MessageChannel();
    let opened = false;
    port.onmessage = async (event) => {
      if (event.data === "vaultdrive-pdf-close") {
        closed = true;
        void app.close().catch(() => undefined).finally(disposeWorker);
        port.close();
        return;
      }
      if (opened || closed || event.data?.type !== "vaultdrive-pdf-open" || !(event.data.bytes instanceof ArrayBuffer)) return;
      opened = true;
      const fileInput = document.getElementById("fileInput");
      if (fileInput) fileInput.disabled = true;
      document.addEventListener("keydown", (input) => {
        if ((input.ctrlKey || input.metaKey) && ["o", "p", "s"].includes(input.key.toLowerCase())) {
          input.preventDefault();
          input.stopImmediatePropagation();
          return;
        }
      }, { capture: true });
      window.addEventListener("keydown", (input) => {
        if (input.key === "Escape" && !input.defaultPrevented && !document.querySelector("dialog[open]")) {
          port.postMessage("vaultdrive-pdf-close-preview");
        }
      });
      app.eventBus.on("documenterror", () => port.postMessage("vaultdrive-pdf-error"));
      app.eventBus.on("pagerendered", ({ error }) => {
        if (error) port.postMessage("vaultdrive-pdf-error");
      });
      try {
        // Start an opaque module worker. Chromium rejects blob module worker
        // URLs in this sandbox, but permits a data module with a local import.
        const scriptUrl = new URL("build/pdf.worker.mjs", assetRoot);
        const workerUrl = `data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(scriptUrl.href)};`)}`;
        worker = new Worker(workerUrl, { type: "module" });
        worker.addEventListener("error", () => port.postMessage("vaultdrive-pdf-error"), { once: true });
        pdfWorker = new window.pdfjsLib.PDFWorker({ port: worker });
        const opening = app.open({
          worker: pdfWorker,
          data: new Uint8Array(event.data.bytes),
          filename: typeof event.data.name === "string" ? event.data.name : "Preview.pdf",
          stopAtErrors: true,
          useWorkerFetch: false,
        });
        const task = app.pdfLoadingTask;
        if (task) {
          const onPassword = task.onPassword;
          task.onPassword = (...args) => {
            port.postMessage("vaultdrive-pdf-password");
            onPassword?.(...args);
          };
        }
        await opening;
        if (!closed) port.postMessage("vaultdrive-pdf-opened");
      } catch {
        if (!closed) port.postMessage("vaultdrive-pdf-error");
      }
    };
    window.parent.postMessage({ type: "vaultdrive-pdf-ready", previewId }, parentOrigin, [parentPort]);
  });
}, { once: true });
