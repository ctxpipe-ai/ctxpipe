# UI conventions

Rules for `apps/ui` that its [AGENTS.md](../AGENTS.md), [DESIGN.md](../DESIGN.md) and the react and product-ui skills do not hold.

## Better Auth UI (apps/ui)
- **Rule:** Public `/` stays light; auth and account pages are under `/.auth/*`; org settings are under `/$organizationSlug/organization/$organizationView`; use the `@daveyplate/better-auth-ui` containers. They show the social providers from the backend config, so a new provider needs no UI change.

## UI icons and favicon
- **Rule:** Icon files in `apps/ui/public/icons` are URL-safe lowercase kebab-case with a `-<width>x<height>` suffix before the extension. The favicon is `apps/ui/public/favicon.ico`; `manifest.json` refers to it and to the `icons/...` PNGs. If `sips` cannot make the `.ico`, generate it from the 512 PNG with Python Pillow, with sizes 16/24/32/48/64.

## TanStack devtools only in dev: devtools() in vite.config and gate the component on import.meta.env.DEV
- **Rule:** keep `devtools()` in `vite.config.ts` (strips from prod); gate `<TanStackDevtools />` in routes with `import.meta.env.DEV`

## UI component file organization
- **Rule:** one component per file unless trivial sub-component colocated in same file

## Authenticated org pages render inside AppShell; /.auth pages render outside it
- **Rule:** authenticated org/settings inside `AppShell` (two-column flex; SideNav + main); unauthenticated `/.auth/*` outside shell

## Do not expose internal state or storage keys as component props for tests or stories
- **Rule:** do not expose internal state/persistence (e.g. localStorage keys) as public props for testing/story convenience; drive variations via interaction/wrappers

## Browser telemetry goes through the same-origin /.otel proxy with runtime env on the UI server; never rebuild the UI image for it
- **Rule:** Self-hosters set runtime env on the UI server and do not rebuild the UI image for telemetry. Config is resolved in the root route loader. The browser posts only to same-origin `/.otel`. The UI server holds the collector URL and ingest key. See ADR-038 (supersedes ADR-017).
- **Date:** 2026-09-26
- **Source:** PR-343: Amplitude replaced by HyperDX RUM

## GitHub install leads to a Workspace destination
- **Rule:** The GitHub App install grants **access** only. After install, tell the user the connection is complete, then offer: create a Workspace, add repositories to an existing one (listed), or close the wizard. Do **not** explain that the connection is organization-wide or that repositories are linked per Workspace, and do not show an org-wide ingest picker. Repositories are linked from Workspace Settings. The repository picker list (`GithubRepoPickerList`) is a nested `max-h-96` scroller with `useVirtualizer`, not RAC `GridList`; selection is a `Set` of GitHub ids, and a toggle must not rebuild it from the visible slice. Verify large lists with Storybook and MSW, not with a database or GitHub seed script.
- **Date:** 2026-08-22
- **Source:** repo-page-ux (2026-08-13); user correction (GitHub workspace destination, candidate `ba616391f38e94cf`)

## Connect GitHub is one step
- **Rule:** Connect GitHub is one flow. The popup opens the App install. If the user's linked GitHub account does not show access to the installation, the opener goes to GitHub's App authorization (one time, no account link), and the backend callback attaches the installation (CTX-1429). Do not add a second ctxpipe page that asks the user to connect or link GitHub. Proof of installation access is not the login link: a GitHub account that is the sign-in of another ctxpipe user can still connect GitHub.
- **Date:** 2026-10-19
- **Source:** user correction after a PR 280 retest (the single step from `f52640644` was removed in `767082725` and restored); revised 2026-11-20 for the one-time App authorization (CTX-1429)

## Workspace add is + from GitHub, uniqueness only
- **Rule:** Creating a Workspace is click **+** → pick a GitHub repo → go. The only extra check is whether a Workspace already uses that repo as its workspace repository (return the existing row). Do **not** auto-create Workspaces from Linear/Notion/Confluence/Slack dests at runtime. Existing dest Workspaces are a one-shot SQL migrate. Do not add sourcing-repo, unbind-first, or identity-FK special cases to that flow.
- **Date:** 2026-08-20
- **Source:** user correction (git-backed workspaces add flow)

## The required story tag is not live GitHub or sandbox proof
- **Rule:** Tagged Storybook `required` plays are the required deterministic UI journey ([ADR-045](../../../.ai/memory/decisions/ADR-045-required-recovery-ci.md)). They are not live GitHub App publish proof and not sandbox provider proof ([ADR-048](../../../.ai/memory/decisions/ADR-048-native-postgres-sandbox-ownership.md)).
- **Date:** 2026-09-11
- **Source:** Gate 6 leftover after deleting docs/plans recovery ledgers

## The UI is reached through the backend proxy, which rewrites Host
- **Rule:** Browsers load the app from the backend origin; the backend proxies SPA and `/.otel` routes to `UI_PROXY_URL`, so inside `apps/ui` server handlers `request.url`/`Host` is the internal UI host, not the public origin. Any origin, CSRF, redirect, or absolute-URL logic in `apps/ui` must derive the public origin from the forwarded host/proto the backend proxy sets (or from the backend's configured public URL), and must be tested with a proxied request (internal Host + public Origin), not only with Origin == Host.
- **Date:** 2026-09-25
- **Source:** PR-343 `/.otel` same-origin check rejected every browser telemetry post on pr-343 (403) after deploy
