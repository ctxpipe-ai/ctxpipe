import type { ReactNode } from "react"

import { DocsIcon, type DocsIconName } from "./docs-icon"

import "./hosted-diagram.css"

function DiagramNode({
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
          <DiagramNode icon="terminal" title="Your team">
            Browsers and MCP clients
          </DiagramNode>
          {right}
          <DiagramNode icon="shield" title="Cloudflare" control>
            HTTPS and firewall rules
          </DiagramNode>
        </div>
        <div className="hosted-down">Tunnel, opened from inside AWS</div>
        <div className="hosted-grid hosted-aws">
          <p>
            <b>AWS us-west-2</b> Private network
          </p>
          <DiagramNode icon="server" title="ctxpipe app" control>
            Checks identity and organization
          </DiagramNode>
          {right}
          <DiagramNode icon="database" title="Data stores">
            Each one filters by organization
          </DiagramNode>
          <div className="hosted-down hosted-start">One for each run</div>
          <div className="hosted-grid hosted-sandboxes">
            <p>
              <b>Sandboxes</b> No internet route
            </p>
            <DiagramNode icon="code" title="Code index">
              Reads a repository copy
            </DiagramNode>
            {right}
            <DiagramNode icon="database" title="Amazon S3">
              Signed URLs for the files of that run
            </DiagramNode>
            <DiagramNode icon="chat" title="Chat and extraction">
              Runs an agent
            </DiagramNode>
            {right}
            <DiagramNode icon="shield" title="Agent Vault" control>
              Allows listed destinations and adds credentials
            </DiagramNode>
          </div>
        </div>
        <div className="hosted-down">Outbound only</div>
        <div className="hosted-outside">
          <DiagramNode icon="git" title="Git hosts">
            Your repositories
          </DiagramNode>
          <DiagramNode icon="plug" title="Connectors">
            Tools that you connect
          </DiagramNode>
          <DiagramNode icon="cloud" title="Models">
            Zero data retention
          </DiagramNode>
        </div>
      </div>
      <figcaption>{children}</figcaption>
    </figure>
  )
}
