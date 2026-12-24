import { describe, expect, it } from "vitest"

import { scrubOtlpJsonText } from "./otelBrowserScrub"

describe("scrubOtlpJsonText", () => {
  it("scrubs a long run of url-encoded @ signs in linear time", () => {
    // An unauthenticated client controls the request path and the relay body.
    // A regex that backtracks on `%40` would stall the UI server for minutes.
    const started = performance.now()
    const parsed = scrubOtlpJsonText(
      JSON.stringify({
        body: `${"%40".repeat(5_500)} ${"a%40".repeat(4_000)}`,
      }),
    ) as { body: string }
    expect(performance.now() - started).toBeLessThan(500)
    expect(parsed.body).not.toContain("%40")
  })

  it("drops empty identity attributes and keeps the rest", () => {
    const parsed = scrubOtlpJsonText(
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    attributes: [
                      { key: "enduser.id", value: { stringValue: "" } },
                      { key: "ctxpipe.org.id", value: { stringValue: "" } },
                      { key: "ctxpipe.org.slug", value: { stringValue: "" } },
                      { key: "enduser.id", value: { stringValue: "user_1" } },
                      { key: "ctxpipe.org.id", value: { intValue: "0" } },
                      { key: "note", value: { stringValue: "" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ attributes: Array<{ key: string }> }>
        }>
      }>
    }
    expect(
      parsed.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes.map(
        (attribute) => attribute.key,
      ),
    ).toEqual(["enduser.id", "ctxpipe.org.id", "note"])
  })
})
