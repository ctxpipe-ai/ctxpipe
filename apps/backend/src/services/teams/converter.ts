import {
  NodeHtmlMarkdown,
  type TranslatorConfigObject,
} from "node-html-markdown"

import {
  type TeamsSourceScope,
  teamsChannelKey,
} from "../../domain/workspace-sources/providers/teams.js"
import { teamsMessageHref } from "../../domain/workspaces/mirror-units.js"
import { gitBlobSha } from "../connectors/assets.js"
import { safeHref, withoutEmailAddresses } from "../connectors/customer-text.js"
import {
  cutMirrorText,
  imageNotCopied,
  mirrorFrontMatter,
  withoutPrivateUrls,
  withoutSignatures,
} from "../connectors/mirror-text.js"
import type { TeamsMessage } from "./client.js"
import {
  isPlainText,
  ownMarkdown,
  ownTargets,
  visibleText,
} from "./own-markdown.js"

/**
 * The folder of a channel. It has only ids, so a team or a channel with a new
 * name moves nothing.
 */
export function teamsChannelRoot(teamId: string, channelId: string): string {
  const key = teamsChannelKey(channelId)
  if (!key) throw new Error("This is not the id of a Teams channel")
  return `teams/${teamId}/channels/${key}/`
}

export const teamsChannelRoots = ({ teams }: TeamsSourceScope): string[] =>
  teams.flatMap((team) =>
    team.channels.map((channel) => teamsChannelRoot(team.id, channel.id)),
  )

/** The folder of a thread. The id of a message is its time in milliseconds. */
export const teamsThreadRoot = (channelRoot: string, rootId: string) =>
  `${channelRoot}threads/${new Date(Number(rootId)).toISOString().slice(0, 10)}-${rootId}/`

/** True for a URL with a credential, or with the address of a person. */
function isPrivateUrl(url: string): boolean {
  const href = teamsMessageHref(url.replace(/^http:/i, "https:"))
  if (!safeHref(href, "credential-links")) return true
  // The id of a channel is not an address, and no other `@` is in such a URL.
  const text = href.replaceAll("%40thread.", "")
  let decoded = text
  try {
    decoded = decodeURIComponent(text)
  } catch {
    // Not an encoded URL.
  }
  return (
    withoutEmailAddresses(decoded) !== decoded ||
    // The OneDrive of a person: `/personal/robin_example_com/`.
    /\.sharepoint\.com\/(?:.*\/)?personal\/[^/]*_/i.test(decoded)
  )
}

