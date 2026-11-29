"use client"

import { IconMenu2, IconX } from "@tabler/icons-react"

import { useShellLayout } from "@/components/ShellLayoutContext"
import { Button } from "@/components/ui/Button"
import { cn } from "@/lib/utils"

const overlayNavButtonClassName =
  "md:hidden text-zinc-400 hover:bg-teal-900/30 hover:text-zinc-50"

/** Opens the overlay SideNav. Visible only below `md`; hidden while the drawer is open. */
export function OverlayNavMenuButton(props: { className?: string }) {
  const { navOpen, toggleNav } = useShellLayout()

  return (
    <Button
      variant="quiet"
      size="sm"
      aria-label="Open navigation"
      onPress={toggleNav}
      className={cn(
        overlayNavButtonClassName,
        navOpen && "hidden",
        props.className,
      )}
    >
      <IconMenu2 stroke={1.6} aria-hidden />
    </Button>
  )
}

/**
 * Closes the overlay SideNav on a narrow screen. It is the pair of
 * OverlayNavMenuButton, which opens the drawer.
 */
export function OverlayNavCloseButton(props: { className?: string }) {
  const { setNavOpen } = useShellLayout()

  return (
    <Button
      variant="quiet"
      size="sm"
      aria-label="Close navigation"
      onPress={() => setNavOpen(false)}
      className={cn(
        "cursor-pointer",
        overlayNavButtonClassName,
        props.className,
      )}
    >
      <IconX stroke={1.6} aria-hidden />
    </Button>
  )
}
