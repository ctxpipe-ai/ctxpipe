import { type InferPageType, loader } from "fumadocs-core/source"

import { docs } from "@/.source/server"

const mdxSource = docs.toFumadocsSource()

/** A page with `draft: true` in its front matter is not on the site. */
const files = mdxSource.files.filter(
  (file) => !(file.type === "page" && file.data.draft === true),
)

export const source = loader({ ...mdxSource, files }, { baseUrl: "/docs" })

export const docsOrigin = "https://docs.ctxpipe.ai"

/** One page as Markdown for agents: its title, its URL, and its processed MDX. */
export async function getLLMText(page: InferPageType<typeof source>) {
  const processed = await page.data.getText("processed")
  const url = docsOrigin + page.url
  return `# ${page.data.title} (${url})\n\n${asMarkdown(processed, url)}`
}

// Fumadocs prints each JSX tag on a separate line. Keep the content of
// disclosures, steps and tabs available to clients that read plain Markdown.
function asMarkdown(markdown: string, pageUrl: string) {
  let fence = ""
  let step = 0
  let numbered = false
  let indent = 0
  const output: string[] = []
  for (const raw of markdown.split("\n")) {
    const line = raw.slice(
      Math.min(indent, raw.length - raw.trimStart().length),
    )
    const marker = line.trimStart().match(/^`{3,}|^~{3,}/)?.[0]
    if (fence || marker) {
      if (fence && line.trim() === fence) fence = ""
      else if (!fence && marker) fence = marker
      output.push(line)
      continue
    }
    const tag = line.trim().match(/^<(\/?\w+)(?:\s.*)?>$/)
    if (tag) {
      const attr = (key: string) =>
        line.match(new RegExp(key + '="([^"]*)"'))?.[1] ?? ""
      const name = tag[1]
      if (name === "Card") {
        output.push(
          "- [" +
            attr("title") +
            "](" +
            new URL(attr("href"), docsOrigin).href +
            ") " +
            attr("description"),
        )
        continue
      }
      if (name === "ImageSlot") {
        output.push(
          "![" +
            attr("alt") +
            "](" +
            new URL(attr("src"), docsOrigin).href +
            ")",
        )
        continue
      }
      if (name === "Steps") {
        step = 0
        numbered = line.includes(" numbered")
      }
      if (name === "Step" && !numbered)
        output.push("**Step " + ++step + "**", "")
      if (name === "Callout")
        output.push("**" + (attr("title") || attr("type")) + "**", "")
      if (name === "Tab") output.push("**" + attr("value") + "**", "")
      if (/^\/?(Cards|Steps?|Callout|Tabs?|details|summary)$/.test(name)) {
        indent = Math.max(0, indent + (name.startsWith("/") ? -2 : 2))
        continue
      }
      if (
        [
          "VariableFinder",
          "ConfluenceDataFlowDiagram",
          "ConfluenceDataModelDiagram",
        ].includes(name)
      )
        continue
    }
    output.push(
      line.replace(
        /\]\((\/[^)\s]*|#[^)\s]+)\)/g,
        (_, link: string) => "](" + new URL(link, pageUrl).href + ")",
      ),
    )
  }
  return output.join("\n")
}
