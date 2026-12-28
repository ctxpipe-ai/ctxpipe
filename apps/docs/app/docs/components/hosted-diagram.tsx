"use client"

import { type ReactNode, useState } from "react"

import { DocsIcon, type DocsIconName } from "./docs-icon"

import "./hosted-diagram.css"

const views = [
  {
    name: "All paths",
    ref: "How to read this",
    text: "A green line is a connection that we allow. An orange line ends at a cross, because that route does not exist. One limit stays: a sandbox can still look up DNS names.",
  },
  {
    name: "A request",
    ref: "Your team → Cloudflare → app → data stores",
    text: "AWS opens the tunnel to Cloudflare, so the app needs no public address. The app checks who you are and which organization you ask for. Each store then returns only the Workspace data of that organization.",
  },
  {
    name: "Chat and extraction",
    ref: "Virtual machine → Agent Vault → listed hosts",
    text: "Each session gets a virtual machine of its own. Agent Vault compares each destination with the list of that session, and adds the credential on the way out. The credential never enters the sandbox.",
  },
  {
    name: "Code index",
    ref: "Virtual machine → its own files in Amazon S3",
    text: "Each run gets a virtual machine and signed URLs for its own input and result. It cannot reach the internet, so it cannot download a dependency.",
  },
]

type Point = [x: number, y: number]

const at = ([x, y]: Point) => `translate(${x} ${y})`

/** A path that draws itself when the reader selects a view. */
function Trace({ d, warm }: { d: string; warm?: boolean }) {
  return (
    <path
      className={warm ? "hosted-trace hosted-warm" : "hosted-trace"}
      pathLength={1}
      d={d}
    />
  )
}

function Cross({ p }: { p: Point }) {
  return (
    <path className="hosted-warm" transform={at(p)} d="M-5-5 5 5M5-5-5 5" />
  )
}

function Label({
  p: [x, y],
  title,
  lines = [],
  anchor = "middle",
}: {
  p: Point
  title: string
  lines?: string[]
  anchor?: "start" | "middle" | "end"
}) {
  return (
    <text x={x} y={y} textAnchor={anchor}>
      {title}
      {lines.map((line, i) => (
        <tspan key={line} x={x} y={y + 16 + i * 14}>
          {line}
        </tspan>
      ))}
    </text>
  )
}

function Mono({
  p: [x, y],
  warm,
  anchor,
  children,
}: {
  p: Point
  warm?: boolean
  anchor?: "end"
  children: string
}) {
  return (
    <text
      className={warm ? "hosted-mono hosted-warm-text" : "hosted-mono"}
      x={x}
      y={y}
      textAnchor={anchor}
    >
      {children}
    </text>
  )
}

/** A browser window behind the terminal of an MCP client. */
function Team({ p }: { p: Point }) {
  return (
    <g transform={at(p)} className="hosted-neutral">
      <path d="M-28-36H50V22H-28ZM-28-24H50M-22-30H-8" fill="#0a1111" />
      <path d="M-50-20H30V38H-50ZM-50-8H30" fill="#0b1615" />
      <path d="M-44-14H-30" strokeDasharray="2.5 3" strokeWidth="2.5" />
      <path d="M-41 3l6 5-6 5" className="hosted-ink" />
      <path d="M-30 14H-20M-41 25H-6M0 25H14" className="hosted-ink" />
    </g>
  )
}

function Gate({ p }: { p: Point }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      <path d="M0-17 17 0 0 17-17 0Z" fill="#0e2f2c" />
      <path d="M-6 0l4 4 8-8" />
    </g>
  )
}

/** The stack that stands for ctxpipe in the articles of the site. */
function App({ p }: { p: Point }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      {[18, 9, 0].map((y) => (
        <g key={y} transform={`translate(0 ${y})`}>
          <path d="M-54 0V4L0 29 54 4V0" fill="#14403c" />
          <path d="M-54 0 0-25 54 0 0 25Z" fill="#0b201f" />
        </g>
      ))}
      <path d="M-31-1-4-14M-23 4l37-17M-14 8 6-1" strokeWidth="2" />
      <path d="M3 10 17 3l9 4-14 7Z" fill="var(--ink)" />
    </g>
  )
}

