import { type DragEvent, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { DescriptionList } from "@/components/ui/DescriptionList"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { Textarea } from "@/components/ui/textarea"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { cn } from "@/lib/utils"

import { SetupInstructions } from "../../SetupInstructions"

type GithubSelfHostedCredentialsStepProps = {
  githubAppId: string
  setGithubAppId: (v: string) => void
  appSlug: string
  setAppSlug: (v: string) => void
  privateKey: string
  setPrivateKey: (v: string) => void
  /** Generated in the browser; shown for copy/paste into GitHub only until the user saves. */
  generatedWebhookSecret: string
  /** Payload URL reserved for this connector (shown while creating the GitHub App). */
  payloadUrl: string | null
  payloadUrlLoading: boolean
  payloadUrlError: string | null
  draftPending: boolean
  saveDisabled?: boolean
  onSubmit: () => void
  onCancel: () => void
}

/**
 * The form of the self-hosted GitHub App setup. It gives the URLs and the
 * webhook secret to copy into the GitHub App settings. It collects the App ID,
 * the slug and the private key (paste or drop a .pem file).
 */
export function GithubSelfHostedCredentialsStep({
  githubAppId,
  setGithubAppId,
  appSlug,
  setAppSlug,
  privateKey,
  setPrivateKey,
  generatedWebhookSecret,
  payloadUrl,
  payloadUrlLoading,
  payloadUrlError,
  draftPending,
  saveDisabled = false,
  onSubmit,
  onCancel,
}: GithubSelfHostedCredentialsStepProps) {
  const [pemDropActive, setPemDropActive] = useState(false)

  const selfHostedDomain =
    typeof window !== "undefined" ? window.location.origin : null
  const callbackUrl = selfHostedDomain
    ? `${selfHostedDomain}/.auth/api/v1/auth/callback/github`
    : null
  const setupUrl = selfHostedDomain ? `${selfHostedDomain}/.github/setup` : null

  const onPemDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = "copy"
    if (e.dataTransfer.types.includes("Files")) setPemDropActive(true)
  }

  const onPemDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const next = e.relatedTarget as Node | null
    if (next == null || !e.currentTarget.contains(next)) {
      setPemDropActive(false)
    }
  }

  const onPemDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setPemDropActive(false)
    const file = e.dataTransfer.files[0]
    if (!file) return
    if (!file.name.toLowerCase().endsWith(".pem")) {
      toast.error("Drop a .pem file (GitHub private key download).")
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : ""
      setPrivateKey(text.replace(/\r\n/g, "\n").trimEnd())
    }
    reader.onerror = () => {
      toast.error("Could not read that file.")
    }
    reader.readAsText(file)
  }

  return (
    <div className="space-y-group">
      <div className="space-y-related">
        <TitleBlock
          size="step"
          title="Register your GitHub App"
          description="Self-hosted deployments use a GitHub App you create under your own user account or organization."
        />
        <SetupInstructions className="space-y-group">
          <li>
            On GitHub, open{" "}
            <ExternalLink href="https://github.com/settings/apps/new">
              New GitHub App (personal)
            </ExternalLink>
            , or for an organization: open the org →{" "}
            <strong className="font-medium text-foreground">Settings</strong> →{" "}
            <strong className="font-medium text-foreground">
              Developer settings
            </strong>{" "}
            →{" "}
            <strong className="font-medium text-foreground">GitHub Apps</strong>{" "}
            →{" "}
            <strong className="font-medium text-foreground">
              New GitHub App
            </strong>
            .
          </li>
          <li className="space-y-related">
            <p className="type-body">
              On the{" "}
              <strong className="font-medium text-foreground">
                Register new GitHub App
              </strong>{" "}
              page, set each field as follows:
            </p>
            <DescriptionList
              className="pl-2"
              items={[
                {
                  label: "GitHub App name",
                  value: "Any name that identifies this app for your team.",
                },
                {
                  label: "Homepage URL",
                  value: (
                    <div className="space-y-pair">
                      <p className="type-body">Use your deployment domain.</p>
                      {selfHostedDomain != null ? (
                        <CopyableBlock
                          value={selfHostedDomain}
                          copiedAriaLabel="Homepage URL copied"
                          copyAriaLabel="Copy homepage URL"
                        />
                      ) : (
                        <p className="type-body italic text-muted-foreground">
                          The URL appears after this dialog reserves a connector
                          id.
                        </p>
                      )}
                    </div>
                  ),
                },
                {
                  label: "Identifying and authorizing users → Callback URL",
                  value: (
                    <div className="space-y-pair">
                      <p className="type-body">Add this Callback URL:</p>
                      {callbackUrl != null ? (
                        <CopyableBlock
                          value={callbackUrl}
                          copiedAriaLabel="Callback URL copied"
                          copyAriaLabel="Copy callback URL"
                        />
                      ) : (
                        <p className="type-body italic text-muted-foreground">
                          The URL appears after this dialog reserves a connector
                          id.
                        </p>
                      )}
                    </div>
                  ),
                },
                {
                  label: "Post installation → Setup URL",
                  value: (
                    <div className="space-y-pair">
                      <p className="type-body">Set Setup URL to:</p>
                      {setupUrl != null ? (
                        <CopyableBlock
                          value={setupUrl}
                          copiedAriaLabel="Setup URL copied"
                          copyAriaLabel="Copy setup URL"
                        />
                      ) : (
                        <p className="type-body italic text-muted-foreground">
                          The URL appears after this dialog reserves a connector
                          id.
                        </p>
                      )}
                    </div>
                  ),
                },
                {
                  label: "Post installation → Redirect on update",
                  value: (
                    <>
                      Tick{" "}
                      <strong className="font-medium">
                        Redirect on update
                      </strong>{" "}
                      so users are sent back to the setup page after repository
                      selection changes.
                    </>
                  ),
                },
                {
                  label: "Webhook → Active",
                  value: (
                    <>
                      Enable <strong className="font-medium">Active</strong> so
                      GitHub can deliver events.
                    </>
                  ),
                },
                {
                  label: "Webhook → Webhook URL",
                  value: (
                    <div className="space-y-pair">
                      {payloadUrlError != null ? (
                        <p className="type-body text-destructive">
                          {payloadUrlError}
                        </p>
                      ) : null}
                      {payloadUrlLoading ? (
                        <p className="type-body italic text-muted-foreground">
                          Reserving Payload URL…
                        </p>
                      ) : payloadUrl != null ? (
                        <CopyableBlock
                          value={payloadUrl}
                          copiedAriaLabel="Payload URL copied"
                          copyAriaLabel="Copy payload URL"
                        />
                      ) : (
                        <p className="type-body italic text-muted-foreground">
                          The URL appears here after this dialog reserves a
                          connector id.
                        </p>
                      )}
                    </div>
                  ),
                },
                {
                  label: "Webhook → Secret",
                  value: (
                    <CopyableBlock
                      value={generatedWebhookSecret}
                      variant="secret"
                      copiedAriaLabel="Webhook secret copied"
                      copyAriaLabel="Copy webhook secret"
                      revealAriaLabel="Show webhook secret"
                      hideAriaLabel="Hide webhook secret"
                      copyErrorMessage="Could not copy — select the secret and copy manually."
                    />
                  ),
                },
                {
                  label: "Permissions",
                  value: (
                    <ul className="list-disc space-y-related pl-5">
                      <li className="space-y-pair">
                        <p className="type-label">Repository permissions</p>
                        <ul className="list-disc space-y-pair pl-5 *:type-body">
                          <li>
                            <strong className="font-medium">Contents</strong>:
                            Read and write
                          </li>
                          <li>
                            <strong className="font-medium">
                              Pull requests
                            </strong>
                            : Read and write
                          </li>
                          <li>
                            <strong className="font-medium">Issues</strong>:
                            Read-only
                          </li>
                        </ul>
                      </li>
                      <li className="space-y-pair">
                        <p className="type-label">Account permissions</p>
                        <ul className="list-disc space-y-pair pl-5 *:type-body">
                          <li>
                            <strong className="font-medium">
                              Email addresses
                            </strong>
                            : Read-only
                          </li>
                        </ul>
                      </li>
                    </ul>
                  ),
                },
                {
                  label: "Subscribe to Events",
                  value: (
                    <ul className="list-disc space-y-pair pl-5 *:type-label">
                      <li>Pull Request</li>
                      <li>Pull request review</li>
                      <li>Pull request review comment</li>
                      <li>Issues</li>
                      <li>Issue comment</li>
                      <li>Push</li>
                      <li>Repository</li>
                    </ul>
                  ),
                },
              ]}
            />
          </li>
        </SetupInstructions>
      </div>

      <form
        className="space-y-related"
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit()
        }}
      >
        <TextField
          label="GitHub App ID"
          type="text"
          value={githubAppId}
          onChange={setGithubAppId}
          isRequired
          description="From the top of your GitHub App settings page (numeric)."
        />
        <TextField
          label="GitHub App slug"
          type="text"
          value={appSlug}
          onChange={setAppSlug}
          isRequired
          description="Exactly the slug from the address bar: https://github.com/settings/apps/&lt;slug&gt; or https://github.com/organizations/orgName/settings/apps/&lt;slug&gt;."
        />
        <div className="flex flex-col gap-pair">
          <label htmlFor="gh-pem" className="type-label text-foreground">
            Private key (PEM)
          </label>
          <p className="type-body text-muted-foreground">
            From your app on GitHub:{" "}
            <strong className="font-medium text-foreground">
              Private keys
            </strong>{" "}
            section — entire PEM including BEGIN/END lines. You can also drop a
            downloaded{" "}
            <code className="rounded-md bg-muted/80 px-1 py-0.5 font-mono text-xs text-foreground">
              .pem
            </code>{" "}
            file here.
          </p>
          <div
            className={cn(
              "rounded-md transition-shadow",
              pemDropActive &&
                "ring-2 ring-primary ring-offset-2 ring-offset-background",
            )}
            onDragEnter={(e) => {
              e.preventDefault()
              if (e.dataTransfer.types.includes("Files")) setPemDropActive(true)
            }}
            onDragLeave={onPemDragLeave}
            onDragOver={onPemDragOver}
            onDrop={onPemDrop}
          >
            <Textarea
              id="gh-pem"
              value={privateKey}
              onChange={(e) => setPrivateKey(e.target.value)}
              placeholder="-----BEGIN RSA PRIVATE KEY-----"
              className="min-h-32 font-mono text-xs"
              required
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            className="rounded-md"
            onPress={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="rounded-md"
            isDisabled={draftPending || saveDisabled}
          >
            Install App
          </Button>
        </div>
      </form>
    </div>
  )
}
