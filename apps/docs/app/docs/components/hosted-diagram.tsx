"use client"

import { type ReactNode, useState } from "react"

import { DocsIcon, type DocsIconName } from "./docs-icon"

import "./hosted-diagram.css"

const views = [
  {
    id: "all",
    name: "All paths",
    ref: "How to read this",
    text: "A green line is a connection that we allow. An orange line ends at a cross, because that route does not exist. One limit stays: a sandbox can still look up DNS names.",
  },
  {
    id: "request",
    name: "A request",
    ref: "Your team → Cloudflare → app → data stores",
    text: "AWS opens the tunnel to Cloudflare, so the app needs no public address. The app checks who you are and which organization you ask for. Each store then returns only the Workspace data of that organization.",
  },
  {
    id: "chat",
    name: "Chat and extraction",
    ref: "Virtual machine → Agent Vault → listed hosts",
    text: "Agent Vault allows only the destinations of that session, and adds each credential outside the sandbox. Git goes straight out. A model call goes back to the proxy in the app, which removes the secrets that it finds before it calls the model. Amazon S3 holds the files that set up the session.",
  },
  {
    id: "index",
    name: "Code index",
    ref: "Virtual machine → its own files in Amazon S3",
    text: "Each run gets a virtual machine and signed URLs for its own input and result. It cannot reach the internet, so it cannot download a dependency.",
  },
] as const

type View = (typeof views)[number]["id"]