/** Three stores with the same grid. Only the tile of one organization is lit. */
function Stores({ p }: { p: Point }) {
  const w = 46
  const h = 21
  const spot = (u: number, v: number) => `${(u - v) * w} ${(u + v - 1) * h}`
  const third = 1 / 3
  return (
    <g transform={at(p)}>
      {[32, 0, -32].map((y) => (
        <g key={y} transform={`translate(0 ${y})`} className="hosted-neutral">
          <path
            d={`M${-w} 0V4L0 ${h + 4} ${w} 4V0`}
            fill="#0f1c1b"
            stroke="#416462"
          />
          <path
            d={`M${-w} 0 0 ${-h} ${w} 0 0 ${h}Z`}
            fill="#0a1312"
            stroke="#6f908d"
          />
          {[third, 2 * third].map((t) => (
            <path
              key={t}
              stroke="#34504e"
              d={`M${spot(t, 0)}L${spot(t, 1)}M${spot(0, t)}L${spot(1, t)}`}
            />
          ))}
          <path
            className="hosted-ink"
            fill="var(--ink)"
            d={`M${spot(third, third)}L${spot(2 * third, third)} ${spot(2 * third, 2 * third)} ${spot(third, 2 * third)}Z`}
          />
        </g>
      ))}
    </g>
  )
}

/** One virtual machine in its cage. */
function Sandbox({ p, chat }: { p: Point; chat?: boolean }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      <path
        className="hosted-neutral"
        strokeDasharray="2 4"
        d="M0-49 47-25V25L0 49-47 25V-25Z"
      />
      <path d="M-34-17 0 0V36L-34 19Z" fill="#0b201f" />
      <path d="M34-17 0 0V36L34 19Z" fill="#14403c" />
      <path d="M0-34 34-17 0 0-34-17Z" fill="#0e2a28" />
      <g transform="matrix(1 .5 0 1 -34 -17)">
        <path d="M7 10l6 5-6 5M17 21h9" />
      </g>
      <g transform="matrix(1 -.5 0 1 0 0)">
        {chat ? (
          <path d="M7 9H27V23H16l-5 5V23H7ZM12 14H22M12 18H18" />
        ) : (
          <path d="M13 11 7 18l6 7M21 11l6 7-6 7" />
        )}
      </g>
    </g>
  )
}

/** The destinations of one session. All others are refused. */
function Vault({ p }: { p: Point }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      <path d="M-46-37H46V37H-46Z" fill="#0a1a19" />
      <path d="M-46-19H46" />
      <circle cx="-35" cy="-28" r="3.5" />
      <path d="M-31.5-28H-19M-23-28v4" />
      {["git", "models", "tools"].map((host, i) => (
        <g key={host} transform={`translate(0 ${-9 + i * 12})`}>
          <text className="hosted-mono hosted-host" x="-38" y="3.5">
            {host}
          </text>
          <path d="M28 0l3 3 6-6" />
        </g>
      ))}
      <text className="hosted-mono hosted-warm-text" x="-38" y="33">
        *
      </text>
      <path className="hosted-warm" d="M29 24l7 7M36 24l-7 7" />
    </g>
  )
}

/** The input and the result of one run. The seal is the signed URL. */
function Files({ p }: { p: Point }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      <path
        className="hosted-neutral"
        fill="#0b1312"
        d="M-14-38H18L30-26V22H-14Z"
      />
      <path d="M-28-28H4L16-16V34H-28ZM4-28V-16H16" fill="#0f2422" />
      <path d="M-20-15H-5M-20-5H8M-20 5H2" strokeWidth="2.4" />
      <circle cx="14" cy="28" r="9" fill="#0e2f2c" />
      <path d="M10 28l3 3 5-6" />
    </g>
  )
}

function Service({
  p,
  icon,
  title,
  line,
}: {
  p: Point
  icon: DocsIconName
  title: string
  line: string
}) {
  const [x, y] = p
  return (
    <g>
      <DocsIcon
        className="hosted-neutral"
        name={icon}
        x={x}
        y={y - 10}
        width={20}
        height={20}
      />
      <Label p={[x + 30, y - 2]} title={title} lines={[line]} anchor="start" />
    </g>
  )
}

