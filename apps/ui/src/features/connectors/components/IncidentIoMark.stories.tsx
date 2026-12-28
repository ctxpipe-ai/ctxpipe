import preview from "../../../../.storybook/preview"
import { IncidentIoMark } from "./IncidentIoMark"

const meta = preview.meta({
  title: "Components/Connections/IncidentIo/Mark",
  component: IncidentIoMark,
  parameters: { layout: "centered", review: { kind: "component" } },
  args: { className: "size-10 text-foreground" },
})

/**
 * incident.io mark, the icon in the ink color that stands beside the name
 * incident.io on its connector card and setup dialog: the mark alone, enlarged.
 */
export const ProductMark = meta.story()
