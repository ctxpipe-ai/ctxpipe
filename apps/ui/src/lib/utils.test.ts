import { describe, expect, it } from "vitest"

import { cn, tv } from "@/lib/utils"

describe("the merge of the house utilities", () => {
  it("keeps one of a text role and a text size", () => {
    expect(cn("type-body", "text-xs")).toBe("text-xs")
    expect(cn("text-sm", "type-label")).toBe("type-label")
    expect(cn("type-heading", "type-title")).toBe("type-title")
  })

  it("keeps a text role with a text color", () => {
    expect(cn("type-body", "text-muted-foreground")).toBe(
      "type-body text-muted-foreground",
    )
  })

  it("merges the spacing tokens with the spacing scale", () => {
    expect(cn("gap-1", "gap-pair")).toBe("gap-pair")
    expect(cn("px-5 pt-5", "pt-related")).toBe("px-5 pt-related")
  })

  it("keeps one cap trim", () => {
    expect(cn("trim-cap", "trim-none")).toBe("trim-none")
  })

  it("uses the same merge in tailwind-variants", () => {
    const label = tv({ base: "text-sm font-medium" })
    expect(label({ className: "type-label" })).toBe("font-medium type-label")
  })
})