/** The routes that do not exist. */
const blocked = { app: "No public address", sandbox: "No internet route" }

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
  lines,
  anchor = "middle",
}: {
  p: Point
  title: string
  lines: string[]
  anchor?: "start" | "middle"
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

function Gate({ p, beside }: { p: Point; beside?: boolean }) {
  return (
    <g transform={at(p)} className="hosted-ink">
      <path d="M0-17 17 0 0 17-17 0Z" fill="#0e2f2c" />
      <path d="M-6 0l4 4 8-8" />
      <Label
        p={beside ? [30, -27] : [0, 38]}
        title="Cloudflare"
        lines={["TLS, firewall"]}
        anchor={beside ? "start" : "middle"}
      />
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
      <Label
        p={[0, 66]}
        title="ctxpipe app"
        lines={["Checks identity", "and organization"]}
      />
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
      <Label
        p={[0, 74]}
        title="Data stores"
        lines={["Only your organization"]}
      />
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
      <Label
        p={[0, 64]}
        title={chat ? "Chat, extraction" : "Code index"}
        lines={[chat ? "One VM per session" : "One VM per run"]}
      />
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
      <Label p={[0, 54]} title="Agent Vault" lines={["Adds credentials"]} />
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
      <Label p={[0, 53]} title="Amazon S3" lines={["Files of this run"]} />
    </g>
  )
}

/** Fades the drawing when the selected view does not use it. */
function Part({
  view,
  shownIn,
  children,
}: {
  view: View
  shownIn: View[]
  children: ReactNode
}) {
  return (
    <g opacity={view === "all" || shownIn.includes(view) ? 1 : 0.22}>
      {children}
    </g>
  )
}

function Service({
  p: [x, y],
  icon,
  title,
  line,
}: {
  p: Point
  icon: DocsIconName
  title: string
  line: string
}) {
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

/** A way out through network address translation. */
function Exit({ p }: { p: Point }) {
  return (
    <path
      className="hosted-ink"
      transform={at(p)}
      d="M-6-6H6V6H-6Z"
      fill="#0e2f2c"
    />
  )
}

function Outside({
  view,
  git,
  models,
  connectors,
}: {
  view: View
  git: Point
  models: Point
  connectors: Point
}) {
  return (
    <>
      <Part view={view} shownIn={["request", "chat"]}>
        <Service p={git} icon="git" title="Git hosts" line="Your repos" />
        <Service p={models} icon="cloud" title="Models" line="Zero retention" />
      </Part>
      <Part view={view} shownIn={["request"]}>
        <Service
          p={connectors}
          icon="plug"
          title="Connectors"
          line="Your tools"
        />
      </Part>
    </>
  )
}

function Wide({ view }: { view: View }) {
  return (
    <svg className="hosted-wide" viewBox="0 0 720 516" aria-hidden key={view}>
      <path className="hosted-border" d="M168 0V112M168 154V516M552 0V516" />
      <Mono p={[0, 10]}>Your team</Mono>
      <Mono p={[184, 10]}>AWS us-west-2 · private network</Mono>
      <Mono p={[568, 10]}>Outside</Mono>

      <Part view={view} shownIn={["request"]}>
        <Trace d="M108 92H151" />
        <Trace d="M184 88H238M184 96H238" />
        <Trace d="M352 92H400" />
        <Trace warm d="M30 134V178Q30 188 40 188H158" />
        <Cross p={[168, 188]} />
        <Mono p={[158, 207]} warm anchor="end">
          {blocked.app}
        </Mono>
        <Trace d="M552 202H596M552 202C586 202 562 276 596 276" />
        <Team p={[54, 88]} />
        <Gate p={[168, 92]} />
        <Stores p={[450, 88]} />
      </Part>
      <Part view={view} shownIn={["request", "chat"]}>
        <Trace d="M319 190V202H552C586 202 562 128 596 128" />
        <Exit p={[552, 202]} />
        <App p={[295, 84]} />
      </Part>

      <Part view={view} shownIn={["chat"]}>
        <Trace d="M271 190V202H206Q196 202 196 212V266Q196 276 206 276H244" />
        <Trace d="M344 276H400" />
        <Trace d="M496 276H596" />
        <Exit p={[552, 276]} />
        <Trace d="M474 239V225Q474 215 464 215H305Q295 215 295 205V191" />
        <path className="hosted-ink" d="M291 195l4-5 4 5" />
        <Mono p={[466, 231]} anchor="end">
          Model proxy, tools
        </Mono>
        <Trace warm d="M336 300Q364 306 364 324V361" />
        <Sandbox p={[295, 276]} chat />
        <Vault p={[448, 276]} />
      </Part>
      <Part view={view} shownIn={["index"]}>
        <Trace d="M271 190V202H206Q196 202 196 212V412Q196 422 206 422H244" />
        <Trace d="M344 422H412" />
        <Trace warm d="M336 398Q364 392 364 378V361" />
        <Sandbox p={[295, 422]} />
        <Files p={[448, 422]} />
      </Part>
      <Part view={view} shownIn={["chat", "index"]}>
        <Trace warm d="M364 361Q364 371 374 371H542" />
        <Cross p={[552, 371]} />
        <Mono p={[540, 364]} warm anchor="end">
          {blocked.sandbox}
        </Mono>
      </Part>

      <Outside
        view={view}
        git={[604, 276]}
        models={[604, 128]}
        connectors={[604, 202]}
      />
    </svg>
  )
}

/** The same scene for a phone: the boundaries lie across the page. */
function Tall({ view }: { view: View }) {
  return (
    <svg className="hosted-tall" viewBox="0 0 340 892" aria-hidden key={view}>
      <path className="hosted-border" d="M0 146H340M0 744H340" />
      <Mono p={[0, 10]}>Your team</Mono>
      <Mono p={[340, 166]} anchor="end">
        AWS us-west-2 · private network
      </Mono>
      <Mono p={[0, 762]}>Outside</Mono>

      <Part view={view} shownIn={["request"]}>
        <Trace d="M80 104V129" />
        <Trace d="M76 163V210M84 163V210" />
        <Trace d="M136 238H206" />
        <Trace warm d="M136 60H280Q290 60 290 70V136" />
        <Cross p={[290, 146]} />
        <Mono p={[280, 50]} warm anchor="end">
          {blocked.app}
        </Mono>
        <Trace d="M332 774Q332 784 322 784H128M332 816V858Q332 868 322 868H128" />
        <Team p={[80, 64]} />
        <Gate p={[80, 146]} beside />
        <Stores p={[256, 238]} />
      </Part>
      <Part view={view} shownIn={["request", "chat"]}>
        <Trace d="M104 338V350H322Q332 350 332 360V816Q332 826 322 826H128" />
        <Exit p={[332, 744]} />
        <App p={[80, 230]} />
      </Part>

      <Part view={view} shownIn={["chat"]}>
        <Trace d="M56 338V350H20Q10 350 10 360V416Q10 426 20 426H30" />
        <Trace d="M130 426H206" />
        <Trace d="M304 426Q314 426 314 436V774Q314 784 304 784H128" />
        <Exit p={[314, 744]} />
        <Trace d="M282 389V374Q282 364 272 364H90Q80 364 80 354V339" />
        <path className="hosted-ink" d="M76 343l4-5 4 5" />
        <Mono p={[274, 381]} anchor="end">
          Model proxy, tools
        </Mono>
        <Trace warm d="M122 450Q152 456 152 474V522" />
        <Sandbox p={[80, 426]} chat />
        <Vault p={[256, 426]} />
      </Part>
      <Part view={view} shownIn={["index"]}>
        <Trace d="M56 338V350H20Q10 350 10 360V600Q10 610 20 610H30" />
        <Trace d="M130 610H220" />
        <Trace warm d="M122 586Q152 580 152 562V522" />
        <Sandbox p={[80, 610]} />
        <Files p={[256, 610]} />
      </Part>
      <Part view={view} shownIn={["chat", "index"]}>
        <Trace warm d="M152 522Q152 532 160 532" />
        <Cross p={[168, 532]} />
        <Mono p={[178, 536]} warm>
          {blocked.sandbox}
        </Mono>
      </Part>

      <Outside
        view={view}
        git={[4, 784]}
        models={[4, 826]}
        connectors={[4, 868]}
      />
    </svg>
  )
}

/**
 * The trust boundaries of hosted ctxpipe, in the style of the article figures
 * of the marketing site. The children are the caption and the Markdown form.
 */
export function HostedDiagram({ children }: { children: ReactNode }) {
  const [view, setView] = useState<(typeof views)[number]>(views[0])
  return (
    <figure className="hosted-diagram not-prose">
      <div className="hosted-plate">
        <h3>What can reach your data, and what cannot</h3>
        <fieldset className="hosted-views" aria-label="Paths">
          {views.map((option) => (
            <button
              type="button"
              key={option.id}
              aria-pressed={view === option}
              onClick={() => setView(option)}
            >
              {option.name}
            </button>
          ))}
        </fieldset>
        <div className="hosted-plot">
          <Wide view={view.id} />
          <Tall view={view.id} />
        </div>
        <div className="hosted-reading" aria-live="polite">
          <p className="hosted-mono">{view.ref}</p>
          <p>{view.text}</p>
        </div>
      </div>
      <figcaption>{children}</figcaption>
    </figure>
  )
}
