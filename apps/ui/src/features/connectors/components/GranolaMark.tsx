import { IconNotebook } from "@tabler/icons-react"

type GranolaMarkProps = {
  className?: string
}

/**
 * The mark of the Granola connector. Simple Icons has no Granola logo, so this
 * is a generic icon until ctxpipe may use the Granola logo.
 */
export function GranolaMark({ className }: GranolaMarkProps) {
  return <IconNotebook className={className} aria-hidden />
}
