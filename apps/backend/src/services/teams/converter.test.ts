import { describe, expect, it } from "vitest"

import {
  mentionMessage,
  PLANS,
  ROOT,
  SHOP_TEAM,
  teamsMessage,
} from "../../test/teams.js"
import type { TeamsMessage } from "./client.js"
import {
  teamsChannelRoot,
  teamsHostedContentId,
  teamsImageSources,
  teamsMentionText,
  teamsThreadFile,
  teamsThreadRoot,
} from "./converter.js"

const at = "1796119300000"
const reply = (content: string, extra: Record<string, unknown> = {}) =>
  teamsMessage(at, content, extra) as unknown as TeamsMessage

function render(
  messages: TeamsMessage[],
  over: Partial<Parameters<typeof teamsThreadFile>[0]> = {},
) {
  return teamsThreadFile({
    root: teamsThreadRoot(teamsChannelRoot(SHOP_TEAM, PLANS), ROOT),
    rootId: ROOT,
    team: "Web Shop",
    channel: "Plans",
    first: teamsMessage(ROOT, "<p>First</p>", {
      subject: "Database choice",
    }) as unknown as TeamsMessage,
    messages,
    isCut: false,
    capturedAt: "2026-12-01T10:10:00.000Z",
    capturedBy: "Sam Park",
    imageOf: () => null,
    ...over,
  })
}

