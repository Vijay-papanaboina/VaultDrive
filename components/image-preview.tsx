"use client";

import { useEffect, useRef, useState } from "react";
import type PhotoSwipe from "photoswipe";
import styles from "./image-preview.module.css";
import { PreviewLoading } from "./preview-loading";

const SVG_MIME = "image/svg+xml";
const MAX_PIXELS = 25_000_000;
const MAX_DIMENSION = 8192;

async function safeSvgUrl(url: string, signal: AbortSignal) {
  const [{ default: DOMPurify }, response] = await Promise.all([
    import("dompurify"),
    fetch(url, { signal }),
  ]);
  const markup = await response.text();
  signal.throwIfAborted();
  if (/<!DOCTYPE/i.test(markup)) throw new Error("This SVG uses an unsupported document type.");
  const svgNamespace = "http://www.w3.org/2000/svg";
  const original = new DOMParser().parseFromString(markup, SVG_MIME);
  if (original.doctype || original.documentElement.namespaceURI !== svgNamespace || original.documentElement.localName !== "svg") {
    throw new Error("This SVG could not be read.");
  }
  const sanitized = DOMPurify.sanitize(markup, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["a", "style", "foreignObject", "animate", "animateMotion", "animateTransform", "set", "feImage"],
    FORBID_ATTR: ["style", "src", "xml:base"],
  });
  const clean = new DOMParser().parseFromString(sanitized, SVG_MIME);
  if (clean.documentElement.namespaceURI !== svgNamespace || clean.documentElement.localName !== "svg") {
    throw new Error("This SVG could not be read.");
  }
  // Also remove external paint/filter references if the image is opened directly.
  for (const node of clean.querySelectorAll("*")) {
    for (const attribute of Array.from(node.attributes)) {
      const externalLink = attribute.localName === "href" && !/^#[\w.:-]+$/.test(attribute.value);
      const externalPaint = /url\s*\(/i.test(attribute.value) && !/^url\(\s*#[\w.:-]+\s*\)$/i.test(attribute.value);
      if (externalLink || externalPaint) {
        node.removeAttribute(attribute.name);
      }
    }
  }
  return URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clean.documentElement)], { type: SVG_MIME }));
}

function getImageDimensions(url: string, signal: AbortSignal) {
  const image = new Image();
  image.decoding = "async";
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", cancel);
      image.onload = image.onerror = null;
      image.removeAttribute("src");
    };
    const cancel = () => {
      cleanup();
      reject(signal.reason);
    };
    image.onload = () => {
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      cleanup();
      if (!width || !height) reject(new Error("This image has invalid dimensions."));
      else if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
        reject(new Error("This image is too large to display safely. Use Download to open it."));
      } else {
        resolve({ width, height });
      }
    };
    image.onerror = () => {
      cleanup();
      reject(new Error("The browser could not decode this image. It may be damaged or unsupported."));
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else image.src = url;
  });
}

export function ImagePreview({ url, mime, name, onError }: {
  url: string;
  mime?: string;
  name: string;
  onError(url: string, message: string): void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const controller = new AbortController();
    const { signal } = controller;
    let safeUrl: string | undefined;
    let viewer: PhotoSwipe | undefined;
    let observer: ResizeObserver | undefined;

    async function open(element: HTMLDivElement) {
      if (mime === SVG_MIME) {
        const sanitizedUrl = await safeSvgUrl(url, signal);
        if (signal.aborted) {
          URL.revokeObjectURL(sanitizedUrl);
          return;
        }
        safeUrl = sanitizedUrl;
      }
      const source = safeUrl ?? url;
      const [{ default: Viewer }, dimensions] = await Promise.all([
        import("photoswipe"),
        getImageDimensions(source, signal),
        import("photoswipe/style.css"),
      ]);
      if (signal.aborted) return;
      const photoSwipe = new Viewer({
        appendToEl: element,
        dataSource: [{ src: source, alt: name, ...dimensions }],
        getViewportSizeFn: () => ({ x: element.clientWidth, y: element.clientHeight }),
        initialZoomLevel: "fit",
        allowPanToNext: false,
        arrowPrev: false,
        arrowNext: false,
        counter: false,
        close: false,
        clickToCloseNonZoomable: false,
        escKey: false,
        trapFocus: false,
        returnFocus: false,
        bgClickAction: false,
        pinchToClose: false,
        closeOnVerticalDrag: false,
        showHideAnimationType: "none",
      });
      viewer = photoSwipe;
      photoSwipe.on("pointerDown", () => {
        const { left, top } = element.getBoundingClientRect();
        photoSwipe.setScrollOffset(left + window.scrollX, top + window.scrollY);
      });
      photoSwipe.on("wheel", (event) => {
        event.preventDefault();
        const slide = photoSwipe.currSlide;
        const { clientX, clientY, deltaY, deltaMode } = event.originalEvent;
        if (!slide?.isZoomable() || !deltaY) return;
        // PhotoSwipe's default wheel handler takes coordinates from the window.
        // The embedded viewer starts below the app header.
        const { left, top } = element.getBoundingClientRect();
        const pixels = deltaY * (deltaMode === 1 ? 25 : deltaMode === 2 ? element.clientHeight : 1);
        const step = Math.max(-160, Math.min(160, pixels));
        slide.zoomTo(slide.currZoomLevel * 2 ** (-step * 0.002), { x: clientX - left, y: clientY - top });
      });
      photoSwipe.on("loadError", () => {
        if (!signal.aborted) onError(url, "The browser could not display this image.");
      });
      photoSwipe.init();
      observer = new ResizeObserver(() => photoSwipe.updateSize());
      observer.observe(element);
      setReady(true);
    }

    void open(container).catch((error: unknown) => {
      if (!signal.aborted) onError(url, error instanceof Error ? error.message : "The image preview could not open.");
    });
    return () => {
      controller.abort();
      observer?.disconnect();
      viewer?.destroy();
      if (safeUrl) URL.revokeObjectURL(safeUrl);
    };
  }, [mime, name, onError, url]);

  return <div ref={containerRef} className={`relative isolate h-full min-h-0 w-full overflow-hidden ${styles.viewer}`}>
    {!ready && <PreviewLoading message="Opening image…" />}
  </div>;
}
