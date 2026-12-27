import preview from "../../../../.storybook/preview"
import { ClaudeMark } from "./ClaudeMark"

const meta = preview.meta({
  title: "Components/Connections/Claude/Mark",
  component: ClaudeMark,
  parameters: { layout: "centered", review: { kind: "component" } },
  args: { className: "size-10 text-foreground" },
})

/**
 * Claude mark, the logo in the ink color that names Claude artifacts on its
 * connector card and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story()
