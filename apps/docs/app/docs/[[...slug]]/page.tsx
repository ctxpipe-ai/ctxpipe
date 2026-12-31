import type { TOCItemType } from "fumadocs-core/toc"
import { Callout } from "fumadocs-ui/components/callout"
import {
  ImageZoom,
  type ImageZoomProps,
} from "fumadocs-ui/components/image-zoom"
import { Tabs, Tab } from "fumadocs-ui/components/tabs"
import { PageTOCPopoverItems } from "fumadocs-ui/layouts/docs/page"
import defaultMdxComponents from "fumadocs-ui/mdx"
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/page"
import type { Metadata } from "next"
import { notFound, redirect } from "next/navigation"
import type { ComponentProps, ComponentType } from "react"

import { socialImage } from "@/lib/social-image"
import { source } from "@/lib/source"

import { ConfluenceDataFlowDiagram } from "../components/confluence-data-flow-diagram"
import { ConfluenceDataModelDiagram } from "../components/confluence-data-model-diagram"
import { Card, Cards } from "../components/docs-card"
import { DocsCopyMarkdown } from "../components/docs-copy-markdown"
import { ImageSlot } from "../components/docs-image-slot"
import { DocsOutline } from "../components/docs-navigation"
import { VariableFinder } from "../components/docs-reference"
import { Step, Steps } from "../components/docs-steps"
import { HostedDiagram } from "../components/hosted-diagram"

function ZoomableImage({ alt = "", ...props }: ComponentProps<"img">) {
  return (
    <ImageZoom {...({ ...props, alt } as ImageZoomProps)}>
      <img {...props} alt={alt} />
    </ImageZoom>
  )
}

/** MDX pages from fumadocs-mdx; loader output is typed as base `PageData` without `body`/`toc`. */
type DocPageData = {
  title: string
  description?: string
  /** MDX default export - props typing is provided by the MDX compiler, not base `PageData`. */
  body: ComponentType<{ components?: Record<string, ComponentType<unknown>> }>
  toc: TOCItemType[]
  full?: boolean
  next?: string
  outline?: "sections"
}

interface Props {
  params: Promise<{ slug?: string[] }>
}

function docSlugs(slug: string[] | undefined): string[] {
  // Optional catch-all: Next may omit `slug` or pass `null` in some runtimes.
  // `getPage(null)` bypasses the default param and throws on `.join`.
  return Array.isArray(slug) ? slug : []
}

function withSectionCopy(markdownUrl: string, sections: TOCItemType[]) {
  // Fumadocs builds each outline fragment from the generated heading ID.
  // Keep the original ID, including for headings with inline code.
  const numbers = new Map(
    sections.map((item, index) => [item.url.slice(1), index + 1]),
  )
  return function SectionHeading(props: ComponentProps<"h2">) {
    const id = props.id
    const number = id && numbers.get(id)
    if (!id || !number) throw new Error(`Missing section ID in ${markdownUrl}`)
    return (
      <div className="docs-section-title">
        <defaultMdxComponents.h2 {...props} />
        <DocsCopyMarkdown markdownUrl={markdownUrl} section={{ id, number }} />
      </div>
    )
  }
}

export default async function Page({ params }: Props) {
  const { slug } = await params
  const normalizedSlug = docSlugs(slug)
  if (normalizedSlug.length === 0) redirect("/docs/getting-started")

  const page = source.getPage(normalizedSlug)
  if (!page) notFound()

  const data = page.data as DocPageData
  const markdownUrl = `${page.url}.mdx`
  const MDX = data.body
  const outlineLimit = 15
  const sectionCopyThreshold = 10
  const sections = data.toc.filter((item) => item.depth === 2)
  const toc =
    data.outline === "sections" || data.toc.length >= outlineLimit
      ? sections
      : data.toc
  const next = data.next ? source.getPageByHref(data.next)?.page : undefined
  if (data.next && !next) throw new Error(`Unknown next page ${data.next}`)

  return (
    <DocsPage
      toc={toc}
      full={data.full}
      tableOfContentPopover={{
        component: (
          <DocsOutline>
            <PageTOCPopoverItems />
          </DocsOutline>
        ),
      }}
      footer={
        next && data.next
          ? { items: { next: { url: data.next, name: next.data.title } } }
          : undefined
      }
    >
      <DocsTitle>{data.title}</DocsTitle>
      <DocsDescription>{data.description}</DocsDescription>
      <div className="docs-tools">
        <DocsCopyMarkdown markdownUrl={markdownUrl} />
      </div>
      <DocsBody>
        <MDX
          components={
            {
              ...defaultMdxComponents,
              h2:
                data.toc.length >= sectionCopyThreshold
                  ? withSectionCopy(markdownUrl, sections)
                  : defaultMdxComponents.h2,
              Tabs,
              Tab,
              VariableFinder,
              Card,
              Cards,
              Callout,
              ConfluenceDataFlowDiagram,
              ConfluenceDataModelDiagram,
              HostedDiagram,
              Step,
              Steps,
              ImageSlot,
              img: ZoomableImage,
            } as Record<string, ComponentType<unknown>>
          }
        />
      </DocsBody>
    </DocsPage>
  )
}

export async function generateStaticParams() {
  return source.generateParams()
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const normalizedSlug = docSlugs(slug)
  const page = source.getPage(
    normalizedSlug.length === 0 ? ["getting-started"] : normalizedSlug,
  )
  if (!page) notFound()

  const data = page.data as DocPageData
  const title = `${data.title} - ctxpipe docs`
  return {
    title,
    description: data.description,
    alternates: {
      canonical: page.url,
      types: { "text/markdown": `${page.url}.mdx` },
    },
    openGraph: {
      type: "article",
      url: page.url,
      siteName: "ctxpipe docs",
      title,
      description: data.description,
      images: [socialImage(page.url, title)],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description: data.description,
    },
  }
}
