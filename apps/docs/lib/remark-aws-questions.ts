// Renders the allowed questions of `ctxpipe aws` from the CLI's own file at
// build time (ADR-076 decision 2), so the runbook never holds a copy. The
// plugin runs before the Markdown copy for agents is made, so the `.mdx`
// URL of the page holds the same table as the HTML page.

import questionsFile from "../../../packages/cli/src/aws/questions.json" with { type: "json" }

interface MdastNode {
  type: string
  name?: string | null
  value?: string
  align?: null[]
  children?: MdastNode[]
}

const text = (value: string): MdastNode => ({ type: "text", value })
const code = (value: string): MdastNode => ({ type: "inlineCode", value })
const cell = (...children: MdastNode[]): MdastNode => ({
  type: "tableCell",
  children,
})
const row = (...cells: MdastNode[]): MdastNode => ({
  type: "tableRow",
  children: cells,
})

function questionsTable(): MdastNode {
  const header = row(
    cell(text("Question")),
    cell(text("Flag")),
    cell(text("When")),
    cell(text("Default")),
  )
  const rows = questionsFile.questions.map((q) =>
    row(
      cell(text(q.question)),
      cell(q.flag ? code(q.flag) : text("—")),
      cell(text(q.when)),
      cell(text(q.default ?? "—")),
    ),
  )
  return {
    type: "table",
    align: [null, null, null, null],
    children: [header, ...rows],
  }
}

/** Replaces each `<AwsAllowedQuestions />` with the table of questions.json. */
export function remarkAwsQuestions() {
  const replace = (node: MdastNode) => {
    if (!node.children) return
    node.children = node.children.map((child) =>
      child.type === "mdxJsxFlowElement" && child.name === "AwsAllowedQuestions"
        ? questionsTable()
        : child,
    )
    node.children.forEach(replace)
  }
  return (tree: MdastNode) => {
    replace(tree)
  }
}
