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
  const history = "/changelog/2026-12-21"
  const timeline = await (await fetch(`${origin}/changelog`)).text()
  assert.match(timeline, /<details class="changelog-history"/)
  assert.ok(timeline.includes(`href="${history}"`))
  const retrospective = await (await fetch(`${origin}${history}`)).text()
  assert.match(retrospective, /Retrospective/)
  assert.match(retrospective, /Catch the rule you forgot to commit/)
  assert.doesNotMatch(retrospective, /<details class="changelog-history"/)
  const rss = await (await fetch(`${origin}/changelog/rss.xml`)).text()
  assert.equal(rss.split(`${history}</guid>`).length, 2)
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
  const index = await (await fetch(`${origin}/llms.txt`)).text()
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text()
  const addresses = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => match[1])
    .filter((url) => new URL(url).pathname.startsWith("/docs/"))
  assert.ok(addresses.length > 0)
  for (const url of addresses) assert.ok(index.includes(`${url}.mdx)`), url)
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
