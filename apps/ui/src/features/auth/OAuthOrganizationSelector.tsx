import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Radio, RadioGroup } from "@/components/ui/RadioGroup"
import {
  Skeleton,
  SkeletonButton,
  SkeletonCapLine,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { AuthPanel } from "./AuthPanel"

type OAuthOrganizationOption = {
  id: string
  name: string
  slug: string
}

/**
 * The OAuth step where a person chooses the one organization that a new
 * connection uses. The choice stays bound to the connection. Use `OAuthConsent`
 * for the step that grants scopes.
 */
export function OAuthOrganizationSelector({
  organizations,
  error = null,
  isSubmitting = false,
  onContinue,
}: {
  organizations: OAuthOrganizationOption[]
  error?: string | null
  isSubmitting?: boolean
  onContinue: (organizationId: string) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel>
        <TitleBlock
          size="page"
          title="Choose an organization"
          description="Claude will use ctxpipe data from this organization. The choice is bound to this connection and will not change when you switch organizations later."
        />

        {organizations.length > 0 ? (
          <RadioGroup
            aria-label="Organization"
            value={selectedId ?? ""}
            onChange={(value) => setSelectedId(String(value))}
          >
            {organizations.map((organization) => (
              <Radio
                key={organization.id}
                value={organization.id}
                className="rounded-md border border-border bg-background/35 p-3 hover:bg-foreground/[0.04]"
              >
                <span className="flex min-w-0 flex-col gap-pair">
                  <span className="type-label text-foreground">
                    {organization.name}
                  </span>
                  <span className="type-meta font-mono text-muted-foreground">
                    {organization.slug}
                  </span>
                </span>
              </Radio>
            ))}
          </RadioGroup>
        ) : (
          <InlineAlert
            variant="warning"
            title="No organizations available"
            actions={
              <Button
                href="/onboarding"
                variant="outline"
                className="rounded-md"
              >
                Open ctxpipe setup
              </Button>
            }
          >
            Create or join an organization, then reconnect Claude.
          </InlineAlert>
        )}

        {error ? (
          <InlineAlert variant="error" title="Could not continue">
            {error}
          </InlineAlert>
        ) : null}

        {organizations.length > 0 ? (
          <div className="flex justify-end">
            <Button
              className="rounded-md"
              isDisabled={!selectedId || isSubmitting}
              isPending={isSubmitting}
              onPress={() => {
                if (selectedId) onContinue(selectedId)
              }}
            >
              Continue
            </Button>
          </div>
        ) : null}
      </AuthPanel>
    </main>
  )
}

/**
 * The box of the organization choice while the organizations load: the
 * title, two option rows and Continue.
 */
export function OAuthOrganizationSelectorSkeleton() {
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel aria-label="Loading organizations">
        <div className="flex flex-col gap-pair">
          <SkeletonCapLine className="type-title" boneClassName="w-56" />
          {/* The description is two lines: two cap lines with pair between
            them have the height of a trimmed paragraph of two lines. */}
          <SkeletonCapLine className="type-body" boneClassName="w-full" />
          <SkeletonCapLine className="type-body" boneClassName="w-2/3" />
        </div>
        <div aria-hidden className="flex flex-col gap-2">
          {[0, 1].map((row) => (
            <div
              key={row}
              className="flex items-center gap-2 rounded-md border border-transparent p-3"
            >
              <Skeleton className="size-4.5 shrink-0 rounded-full" />
              <div className="flex min-w-0 flex-1 flex-col gap-pair">
                <SkeletonCapLine className="type-label" boneClassName="w-40" />
                <SkeletonCapLine className="type-meta" boneClassName="w-24" />
              </div>
            </div>
          ))}
        </div>
        <div aria-hidden className="flex justify-end">
          <SkeletonButton label="Continue" />
        </div>
      </AuthPanel>
    </main>
  )
}
