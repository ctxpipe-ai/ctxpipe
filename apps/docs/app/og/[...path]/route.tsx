import { readFile } from "node:fs/promises"
import path from "node:path"

import { findPath } from "fumadocs-core/page-tree"
import { ImageResponse } from "next/og"

import { changelogEntries, formatChangelogDate } from "@/lib/changelog"
import { socialImageSize } from "@/lib/social-image"
import { docsOrigin, source } from "@/lib/source"

// The build makes each image. A path that is not a page gets a 404.
export const dynamic = "force-static"
export const dynamicParams = false

interface SocialCard {
  /** The path of the page, for example `/docs/mcp/api-keys`. */
  url: string
  /** Where the page is, for example `["Self-host", "Deploy"]`. */
  section: string[]
  title: string
  description?: string
}

/** The first sidebar folder of a page and the nearest one: the line has room for two names. */
function sectionOf(url: string) {
  const nodes = findPath(
    source.pageTree.children,
    (node) => node.type === "page" && node.url === url,
  )
  const folders = (nodes ?? []).filter((node) => node.type === "folder")
  return [...new Set([folders.at(0), folders.at(-1)])].map((folder) =>
    // Each folder of these docs has a plain text name (`meta.json`).
    String(folder?.name ?? ""),
  )
}

function socialCards(): SocialCard[] {
  return [
    ...source.getPages().map(({ url, data }) => ({
      url,
      section: sectionOf(url),
      title: data.title,
      description: data.description,
    })),
    {
      url: "/changelog",
      section: ["What shipped"],
      title: "Changelog",
      description: "What shipped in ctxpipe, week by week.",
    },
    ...changelogEntries.map((entry) => ({
      url: entry.url,
      section: ["Changelog", formatChangelogDate(entry)],
      title: entry.title,
      description: entry.summary,
    })),
  ]
}

export function generateStaticParams() {
  return socialCards().map((card) => ({
    path: `${card.url}.png`.slice(1).split("/"),
  }))
}

// The image needs TTF files, and next/font has only WOFF2. knip cannot see this path, so knip.json names the package.
const font = (file: string) =>
  readFile(path.join(process.cwd(), "node_modules/geist/dist/fonts", file))

export async function GET(
  _: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const address = `/${(await params).path.join("/")}`
  const card = socialCards().find((each) => `${each.url}.png` === address)
  if (!card) return new Response(null, { status: 404 })

  const [regular, medium, mono, logo] = await Promise.all([
    font("geist-sans/Geist-Regular.ttf"),
    font("geist-sans/Geist-Medium.ttf"),
    font("geist-mono/GeistMono-Regular.ttf"),
    readFile(path.join(process.cwd(), "public/ctx_.svg"), "base64"),
  ])
  return new ImageResponse(
    <Card {...card} logo={`data:image/svg+xml;base64,${logo}`} />,
    {
      ...socialImageSize,
      fonts: [
        { name: "Geist", data: regular, weight: 400 },
        { name: "Geist", data: medium, weight: 500 },
        { name: "Geist Mono", data: mono, weight: 400 },
      ],
      // The default of one year would keep the old image after a page gets a new title.
      headers: { "Cache-Control": "public, max-age=86400" },
    },
  )
}

const accent = "#40e0d0"

/** The look of the social cards of www.ctxpipe.ai. */
function Card({
  url,
  section,
  title,
  description,
  logo,
}: SocialCard & { logo: string }) {
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        padding: 30,
        backgroundColor: "#050606",
        fontFamily: "Geist",
      }}
    >
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          padding: "54px 60px 48px",
          border: "1px solid #1d4640",
          backgroundImage:
            "radial-gradient(ellipse at 45% 0%, #12302c, #070909 60%)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <img src={logo} width={101} height={58} alt="" />
          <div
            style={{
              fontFamily: "Geist Mono",
              fontSize: 24,
              letterSpacing: 3,
              color: "#8d9694",
            }}
          >
            DOCS
          </div>
        </div>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
          }}
        >
          <div
            style={{
              fontFamily: "Geist Mono",
              fontSize: 24,
              letterSpacing: 3,
              color: accent,
            }}
          >
            {section.join(" / ").toUpperCase()}
          </div>
          <div
            style={{
              marginTop: 20,
              fontSize: title.length > 28 ? 64 : 80,
              fontWeight: 500,
              lineHeight: 1.08,
              letterSpacing: -2.5,
              textWrap: "balance",
              color: "#f2f5f4",
            }}
          >
            {title}
          </div>
          {description && (
            <div
              style={{
                display: "block",
                marginTop: 24,
                fontSize: 30,
                lineHeight: 1.4,
                color: "#a3acaa",
                lineClamp: 2,
              }}
            >
              {description}
            </div>
          )}
        </div>
        <div
          style={{
            fontFamily: "Geist Mono",
            fontSize: 22,
            color: accent,
          }}
        >
          {new URL(docsOrigin).host + url}
        </div>
      </div>
    </div>
  )
}