/** Fades the parts that the selected view does not use. */
function Part({
  view,
  views: of,
  children,
}: {
  view: number
  views: number[]
  children: ReactNode
}) {
  return <g opacity={view === 0 || of.includes(view) ? 1 : 0.22}>{children}</g>
}

function Wide({ view }: { view: number }) {
  return (
    <svg className="hosted-wide" viewBox="0 0 720 516" aria-hidden key={view}>
      <path className="hosted-border" d="M168 0V112M168 154V516M552 0V516" />
      <Mono p={[0, 10]}>Your team</Mono>
      <Mono p={[184, 10]}>AWS us-west-2 · private network</Mono>
      <Mono p={[568, 10]}>Outside</Mono>

      <Part view={view} views={[1]}>
        <Trace d="M108 92H151" />
        <Trace d="M184 88H238M184 96H238" />
        <Trace d="M352 92H400" />
        <Trace warm d="M30 134V178Q30 188 40 188H158" />
        <Cross p={[168, 188]} />
        <Mono p={[158, 207]} warm anchor="end">
          No public address
        </Mono>
        <Team p={[54, 88]} />
        <Gate p={[168, 92]} />
        <Label p={[168, 130]} title="Cloudflare" lines={["TLS, firewall"]} />
        <App p={[295, 84]} />
        <Stores p={[450, 88]} />
        <Label
          p={[295, 150]}
          title="ctxpipe app"
          lines={["Checks identity", "and organization"]}
        />
        <Label
          p={[450, 162]}
          title="Data stores"
          lines={["Only your organization"]}
        />
        <Trace d="M295 190V204H462C520 204 500 276 552 276" />
      </Part>

      <Part view={view} views={[2]}>
        <Trace d="M295 190V204H206Q196 204 196 214V266Q196 276 206 276H244" />
        <Trace d="M344 276H400" />
        <Trace d="M496 276H552" />
        <Trace warm d="M336 300Q364 306 364 324V361" />
        <Sandbox p={[295, 276]} chat />
        <Vault p={[448, 276]} />
        <Label
          p={[295, 340]}
          title="Chat, extraction"
          lines={["One VM per session"]}
        />
        <Label
          p={[448, 330]}
          title="Agent Vault"
          lines={["Adds credentials"]}
        />
      </Part>
      <Part view={view} views={[3]}>
        <Trace d="M295 190V204H206Q196 204 196 214V412Q196 422 206 422H244" />
        <Trace d="M344 422H412" />
        <Trace warm d="M336 398Q364 392 364 378V361" />
        <Sandbox p={[295, 422]} />
        <Files p={[448, 422]} />
        <Label p={[295, 486]} title="Code index" lines={["One VM per run"]} />
        <Label p={[448, 474]} title="Amazon S3" lines={["Files of this run"]} />
      </Part>
      <Part view={view} views={[2, 3]}>
        <Trace warm d="M364 361Q364 371 374 371H542" />
        <Cross p={[552, 371]} />
        <Mono p={[540, 364]} warm anchor="end">
          No internet route
        </Mono>
      </Part>

      <Part view={view} views={[1, 2]}>
        <Trace d="M552 276C586 276 562 176 596 176M552 276H596" />
        <Service
          p={[604, 176]}
          icon="git"
          title="Git hosts"
          line="Your repos"
        />
        <Service
          p={[604, 276]}
          icon="cloud"
          title="Models"
          line="Zero retention"
        />
      </Part>
      <Part view={view} views={[1]}>
        <Trace d="M552 276C586 276 562 376 596 376" />
        <Service
          p={[604, 376]}
          icon="plug"
          title="Connectors"
          line="Your tools"
        />
      </Part>
      <Part view={view} views={[1, 2]}>
        <path className="hosted-ink" d="M546 270H558V282H546Z" fill="#0e2f2c" />
      </Part>
    </svg>
  )
}

