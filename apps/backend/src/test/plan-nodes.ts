import { z } from "zod"

type PlanNode = {
  "Node Type": string
  "Relation Name"?: string
  "Index Name"?: string
  /** Only with ANALYZE. */
  "Actual Loops"?: number
  Plans?: PlanNode[]
}

const planNode: z.ZodType<PlanNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Relation Name": z.string().optional(),
    "Index Name": z.string().optional(),
    "Actual Loops": z.number().optional(),
    Plans: z.array(planNode).optional(),
  }),
)

/** Every node of an EXPLAIN (FORMAT JSON) plan. */
export function planNodes(plan: unknown): PlanNode[] {
  const nodes: PlanNode[] = []
  const visit = (node: PlanNode) => {
    nodes.push(node)
    for (const child of node.Plans ?? []) visit(child)
  }
  for (const root of z.array(z.object({ Plan: planNode })).parse(plan))
    visit(root.Plan)
  return nodes
}
