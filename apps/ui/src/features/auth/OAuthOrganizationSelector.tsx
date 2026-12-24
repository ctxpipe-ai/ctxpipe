import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Radio, RadioGroup } from "@/components/ui/RadioGroup"
import {
  Skeleton,
  SKELETON_ROW_OPACITY,
  SkeletonButton,
  SkeletonCapLine,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { cn } from "@/lib/utils"

import { AuthPanel } from "./AuthPanel"

type OAuthOrganizationOption = {
  id: string
  name: string
  slug: string
}

/**
 * The OAuth step where a person chooses the one organization that a new
 * connection uses, or denies the connection. The choice stays bound to the
 * connection. Use `OAuthConsent` for the step that grants scopes.
 */
export function OAuthOrganizationSelector({
  organizations,
  error = null,
  isSubmitting = null,
  onContinue,
  onDeny,
}: {
  organizations: OAuthOrganizationOption[]
  error?: string | null
  isSubmitting?: "continue" | "deny" | null
  onContinue: (organizationId: string) => void
  onDeny: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const hasOrganizations = organizations.length > 0

  return (
    <AuthPanel>
      <SelectorTitle />

      {hasOrganizations ? (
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
            <Button href="/onboarding" variant="outline" className="rounded-md">
              Open ctxpipe setup
            </Button>
          }
        >
          Create or join an organization, then connect the app again.
        </InlineAlert>
      )}

      {error ? (
        <InlineAlert variant="error" title="Could not continue">
          {error}
        </InlineAlert>
      ) : null}

      {/* The actions of the organization step: a way out, and the next step. */}
      <div className={cn("grid gap-3", hasOrganizations && "grid-cols-2")}>
        <Button
          variant="secondary"
          className="rounded-md"
          isDisabled={isSubmitting !== null}
          isPending={isSubmitting === "deny"}
          onPress={onDeny}
        >
          Deny access
        </Button>
        {hasOrganizations ? (
          <Button
            className="rounded-md"
            isDisabled={!selectedId || isSubmitting !== null}
            isPending={isSubmitting === "continue"}
            onPress={() => {
              if (selectedId) onContinue(selectedId)
            }}
          >
            Continue
          </Button>
        ) : null}
      </div>
    </AuthPanel>
  )
}

function SelectorTitle() {
  return (
    <TitleBlock
      size="page"
      title="Choose an organization"
      description="The app that you connect uses ctxpipe data from this organization."
    />
  )
}

/**
 * The organization choice while the organizations load: the title as text
 * (it wraps as on the loaded page), two option rows and the actions as bones.
 */
export function OAuthOrganizationSelectorSkeleton() {
  return (
    <AuthPanel aria-label="Loading organizations">
      <SelectorTitle />
      <div aria-hidden className="flex flex-col gap-2">
        {SKELETON_ROW_OPACITY.slice(0, 2).map((opacity) => (
          <div
            key={opacity}
            className={cn(
              "flex items-center gap-2 rounded-md border border-transparent p-3",
              opacity,
            )}
          >
            <Skeleton className="size-4.5 shrink-0 rounded-full" />
            <div className="flex min-w-0 flex-1 flex-col gap-pair">
              <SkeletonCapLine className="type-label" boneClassName="w-40" />
              <SkeletonCapLine className="type-meta" boneClassName="w-24" />
            </div>
          </div>
        ))}
      </div>
      <div aria-hidden className="grid grid-cols-2 gap-3">
        <SkeletonButton label="Deny access" />
        <SkeletonButton label="Continue" />
      </div>
    </AuthPanel>
  )
}
