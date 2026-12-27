import type { Env } from "../../config/env.js"
import type { TeamsSourceScope } from "../../domain/workspace-sources/providers/teams.js"
import {
  type SliceWriter,
  syncConnectionSources,
} from "../../domain/workspace-sources/sync.js"
import type { MicrosoftConnection } from "../../models/microsoft-connector.js"
import { selectMentionIntent } from "../connectors/mention-capture.js"
import {
  MicrosoftRevokedError,
  microsoftAppOf,
} from "../microsoft-entra/oauth.js"
import {
  type MicrosoftGraph,
  MicrosoftGraphError,
} from "../microsoft-graph/request.js"
import type { TeamsCaptureOutcome } from "./answers.js"
import { captureTeamsImages } from "./assets.js"
import {
  listTeamsChannels,
  readTeamsReply,
  readTeamsThread,
  teamsAppGraph,
  teamsPersonGraph,
  teamsProvider,
} from "./client.js"
import {
  teamsAuthor,
  teamsChannelRoot,
  mentionsBot,
  teamsMentionText,
  teamsThreadFile,
  teamsThreadRoot,
} from "./converter.js"
import { type TeamsCaptureEvent, teamsSourceAdapter } from "./source-adapter.js"

/** A problem that the bot explains in the thread. */
class CaptureProblem extends Error {
  constructor(
    readonly errorCode: Extract<
      TeamsCaptureOutcome,
      { kind: "failed" }
    >["errorCode"],
  ) {
    super(`The Teams capture stopped: ${errorCode}`)
    this.name = "CaptureProblem"
  }
}

/** Calls Microsoft Graph, and names the problem of a refusal. */
async function graphRead<T>(
  noAccess: "channel_not_open" | "app_not_allowed",
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof MicrosoftRevokedError)
      throw new CaptureProblem(
        noAccess === "channel_not_open" ? "reconnect" : noAccess,
      )
    if (!(error instanceof MicrosoftGraphError)) throw error
    if (error.isNoAccess) throw new CaptureProblem(noAccess)
    throw new CaptureProblem(error.isRateLimit ? "rate_limit" : "no_answer")
  }
}

/**
 * Capture the thread of one mention into each Workspace whose source has its
 * channel (ADR-091). The frame writes one commit for each Workspace. A capture
 * that runs again writes the same path. No source has the channel: nothing is
 * read and nothing is written.
 *
 * Two different accesses must agree. The person who connected can open the
 * channel now. And the app can read the thread, with a token of the tenant of
 * the connection, so a request that names another tenant gets no content.
 */
export async function captureTeamsThread(input: {
  orgId: string
  env: Env
  connection: MicrosoftConnection
  /** A team that is bound to the connection, and a channel of it. */
  channel: TeamsCaptureEvent
  rootId: string
  /** The message that mentions the bot. */
  mentionId: string
  capturedAt: string
  write: SliceWriter
  readExisting?: Parameters<typeof syncConnectionSources>[0]["readExisting"]
}): Promise<TeamsCaptureOutcome> {
  const { orgId, env, connection, channel, rootId, mentionId } = input
  const thread = { ...channel, rootId }
  // The frame calls `fetch` only when a source has the channel.
  const result: { outcome: TeamsCaptureOutcome } = {
    outcome: { kind: "failed", errorCode: "no_source" },
  }
  try {
    const synced = await syncConnectionSources({
      orgId,
      connectionId: connection.id,
      env,
      write: input.write,
      readExisting: input.readExisting,
      event: channel,
      adapter: {
        ...teamsSourceAdapter,
        fetch: async ({ scopes, existing }) => {
          const nothing = { files: [], deletePaths: [] }
          const open = await graphRead("channel_not_open", () =>
            listTeamsChannels(
              teamsPersonGraph(connection, env, { isInteractive: false }),
              channel.teamId,
            ),
          )
          const current = open.find(({ id }) => id === channel.channelId)
          if (!current) throw new CaptureProblem("channel_not_open")
          const graph = teamsAppGraph(env, connection.tenantId)
          const { root, messages, isCut } = await graphRead(
            "app_not_allowed",
            () => readTeamsThread(graph, thread),
          )
          let mention = messages.find(({ id }) => id === mentionId)
          if (!mention) {
            // The list of replies can be older than the mention.
            mention = await graphRead("app_not_allowed", () =>
              readTeamsReply(graph, { ...thread, replyId: mentionId }),
            )
            messages.push(mention)
            messages.sort((a, b) => Number(a.id) - Number(b.id))
          }
          const botId = microsoftAppOf(teamsProvider, env)?.clientId ?? ""
          if (!mentionsBot(mention, botId))
            throw new CaptureProblem("mention_gone")
          const intent = await selectMentionIntent({
            env,
            connectionId: connection.id,
            chat: { id: "teams", label: "Microsoft Teams" },
            text: teamsMentionText(mention),
          })
          if (intent.kind !== "capture") {
            result.outcome =
              intent.kind === "failed"
                ? { kind: "failed", errorCode: intent.errorCode }
                : intent
            return nothing
          }
          const shown = messages.filter(
            (message) =>
              message.messageType === "message" &&
              !message.deletedDateTime &&
              message.from?.application?.id?.toLowerCase() !==
                botId.toLowerCase(),
          )
          const { files, deletePaths, threadPath, ...captured } =
            await threadFiles({
              graph,
              scopes: scopes as TeamsSourceScope[],
              existing: existing ?? [],
              file: {
                rootId,
                channel: current.name,
                first: root,
                messages: shown,
                isCut,
                capturedAt: input.capturedAt,
                capturedBy: teamsAuthor(mention),
              },
            })
          result.outcome = {
            kind: "captured",
            threadPath,
            isCut: captured.isCut,
            workspaces: [],
          }
          return { files, deletePaths }
        },
      } as Parameters<typeof syncConnectionSources>[0]["adapter"],
    })
    const { outcome } = result
    return outcome.kind === "captured"
      ? { ...outcome, workspaces: synced.workspaces }
      : outcome
  } catch (error) {
    if (error instanceof CaptureProblem)
      return { kind: "failed", errorCode: error.errorCode }
    throw error
  }

  async function threadFiles(files: {
    graph: MicrosoftGraph
    scopes: readonly TeamsSourceScope[]
    existing: ReadonlyArray<{ path: string; sha: string | null }>
    file: Omit<
      Parameters<typeof teamsThreadFile>[0],
      "root" | "team" | "imageOf"
    >
  }) {
    const root = teamsThreadRoot(
      teamsChannelRoot(channel.teamId, channel.channelId),
      rootId,
    )
    const existing = files.existing.filter(({ path }) => path.startsWith(root))
    const images = await captureTeamsImages({
      graph: files.graph,
      thread,
      root,
      messages: files.file.messages,
      existing,
    })
    const { isCut, ...file } = teamsThreadFile({
      ...files.file,
      root,
      team:
        files.scopes
          .flatMap(({ teams }) => teams)
          .find(({ id }) => id === channel.teamId)?.name ?? "Team",
      imageOf: images.imageOf,
    })
    const stay = new Set([
      file.path,
      ...images.keptPaths,
      ...images.files.map(({ path }) => path),
    ])
    return {
      isCut,
      threadPath: file.path,
      files: [file, ...images.files],
      deletePaths: existing
        .map(({ path }) => path)
        .filter((path) => !stay.has(path)),
    }
  }
}
