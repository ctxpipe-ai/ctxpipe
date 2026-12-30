import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { test } from "node:test"

import next from "next"

// Static page generation does not exercise the search route.
test("the production docs expose search results and readable agent guides", async (t) => {
  const app = next({ dev: false })
  t.after(() => app.close())
  await app.prepare()
  const server = createServer(app.getRequestHandler()).listen(0, "127.0.0.1")
  t.after(() => server.close())
  await once(server, "listening")
  const origin = `http://127.0.0.1:${server.address().port}`
  // An entry shows its plain text and its kinds, each in its own style.
  const release = await (await fetch(`${origin}/changelog/2026-12-24`)).text()
  assert.match(release, /<div class="prose changelog-text"><p>/)
  assert.match(release, /<section class="changelog-section">/)
  // A visitor can see pages outside the current group before any click.
  for (const [entry, link] of [
    ["/docs/getting-started", "/docs/local-memory/capture"],
    ["/docs/self-hosting", "/docs/self-hosting/deployment/aws"],
  ]) {
    const html = await (await fetch(`${origin}${entry}`)).text()
    const sidebar = html.match(
      /<aside\b[^>]*id="nd-sidebar"[^>]*>.*?<\/aside>/s,
    )?.[0]
    assert.ok(
      sidebar?.includes(`href="${link}"`),
      `Missing ${link} in the sidebar on ${entry}`,
    )
  }
  for (const [term, path] of [
    ["CVE", "/docs/resources/security"],
    ["digest", "/docs/local-memory/capture"],
    ["AWS", "/docs/self-hosting/deployment/aws"],
    ["agentPoolSize", "/docs/self-hosting/deployment/aws-reference"],
  ]) {
    const response = await fetch(`${origin}/api/search?query=${term}`)
    assert.equal(response.status, 200)
    const hits = await response.json()
    assert.ok(
      hits.some((hit) => hit.url === path),
      term,
    )
  }
  const security = await (
    await fetch(`${origin}/docs/resources/security.mdx`)
  ).text()
  assert.match(security, /Sandboxes have no internet route/)
  assert.doesNotMatch(security, /<\/?HostedDiagram\b/)
  const index = await (await fetch(`${origin}/llms.txt`)).text()
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text()
  const addresses = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => match[1])
    .filter((url) => new URL(url).pathname.startsWith("/docs/"))
  assert.ok(addresses.length > 0)
  for (const url of addresses) assert.ok(index.includes(`${url}.mdx)`), url)
  // Each page has a preview image of its own, and the build makes it.
  const pages = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => new URL(match[1]).pathname,
  )
  const images = await Promise.all(
    pages.map(async (path) => {
      const html = await (await fetch(origin + path)).text()
      const image = html.match(
        /<meta property="og:image" content="([^"]+)"/,
      )?.[1]
      assert.ok(image, `No preview image on ${path}`)
      assert.match(
        html,
        /<meta name="twitter:card" content="summary_large_image"/,
        path,
      )
      const file = await fetch(origin + new URL(image).pathname)
      assert.equal(file.headers.get("content-type"), "image/png", image)
      const bytes = Buffer.from(await file.arrayBuffer())
      // The width and the height are in the first chunk of a PNG file.
      assert.deepEqual(
        [bytes.readUInt32BE(16), bytes.readUInt32BE(20)],
        [1200, 630],
      )
      return image
    }),
  )
  assert.equal(new Set(images).size, pages.length)
  assert.equal((await fetch(`${origin}/og/docs/no-page.png`)).status, 404)
  // Cloudflare caches robots.txt, so it must not get the one-year default of a static route.
  const robots = await fetch(`${origin}/robots.txt`)
  assert.equal(
    robots.headers.get("cache-control"),
    "public, max-age=0, must-revalidate",
  )
  // A crawler with a group of its own ignores the `*` group, so each group needs the full rules.
  const groups = (await robots.text())
    .split("\n\n")
    .filter((block) => block.startsWith("User-Agent:"))
  assert.equal(groups.length, 2)
  for (const group of groups)
    assert.ok(group.endsWith("\nAllow: /\nDisallow: /api/"), group)
  const config = await (
    await fetch(`${origin}/docs/self-hosting/configuration.mdx`)
  ).text()
  const docker = await (
    await fetch(`${origin}/docs/self-hosting/deployment/docker.mdx`)
  ).text()
  const required = [...docker.matchAll(/^([A-Z][A-Z_]+)=/gm)].map(
    (match) => match[1],
  )
  assert.ok(required.includes("AUTH_SECRET"))
  for (const name of [...required, "CODESEARCH_DATA_TOKEN"]) {
    assert.ok(
      config.split("\n").some((line) => line.startsWith(`| \`${name}\``)),
      name,
    )
  }
  // The accessible name must refer to the heading even if it contains inline code.
  const aws = await (
    await fetch(`${origin}/docs/self-hosting/deployment/aws-operations`)
  ).text()
  const headings = [...aws.matchAll(/<h2\b[^>]* id="([^"]+)"/g)]
  assert.ok(headings.some(([, id]) => id.includes("how-to-choose-size")))
  for (const [, id] of headings) {
    assert.ok(aws.includes(`aria-labelledby="copy-${id} ${id}"`), id)
  }
  const article = await fetch(`${origin}/docs/mcp/mcp-docs.mdx`)
  assert.ok(article.headers.get("content-type")?.startsWith("text/markdown"))
  const text = await article.text()
  assert.match(text, /npx ctxpipe init --base-url/)
  assert.match(text, /https:\/\/docs\.ctxpipe\.ai\/docs\/self-hosting\/mcp/)
  assert.doesNotMatch(text, /<(?:Tabs?|Cards?|details|summary)\b/)
})
