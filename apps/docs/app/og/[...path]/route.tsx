import { readFile } from "node:fs/promises"
import path from "node:path"

import { ImageResponse } from "next/og"

import { type SocialCard, socialCards } from "@/lib/social-cards"

// The build makes each image. A path that is not a page gets a 404.
export const dynamic = "force-static"
export const dynamicParams = false

interface Context {
  params: Promise<{ path: string[] }>
}

export function generateStaticParams() {
  return socialCards.map((card) => ({
    path: `${card.path}.png`.slice(1).split("/"),
  }))
}

// The image needs TTF files, and next/font has only WOFF2. knip cannot see this path, so knip.json names the package.
const fonts = path.join(process.cwd(), "node_modules/geist/dist/fonts")
const font = (file: string) => readFile(path.join(fonts, file))

export async function GET(_: Request, { params }: Context) {
  const address = `/${(await params).path.join("/")}`
  const card = socialCards.find((each) => `${each.path}.png` === address)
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
      width: 1200,
      height: 630,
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
  path: address,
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
          {`docs.ctxpipe.ai${address}`}
        </div>
      </div>
    </div>
  )
}
