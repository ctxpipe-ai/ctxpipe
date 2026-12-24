"use client"
import type { ReactNode } from "react"
import type {
  CheckboxGroupProps as AriaCheckboxGroupProps,
  ValidationResult,
} from "react-aria-components"
import { CheckboxGroup as AriaCheckboxGroup } from "react-aria-components"

import { Description, FieldError, Label } from "@/components/ui/Field"
import { composeTailwindRenderProps } from "@/lib/react-aria-utils"

interface CheckboxGroupProps extends Omit<AriaCheckboxGroupProps, "children"> {
  label?: string
  children?: ReactNode
  description?: string
  errorMessage?: string | ((validation: ValidationResult) => string)
}

/**
 * A labeled group of `Checkbox` options where the user chooses zero or more,
 * with a description and an error message. Use `RadioGroup` when the user must
 * choose exactly one, and `Select` for one value from a long list.
 */
export function CheckboxGroup(props: CheckboxGroupProps) {
  return (
    <AriaCheckboxGroup
      {...props}
      className={composeTailwindRenderProps(
        props.className,
        "flex flex-col gap-pair font-sans",
      )}
    >
      {props.label && <Label>{props.label}</Label>}
      {props.children}
      {props.description && <Description>{props.description}</Description>}
      <FieldError>{props.errorMessage}</FieldError>
    </AriaCheckboxGroup>
  )
}
