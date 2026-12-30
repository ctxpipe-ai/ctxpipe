import { docsOrigin } from "@/lib/source"

export const revalidate = false

/** A route, not Next's `robots.ts`: that one cannot write the comments that point an agent to llms.txt. */
export function GET() {
  const rules = ["Allow: /", "Disallow: /api/"]
  // The same AI crawlers as https://www.ctxpipe.ai/robots.txt. Keep the lists the same.
  const aiCrawlers = [
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-SearchBot",
    "Claude-User",
    "PerplexityBot",
    "Perplexity-User",
    "Google-Extended",
    "Applebot-Extended",
    "Amazonbot",
    "Amzn-SearchBot",
    "Amzn-User",
    "meta-externalagent",
    "meta-webindexer",
    "meta-externalfetcher",
    "MistralAI-Training",
    "MistralAI-Index",
    "MistralAI-User",
    "DuckAssistBot",
    "CCBot",
  ]
  const text = [
    `# Docs index for agents: ${docsOrigin}/llms.txt`,
    `# All docs in one file: ${docsOrigin}/llms-full.txt`,
    "",
    "User-Agent: *",
    ...rules,
    "",
    ...aiCrawlers.map((agent) => `User-Agent: ${agent}`),
    ...rules,
    "",
    `Sitemap: ${docsOrigin}/sitemap.xml`,
    "",
  ].join("\n")

  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // Cloudflare caches robots.txt at the edge. The default of a static route would keep it there for a year.
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  })
}
