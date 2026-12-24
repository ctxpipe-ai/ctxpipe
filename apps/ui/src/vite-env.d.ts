/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Better Auth / API origin when it differs from the UI (e.g. portless subdomains). */
  readonly VITE_PUBLIC_API_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/**
 * The date (YYYY-MM-DD) of the newest published entry in
 * apps/docs/content/changelog when this UI was built, or null when there is
 * none. vite.config.ts sets it.
 */
declare const __CHANGELOG_NEWEST_DATE__: string | null
