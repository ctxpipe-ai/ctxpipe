# Docs (`apps/docs`) – agent instructions

When working in **`apps/docs`**, follow these instructions in addition to the root [AGENTS.md](../../AGENTS.md).

- **Stack**: Fumadocs on **Next.js 15** (`fumadocs-ui` / `fumadocs-core` / `fumadocs-mdx`). MDX content lives under [`content/docs/`](content/docs/); app routes under [`app/`](app/).
- **Local dev**: From the **repo root**, run **`pnpm dev:docs`** (or `pnpm --filter @ctxpipe/docs dev`). Serves on **http://localhost:3003**. Root **`pnpm dev`** does **not** start docs.
- **Site layout**: App is at the site root (`/`); Fumadocs base path for doc URLs remains **`/docs`**. Deploys to **docs.ctxpipe.ai**. Each `main` build copies the image (`apps/docs/Dockerfile`) to the production ECR. The factory's `machines/docs` stack runs it on AWS behind a Cloudflare tunnel, as it runs the app. The server listens on port 3003.
- **Vercel status**: The Vercel deploys are deleted. A "Vercel" status on a PR or a commit is left over; it is not in the merge gate. Do not investigate it.
- **Product name**: In text, write the product name as "ctxpipe". Use "ctx|" only in the logo.
- **Analytics cookies**: [`lib/consent.ts`](lib/consent.ts) and the banner in [`docs-footer.tsx`](app/docs/components/docs-footer.tsx) follow https://www.ctxpipe.ai. The cookie `ctxpipe_consent`, the list of countries and the words of the banner must be the same on both sites. The code of that site is in a different repository. If you change one of them here, say in the pull request that the website needs the same change.
- **Content edits**: Prefer updating MDX under `content/docs/` (and colocated `meta.json` nav). Keep redirects in [`next.config.ts`](next.config.ts) when renaming public doc paths.
- **Language**: Use US English in customer-facing prose (`organization`, `authorize`, `centralize`). Preserve provider UI labels, API fields, URLs, and code identifiers exactly.
- **Do not** treat this app as the product UI — that is [`apps/ui`](../ui/).
- When you write a page of a connector, follow "Connector product vs self-host docs" in [connectors.md](../backend/docs/connectors.md).
- When you write or move a guide, follow [Writing guides](WRITING-GUIDES.md).
