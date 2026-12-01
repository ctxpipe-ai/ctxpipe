import type { ComponentProps } from "react"

import { Card } from "@/components/ui/Card"

/**
 * The panel of an OAuth page (the consent and the organization choice) and of
 * its loading state: a `Card` with block children, so that its text starts at
 * the cap height (`trim-cap-start`). The panel ends with its actions.
 */
export function AuthPanel(
  props: Omit<ComponentProps<"div">, "className" | "role">,
) {
  return (
    <Card
      {...props}
      // A named panel (a loading state) is a region, as a named section is.
      role={props["aria-label"] ? "region" : undefined}
      className="block space-y-group p-6 trim-cap-start"
    />
  )
}
