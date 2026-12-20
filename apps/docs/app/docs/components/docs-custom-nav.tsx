import Link from "fumadocs-core/link"
import { LargeSearchToggle } from "fumadocs-ui/components/layout/search-toggle"
import { SidebarCollapseTrigger } from "fumadocs-ui/components/layout/sidebar"
import { useSidebar } from "fumadocs-ui/contexts/sidebar"
import { Sidebar as SidebarIcon } from "fumadocs-ui/internal/icons"
import { SidebarTrigger } from "fumadocs-ui/layouts/docs"

import { DocsIcon } from "./docs-icon"

const GITHUB_ORG_URL = "https://github.com/ctxpipe-ai"
const X_URL = "https://x.com/ctxpipe"
const GET_DEMO_URL = "https://cal.com/ctxpipe/30min"

function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <title>GitHub</title>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}

function XMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <title>X</title>
      <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
    </svg>
  )
}

export function DocsCustomNav() {
  const { collapsed, open } = useSidebar()
  return (
    <header
      id="nd-subnav"
      className="fixed top-(--fd-banner-height) left-0 right-(--removed-body-scroll-bar-size,0) z-30 flex items-center justify-between gap-4 border-b border-fd-border"
    >
      <div className="flex shrink-0 items-center gap-2">
        <SidebarTrigger
          type="button"
          className="docs-menu"
          aria-expanded={open}
        >
          <SidebarIcon aria-hidden />
        </SidebarTrigger>
        <SidebarCollapseTrigger
          className="docs-collapse"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          aria-controls="nd-sidebar"
        >
          <SidebarIcon aria-hidden />
        </SidebarCollapseTrigger>
        <Link href="https://ctxpipe.ai" external aria-label="ctxpipe home">
          <img
            src="/ctx_.svg"
            alt=""
            className="docs-brand-mark"
            draggable={false}
          />
        </Link>
        <Link href="/docs/getting-started" className="docs-home">
          Docs
        </Link>
      </div>
      <nav
        className="flex min-w-0 flex-1 items-center justify-end gap-3"
        aria-label="Search and product links"
      >
        <LargeSearchToggle aria-label="Search docs" />
        <ProductLinks />
      </nav>
    </header>
  )
}

export function ProductLinks({ mobile = false }: { mobile?: boolean }) {
  return (
    <div
      className={mobile ? "docs-product-links in-drawer" : "docs-product-links"}
    >
      <a
        href={GITHUB_ORG_URL}
        target="_blank"
        rel="noreferrer noopener"
        aria-label="ctxpipe-ai on GitHub"
      >
        <GitHubMark />
      </a>
      <a
        href={X_URL}
        target="_blank"
        rel="noreferrer noopener"
        aria-label="ctxpipe on X"
      >
        <XMark />
      </a>
      <a
        href={GET_DEMO_URL}
        target="_blank"
        rel="noreferrer noopener"
        className="docs-cta-demo"
      >
        Book a demo
        <DocsIcon name="arrow" />
      </a>
    </div>
  )
}
