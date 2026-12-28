import type { ReactNode } from "react"

import { DocsIcon, type DocsIconName } from "./docs-icon"

import "./hosted-diagram.css"

function Node({
  icon,
  title,
  control,
  children,
}: {
  icon: DocsIconName
  title: string
  /** The node limits what passes through it. */
  control?: boolean
  children: ReactNode
}) {
  return (
    <div className={control ? "hosted-node hosted-control" : "hosted-node"}>
      <strong>
        <DocsIcon name={icon} />
        {title}
      </strong>
      <span>{children}</span>
    </div>
  )
}

const right = <i className="hosted-right" aria-hidden />

/** The trust boundaries of hosted ctxpipe. The children are the caption. */
export function HostedDiagram({ children }: { children: ReactNode }) {
  return (
    <figure className="hosted-diagram not-prose">
      <div className="hosted-map">
        <div className="hosted-grid">
          <Node icon="terminal" title="Your team">
            Browsers and MCP clients
          </Node>
          {right}
          <Node icon="shield" title="Cloudflare" control>
            HTTPS and firewall rules
          </Node>
        </div>
        <div className="hosted-down">Tunnel, opened from inside AWS</div>
        <div className="hosted-grid hosted-aws">
          <p>
            <b>AWS us-west-2</b> Private network
          </p>
          <Node icon="server" title="ctxpipe app" control>
            Checks identity and organization
          </Node>
          {right}
          <Node icon="database" title="Data stores">
            Each one filters by organization
          </Node>
          <div className="hosted-down hosted-start">One for each run</div>
          <div className="hosted-grid hosted-sandboxes">
            <p>
              <b>Sandboxes</b> No internet route
            </p>
            <Node icon="code" title="Code index">
              Reads a repository copy
            </Node>
            {right}
            <Node icon="database" title="Amazon S3">
              Signed URLs for the files of that run
            </Node>
            <Node icon="chat" title="Chat and extraction">
              Runs an agent
            </Node>
            {right}
            <Node icon="shield" title="Agent Vault" control>
              Allows listed destinations and adds credentials
            </Node>
          </div>
        </div>
        <div className="hosted-down">Outbound only</div>
        <div className="hosted-outside">
          <Node icon="git" title="Git hosts">
            Your repositories
          </Node>
          <Node icon="plug" title="Connectors">
            Tools that you connect
          </Node>
          <Node icon="cloud" title="Models">
            Zero data retention
          </Node>
        </div>
      </div>
      <figcaption>{children}</figcaption>
    </figure>
  )
}
