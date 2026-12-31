import { readdir } from "node:fs/promises"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { SYSTEM_WORKFLOWS } from "../../db/provision-job-history-policies.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"

type Issue = z.core.$ZodIssue

/** Whether the schema refuses `input` because of its `orgId`, in each branch of a union. */
function refusesOrg(
  schema: z.ZodType,
  input: Record<string, unknown>,
): boolean {
  const refuses = (issues: readonly Issue[]): boolean =>
    issues.some((issue) => {
      if (issue.path[0] === "orgId") return true
      if (issue.code !== "invalid_union") return false
      const { discriminator, options } = issue as {
        discriminator?: string
        options?: unknown[]
      }
      // With no known discriminator, Zod reads no branch: try each one.
      if (discriminator && options?.length && !(discriminator in input))
        return options.every((option) =>
          refusesOrg(schema, { ...input, [discriminator]: option }),
        )
      return issue.errors.length > 0 && issue.errors.every(refuses)
    })
  return refuses(schema.safeParse(input).error?.issues ?? [])
}

/** Whether each input that the schema accepts names an organization. */
function requiresOrg(schema: z.ZodType): boolean {
  return [{}, { orgId: null }, { orgId: "" }].every((input) =>
    refusesOrg(schema, input),
  )
}

const workflowExport = z.object({
  spec: z.object({ name: z.string(), schema: z.instanceof(z.ZodType) }),
  fn: z.function(),
})

// The policy `org_runs_only` hides a run with no `orgId` from its organization.
describe("the organization in the input of a workflow", () => {
  it("is required by each workflow that is no job of the whole installation", async () => {
    const directory = new URL(".", import.meta.url)
    const names = new Set<string>()
    const withoutOrg = new Set<string>()
    // The worker loads each file of this directory in the same way.
    for (const file of await readdir(directory)) {
      if (!file.endsWith(".ts") || file.includes(".test.")) continue
      const module: Record<string, unknown> = await import(
        new URL(file, directory).href
      )
      for (const value of Object.values(module)) {
        const workflow = workflowExport.safeParse(value)
        if (!workflow.success) continue
        const { name, schema } = workflow.data.spec
        names.add(name)
        if (!requiresOrg(schema)) withoutOrg.add(name)
      }
    }
    expect(names).toContain("workspace-write-semantic-merge")
    expect(
      [...withoutOrg].filter((name) => !name.startsWith("admin.")).sort(),
    ).toEqual([...SYSTEM_WORKFLOWS].sort())
  }, 60_000)

  const org = z.string().min(1)
  it.each([
    ["required", z.object({ orgId: org }), true],
    ["missing", z.object({ hour: z.string() }), false],
    ["optional", z.object({ orgId: org.optional() }), false],
    ["nullable", z.object({ orgId: org.nullable() }), false],
    ["possibly empty", z.object({ orgId: z.string() }), false],
    [
      "required in each branch",
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a"), orgId: org }),
        z.object({ kind: z.literal("b"), orgId: org }),
      ]),
      true,
    ],
    [
      "missing in one branch",
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a"), orgId: org }),
        z.object({ kind: z.literal("b") }),
      ]),
      false,
    ],
    [
      "nullable in one branch",
      z.union([
        z.object({ orgId: org, a: z.string() }),
        z.object({ orgId: org.nullable(), b: z.string() }),
      ]),
      false,
    ],
  ])("the test sees an organization that is %s", (_, schema, required) => {
    const workflow = defineWorkflow(
      { name: "org-input-test", schema: schema as z.ZodType },
      async () => null,
    )
    expect(requiresOrg(workflow.spec.schema as unknown as z.ZodType)).toBe(
      required,
    )
  })
})
