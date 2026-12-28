import type { ReactNode } from "react"

import { Link as TextLink } from "@/components/ui/Link"

const list = new Intl.ListFormat("en-US", { type: "conjunction" })

function firstNames(names: string[]): string[] {
  const rest = names.length - 3
  return rest > 1 ? [...names.slice(0, 3), `${rest} more`] : names
}

/** The first names of a long list, and how many more it has. */
export function shortList(names: string[]): string {
  return list.format(firstNames(names))
}

/** A short list of file paths, each in the type of a path. */
export function PathList(props: { paths: string[] }) {
  return list.formatToParts(firstNames(props.paths)).map(({ value }) =>
    props.paths.includes(value) ? (
      <code key={value} className="font-mono">
        {value}
      </code>
    ) : (
      value
    ),
  )
}

/**
 * One item of the list of what needs the user: the cause, the effect, and the
 * one button that fixes it.
 */
export function NeedItem(props: {
  title: string
  children: ReactNode
  /** The parts that wait for this fix. */
  stops?: string[] | undefined
  action?: ReactNode
  onShowDetails?: (() => void) | undefined
}) {
  return (
    <li
      aria-label={props.title}
      className="flex flex-wrap items-start justify-between gap-x-6 gap-y-related py-5 pl-7"
    >
      <div className="flex min-w-0 max-w-prose flex-1 basis-80 flex-col gap-pair wrap-anywhere">
        <h3 className="type-label text-foreground">{props.title}</h3>
        <div className="flex flex-col gap-pair text-pretty text-muted-foreground *:type-body">
          {props.children}
          {props.stops?.length ? (
            <p>Waiting for this: {list.format(props.stops)}.</p>
          ) : null}
        </div>
        {props.onShowDetails ? (
          <p>
            {/* Not teal: the button of the item is the one action. */}
            <TextLink
              variant="secondary"
              onPress={props.onShowDetails}
              className="cursor-pointer type-meta"
              aria-label={`Show details: ${props.title}`}
            >
              Show details
            </TextLink>
          </p>
        ) : null}
      </div>
      {props.action ? <div className="shrink-0">{props.action}</div> : null}
    </li>
  )
}

/** The files of an item: the first three, each with its cause. */
export function NeedFiles(props: {
  files: { path: string; detail: string | null }[]
}) {
  const more = props.files.length - 3
  return (
    <>
      {props.files.slice(0, 3).map((file) => (
        <p key={file.path}>
          <code className="font-mono text-foreground">{file.path}</code>
          {file.detail ? `: ${file.detail.replace(/\.$/, "")}.` : null}
        </p>
      ))}
      {more > 0 ? <p>And {more} more.</p> : null}
    </>
  )
}
