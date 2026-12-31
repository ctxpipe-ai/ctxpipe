import { RootProvider } from "fumadocs-ui/provider"
import type { Metadata } from "next"
import { Geist, Geist_Mono } from "next/font/google"
import Script from "next/script"
import type { ReactNode } from "react"

import { docsOrigin } from "@/lib/source"

import { DocsSearch } from "./docs/components/docs-search"

import "./global.css"

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist-sans",
})

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
})

export const metadata: Metadata = {
  metadataBase: new URL(docsOrigin),
  icons: {
    icon: "/ctx_.svg",
    shortcut: "/ctx_.svg",
    apple: "/ctx_.svg",
  },
}

/** The same Organization as the JSON-LD of https://www.ctxpipe.ai. */
const websiteJsonLd = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "ctxpipe docs",
  url: docsOrigin,
  inLanguage: "en-US",
  publisher: {
    "@type": "Organization",
    name: "ctxpipe",
    url: "https://www.ctxpipe.ai",
    logo: "https://www.ctxpipe.ai/icon.png",
    sameAs: ["https://github.com/ctxpipe-ai", "https://x.com/ctxpipe"],
  },
}

/**
 * The Google Analytics tag of https://www.ctxpipe.ai, so that one property counts a visit to the site and the docs.
 * It loads only on the public docs: a local build, a preview, or a copy of the docs sends nothing.
 */
const analyticsId = "G-7L6J2CV5QX"
const analytics = `if (location.origin === "${docsOrigin}") {
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { dataLayer.push(arguments); };
  gtag("js", new Date());
  gtag("config", "${analyticsId}");
  const tag = document.createElement("script");
  tag.async = true;
  tag.src = "https://www.googletagmanager.com/gtag/js?id=${analyticsId}";
  document.head.append(tag);
}`

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${geist.variable} ${geistMono.variable} dark`}
      suppressHydrationWarning
    >
      <body>
        <script
          type="application/ld+json"
          // oxlint-disable-next-line react/no-danger -- static JSON-LD built in this file
          dangerouslySetInnerHTML={{ __html: JSON.stringify(websiteJsonLd) }}
        />
        <RootProvider
          i18n={{ locale: "en", translations: { search: "Search docs" } }}
          search={{ SearchDialog: DocsSearch }}
          theme={{ enabled: false }}
        >
          {children}
        </RootProvider>
        <Script id="google-analytics">{analytics}</Script>
      </body>
    </html>
  )
}
