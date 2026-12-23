import { z } from "zod"

import type { DocumentTimes } from "../../domain/workspaces/source-time.js"
import type { LinkedItem } from "../../knowledge-reader/linked-items.js"
import { truncateText } from "./budget.js"

/** The Workspace slug argument of a tool. */
export const workspaceArgument = z
  .string()
  .min(1)
  .max(64)
  .describe("Workspace slug from list_workspaces.")

/**
 * The branch argument of a knowledge read (ADR-071 decision 6). Absent: the
 * default branch of the Workspace.
 */
export const branchArgument = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .optional()
  .describe(
    "A branch of the Workspace repository. Default: the default branch. A branch can be read after a commit on it is projected.",
  )

/** `excludeRepositories`: the repositories the agent has open locally. */
export const excludeRepositoriesSchema = z
  .array(z.string().min(1).max(512))
  .max(20)
  .describe(
    "Repositories the agent has open locally (handles or git URLs). Pass the output of `git remote get-url origin`. A ref into one of them gives excluded_repository.",
  )

/** The branch and SHA of the content that a result serves (ADR-051 §5). */
export const servedSchema = z.object({
  branch: z.string(),
  sha: z.string(),
})

/**
 * The times of a knowledge unit in each tool output that names one
 * (CTX-1710), as ISO 8601 strings.
 */
export const documentTimesShape = {
  createdAt: z
    .string()
    .nullable()
    .describe("When the item began in its source (ISO 8601). Null: unknown."),
  updatedAt: z
    .string()
    .nullable()
    .describe(
      "When the content last changed in its source (ISO 8601). Compare it to find the newest source. Null: unknown.",
    ),
  expiresAt: z
    .string()
    .optional()
    .describe(
      "The author's hint that the content is stale after this time (ISO 8601). Only when the author set it. An expired unit can still be correct.",
    ),
}

/** The times of a unit as the tools give them: `expiresAt` only when set. */
export function documentTimesOutput(times: DocumentTimes<Date>) {
  return {
    createdAt: times.createdAt?.toISOString() ?? null,
    updatedAt: times.updatedAt?.toISOString() ?? null,
    ...(times.expiresAt ? { expiresAt: times.expiresAt.toISOString() } : {}),
  }
}

/**
 * A Workspace or repository that the call did not use, with the reason. A
 * repository without an index is `not_indexed`; a Workspace without a
 * published revision is `not_ready`; a stored repository URL that does not
 * parse is `invalid_url`.
 */
export const skippedSchema = z.object({
  repository: z.string().optional(),
  workspace: z.string().optional(),
  reason: z.enum([
    "not_indexed",
    "failed",
    "over_limit",
    "not_ready",
    "invalid_url",
  ]),
})
export type Skipped = z.infer<typeof skippedSchema>

/** The linked items of a hit or a unit (ADR-051 section 12). */
export const linkedSchema = z
  .array(
    z.object({
      ref: z.string(),
      title: z.string().nullable(),
      relation: z
        .string()
        .describe(
          "How the item relates: closed by, closes, links to, linked from, or another relation.",
        ),
      state: z
        .enum(["merged", "not merged"])
        .optional()
        .describe(
          "The state of a pull request. not merged: open, or closed without a merge.",
        ),
      reason: z
        .string()
        .optional()
        .describe(
          "Why the two are linked: the sentence that names the other one, from this item (links to, closed by) or from the linked item (linked from, closes). Absent when the text has only a bare reference.",
        ),
    }),
  )
  .describe(
    "Items that this one links to or that link to it: refs to open, with the sentence that makes each link.",
  )

/** The first `count` of the ordered `items`, as `linkedSchema` gives them. */
export function linkedOutput(
  items: readonly LinkedItem[],
  count: number,
): z.infer<typeof linkedSchema> {
  return items.slice(0, count).map((item) => ({
    ref: item.path,
    title: item.title && truncateText(item.title, 120),
    relation: item.relation,
    ...(item.state ? { state: item.state } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
  }))
}

/** A part of a result that lists linked items. */
type Linking = { ref: string; linked?: z.infer<typeof linkedSchema> }

/** `part` with no reason in its linked items. */
export function withoutReasons<T extends Linking>(part: T): T {
  return part.linked
    ? {
        ...part,
        linked: part.linked.map(({ reason: _reason, ...item }) => item),
      }
    : part
}

/**
 * `page` (parts with no reasons) with the reasons of `parts`, in order, while
 * the page `fits`. A reason takes only the room that is left, so it drops no
 * part and no text.
 */
export function addReasons<T extends Linking>(
  page: readonly T[],
  parts: readonly T[],
  fits: (page: T[]) => boolean,
): T[] {
  const reasonOf = new Map(
    parts.flatMap(({ ref, linked = [] }) =>
      linked.flatMap((item) =>
        item.reason
          ? [[JSON.stringify([ref, item.ref]), item.reason] as const]
          : [],
      ),
    ),
  )
  const withFirst = (count: number) => {
    let left = count
    return page.map((part) =>
      part.linked
        ? {
            ...part,
            linked: part.linked.map((item) => {
              const reason = reasonOf.get(JSON.stringify([part.ref, item.ref]))
              return reason && left-- > 0 ? { ...item, reason } : item
            }),
          }
        : part,
    )
  }
  // The most reasons that fit; each measure is of a whole page.
  let low = 0
  let high = reasonOf.size
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(withFirst(middle))) low = middle
    else high = middle - 1
  }
  return withFirst(low)
}
