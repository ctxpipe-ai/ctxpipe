import preview from "../../../../.storybook/preview"
import { GranolaMark } from "./GranolaMark"

const meta = preview.meta({
  title: "Components/Connections/Granola/Mark",
  component: GranolaMark,
  parameters: { layout: "centered", review: { kind: "component" } },
  args: { className: "size-10 text-foreground" },
})

/**
 * Granola mark, the icon in the ink color that stands beside the name
 * Granola on its connector card and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story()
