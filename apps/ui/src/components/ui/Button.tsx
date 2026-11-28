"use client"
import type { ComponentProps, ReactNode, Ref } from "react"
import type { ButtonProps as RACButtonProps } from "react-aria-components"
import {
  composeRenderProps,
  Button as RACButton,
  Link as RACLink,
} from "react-aria-components"
import { tv } from "tailwind-variants"

import { focusRing } from "@/lib/react-aria-utils"

interface ButtonProps extends Omit<RACButtonProps, "size"> {
  /** @default 'primary' */
  variant?: "primary" | "secondary" | "destructive" | "quiet" | "outline"
  /** @default 'default' */
  size?: "default" | "sm" | "icon" | "icon-sm"
  /**
   * A quiet button at the start or the end of a line of text: the box
   * reaches out by its padding, so that the label sits on the edge of the
   * text around it. The box shows only on hover.
   */
  flush?: "start" | "end"
  ref?: Ref<HTMLButtonElement>
  href?: string
  target?: ComponentProps<typeof RACLink>["target"]
  rel?: string
  download?: ComponentProps<typeof RACLink>["download"]
}

const button = tv({
  extend: focusRing,
  base: "relative inline-flex items-center justify-center gap-2 border border-transparent dark:border-white/10 h-9 box-border px-3.5 py-0 font-sans text-sm text-center transition rounded-md cursor-default [-webkit-tap-highlight-color:transparent]",
  variants: {
    variant: {
      primary:
        "bg-primary text-primary-foreground hover:bg-primary/90 pressed:bg-primary/80",
      secondary:
        "border-border bg-secondary text-secondary-foreground hover:bg-secondary/80 pressed:bg-secondary/70",
      destructive:
        "bg-destructive font-medium text-white hover:bg-destructive/90 pressed:bg-destructive/80",
      // The look is in the compound variants, after the disabled classes.
      quiet: "",
      outline:
        "rounded-sm border border-white/75 bg-transparent text-zinc-100 dark:border-white/75 hover:border-white/88 hover:bg-white/[0.08] dark:hover:border-white/88 pressed:border-white/88 pressed:bg-white/10",
    },
    size: {
      default: "",
      sm: "h-7 gap-1.5 px-2.5 text-xs",
      icon: "h-9 w-9 min-w-9 shrink-0 px-0",
      "icon-sm": "h-8 w-8 min-w-8 shrink-0 px-0",
    },
    flush: {
      start: "-ms-3.5",
      end: "-me-3.5",
    },
    isDisabled: {
      true: "border-transparent bg-muted text-muted-foreground forced-colors:text-[GrayText] hover:bg-muted hover:text-muted-foreground",
    },
    isPending: {
      true: "text-transparent",
    },
  },
  defaultVariants: {
    variant: "primary",
    size: "default",
  },
  compoundVariants: [
    { size: "sm", flush: "start", class: "-ms-2.5" },
    { size: "sm", flush: "end", class: "-me-2.5" },
    {
      variant: "quiet",
      class:
        "border-0 bg-transparent text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground pressed:bg-foreground/[0.08]",
    },
    {
      variant: "quiet",
      isDisabled: true,
      class:
        "bg-transparent hover:bg-transparent pressed:bg-transparent text-muted-foreground hover:text-muted-foreground",
    },
    {
      variant: "outline",
      isDisabled: true,
      class:
        "border-white/35 bg-transparent text-zinc-500 hover:border-white/35 hover:bg-transparent dark:border-white/35 dark:hover:border-white/35",
    },
    // Last, so that no text color above shows the label under the spinner.
    {
      isPending: true,
      class: "text-transparent hover:text-transparent",
    },
  ],
})

/**
 * The house button. Use `variant="destructive"` only in a confirm step
 * (`AlertDialog`): on a page, a destructive action is `outline` or `quiet`. Set
 * `isPending` while its mutation runs, and `href` for a link that looks like a
 * button.
 */
export function Button(props: ButtonProps) {
  const {
    variant,
    size,
    flush,
    className,
    href,
    target,
    rel,
    download,
    children,
    isPending,
    ...rest
  } = props

  if (href) {
    const linkClassName: ComponentProps<typeof RACLink>["className"] =
      typeof className === "function"
        ? (renderProps) => className({ ...renderProps, isPending: false })
        : className
    const linkProps = rest as Omit<
      ComponentProps<typeof RACLink>,
      "children" | "className" | "href" | "target" | "rel" | "download"
    >

    return (
      <RACLink
        {...linkProps}
        href={href}
        target={target}
        rel={rel}
        download={download}
        className={composeRenderProps(linkClassName, (cn, renderProps) =>
          button({ ...renderProps, variant, size, flush, className: cn }),
        )}
      >
        {children as ReactNode}
      </RACLink>
    )
  }

  return (
    <RACButton
      {...rest}
      isPending={isPending}
      className={composeRenderProps(className, (cn, renderProps) =>
        button({ ...renderProps, variant, size, flush, className: cn }),
      )}
    >
      {composeRenderProps(children, (renderedChildren, renderProps) => (
        <>
          {renderedChildren}
          {renderProps.isPending && (
            <span
              aria-hidden
              className="flex absolute inset-0 justify-center items-center"
            >
              <svg
                aria-hidden
                role="presentation"
                className={[
                  "h-4 w-4 animate-spin",
                  props.variant === "secondary" ||
                  props.variant === "quiet" ||
                  props.variant === "outline"
                    ? "text-foreground"
                    : props.variant === "destructive"
                      ? "text-white"
                      : "text-primary-foreground",
                ].join(" ")}
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <circle
                  cx="12"
                  cy="12"
                  r="10"
                  strokeWidth="4"
                  fill="none"
                  className="opacity-25"
                />
                <circle
                  cx="12"
                  cy="12"
                  r="10"
                  strokeWidth="4"
                  strokeLinecap="round"
                  fill="none"
                  pathLength="100"
                  strokeDasharray="60 140"
                  strokeDashoffset="0"
                />
              </svg>
            </span>
          )}
        </>
      ))}
    </RACButton>
  )
}
