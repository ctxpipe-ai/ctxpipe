"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { useId, useState } from "react"

import { Button } from "@/components/ui/Button"
import { Dialog } from "@/components/ui/Dialog"
import { Link } from "@/components/ui/Link"
import { Modal } from "@/components/ui/Modal"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { authClient } from "@/lib/auth-client"
import { useUserPreferences } from "@/lib/user-preferences"
import { cn } from "@/lib/utils"

import {
  EARLY_ACCESS_CONTACT_EMAIL,
  EARLY_ACCESS_ORGANIZATION_LIMIT,
  EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
} from "../../../../../shared/early-access.js"
import { orgSlugError, orgSlugFromName } from "../onboarding/org-name"

type SideNavOrganizationCreateDialogProps = {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * A dialog in which the user creates one more organization from the SideNav.
 * The first organization comes from OnboardingCreateOrgSlide.
 */
export function SideNavOrganizationCreateDialog({
  isOpen,
  onOpenChange,
}: SideNavOrganizationCreateDialogProps) {
  const orgNameFieldId = useId()
  const orgSlugFieldId = useId()
  const router = useRouter()
  const queryClient = useQueryClient()
  const [, setPreferences] = useUserPreferences()
  const [orgName, setOrgName] = useState("")
  // `null` means the user has not edited the slug. Until then it follows the
  // name.
  const [typedOrgSlug, setOrgSlug] = useState<string | null>(null)
  const orgSlug = typedOrgSlug ?? orgSlugFromName(orgName)
  const [validationError, setValidationError] = useState<string | null>(null)

  const resetForm = () => {
    setOrgName("")
    setOrgSlug(null)
    setValidationError(null)
  }

  const createOrg = useMutation({
    mutationFn: async (input: { name: string; slug: string }) => {
      const organization = await authClient.organization.create({
        ...input,
        fetchOptions: { throw: true },
      })
      if (
        !organization ||
        typeof organization !== "object" ||
        !("slug" in organization) ||
        typeof organization.slug !== "string"
      ) {
        throw new Error("Failed to create organization")
      }
      return organization as { id: string; slug: string; name: string }
    },
    onSuccess: async (organization) => {
      await authClient.organization.setActive({
        organizationId: organization.id,
        fetchOptions: { throw: true },
      })
      await queryClient.invalidateQueries({
        queryKey: ["organizations"],
        refetchType: "active",
      })
      setPreferences((prev) => ({
        ...prev,
        selectedOrganizationSlug: organization.slug,
      }))
      // Home shows the Get started guide: the organization is new.
      resetForm()
      onOpenChange(false)
      await router.navigate({
        to: "/$orgSlug",
        params: { orgSlug: organization.slug },
        replace: true,
      })
    },
    onError: (error) => {
      // The early-access limit of hosted ctxpipe (CTX-1989). The thrown
      // error's message is the HTTP status text; the code is in its body.
      const code =
        "error" in error
          ? (error.error as { code?: string } | undefined)?.code
          : undefined
      setValidationError(
        code === EARLY_ACCESS_ORGANIZATION_LIMIT
          ? EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE
          : error instanceof Error
            ? error.message
            : "Failed to create organization",
      )
    },
  })

  const slugError = orgSlugError(orgSlug)
  const slugInvalid = orgSlug.trim() !== "" && slugError !== null
  const orgError =
    validationError ??
    (slugInvalid ? slugError : null) ??
    (createOrg.error instanceof Error ? createOrg.error.message : null)

  const handleOpenChange = (open: boolean) => {
    if (createOrg.isPending) return
    if (!open) resetForm()
    onOpenChange(open)
  }

  const handleCreate = () => {
    const trimmed = orgName.trim()
    if (!trimmed) {
      setValidationError("Enter a name for your organization.")
      return
    }
    const slug = orgSlug.trim()
    if (slugError) {
      setValidationError(slugError)
      return
    }
    setValidationError(null)
    createOrg.mutate({ name: trimmed, slug })
  }

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isDismissable={!createOrg.isPending}
    >
      <Dialog>
        {({ close }) => (
          <>
            <TitleBlock
              size="dialog"
              title="Create organization"
              description="Set up a new organization workspace for your team."
            />
            <label
              className="mt-group block type-label text-zinc-200"
              htmlFor={orgNameFieldId}
            >
              Organization name
            </label>
            <input
              id={orgNameFieldId}
              type="text"
              value={orgName}
              disabled={createOrg.isPending}
              onChange={(e) => {
                setOrgName(e.target.value)
                setValidationError(null)
                createOrg.reset()
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !createOrg.isPending) handleCreate()
              }}
              placeholder="Acme Engineering"
              className="mt-pair h-11 w-full rounded-md border border-border bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-teal-400/60 disabled:opacity-50"
            />
            <label
              className="mt-related block type-label text-zinc-200"
              htmlFor={orgSlugFieldId}
            >
              Slug URL
            </label>
            <input
              id={orgSlugFieldId}
              type="text"
              value={orgSlug}
              disabled={createOrg.isPending}
              aria-invalid={slugInvalid}
              onChange={(e) => {
                setOrgSlug(e.target.value)
                setValidationError(null)
                createOrg.reset()
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !createOrg.isPending) handleCreate()
              }}
              placeholder="acme-engineering"
              className="mt-pair h-11 w-full rounded-md border border-border bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-teal-400/60 disabled:opacity-50"
            />
            {orgError ? (
              <p className="mt-pair type-meta text-red-400">
                {orgError}
                {orgError === EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE ? (
                  <>
                    {" "}
                    <Link href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}`}>
                      {EARLY_ACCESS_CONTACT_EMAIL}
                    </Link>
                  </>
                ) : null}
              </p>
            ) : null}
            <div className="mt-group flex justify-end gap-3">
              <Button
                variant="quiet"
                className="rounded-md text-zinc-400 hover:text-zinc-200"
                isDisabled={createOrg.isPending}
                onPress={() => close()}
              >
                Cancel
              </Button>
              <Button
                className={cn(
                  "min-w-[11rem] rounded-md bg-zinc-100 hover:bg-zinc-200",
                  createOrg.isPending
                    ? "!text-transparent [&_svg]:text-zinc-950"
                    : "text-zinc-950",
                )}
                isDisabled={createOrg.isPending || slugInvalid}
                isPending={createOrg.isPending}
                onPress={() => handleCreate()}
              >
                Create organization
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </Modal>
  )
}
