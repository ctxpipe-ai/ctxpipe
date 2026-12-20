"use client"

import { useSidebar } from "fumadocs-ui/contexts/sidebar"
import {
  PageTOCPopover,
  PageTOCPopoverContent,
  PageTOCPopoverTrigger,
} from "fumadocs-ui/layouts/docs/page"
import { usePathname } from "next/navigation"
import { useEffect, type ReactNode } from "react"

import { movedAwsSections } from "@/lib/aws-sections"

export function DocsOutline({ children }: { children: ReactNode }) {
  return (
    <PageTOCPopover
      onClick={(event) => {
        if (!(event.target instanceof Element)) return
        const link = event.target.closest<HTMLAnchorElement>('a[href^="#"]')
        if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return
        event.currentTarget
          .querySelector<HTMLButtonElement>("button[aria-expanded=true]")
          ?.click()
        const heading = document.getElementById(
          decodeURIComponent(link.hash.slice(1)),
        )
        if (heading) {
          heading.tabIndex = -1
          heading.focus({ preventScroll: true })
        }
      }}
    >
      <PageTOCPopoverTrigger />
      <PageTOCPopoverContent>{children}</PageTOCPopoverContent>
    </PageTOCPopover>
  )
}

export function DocsNavigationEffects() {
  const pathname = usePathname()
  const { open, setOpen } = useSidebar()
  useEffect(() => {
    // The folder can take several frames to expand. Wait for its final
    // height so the scroll area can show the whole link on short screens.
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      const sidebar = document.getElementById(
        open ? "nd-sidebar-mobile" : "nd-sidebar",
      )
      if (!sidebar) return
      const animations = sidebar.getAnimations({ subtree: true })
      void Promise.allSettled(
        animations.map((animation) => animation.finished),
      ).then(() => {
        if (cancelled) return
        sidebar
          .querySelector('a[data-active="true"]:not(.docs-mode-links a)')
          ?.scrollIntoView({ block: "nearest" })
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [open, pathname])

  useEffect(() => {
    function reveal(hash: string) {
      const id = hash.slice(1)
      if (!id) return
      if (
        pathname === "/docs/self-hosting/deployment/aws" &&
        Object.hasOwn(movedAwsSections, id)
      ) {
        location.replace(movedAwsSections[id])
        return
      }
      const answer = document.getElementById(id)?.closest("details")
      if (answer) answer.open = true
    }
    function onHash() {
      reveal(window.location.hash)
    }
    function onLink(event: MouseEvent) {
      if (
        !(event.target instanceof Element) ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey
      )
        return
      const link = event.target.closest<HTMLAnchorElement>("a[href]")
      if (link && link.origin === location.origin && link.pathname === pathname)
        reveal(link.hash)
    }
    onHash()
    window.addEventListener("hashchange", onHash)
    document.addEventListener("click", onLink, true)
    return () => {
      window.removeEventListener("hashchange", onHash)
      document.removeEventListener("click", onLink, true)
    }
  }, [pathname])
  useEffect(() => {
    function close(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        document.querySelector('[role="dialog"]')
      )
        return
      if (open) {
        setOpen(false)
        document.querySelector<HTMLButtonElement>("#nd-subnav button")?.focus()
        return
      }
      const trigger = document.querySelector<HTMLButtonElement>(
        "#nd-tocnav button[aria-expanded=true]",
      )
      trigger?.click()
      trigger?.focus()
    }
    document.addEventListener("keydown", close)
    return () => document.removeEventListener("keydown", close)
  }, [open, setOpen])
  return null
}
