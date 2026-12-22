# UI conventions

Rules for `apps/ui` that its [AGENTS.md](../AGENTS.md) does not hold.

## Better Auth UI (apps/ui)
- **Rule:** Public `/` stays light; auth and account pages are under `/.auth/*`; org settings are under `/$organizationSlug/organization/$organizationView`; use the `@daveyplate/better-auth-ui` containers. They show the social providers from the backend config, so a new provider needs no UI change.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

## UI icons and favicon
- **Rule:** Icon files in `apps/ui/public/icons` are URL-safe lowercase kebab-case with a `-<width>x<height>` suffix before the extension. The favicon is `apps/ui/public/favicon.ico`; `manifest.json` refers to it and to the `icons/...` PNGs. If `sips` cannot make the `.ico`, generate it from the 512 PNG with Python Pillow, with sizes 16/24/32/48/64.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

## TanStack devtools only in dev: devtools() in vite.config and gate the component on import.meta.env.DEV
- **Rule:** keep `devtools()` in `vite.config.ts` (strips from prod); gate `<TanStackDevtools />` in routes with `import.meta.env.DEV`
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## UI component file organization
- **Rule:** one component per file unless trivial sub-component colocated in same file
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Use @tabler/icons-react for UI icons, not lucide-react
- **Rule:** use `@tabler/icons-react` (not lucide-react); map Tabler `Icon*` names semantically from prior Lucide glyphs; keep size/class/ARIA props
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Authenticated org pages render inside AppShell; /.auth pages render outside it
- **Rule:** authenticated org/settings inside `AppShell` (two-column flex; SideNav + main); unauthenticated `/.auth/*` outside shell
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Do not expose internal state or storage keys as component props for tests or stories
- **Rule:** do not expose internal state/persistence (e.g. localStorage keys) as public props for testing/story convenience; drive variations via interaction/wrappers
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## In host dev the UI runs under Turbo; read warnings in the Vite terminal, no Compose UI service
- **Rule:** during host dev, UI runs under Turbo; rely on the Vite terminal for warnings (no separate Compose UI service)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## React data fetching (apps/ui):
- **Rule:** Do **not** use `useEffect` for **data loading**. In general prefer **`useQuery`** from **TanStack Query** — especially when fetching from an **API or server**. In **rare** cases (e.g. configuration read directly from the **UI server runtime**), a **TanStack Router route loader** (optionally with **`createServerFn`**) is acceptable. `useEffect` is still for **non–data-loading** browser work (e.g. third-party SDK `init`, DOM subscriptions).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Browser telemetry goes through the same-origin /.otel proxy with runtime env on the UI server; never rebuild the UI image for it
- **Rule:** Self-hosters set runtime env on the UI server and do not rebuild the UI image for telemetry. Config is resolved in the root route loader. The browser posts only to same-origin `/.otel`. The UI server holds the collector URL and ingest key. See ADR-038 (supersedes ADR-017).
- **Category:** convention
- **Date:** 2026-09-26
- **Source:** PR-343: Amplitude replaced by HyperDX RUM

## GitHub install leads to a Workspace destination
- **Rule:** The GitHub App install grants **access** only. After install, tell the user the connection is complete, then offer: create a Workspace, add repositories to an existing one (listed), or close the wizard. Do **not** explain that the connection is organization-wide or that repositories are linked per Workspace, and do not show an org-wide ingest picker. Repositories are linked from Workspace Settings. The repository picker list (`GithubRepoPickerList`) is a nested `max-h-96` scroller with `useVirtualizer`, not RAC `GridList`; selection is a `Set` of GitHub ids, and a toggle must not rebuild it from the visible slice. Verify large lists with Storybook and MSW, not with a database or GitHub seed script.
- **Category:** product
- **Date:** 2026-08-22
- **Source:** repo-page-ux (2026-08-13); user correction (GitHub workspace destination, candidate `ba616391f38e94cf`)

## Connect GitHub is one step
- **Rule:** Connect GitHub is one flow. The popup opens the App install. If the user's linked GitHub account does not show access to the installation, the opener goes to GitHub's App authorization (one time, no account link), and the backend callback attaches the installation (CTX-1429). Do not add a second ctxpipe page that asks the user to connect or link GitHub. Proof of installation access is not the login link: a GitHub account that is the sign-in of another ctxpipe user can still connect GitHub.
- **Category:** product
- **Date:** 2026-10-19
- **Source:** user correction after a PR 280 retest (the single step from `f52640644` was removed in `767082725` and restored); revised 2026-11-20 for the one-time App authorization (CTX-1429)

## Product UI skills vs marketing frontend-design
- **Rule:** Do not install Anthropic `frontend-design` (or similar marketing taste skills) as always-on for `apps/ui`. Use first-party [product-ui](../../../.agents/skills/product-ui/SKILL.md) + [DESIGN.md](../DESIGN.md). Do not paste copyrighted book prose or figures (including Refactoring UI) into skills or the repo; encode tactics as house yes/no rules in our own words.
- **Category:** convention
- **Date:** 2026-08-15
- **Source:** ui-design-skills research / product-ui skill

