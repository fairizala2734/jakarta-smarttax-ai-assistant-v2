import type { Metadata, Viewport } from "next";
import "katex/dist/katex.min.css";
import "./globals.css";
import "./auth.css";
import AuthProvider from "@/components/AuthProvider";

export const metadata: Metadata = {
  title: "Jakarta SmartTax",
  description:
    "Platform Penelusuran Data Pajak Daerah Provinsi DKI Jakarta oleh Tim AI Jakarta SmartTax 2026",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f1f5f9" },
    { media: "(prefers-color-scheme: dark)", color: "#0f172a" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="id">
      <body><AuthProvider>{children}</AuthProvider></body>
    </html>
  );
}