/** The same scene for a phone: the boundaries lie across the page. */
function Tall({ view }: { view: number }) {
  return (
    <svg className="hosted-tall" viewBox="0 0 340 836" aria-hidden key={view}>
      <path className="hosted-border" d="M0 146H340M0 744H340" />
      <Mono p={[0, 10]}>Your team</Mono>
      <Mono p={[340, 166]} anchor="end">
        AWS us-west-2 · private network
      </Mono>
      <Mono p={[0, 762]}>Outside</Mono>

      <Part view={view} views={[1]}>
        <Trace d="M80 104V129" />
        <Trace d="M76 163V210M84 163V210" />
        <Trace d="M136 238H206" />
        <Trace warm d="M136 60H280Q290 60 290 70V136" />
        <Cross p={[290, 146]} />
        <Mono p={[280, 50]} warm anchor="end">
          No public address
        </Mono>
        <Team p={[80, 64]} />
        <Gate p={[80, 146]} />
        <Label
          p={[108, 119]}
          title="Cloudflare"
          lines={["TLS, firewall"]}
          anchor="start"
        />
        <App p={[80, 230]} />
        <Stores p={[256, 238]} />
        <Label
          p={[80, 298]}
          title="ctxpipe app"
          lines={["Checks identity", "and organization"]}
        />
        <Label
          p={[256, 312]}
          title="Data stores"
          lines={["Only your organization"]}
        />
        <Trace d="M80 338V352H318Q328 352 328 362V744" />
      </Part>

      <Part view={view} views={[2]}>
        <Trace d="M80 338V352H20Q10 352 10 362V416Q10 426 20 426H30" />
        <Trace d="M130 426H206" />
        <Trace d="M304 426H318Q328 426 328 436V744" />
        <Trace warm d="M122 450Q152 456 152 474V522" />
        <Sandbox p={[80, 426]} chat />
        <Vault p={[256, 426]} />
        <Label
          p={[80, 490]}
          title="Chat, extraction"
          lines={["One VM per session"]}
        />
        <Label
          p={[256, 480]}
          title="Agent Vault"
          lines={["Adds credentials"]}
        />
      </Part>
      <Part view={view} views={[3]}>
        <Trace d="M80 338V352H20Q10 352 10 362V600Q10 610 20 610H30" />
        <Trace d="M130 610H220" />
        <Trace warm d="M122 586Q152 580 152 562V522" />
        <Sandbox p={[80, 610]} />
        <Files p={[256, 610]} />
        <Label p={[80, 674]} title="Code index" lines={["One VM per run"]} />
        <Label p={[256, 664]} title="Amazon S3" lines={["Files of this run"]} />
      </Part>
      <Part view={view} views={[2, 3]}>
        <Trace warm d="M152 522Q152 532 162 532H176" />
        <Cross p={[186, 532]} />
        <Mono p={[200, 536]} warm>
          No internet route
        </Mono>
      </Part>

      <Part view={view} views={[1, 2]}>
        <Trace d="M328 744V764Q328 774 318 774H28Q18 774 18 784V792M142 774Q132 774 132 784V792" />
        <Service p={[8, 814]} icon="git" title="Git hosts" line="Your repos" />
        <Service
          p={[122, 814]}
          icon="cloud"
          title="Models"
          line="Zero retention"
        />
        <path className="hosted-ink" d="M322 738H334V750H322Z" fill="#0e2f2c" />
      </Part>
      <Part view={view} views={[1]}>
        <Trace d="M260 774Q250 774 250 784V792" />
        <Service
          p={[240, 814]}
          icon="plug"
          title="Connectors"
          line="Your tools"
        />
      </Part>
    </svg>
  )
}

/**
 * The trust boundaries of hosted ctxpipe, in the style of the article figures
 * of the marketing site. The children are the caption and the Markdown form.
 */
export function HostedDiagram({ children }: { children: ReactNode }) {
  const [view, setView] = useState(0)
  const { ref, text } = views[view] ?? views[0]
  return (
    <figure className="hosted-diagram not-prose">
      <div className="hosted-plate">
        <h3>What can reach your data, and what cannot</h3>
        <div className="hosted-views" role="group" aria-label="Paths">
          {views.map(({ name }, i) => (
            <button
              type="button"
              key={name}
              aria-pressed={view === i}
              onClick={() => setView(i)}
            >
              {name}
            </button>
          ))}
        </div>
        <div className="hosted-plot">
          <Wide view={view} />
          <Tall view={view} />
        </div>
        <div className="hosted-reading" aria-live="polite">
          <p className="hosted-mono">{ref}</p>
          <p>{text}</p>
        </div>
      </div>
      <figcaption>{children}</figcaption>
    </figure>
  )
}
