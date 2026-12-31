import { readdir } from "node:fs/promises"

import { expect, it, vi } from "vitest"
import { z } from "zod"

import { SYSTEM_WORKFLOWS } from "../../db/provision-job-history-policies.js"

/** The input schema of each workflow, before `defineWorkflow` wraps it. */
const schemas = vi.hoisted(() => new Map<string, unknown>())
vi.mock("../defineObservedWorkflow.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../defineObservedWorkflow.js")>()
  const defineWorkflow: typeof original.defineWorkflow = (spec, fn) => {
    schemas.set(spec.name, spec.schema)
    return original.defineWorkflow(spec, fn)
  }
  return { ...original, defineWorkflow }
})

type InputShape = {
  required?: string[]
  anyOf?: InputShape[]
  oneOf?: InputShape[]
  allOf?: InputShape[]
}

/** Whether each input that the schema accepts has `orgId` at the top level. */
function requiresOrg(shape: InputShape): boolean {
  if (shape.required?.includes("orgId")) return true
  const choices = shape.anyOf ?? shape.oneOf
  return (
    (choices !== undefined && choices.every(requiresOrg)) ||
    (shape.allOf?.some(requiresOrg) ?? false)
  )
}

const workflowExport = z.object({
  spec: z.object({ name: z.string() }),
  fn: z.function(),
})

// The policy `org_runs_only` hides a run with no `orgId` from its organization.
it("each workflow requires an organization in its input, or is a job of the whole installation", async () => {
  const directory = new URL(".", import.meta.url)
  const names = new Set<string>()
  // The worker loads each file of this directory in the same way.
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".ts") || file.includes(".test.")) continue
    const module: Record<string, unknown> = await import(
      new URL(file, directory).href
    )
    for (const value of Object.values(module)) {
      const workflow = workflowExport.safeParse(value)
      if (workflow.success) names.add(workflow.data.spec.name)
    }
  }
  const withoutOrg = [...names].filter((name) => {
    const schema = schemas.get(name)
    if (!(schema instanceof z.ZodType))
      throw new Error(`${name} is not made with defineWorkflow`)
    return !requiresOrg(
      z.toJSONSchema(schema, {
        io: "input",
        unrepresentable: "any",
      }) as InputShape,
    )
  })
  expect(names).toContain("workspace-write-semantic-merge")
  expect(
    withoutOrg.filter((name) => !name.startsWith("admin.")).sort(),
  ).toEqual([...SYSTEM_WORKFLOWS].sort())
}, 60_000)
