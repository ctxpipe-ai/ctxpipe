import preview from "../../../../.storybook/preview"
import { DatadogMark } from "./DatadogMark"

const meta = preview.meta({
  title: "Components/Connections/Datadog/Mark",
  component: DatadogMark,
  parameters: { layout: "centered", review: { kind: "component" } },
  args: { className: "size-10 text-foreground" },
})

/**
 * Datadog mark, the logo in the ink color that names Datadog on its connector card
 * and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story()
