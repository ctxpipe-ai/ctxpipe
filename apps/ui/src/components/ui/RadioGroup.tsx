"use client"
import type { ReactNode } from "react"
import type {
  RadioGroupProps as RACRadioGroupProps,
  RadioProps,
  ValidationResult,
} from "react-aria-components"
import {
  composeRenderProps,
  Radio as RACRadio,
  RadioGroup as RACRadioGroup,
} from "react-aria-components"

import { Description, FieldError, Label } from "@/components/ui/Field"
import { OptionLabel } from "@/components/ui/OptionLabel"
import { composeTailwindRenderProps, focusRing } from "@/lib/react-aria-utils"
import { tv } from "@/lib/utils"

interface RadioGroupProps extends Omit<RACRadioGroupProps, "children"> {
  label?: string
  children?: ReactNode
  description?: string
  errorMessage?: string | ((validation: ValidationResult) => string)
}

/**
 * A labeled group of `Radio` options where the user chooses exactly one, with a
 * description and an error message. Use `Select` for a long list, and
 * `CheckboxGroup` when the user can choose more than one.
 */
export function RadioGroup(props: RadioGroupProps) {
  return (
    <RACRadioGroup
      {...props}
      className={composeTailwindRenderProps(
        props.className,
        "group flex flex-col gap-pair font-sans",
      )}
    >
      {props.label && <Label>{props.label}</Label>}
      <div className="flex group-orientation-vertical:flex-col gap-2 group-orientation-horizontal:gap-4">
        {props.children}
      </div>
      {props.description && <Description>{props.description}</Description>}
      <FieldError>{props.errorMessage}</FieldError>
    </RACRadioGroup>
  )
}

const styles = tv({
  extend: focusRing,
  base: "w-4.5 h-4.5 box-border rounded-full border bg-white dark:bg-neutral-900 transition-colors",
  variants: {
    isSelected: {
      false:
        "border-neutral-400 dark:border-neutral-400 group-pressed:border-neutral-500 dark:group-pressed:border-neutral-300",
      true: "border-[calc(var(--spacing)*1.5)] border-neutral-700 dark:border-neutral-300 forced-colors:border-[Highlight]! group-pressed:border-neutral-800 dark:group-pressed:border-neutral-200",
    },
    isInvalid: {
      true: "border-red-700 dark:border-red-600 group-pressed:border-red-800 dark:group-pressed:border-red-700 forced-colors:border-[Mark]!",
    },
    isDisabled: {
      true: "border-neutral-200 dark:border-neutral-700 forced-colors:border-[GrayText]!",
    },
  },
})

/** One option of a `RadioGroup`, with its label as children. */
export function Radio(props: RadioProps) {
  return (
    <RACRadio
      {...props}
      className={composeTailwindRenderProps(
        props.className,
        "flex relative gap-2 items-center group text-neutral-800 disabled:text-neutral-300 dark:text-neutral-200 dark:disabled:text-neutral-600 forced-colors:disabled:text-[GrayText] text-sm transition [-webkit-tap-highlight-color:transparent]",
      )}
    >
      {composeRenderProps(props.children, (children, renderProps) => (
        <>
          <div className={styles(renderProps)} />
          {/* A text label starts at its cap height, so the group label is
              `pair` above the first option. Other children stay flex items of
              the row, for their own layout (truncate, ml-auto, gap). */}
          {typeof children === "string" ? (
            <div className="min-w-0 trim-cap">{children}</div>
          ) : (
            children
          )}
        </>
      ))}
    </RACRadio>
  )
}