## Scope shared UI class helpers
- **Rule:** when iterating on one region of a surface (footer vs list, one panel vs another), do **not** put hover/focus/outline experiments on shared class helpers that restyle siblings. Keep shared layout tokens shared; keep region-only treatments on region helpers.
- **Category:** convention
- **Date:** 2026-08-18
- **Source:** SideNav polish session (generalized)

## Focus and hover rings
- **Rule:** The keyboard focus ring is `outline-2` / `outline-offset-1` / `outline-teal-400/60`, with `focus-visible:relative focus-visible:z-10` so it is above neighbors. Tokens: [`apps/ui/src/lib/focus-styles.ts`](../src/lib/focus-styles.ts) (`focusVisibleClassName`, `focusVisibleRingClassName`, RAC `focusRing`). Do not use `outline-none` where you need a ring: it sets `outline-style: none`, so later outline color utilities paint nothing. Use `outline-solid outline-0` (or a transparent width that is always on) and change only the color on `hover` / `focus-visible`; an outline that appears only on hover flashes a bright default ring. Soft hover washes stay separate and must survive the focus style. At edges, trade padding for equal margin so the ring stays in the viewport; do not let a parent `overflow-hidden` clip rings (clip labels locally). A nested focusable has the same radius as the painted hit target. A resize splitter has no focus box: it uses the same line as hover, and arrow keys move it.
- **Category:** pattern
- **Date:** 2026-08-18
- **Source:** SideNav polish session (generalized; two entries)

## Workspace add is + from GitHub, uniqueness only
- **Rule:** Creating a Workspace is click **+** → pick a GitHub repo → go. The only extra check is whether a Workspace already uses that repo as its workspace repository (return the existing row). Do **not** auto-create Workspaces from Linear/Notion/Confluence/Slack dests at runtime. Existing dest Workspaces are a one-shot SQL migrate. Do not add sourcing-repo, unbind-first, or identity-FK special cases to that flow.
- **Category:** product
- **Date:** 2026-08-20
- **Source:** user correction (git-backed workspaces add flow)

## Region loading is a skeleton; process loading is the teal bar
- **Rule:** A wait whose populated UI is a list, tree, thread, or pane uses `Skeleton` / `SkeletonRow` that matches those rows — not `"Loading…"` and not a centered spinner. Long jobs or unknown structure (hydrate, OAuth wait, discovery) use `InlineLoader`. Button mutations use `isPending`. In-progress status on a known entity is a pulse-dot plus the word. Every fetch surface ships a `Loading` (or `Checking` / `Hydrating`) story with `delay("infinite")`.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** skeleton loading backfill (Operate UI audit)

## Product HTTP goes through the UI API gateway
- **Rule:** Every product HTTP call in `apps/ui` goes through `apiFetch` / `readApiJson` (`apps/ui/src/lib/api-result.ts`). Bare `fetch` + `if (!res.ok) throw` is a bug. Hono clients (`getApiClient`, `client`) and `auth-ssr` use `apiFetch`. `readApiJson` treats listed `emptyOn` statuses (409/404 only where that is already the contract) as data; every other `!ok` is `ApiError` with `status`. QueryClient default `retry` is `retryQuery`: at most one retry, only for `status === 0` or `>= 500` — never 4xx. Every `refetchInterval` uses `pollWhileOk` (or equivalent: stop on error). Loaders/`beforeLoad` may `await` only queries required to choose the route; landing-region warmup only when that region can succeed. The backend UI proxy aborts at 15s and returns 504. No env flag for these timeouts.
- **Category:** convention
- **Date:** 2026-08-22
- **Source:** workspace document-path 502 (files/tree 409 retried on SSR; connectors status 500 polled)

## Prefer named Tailwind utilities over arbitrary values
- **Rule:** Use the Tailwind scale (`tracking-tighter`, `p-2`, `text-sm`, `gap-3`). Write `tracking-[-0.5px]`, `text-[15px]`, or `p-[13px]` only when no named token is close.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user correction (Workspaces nav label tracking)

## The required story tag is not live GitHub or sandbox proof
- **Rule:** Tagged Storybook `required` plays are the required deterministic UI journey ([ADR-045](../../../.ai/memory/decisions/ADR-045-required-recovery-ci.md)). They are not live GitHub App publish proof and not sandbox provider proof ([ADR-048](../../../.ai/memory/decisions/ADR-048-native-postgres-sandbox-ownership.md)).
- **Category:** convention
- **Date:** 2026-09-11
- **Source:** Gate 6 leftover after deleting docs/plans recovery ledgers

## The UI is reached through the backend proxy, which rewrites Host
- **Rule:** Browsers load the app from the backend origin; the backend proxies SPA and `/.otel` routes to `UI_PROXY_URL`, so inside `apps/ui` server handlers `request.url`/`Host` is the internal UI host, not the public origin. Any origin, CSRF, redirect, or absolute-URL logic in `apps/ui` must derive the public origin from the forwarded host/proto the backend proxy sets (or from the backend's configured public URL), and must be tested with a proxied request (internal Host + public Origin), not only with Origin == Host.
- **Category:** convention
- **Date:** 2026-09-25
- **Source:** PR-343 `/.otel` same-origin check rejected every browser telemetry post on pr-343 (403) after deploy
