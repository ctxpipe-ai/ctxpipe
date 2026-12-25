import preview from "../../../../.storybook/preview"
import { SentryMark } from "./SentryMark"

const meta = preview.meta({
  title: "Components/Connections/Sentry/Mark",
  component: SentryMark,
  parameters: { layout: "centered" },
  args: { className: "size-10 text-foreground" },
})

/**
 * Sentry mark, the logo in the ink color that names Sentry on its
 * connector card and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
})
