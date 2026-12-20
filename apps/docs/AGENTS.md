# Docs (`apps/docs`) – agent instructions

When working in **`apps/docs`**, follow these instructions in addition to the root [AGENTS.md](../../AGENTS.md).

- **Stack**: Fumadocs on **Next.js 15** (`fumadocs-ui` / `fumadocs-core` / `fumadocs-mdx`). MDX content lives under [`content/docs/`](content/docs/); app routes under [`app/`](app/).
- **Local dev**: From the **repo root**, run **`pnpm dev:docs`** (or `pnpm --filter @ctxpipe/docs dev`). Serves on **http://localhost:3003**. Root **`pnpm dev`** does **not** start docs.
- **Site layout**: App is at the site root (`/`); Fumadocs base path for doc URLs remains **`/docs`**. Deploys to **docs.ctxpipe.ai**. Each `main` build copies the image (`apps/docs/Dockerfile`) to the production ECR. The factory's `machines/docs` stack runs it on AWS behind a Cloudflare tunnel, as it runs the app. The server listens on port 3003.
- **Vercel status**: The Vercel deploys are deleted. A "Vercel" status on a PR or a commit is left over; it is not in the merge gate. Do not investigate it.
- **Product name**: In text, write the product name as "ctxpipe". Use "ctx|" only in the logo.
- **Content edits**: Prefer updating MDX under `content/docs/` (and colocated `meta.json` nav). Keep redirects in [`next.config.ts`](next.config.ts) when renaming public doc paths.
- **Language**: Use US English in customer-facing prose (`organization`, `authorize`, `centralize`). Preserve provider UI labels, API fields, URLs, and code identifiers exactly.
- **Do not** treat this app as the product UI — that is [`apps/ui`](../ui/).

## Add a guide

- Put a quickstart or task in the reader's section. State the result and prerequisites first. Use Steps for actions in order. Use `<Steps numbered>` if the headings already have numbers in their text. End with a check and a link to recovery. For troubleshooting, use the exact symptom, a diagnostic, a remedy and a retest.
- Give each requirement one reference page. Link to that page from setup. Pair user and operator connector guides in both directions. Use cards for choices, tabs for alternatives and a callout for a limit before the affected step. Keep shared requirements outside tabs. Give each Tab a value that matches its label.
- Set the order in the folder's `meta.json`. The folder ID selects the sidebar. A title can change without a route change. Use `outline: sections` for an outline of level two headings. Use `next: "/docs/..."` if the reader needs a different task after this page.
- Keep heading IDs when you move content. Check old links, the phone layout and the Markdown output at the page URL with `.mdx` appended. If you add an MDX block, give it a plain Markdown form in `lib/source.ts`. The docs build checks search and agent access on the production server.
