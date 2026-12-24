import { InlineLoader } from "@/components/ui/InlineLoader"
import { TitleBlock } from "@/components/ui/TitleBlock"

/**
 * The Confluence setup step that waits until Atlassian confirms the Forge app
 * install. The wizard goes to the next step when the confirmation comes.
 */
export function WaitForInstallStep() {
  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Waiting for installation"
        description="Atlassian must confirm the install of the Forge app. This can take a few minutes, also after the Atlassian page says that the install is done. The next step opens when Atlassian confirms it."
      />
      <InlineLoader label="Waiting for Atlassian" />
    </div>
  )
}
