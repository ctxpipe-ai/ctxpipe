import {
  defineCollections,
  defineConfig,
  defineDocs,
  frontmatterSchema,
} from "fumadocs-mdx/config"
import { z } from "zod"

import { rehypeChangelogSections } from "./lib/rehype-changelog-sections"
import { remarkAwsQuestions } from "./lib/remark-aws-questions"

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    // Keeps `draft` (and other keys) in the page data. `draft: true` keeps a
    // page off the site (lib/source.ts).
    schema: frontmatterSchema.loose(),
    // For getText("processed"): the Markdown copies and llms-full.txt.
    postprocess: { includeProcessedMarkdown: true },
  },
})

/**
 * One file per weekly entry, named after its date. `draft: true` keeps an
 * entry off the production site, the feed, the sitemap and llms.txt
 * (lib/changelog.ts).
 */
export const changelog = defineCollections({
  type: "doc",
  dir: "content/changelog",
  schema: z.object({
    title: z.string(),
    // YAML reads an unquoted 2026-12-10 as a Date.
    date: z.coerce.date(),
    summary: z.string(),
    edition: z.enum(["weekly", "retrospective", "major"]).default("weekly"),
    image: z.string().optional(),
    draft: z.boolean().default(false),
  }),
})

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [remarkAwsQuestions],
    // The search route reads this export from each compiled page.
    valueToExport: ["structuredData"],
    rehypeCodeOptions: {
      themes: {
        light: "github-light",
        dark: "github-dark-dimmed",
      },
    },
    // It changes only the files under content/changelog.
    rehypePlugins: (plugins) => [...plugins, rehypeChangelogSections],
  },
})
