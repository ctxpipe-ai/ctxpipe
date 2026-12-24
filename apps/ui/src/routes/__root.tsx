import HyperDX from "@hyperdx/browser"
import { TanStackDevtools } from "@tanstack/react-devtools"
import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  HeadContent,
  Scripts,
} from "@tanstack/react-router"
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools"
import type { ReactNode } from "react"
import { Toaster } from "sonner"

import { Button } from "@/components/ui/Button"
import { getConfluenceForgeRuntimeConfig } from "@/lib/confluenceForgeRuntimeConfig"
import { getHyperDxDocumentContext } from "@/lib/hyperdxRuntimeConfig"
import { Providers } from "@/providers"
import { useHyperDxScreenError } from "@/providers/HyperDxProvider"
import type { RouterContext } from "@/router"

import appCss from "../styles.css?url"

export const Route = createRootRouteWithContext<RouterContext>()({
  // Client navigations keep the document identity. `router.invalidate()` still
  // enters the loader; the client half returns undefined and the previous data stays.
  shouldReload: false,
  loader: async ({ location }) => {
    const hyperdx = await getHyperDxDocumentContext(location.pathname)
    return {
      hyperdxRuntimeConfig: hyperdx?.config ?? { enabled: false },
      hyperdxIdentity: hyperdx?.identity ?? null,
      confluenceForgeRuntimeConfig: getConfluenceForgeRuntimeConfig(),
    }
  },
  onCatch: (error) => {
    HyperDX.recordException(error)
  },
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      { title: "ctxpipe | The Context Layer for AI Agents" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      {
        rel: "preload",
        href: "/fonts/Geist-Variable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      {
        rel: "preload",
        href: "/fonts/GeistPixel-Square.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
    ],
  }),
  shellComponent: RootDocument,
  errorComponent: RootErrorComponent,
  notFoundComponent: RootNotFoundComponent,
})

function RootNotFoundComponent() {
  useHyperDxScreenError("not_found")
  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-6 py-16">
        <p className="type-body text-muted-foreground">Not Found</p>
      </div>
    </main>
  )
}

function RootErrorComponent({ reset }: ErrorComponentProps) {
  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-6 py-16">
        <p className="type-body text-muted-foreground">Something went wrong</p>
        <Button
          variant="secondary"
          className="mt-related"
          onPress={() => reset()}
        >
          Try again
        </Button>
      </div>
    </main>
  )
}

function RootDocument({ children }: { children: ReactNode }) {
  const loaderData = Route.useLoaderData()
  const hyperdxRuntimeConfig = loaderData?.hyperdxRuntimeConfig ?? {
    enabled: false,
  }
  const hyperdxIdentity = loaderData?.hyperdxIdentity ?? null
  const confluenceForgeRuntimeConfig =
    loaderData?.confluenceForgeRuntimeConfig ?? {
      installUrlFallback: null,
    }
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body>
        <Providers
          hyperdxRuntimeConfig={hyperdxRuntimeConfig}
          hyperdxIdentity={hyperdxIdentity}
          confluenceForgeRuntimeConfig={confluenceForgeRuntimeConfig}
        >
          {children}
        </Providers>
        <TanStackDevtools
          config={{
            position: "bottom-right",
          }}
          plugins={[
            {
              name: "Tanstack Router",
              render: <TanStackRouterDevtoolsPanel />,
            },
          ]}
        />
        {/*
         * A top layer: an open modal hides the page from screen readers
         * (React Aria `ariaHideOutside`), but not this element. A toast that
         * an action in a modal shows is then announced.
         */}
        <div data-react-aria-top-layer="true">
          <Toaster richColors position="top-center" />
        </div>
        <Scripts />
      </body>
    </html>
  )
}
