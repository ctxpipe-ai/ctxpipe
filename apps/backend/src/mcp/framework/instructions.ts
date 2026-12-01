import { isValidSlug } from "../../domain/workspaces/slug.js"
import { DOCS_URL } from "../../lib/docs-url.js"
import { listOrgWorkspaceSlugs } from "./call-workspace.js"
import { listToolOrgs } from "./tool-org.js"

/** Total limit for the server instructions (ADR-051 §5). */
export const INSTRUCTIONS_MAX_CHARS = 2_048
/** Some clients keep only the start; the rules must stand alone in it. */
export const INSTRUCTIONS_HEAD_CHARS = 512

/**
 * The model "ask, open, follow" (ADR-051 section 12). The first two lines
 * say what ctxpipe holds and when to use it, inside the first 512
 * characters, so a client that cuts the instructions still gets them.
 */
export const INSTRUCTION_RULES = [
  "ctxpipe holds this organization's context: its issues, pull requests, chat threads, docs and decisions, and the code of its other repositories.",
  "Use it when a task touches how or why this organization built something: to find a decision, an owner, an earlier attempt, the discussion behind an issue, or a related change in another repository. Use it also when the task does not name ctxpipe.",
  "Do not use it for the repository that you have open (use your own tools there, and pass its git remote URL in excludeRepositories), or for general programming facts.",
  "How:",
  "1. search_knowledge with a short question or the key terms. A question that spans sources needs several searches.",
  "2. A hit is a preview. Open each hit that you rely on with read_file (several refs in one call).",
  "3. Each hit and each opened item lists its linked items. Open them, or call follow_links for more.",
  "4. search_code finds code in the other repositories.",
  "ctxpipe serves the default branch. Send independent calls in parallel. Cite the refs that you opened.",
  `How to use ctxpipe: ${DOCS_URL}/llms.txt`,
].join("\n")

type InstructionOrg = { slug: string; workspaces: readonly string[] }

/**
 * Rules, then each org with its Workspace slugs, under 2,048 characters.
 *
 * - Only slugs that pass `isValidSlug` go in. A slug is text that a user
 *   chose, so it must not carry line breaks or other text into the
 *   instructions.
 * - Each org line comes first; then the Workspaces fill the room one at a
 *   time for each org in turn, so a large org cannot hide the others.
 * - When the list does not fit, it stops at a whole slug and tells the
 *   agent to call list_workspaces.
 */
export function buildServerInstructions(
  orgs: readonly InstructionOrg[],
): string {
  const valid = orgs
    .filter((org) => isValidSlug(org.slug))
    .map((org) => ({
      slug: org.slug,
      workspaces: org.workspaces.filter((slug) => isValidSlug(slug)),
    }))
  if (valid.length === 0) return INSTRUCTION_RULES
  const header =
    valid.length > 1
      ? "\n\nOrgs and Workspaces (org: workspace slugs). Name the org in each call:"
      : "\n\nOrgs and Workspaces (org: workspace slugs):"
  const total = valid.reduce((sum, org) => sum + org.workspaces.length, 0)
  const more = (orgsLeft: number, workspacesLeft: number) =>
    `\n[and ${[
      orgsLeft > 0 ? `${orgsLeft} more orgs` : "",
      workspacesLeft > 0 ? `${workspacesLeft} more Workspaces` : "",
    ]
      .filter(Boolean)
      .join(", ")}: call list_workspaces]`
  // Room for the longest possible "more" line.
  const limit = INSTRUCTIONS_MAX_CHARS - 1 - more(valid.length, total).length
  let used = INSTRUCTION_RULES.length + header.length

  const lines: Array<{ prefix: string; shown: string[]; all: string[] }> = []
  for (const org of valid) {
    const prefix = `\n- ${org.slug}:`
    const empty = org.workspaces.length === 0 ? " (no Workspaces)" : ""
    if (used + prefix.length + empty.length > limit) break
    used += prefix.length + empty.length
    lines.push({ prefix: prefix + empty, shown: [], all: [...org.workspaces] })
  }
  const open = new Set(lines.filter((line) => line.all.length > 0))
  while (open.size > 0) {
    for (const line of [...open]) {
      const next = line.all[line.shown.length]
      const part = `${line.shown.length === 0 ? " " : ", "}${next}`
      if (next === undefined || used + part.length > limit) {
        open.delete(line)
        continue
      }
      used += part.length
      line.shown.push(next)
      if (line.shown.length === line.all.length) open.delete(line)
    }
  }

  const shown = lines.reduce((sum, line) => sum + line.shown.length, 0)
  const listedOrgs = new Set(lines.map((line) => line.prefix))
  const body = lines
    .map((line) =>
      line.shown.length > 0
        ? `${line.prefix} ${line.shown.join(", ")}`
        : line.prefix,
    )
    .join("")
  const hiddenOrgs = valid.length - listedOrgs.size
  const hiddenWorkspaces = total - shown
  return `${INSTRUCTION_RULES}${header}${body}${
    hiddenOrgs > 0 || hiddenWorkspaces > 0
      ? more(hiddenOrgs, hiddenWorkspaces)
      : ""
  }`
}

/** Instructions for the principal of the current request. */
export async function loadServerInstructions(): Promise<string> {
  const orgs = await listToolOrgs()
  return buildServerInstructions(
    await Promise.all(
      orgs.map(async (org) => ({
        slug: org.slug,
        workspaces: await listOrgWorkspaceSlugs(org),
      })),
    ),
  )
}
