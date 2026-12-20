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
  const origin = "http://127.0.0.1:" + server.address().port
  for (const [term, path] of [
    ["AWS", "/docs/self-hosting/deployment/aws"],
    ["sandboxHost", "/docs/self-hosting/deployment/aws-reference"],
  ]) {
    const response = await fetch(origin + "/api/search?query=" + term)
    assert.equal(response.status, 200)
    const hits = await response.json()
    assert.ok(
      hits.some((hit) => hit.url === path),
      term,
    )
  }
  const index = await (await fetch(origin + "/llms.txt")).text()
  const sitemap = await (await fetch(origin + "/sitemap.xml")).text()
  const addresses = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => match[1])
    .filter((url) => new URL(url).pathname.startsWith("/docs/"))
  assert.ok(addresses.length > 0)
  for (const url of addresses) assert.ok(index.includes(url + ".mdx)"), url)
  const article = await fetch(origin + "/docs/mcp/mcp-docs.mdx")
  assert.ok(article.headers.get("content-type")?.startsWith("text/markdown"))
  const text = await article.text()
  assert.match(text, /npx ctxpipe init --base-url/)
  assert.match(text, /https:\/\/docs\.ctxpipe\.ai\/docs\/self-hosting\/mcp/)
  assert.doesNotMatch(text, /<(?:Tabs?|Cards?|details|summary)\b/)
})
