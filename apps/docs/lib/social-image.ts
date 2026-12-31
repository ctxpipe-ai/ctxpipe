/** The size of a preview image. Slack, X, and LinkedIn show the image with a link to a page. */
export const socialImageSize = { width: 1200, height: 630 }

/** The preview image of a page, for its Open Graph data. X reads the same image. `app/og` draws it. */
export function socialImage(path: string, title: string) {
  return {
    ...socialImageSize,
    url: `/og${path}.png`,
    type: "image/png",
    alt: title,
  }
}
