import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"
import { createTV } from "tailwind-variants"

/**
 * tailwind-merge with the house utilities of `styles.css`. A `type-*` role
 * sets the font size, so it and a `text-*` size do not stay together. The
 * spacing tokens (`gap-pair`) are spacing values. Import `twMerge` and `tv`
 * from this file, not from the packages.
 */
export const twMerge = extendTailwindMerge<"text-box">({
  extend: {
    theme: { spacing: ["pair", "related", "group", "section"] },
    classGroups: {
      "font-size": [{ type: ["title", "heading", "label", "body", "meta"] }],
      "text-box": [{ trim: ["none", "cap", "cap-start", "cap-end"] }],
    },
  },
})

/** tailwind-variants with the merge of this file. */
export const tv = createTV({ twMerge })

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
