import { InlineLoader } from "@/components/ui/InlineLoader"
import { TitleBlock } from "@/components/ui/TitleBlock"

import type { AtlassianProduct } from "./LinkAtlassianStep"

/**
 * The Confluence or Jira setup step that waits until Atlassian confirms the Forge app
 * install. The wizard goes to the next step when the confirmation comes.
 */
export function WaitForInstallStep({
  product = "Confluence",
}: {
  product?: AtlassianProduct
}) {
  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Waiting for installation"
        description="Atlassian must confirm the install of the Forge app. This can take a few minutes, also after the Atlassian page says that the install is done. The next step opens when Atlassian confirms it."
      />
      {product === "Jira" ? (
        <p className="type-body text-muted-foreground">
          Install the app with the Atlassian account that you linked. An install
          by another person does not finish this setup.
        </p>
      ) : null}
      <InlineLoader label="Waiting for Atlassian" />
    </div>
  )
}
