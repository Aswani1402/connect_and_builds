import "./globals.css";
import React from "react";
import Link from "next/link";
import TopNav from "@/components/navigation/TopNav";
import SiteFooter from "@/components/layout/SiteFooter";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://connectandbuilds.vercel.app";

export const metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Connect and Build — Construction Procurement Platform",
  description: "Nationwide B2B construction procurement platform for builders and suppliers: materials catalogue, services, RFQs, quotations and purchase orders.",
  manifest: "/site.webmanifest?v=connect-and-build",
  icons: {
    icon: [
      { url: "/favicon.ico?v=connected-house", sizes: "any" },
      { url: "/favicon-16x16.png?v=connected-house", type: "image/png", sizes: "16x16" },
      { url: "/favicon-32x32.png?v=connected-house", type: "image/png", sizes: "32x32" },
      { url: "/favicon-48x48.png?v=connected-house", type: "image/png", sizes: "48x48" },
      { url: "/icon.svg?v=connected-house", type: "image/svg+xml" },
    ],
    apple: [{ url: "/apple-touch-icon.png?v=connected-house", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    type: "website",
    locale: "en_IN",
    url: SITE_URL,
    siteName: "Connect and Build",
    title: "Connect and Build — Connect • Construct • Grow",
    description: "B2B construction materials, services, vendor directory and procurement: RFQs, quotations, side-by-side comparison and purchase orders.",
    images: [{ url: "/og.png?v=connect-and-build", width: 1200, height: 630, alt: "Connect and Build — Connect • Construct • Grow" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Connect and Build — Construction Procurement",
    description: "Connect • Construct • Grow. Materials, services, vendors, RFQs and purchase orders in one procurement workspace.",
    images: ["/og.png?v=connect-and-build"],
  },
  appleWebApp: {
    capable: true,
    title: "Connect and Build",
    statusBarStyle: "black-translucent",
  },
};

export const viewport = {
  themeColor: "#7D301A",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        suppressHydrationWarning
        className="min-h-screen flex flex-col bg-[#FEF7EC] text-[#2C2624] selection:bg-[#FFE1C3] selection:text-[#2C2624]"
      >
        <TopNav />
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:border-2 focus:border-[#2C2624] focus:bg-[#FEF7EC] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[#2C2624] focus:shadow-nb"
        >
          Skip to main content
        </a>
        <main id="main-content" className="flex-1">
          {children}
        </main>

        <SiteFooter />
      </body>
    </html>
  );
}
