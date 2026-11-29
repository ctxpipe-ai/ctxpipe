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
  size?: "default" | "sm"
  ref?: Ref<HTMLButtonElement>
  href?: string
  target?: ComponentProps<typeof RACLink>["target"]
  rel?: string
  download?: ComponentProps<typeof RACLink>["download"]
}

/**
 * The box of a house control: the house button, a tab and a skeleton button.
 * The font size and the line height set its size. The block padding is --py.
 * The inline padding --px adds half of the space between the line box and the
 * cap height, so that the text has optically equal space on all four sides. A
 * direct child icon is one line high and sits --py from the edge, so an
 * icon-only control is square. A Tabler glyph fills 20/24 of its box and its
 * stroke scales with it, so a padding sizes the glyph from the cap height
 * (1.6cap), not the line height. The icon is a direct child svg, or a direct
 * child with `data-slot="icon"` that holds an svg (for example an icon with a
 * status dot). A control that uses this box can change --py or the border.
 * It does not set its own height or padding.
 */
export const controlBoxClassName =
  "inline-flex items-center justify-center [--py:0.5em] [--px:calc(var(--py)+(1lh-1cap)/2)] py-(--py) px-(--px) gap-(--px) box-border border *:[svg,[data-slot=icon]]:size-[1lh] *:[svg,[data-slot=icon]]:p-[calc((1lh-1.6cap)/2)] *:[svg,[data-slot=icon]]:shrink-0 *:[svg,[data-slot=icon]]:mx-[calc(var(--py)-var(--px))]"

/**
 * The classes of the house button. Use them only for a React Aria control that
 * the `Button` cannot render, such as a `ToggleButton`.
 */
export const buttonStyles = tv({
  extend: focusRing,
  base: [
    controlBoxClassName,
    "relative border-transparent font-sans text-center transition rounded-md cursor-default [-webkit-tap-highlight-color:transparent]",
  ],
  variants: {
    variant: {
      primary:
        "dark:border-white/10 bg-primary text-primary-foreground hover:bg-primary/90 pressed:bg-primary/80",
      secondary:
        "border-border dark:border-white/10 bg-secondary text-secondary-foreground hover:bg-secondary/80 pressed:bg-secondary/70",
      destructive:
        "dark:border-white/10 bg-destructive font-medium text-white hover:bg-destructive/90 pressed:bg-destructive/80",
      // The look is in the compound variants, after the disabled classes.
      quiet: "",
      outline:
        "rounded-sm border border-white/75 bg-transparent text-zinc-100 dark:border-white/75 hover:border-white/88 hover:bg-white/[0.08] dark:hover:border-white/88 pressed:border-white/88 pressed:bg-white/10",
    },
    size: {
      // 14px text on a 20px line: 36px high.
      default: "text-sm",
      // 12px text on a 16px line: 30px high.
      sm: "text-xs",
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
    // The base border stays, transparent, so that a quiet button has the same
    // height as the other variants.
    {
      variant: "quiet",
      class:
        "bg-transparent text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground pressed:bg-foreground/[0.08]",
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
          buttonStyles({ ...renderProps, variant, size, className: cn }),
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
        buttonStyles({ ...renderProps, variant, size, className: cn }),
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
