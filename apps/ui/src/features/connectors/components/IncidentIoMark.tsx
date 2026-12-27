import { IconFlame } from "@tabler/icons-react"

type IncidentIoMarkProps = {
  className?: string
}

/**
 * The mark of the incident.io connector. Simple Icons has no incident.io
 * logo, so this is a generic icon until ctxpipe may use the incident.io logo.
 */
export function IncidentIoMark({ className }: IncidentIoMarkProps) {
  return <IconFlame className={className} aria-hidden />
}
