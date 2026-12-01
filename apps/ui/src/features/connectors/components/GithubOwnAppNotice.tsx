import { Link } from "@/components/ui/Link"
import { TitleBlock } from "@/components/ui/TitleBlock"

/**
 * A deployment without a GitHub App client cannot ask GitHub whether the user
 * can access an installation of the deployment's App. The organization's own
 * App (the self-hosted wizard) is then the only way in.
 */
export function GithubOwnAppNotice({ orgSlug }: { orgSlug: string }) {
  return (
    <section className="space-y-related">
      <TitleBlock
        size="page"
        title="Use your organization's own GitHub App"
        description="GitHub sign-in is not enabled on this deployment, so ctxpipe cannot confirm that you can access this installation. Add a GitHub connection with your organization's own GitHub App from Connectors instead."
      />
      <p className="type-body">
        <Link href={`/${orgSlug}/connectors`}>Open Connectors</Link>
      </p>
    </section>
  )
}
