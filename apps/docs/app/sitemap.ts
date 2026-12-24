import type { MetadataRoute } from "next"

import { changelogEntries } from "@/lib/changelog"
import { docsOrigin, source } from "@/lib/source"

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    ...source.getPages().map((page) => ({ url: `${docsOrigin}${page.url}` })),
    ...(changelogEntries.length > 0
      ? [
          { url: `${docsOrigin}/changelog` },
          ...changelogEntries.map((entry) => ({
            url: `${docsOrigin}${entry.url}`,
            lastModified: entry.isoDate,
          })),
        ]
      : []),
  ]
}