describe("teamsThreadFile", () => {
  it("writes the thread with its people, its times and its link", () => {
    const { path, content } = render([
      reply("<p>We keep <strong>Postgres</strong>.</p><ul><li>One</li></ul>"),
    ])
    expect(path).toBe(
      `teams/${SHOP_TEAM}/channels/shopPlans/threads/2026-12-01-${ROOT}/thread.md`,
    )
    expect(content).toContain("# Database choice")
    expect(content).toContain("### Sam Park · 2026-12-01T10:01:40.000Z")
    expect(content).toContain("We keep **Postgres**.")
    expect(content).toContain("- One")
    expect(content).toMatch(
      /^url: https:\/\/teams\.microsoft\.com\/l\/message\//m,
    )
    expect(content).toContain("source: teams")
    expect(content).toContain("capturedBy: Sam Park")
  })

  it("keeps mentions, signs, code and links", () => {
    const { content } = render([
      reply(
        '<p><at id="0">Kim Doe</at> ok <emoji alt="👍"></emoji> see <a href="https://github.com/acme/shop/pull/7">the change</a></p><codeblock class="Sql"><code>select 1;<br>select `x`;</code></codeblock>',
      ),
    ])
    expect(content).toContain("@Kim Doe ok 👍 see")
    expect(content).toContain(
      "[the change](https://github.com/acme/shop/pull/7)",
    )
    expect(content).toContain("```\nselect 1;\nselect `x`;\n```")
  })

  it("shows a plain text as text", () => {
    const { content } = render([
      reply("", {
        body: { contentType: "text", content: "a <b>c</b>\nnext" },
      }),
    ])
    expect(content).toContain("a &lt;b&gt;c&lt;/b&gt;")
    expect(content).toContain("next")
  })

  it("writes a file as its name and link, and no card or quote", () => {
    const { content } = render([
      reply('<p>See</p><attachment id="1"></attachment>', {
        attachments: [
          {
            contentType: "reference",
            contentUrl: "https://acme.sharepoint.com/sites/shop/plan.docx",
            name: "plan.docx",
          },
          {
            contentType: "messageReference",
            content: '{"messagePreview":"words of another thread"}',
          },
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: '{"text":"card words"}',
          },
        ],
      }),
    ])
    expect(content).toContain(
      "- File, not copied: [plan.docx](https://acme.sharepoint.com/sites/shop/plan.docx)",
    )
    expect(content).toContain("- Quote of another message, not copied")
    expect(content).toContain("- Card of an app, not copied")
    expect(content).not.toMatch(/another thread|card words/)
  })

  it("leaves out the signature of a URL that a space cuts in two", () => {
    const { content } = render([
      reply("<p>https://files.example.com/a?sv=1 &amp;sig=secret-3</p>"),
    ])
    expect(content).not.toContain("secret-3")
    expect(content).toContain("sig=removed")
  })

  it("holds no email address and no URL with a credential", () => {
    const { content } = render(
      [
        reply(
          '<p>Ask robin@example.com, see <a href="https://files.example.com/a?sv=1&amp;sp=r&amp;sig=secret-1">this</a> and https://files.example.com/b?access_token=secret-2</p>',
          {
            from: { user: { displayName: "sam@example.com" } },
            attachments: [
              {
                contentType: "reference",
                contentUrl:
                  "https://acme.sharepoint.com/x?tempauth=1&sig=secret-3&sv=2&sp=r",
                name: "kim@example.com.docx",
              },
            ],
          },
        ),
      ],
      { capturedBy: "sam@example.com" },
    )
    expect(content).not.toMatch(/secret-|@example\.com/)
  })

  it.each([
    "https://acme.sharepoint.com/sites/shop/robin@example.com.docx",
    "https://acme.sharepoint.com/sites/shop/robin%40example.com.docx",
    "https://acme.sharepoint.com/sites/shop/a.docx?owner=robin%40example.com",
    "https://acme-my.sharepoint.com/personal/robin_example_com/Documents/a.docx",
  ])("holds no link with the address of a person: %s", (url) => {
    const { content } = render([
      reply(`<p><a href="${url}">plan</a> and ${url}</p>`, {
        attachments: [
          { contentType: "reference", contentUrl: url, name: "a.docx" },
        ],
      }),
    ])
    expect(content).not.toMatch(/robin/)
    expect(content).toContain("- File, not copied: a.docx")
    expect(content).toContain("plan and [private link omitted]")
  })

  it("gives the model no email address and no private link", () => {
    expect(
      teamsMentionText(
        mentionMessage(
          "1796119500000",
          "send to robin@example.com https://files.example.com/b?access_token=secret-2",
        ) as unknown as TeamsMessage,
      ),
    ).toBe("send to [email removed] [private link omitted]")
  })

  it("shows a title and a name only as text", () => {
    const { content } = render(
      [
        reply("<p>a</p>", {
          from: { user: { displayName: "[Sam](https://evil.example)" } },
        }),
      ],
      {
        first: teamsMessage(ROOT, "<p>First</p>", {
          subject: "![x](https://evil.example/a.png)",
        }) as unknown as TeamsMessage,
      },
    )
    expect(content).toContain("# !\\[x\\](https://evil.example/a.png)")
    expect(content).toContain("### \\[Sam\\](https://evil.example)")
  })

  it("shows HTML that a person types only as text, and keeps it in code", () => {
    const image = "<img src='https://evil.example/a.png'>"
    const typed = image.replace("<", "&lt;").replace(">", "&gt;")
    const { content } = render(
      [
        reply(`<p>${typed}</p><codeblock><code>a &lt; b</code></codeblock>`, {
          from: { user: { displayName: image } },
        }),
        reply("", { body: { contentType: "text", content: image } }),
      ],
      {
        first: teamsMessage(ROOT, "<p>First</p>", {
          subject: image,
        }) as unknown as TeamsMessage,
      },
    )
    const body = content.slice(content.indexOf("\n---\n"))
    expect(body).not.toContain("<img")
    expect(body.match(/&lt;img/g)).toHaveLength(4)
    expect(body).toContain("a < b")
  })

  it("has the same rules in the cell of a table", () => {
    const src = "https://evil.example/a.png"
    const message = reply(
      `<table><tr><td><img src="${src}" alt="[x](y)"></td><td><a href="https://files.example.com/a?sig=secret-1">file</a> <at id="0">Kim Doe</at> <emoji alt="👍"></emoji></td></tr></table>`,
    )
    expect(teamsImageSources(message)).toEqual([src])
    const { content } = render([message])
    expect(content).toContain("_Image not copied: \\[x\\](y)_")
    expect(content).toContain("file @Kim Doe 👍")
    expect(content).not.toMatch(/evil\.example|secret-1/)
    expect(
      render([message], { imageOf: () => "assets/x.png" }).content,
    ).toContain("](assets/x.png)")
  })

  it("makes no image of a link after an exclamation mark", () => {
    const link = '<a href="https://evil.example/a.png">x</a>'
    const { content } = render([
      reply(`<p>Look!${link}</p><p><emoji alt="Hi!"></emoji>${link}</p>`),
      reply(`<table><tr><td>Look!${link}</td></tr></table>`),
    ])
    expect(content.match(/! \[x\]\(https:\/\/evil/g)).toHaveLength(3)
    expect(content).not.toContain("![")
  })

  it("keeps inline code on one line, so that its text stays code", () => {
    const { content } = render([
      reply(
        "<p>Run <code>a<br><br>![x](https://evil.example/a.png)</code> and <code>b `c`</code></p>",
      ),
    ])
    expect(content).toContain(
      "Run `a ![x](https://evil.example/a.png)` and `` b `c` ``",
    )
  })

  it("keeps the text of a pre element in a code block that it cannot end", () => {
    const { content } = render([
      reply("<pre>&lt;img src='https://evil.example/a.png'&gt;</pre>"),
      reply("<pre><code>one\n```\n&lt;b&gt;two</code></pre>"),
    ])
    expect(content).toContain(
      "```\n<img src='https://evil.example/a.png'>\n```",
    )
    expect(content).toContain("````\none\n```\n<b>two\n````")
  })

  it("shows the sign of a message only as text", () => {
    const { content } = render([
      reply('<p><emoji alt="![x](https://evil.example/a.png)"></emoji></p>'),
    ])
    expect(content).not.toMatch(/!\[x\]\(/)
  })

  it("says that a very long text is cut, also with few messages", () => {
    const short = render([reply("<p>short</p>")])
    expect(short.isCut).toBe(false)
    const long = render([reply(`<p>${"word ".repeat(120_000)}</p>`)])
    expect(long.isCut).toBe(true)
    // The reader sees it before the text, with the link to the rest.
    expect(long.content).toMatch(
      /# Database choice\n\n\*\*This thread is not complete\*\*.*\(https:\/\/teams\.microsoft\.com\/l\/message\/.*\)\.\n/,
    )
    expect(short.content).not.toContain("not complete")
    expect(long.content).toMatch(/^isCut: true$/m)
  })

  it("has the time of the last change", () => {
    const { content } = render([
      reply("<p>a</p>", { lastModifiedDateTime: "2026-12-03T00:00:00Z" }),
      reply("<p>b</p>"),
    ])
    expect(content).toMatch(/^updatedAt: "?2026-12-03T00:00:00Z"?$/m)
  })

  it("keeps a link to another Teams message", () => {
    const { content } = render([
      reply(
        "<p>As in https://teams.microsoft.com/l/message/19:opsGeneral@thread.tacv2/1796000000000?context=x</p>",
      ),
    ])
    expect(content).toContain(
      "https://teams.microsoft.com/l/message/19:opsGeneral%40thread.tacv2/1796000000000",
    )
  })

  it("says when an image is not copied, and when the thread is cut", () => {
    const src = `https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/1/hostedContents/aWQ9eA==/$value`
    const message = reply(`<p><img src="${src}" alt="chart"></p>`)
    expect(teamsImageSources(message)).toEqual([src])
    expect(teamsHostedContentId(src)).toBe("aWQ9eA==")
    const missing = render([message], { isCut: true }).content
    expect(missing).toContain("_Image not copied: chart_")
    expect(missing).toMatch(
      /This thread is not complete.*https:\/\/teams\.microsoft\.com\/l\/message\//,
    )
    expect(
      render([message], { imageOf: () => "assets/x.png" }).content,
    ).toContain("![chart](assets/x.png)")
    // Only Microsoft Graph gets the token of the app.
    expect(
      teamsHostedContentId(src.replace("graph.microsoft.com", "evil.example")),
    ).toBeNull()
  })

  it("does not show the subject of a deleted first message", () => {
    const { content } = render([reply("<p>Still here</p>")], {
      first: teamsMessage(ROOT, "", {
        subject: "Removed words",
        deletedDateTime: "2026-12-01T11:00:00Z",
      }) as unknown as TeamsMessage,
    })
    expect(content).toContain("# Thread in Web Shop / Plans")
    expect(content).not.toContain("Removed words")
  })
})

it("teamsMentionText gives the words beside the mention", () => {
  const text = (message: unknown) => teamsMentionText(message as TeamsMessage)
  expect(text(mentionMessage())).toBe("")
  expect(text(mentionMessage(at, "please <b>save</b> this"))).toBe(
    "please save this",
  )
})
