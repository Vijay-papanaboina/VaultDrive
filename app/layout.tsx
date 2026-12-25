import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { CryptoProvider } from "@/hooks/use-crypto";

const geistSans = Geist({
  variable: "--font-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "VaultDrive: Encrypted Cloud Storage Viewer",
  description:
    "Browse encrypted files from Google Drive, OneDrive, Dropbox, and connected object storage sources. Metadata and requested files are decrypted entirely in your browser.",
  keywords: ["encrypted storage", "google drive", "amazon s3", "google cloud storage", "azure blob storage", "privacy"],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} dark`}
    >
      <body className="min-h-screen bg-background text-foreground antialiased">
        <CryptoProvider>{children}</CryptoProvider>
      </body>
    </html>
  );
}
