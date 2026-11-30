import type { ComponentProps } from "react"

/**
 * The panel of an OAuth page (the consent and the organization choice) and of
 * its loading state: a card surface with a hairline edge. The text starts at
 * the cap height (`trim-cap-start`), and the panel ends with its actions.
 */
export function AuthPanel(props: Omit<ComponentProps<"section">, "className">) {
  return (
    <section
      {...props}
      className="space-y-6 rounded-md border border-border bg-card/80 p-6 trim-cap-start"
    />
  )
}
