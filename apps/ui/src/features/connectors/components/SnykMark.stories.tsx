import preview from "../../../../.storybook/preview"
import { SnykMark } from "./SnykMark"

const meta = preview.meta({
  title: "Components/Connections/Snyk/Mark",
  component: SnykMark,
  parameters: { layout: "centered", review: { kind: "component" } },
  args: { className: "size-10 text-foreground" },
})

/**
 * Snyk mark, the logo in the ink color that names Snyk on its connector card
 * and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story()
