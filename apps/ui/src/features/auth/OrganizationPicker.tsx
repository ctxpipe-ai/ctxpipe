import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import {
  Skeleton,
  SkeletonCapLine,
  SkeletonText,
} from "@/components/ui/Skeleton"

type PickerOrganization = { id: string; name: string; slug: string }

/**
 * Check boxes for the orgs an OAuth connection can reach. The parent keeps
 * the value and blocks submit when no org is ticked.
 */
export function OrganizationPicker(props: {
  organizations: PickerOrganization[]
  value: string[]
  onChange: (organizationIds: string[]) => void
}) {
  const { organizations, value, onChange } = props
  return (
    <CheckboxGroup
      label="Organizations"
      value={value}
      onChange={onChange}
      isInvalid={value.length === 0}
      errorMessage="Select at least one organization."
    >
      {organizations.map((organization) => (
        <Checkbox key={organization.id} value={organization.id}>
          <span className="flex min-w-0 flex-col">
            <span className="truncate type-label trim-none text-foreground">
              {organization.name}
            </span>
            <span className="truncate type-meta trim-none font-mono text-muted-foreground">
              {organization.slug}
            </span>
          </span>
        </Checkbox>
      ))}
    </CheckboxGroup>
  )
}

/**
 * The box of `OrganizationPicker` while the organizations load: the group
 * label, then a check box and two text lines for each row.
 */
export function OrganizationPickerSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-pair">
      <SkeletonCapLine className="type-label" boneClassName="w-24" />
      {[0, 1].map((row) => (
        <div key={row} className="flex items-center gap-2">
          <Skeleton className="size-4.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <SkeletonText className="text-sm" boneClassName="w-40" />
            <SkeletonText className="text-xs" boneClassName="w-24" />
          </div>
        </div>
      ))}
    </div>
  )
}
