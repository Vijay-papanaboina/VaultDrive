import type { NextConfig } from "next";

const dryRunPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' blob: data: https://*.googleusercontent.com",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "frame-src 'self'",
  "connect-src 'self' blob: https://www.googleapis.com https://*.googleusercontent.com https://storage.googleapis.com https://*.amazonaws.com https://*.blob.core.windows.net https://*.files.1drv.com https://*.up.1drv.com https://*.sharepoint.com https://*.dropboxusercontent.com",
  "base-uri 'self'",
  "form-action 'self' https://accounts.google.com https://login.microsoftonline.com https://www.dropbox.com",
  "object-src 'none'",
].join("; ");

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/:path((?!pdf-viewer(?:/|$)).*)",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Native POST forms need a non-null Origin for the server's CSRF check.
          { key: "Referrer-Policy", value: "same-origin" },
          ...(process.env.VAULTDRIVE_CSP_REPORT_ONLY === "1"
            ? [{ key: "Content-Security-Policy-Report-Only", value: dryRunPolicy }]
            : []),
        ],
      },
      {
        source: "/pdf-viewer/:asset*",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Cross-Origin-Resource-Policy", value: "cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        source: "/pdf-viewer/web/viewer.html",
        headers: [
          { key: "Content-Security-Policy", value: "sandbox allow-scripts; frame-ancestors 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