const withoutSecrets = (text: string) =>
  withoutEmailAddresses(
    withoutSignatures(
      withoutPrivateUrls(
        // The id of a channel in a link looks like an email address.
        text.replace(/https?:\/\/[^\s<>"()]+/gi, teamsMessageHref),
        isPrivateUrl,
      ),
    ),
  )

const oneLine = (text: string) =>
  withoutSecrets(text.replace(/\s+/g, " ").trim())

/** `<` and `>` as text, so that no HTML can form. */
const HTML_SIGNS: Array<[RegExp, string]> = [
  [/</g, "&lt;"],
  [/>/g, "&gt;"],
]

/** One line that a person typed, as text inside a line of Markdown. */
const label = (text: string) =>
  HTML_SIGNS.reduce(
    (result, [sign, entity]) => result.replace(sign, entity),
    oneLine(text).replace(/[\\[\]`]/g, "\\$&"),
  )

/** A value of the front matter. A viewer can show it as Markdown. */
const metadataText = (text: string) => {
  const line = oneLine(text)
  return isPlainText(line) ? line : line.replace(/[[\]<>`]/g, " ").trim()
}

const linkTarget = (url: string) =>
  isPrivateUrl(url) ? null : safeHref(teamsMessageHref(url), "credential-links")

/** The image `src` values that a message shows, each one time. */
export function teamsImageSources(message: TeamsMessage): string[] {
  const sources = new Set<string>()
  messageMarkdown(message, (src) => {
    sources.add(src)
    return null
  })
  return [...sources]
}

/** The id of an image that Teams holds, from its `src`, or null. */
export const teamsHostedContentId = (src: string): string | null =>
  /^https:\/\/graph\.microsoft\.com\/[^?#]*\/hostedContents\/([\w=+-]{1,2000})\/\$value$/.exec(
    src,
  )?.[1] ?? null

/** A stable name for the image of a message. */
export const teamsAssetKey = (messageId: string, src: string) =>
  gitBlobSha(
    Buffer.from(`${messageId}:${teamsHostedContentId(src) ?? src}`),
  ).slice(0, 16)

const codeBlock = (code: string) => {
  const text = code.trim()
  const longest = Math.max(
    2,
    ...[...text.matchAll(/`+/g)].map((run) => run[0].length),
  )
  const fence = "`".repeat(longest + 1)
  return `\n\n${fence}\n${text}\n${fence}\n\n`
}

const escapedHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\r?\n/g, "<br>")

/**
 * The text of a message as Markdown. `imageOf` gives the path of a copied
 * image, or null.
 */
function messageMarkdown(
  message: TeamsMessage,
  imageOf: (src: string) => string | null,
): string {
  const content = message.body?.content ?? ""
  const own = ownTargets()
  /** `<pre>` or a code block of Teams. Its text cannot end the block. */
  const block = ({ node }: { node: object }) => ({
    content: codeBlock(
      // The parser of the library keeps each line break here.
      "structuredText" in node ? String(node.structuredText) : "",
    ),
    recurse: false,
  })
  const inline: TranslatorConfigObject = {
    img: ({ node }) => {
      const path = imageOf(node.getAttribute("src") ?? "")
      const alt = label(node.getAttribute("alt") ?? "")
      return {
        content: path ? `![${alt}](${own.add(path)})` : imageNotCopied(alt),
        recurse: false,
      }
    },
    a: ({ node, visitor }) => {
      const href = linkTarget(node.getAttribute("href") ?? "")
      if (!href) return {}
      // A `!` directly before a link makes an image of it.
      const space = visitor.result.text.endsWith("!") ? " " : ""
      return { prefix: `${space}[`, postfix: `](${own.add(href)})` }
    },
    // The elements of Teams: a mention, a sign, and a file or a card.
    at: { prefix: "@" },
    emoji: ({ node }) => ({
      content: label(node.getAttribute("alt") ?? ""),
      recurse: false,
    }),
    attachment: { ignore: true },
  }
  const translator = new NodeHtmlMarkdown(
    {
      bulletMarker: "-",
      codeBlockStyle: "fenced",
      emDelimiter: "*",
      textReplace: [...HTML_SIGNS],
    },
    {
      ...inline,
      codeblock: block,
      pre: block,
      code: {
        noEscape: true,
        spaceIfRepeatingChar: true,
        // One line, because a blank line ends the code.
        postprocess: ({ content: code }) => {
          const text = code.replace(/\s+/g, " ").trim()
          const runs = [...text.matchAll(/`+/g)].map((run) => run[0].length)
          const marks = "`".repeat(Math.max(0, ...runs) + 1)
          const pad = runs.length ? " " : ""
          return text && `${marks}${pad}${text}${pad}${marks}`
        },
      },
    },
  )
  // The library has its own rules for a table cell.
  for (const [element, config] of Object.entries(inline))
    translator.tableCellTranslators.set(element, config)
  const markdown = translator.translate(
    message.body?.contentType === "html" ? content : escapedHtml(content),
  )
  // The last step, because the markers of the redaction are text too.
  return ownMarkdown(withoutSecrets(markdown).trim(), own, withoutSecrets)
}

/**
 * The text of a message without its mentions: what a person asks the bot. A
 * model reads it, so it has no email address and no private URL.
 */
export const teamsMentionText = (message: TeamsMessage): string => {
  const content = (message.body?.content ?? "").replace(
    /<(at|emoji|attachment)\b[^>]*>.*?<\/\1>|<img\b[^>]*>/gis,
    " ",
  )
  const markdown = messageMarkdown(
    { ...message, body: { contentType: "html", ...message.body, content } },
    () => null,
  )
  return visibleText(markdown, oneLine)
}

/**
 * Whether a message still mentions the bot: a person can delete or change it
 * before the job reads it. The id of a mentioned bot is its app id, as in the
 * messages that it sends
 * (https://learn.microsoft.com/en-us/graph/api/resources/teamworkapplicationidentity).
 */
export const mentionsBot = (message: TeamsMessage, botId: string): boolean =>
  !message.deletedDateTime &&
  (message.mentions ?? []).some(
    ({ mentioned }) =>
      mentioned?.application?.id?.toLowerCase() === botId.toLowerCase(),
  )

/**
 * The files and the cards of a message. The permission of the app cannot read
 * a file, so a file is its name and its link (ADR-091).
 */
function attachmentLines(message: TeamsMessage): string[] {
  return (message.attachments ?? []).flatMap((attachment) => {
    if (attachment.contentType === "reference") {
      const name = label(attachment.name ?? "") || "File"
      const href = linkTarget(attachment.contentUrl ?? "")
      return [`- File, not copied: ${href ? `[${name}](${href})` : name}`]
    }
    // A quote can be from another thread.
    if (attachment.contentType === "messageReference")
      return ["- Quote of another message, not copied"]
    return ["- Card of an app, not copied"]
  })
}

export const teamsAuthor = (message: TeamsMessage): string =>
  oneLine(
    message.from?.user?.displayName ??
      message.from?.application?.displayName ??
      "",
  ) || "Unknown"

/** The file of a captured thread. */
export function teamsThreadFile(input: {
  root: string
  rootId: string
  team: string
  channel: string
  /** The first message, also when it is deleted. */
  first: TeamsMessage
  /** The messages to show, in the order of time. */
  messages: readonly TeamsMessage[]
  isCut: boolean
  capturedAt: string
  capturedBy: string
  imageOf: (message: TeamsMessage, src: string) => string | null
}): { path: string; content: string; isCut: boolean } {
  const { first, messages } = input
  const url = linkTarget(first.webUrl ?? "")
  const title =
    (first.deletedDateTime ? "" : oneLine(first.subject ?? "")) ||
    `Thread in ${oneLine(input.team)} / ${oneLine(input.channel)}`
  const section = (message: TeamsMessage) => {
    const text = messageMarkdown(message, (src) => input.imageOf(message, src))
    const files = attachmentLines(message)
    return [
      `### ${label(teamsAuthor(message))} · ${message.createdDateTime}`,
      text || (files.length ? "" : "_No text._"),
      files.join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n")
  }
  let body = ""
  for (const message of messages) {
    // The file is cut before this, so nobody waits for the other messages.
    if (body.length > 1_000_000) break
    body += `${body && "\n\n"}${section(message)}`
  }
  const text = cutMirrorText(body, {
    product: "Microsoft Teams",
    url: url ?? "",
  })
  const isCut = input.isCut || text !== body
  const rest = url
    ? `[See the whole thread in Microsoft Teams](${url}).`
    : "See the whole thread in Microsoft Teams."
  const parts = [
    `# ${label(title)}`,
    ...(isCut
      ? [`**This thread is not complete**, because it is very long. ${rest}`]
      : []),
    text,
  ]
  return {
    isCut,
    path: `${input.root}thread.md`,
    content: `${mirrorFrontMatter({
      source: "teams",
      type: "thread",
      id: input.rootId,
      url,
      title: metadataText(title),
      team: metadataText(input.team),
      channel: metadataText(input.channel),
      createdAt: first.createdDateTime,
      updatedAt: messages
        .map(
          (message) => message.lastModifiedDateTime ?? message.createdDateTime,
        )
        .sort()
        .at(-1),
      capturedAt: input.capturedAt,
      capturedBy: metadataText(input.capturedBy),
      messageCount: messages.length,
      isCut: isCut || null,
    })}\n\n${parts.join("\n\n")}\n`,
  }
}
