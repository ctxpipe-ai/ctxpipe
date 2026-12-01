"use client"
import { IconSearch, IconX } from "@tabler/icons-react"
import { SearchField as AriaSearchField } from "react-aria-components"
import type {
  SearchFieldProps as AriaSearchFieldProps,
  ValidationResult,
} from "react-aria-components"

import {
  Description,
  FieldError,
  FieldGroup,
  Input,
  Label,
} from "@/components/ui/Field"
import { FieldButton } from "@/components/ui/FieldButton"
import { composeTailwindRenderProps } from "@/lib/react-aria-utils"

interface SearchFieldProps extends AriaSearchFieldProps {
  label?: string
  description?: string
  errorMessage?: string | ((validation: ValidationResult) => string)
  placeholder?: string
}

/**
 * A text field for a search or a filter: a search icon, the input and a clear
 * button. Use it above the list that it filters, such as the connector catalog
 * or the repository picker. Use `TextField` for a value that the form keeps.
 */
export function SearchField({
  label,
  description,
  errorMessage,
  placeholder,
  ...props
}: SearchFieldProps) {
  return (
    <AriaSearchField
      {...props}
      className={composeTailwindRenderProps(
        props.className,
        "group flex flex-col gap-pair min-w-[40px] font-sans max-w-full",
      )}
    >
      {label && <Label>{label}</Label>}
      <FieldGroup>
        <IconSearch
          aria-hidden
          className="w-4 h-4 ml-2 text-neutral-500 dark:text-neutral-400 forced-colors:text-[ButtonText] group-disabled:text-neutral-200 dark:group-disabled:text-neutral-600 forced-colors:group-disabled:text-[GrayText]"
        />
        <Input
          placeholder={placeholder}
          className="pl-2 [&::-webkit-search-cancel-button]:hidden"
        />
        <FieldButton className="mr-1 w-6 group-empty:invisible">
          <IconX aria-hidden className="w-4 h-4" />
        </FieldButton>
      </FieldGroup>
      {description && <Description>{description}</Description>}
      <FieldError>{errorMessage}</FieldError>
    </AriaSearchField>
  )
}
