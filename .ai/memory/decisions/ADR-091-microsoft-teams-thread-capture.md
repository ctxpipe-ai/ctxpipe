# ADR-091: Microsoft Teams connector that captures a thread on a mention

**Status:** Proposed (the owner evaluates it in a preview before the merge) | **Date:** 2026-12-28 | **Tags:** connectors, teams, microsoft-entra, bot, security, git, workspace-sources

Tickets: [CTX-2297](https://linear.app/ctxpipe/issue/CTX-2297), [CTX-2288](https://linear.app/ctxpipe/issue/CTX-2288).

## Context

Teams that use Microsoft Teams make decisions in its threads. The connector is an intent capture, as Slack is ([ADR-025](ADR-025-slack-connector-git-native-mirror.md)). It uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)), the asset rules of [ADR-028](ADR-028-git-native-connector-assets.md), and the Microsoft Entra sign-in of [ADR-089](ADR-089-azure-devops-connector-entra-sign-in.md).

A bot request names a tenant and a team in its body. The main risk is a capture that goes to the wrong ctxpipe organization.

Facts from the documentation of Microsoft (read 2026-12-28):

- A bot request has a JWT. The receiver checks the signature with the published keys, the issuer, the audience, the time, and that the service URL of the token is the one of the body ([connector authentication](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0)). It names no claim for the tenant. The tenant is only in the body.
- A bot reads the messages of a team with `ChannelMessage.Read.Group`, a permission that a person accepts for one team at the installation ([resource-specific consent](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent)). With it, Teams sends the bot **each** message of the team ([all messages](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/enable-receive-all-chat-messages)). There is no smaller permission that reads only one thread.
- The replies come in pages of at most 50 ([list replies](https://learn.microsoft.com/en-us/graph/api/chatmessage-list-replies?view=graph-rest-1.0)). The page gives no order. Microsoft limits the reads of one channel to about one request each second ([limits](https://learn.microsoft.com/en-us/graph/throttling-limits)).
- An image in a message is a hosted content that the same permission reads ([hosted content](https://learn.microsoft.com/en-us/graph/api/chatmessagehostedcontent-get?view=graph-rest-1.0)). An attached file is in SharePoint. No permission of one team reads it, and a bot gets no file in a channel ([files](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4)).
- `GET /me/ownedObjects` needs only `User.Read`, and gives the type and the id of each object that the person owns ([owned objects](https://learn.microsoft.com/en-us/graph/api/user-list-ownedobjects), [limited information](https://learn.microsoft.com/en-us/graph/permissions-overview)). The id of a team is the id of its group ([team](https://learn.microsoft.com/en-us/graph/api/resources/team)).
- The id of the General channel is the id of the team in a bot request ([Teams context](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/get-teams-context)).
- The answers of a bot go to `smba.trafficmanager.net`, or to `smba.infra.gcc.teams.microsoft.com` in GCC ([proactive messages](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages)).
- Since 31 July 2025, a new Azure Bot has one tenant ([quickstart](https://learn.microsoft.com/en-us/azure/bot-service/bot-service-quickstart-registration)).

## Decision

### Who can bind, and what

1. **The binding is for one team, and the connected person must own that team.** An administrator of the ctxpipe organization signs in with Microsoft. The tenant id comes from the ID token. ctxpipe then asks Microsoft which groups this person owns, and binds a team only when it is one of them. The check is in the backend, for each binding. A member of the team gets a refusal.
2. **Why not one binding for the tenant.** A tenant binding needs a proof that the person is an administrator of the tenant. Microsoft documents the `wids` claim, which names the roles, for access tokens and not for ID tokens ([claims](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference)), and the app must turn it on. To read the roles with Graph, an administrator must approve a larger permission. A proof for the team needs no permission above `User.Read`. It also lets two parts of a company use two ctxpipe organizations.
3. **One team has one connection, in all organizations.** The table `connection_directory` has the key `<tenant>/<team>`, and a lock makes two bindings at the same time safe. The migrate step that repairs this table waits for a binding, so it cannot take a new team away. The team is free again only when its connection is removed. A reconnect with another person of the same tenant keeps the teams. A reconnect with another tenant is refused.
4. **Permissions of the sign-in:** `User.Read`, `Team.ReadBasic.All`, and `Channel.ReadBasic.All`. The consent screen shows the profile, the names of the teams, and the names of the channels. None of them reads a message. By default, no administrator must approve them. Teams shows the permission to read the messages when a person adds the app to a team.

### A bot request

5. **The token is checked before the body is read:** RS256 with a key of `login.botframework.com` that is endorsed for `msteams`, the issuer `https://api.botframework.com`, the audience (our app), and the expiry with 5 minutes of tolerance. Then the service URL of the token must be the one of the body, and its host must be one of the two above. A body has at most 1 MiB. We use `jose`, which the backend has already.
6. **The next check is the mention.** A message that does not mention the bot stops there. It leaves nothing in a table, a job, an error, a log, or a trace: also the log event and the server span that each request has are dropped (`dropRequestTelemetry`), and the read of the keys is not in the trace. Only the count and the time of the requests of this path stay. The parsed request has no field for a text or for the name of a person.
7. **The tenant and the team of the body select the connection, and Microsoft proves the rest.** The worker reads the thread with a token of the app for the tenant **of the connection**, not of the request. It also checks that the connected person can open the channel now. A team that nobody bound gets an answer that says how to connect it, and leaves no text and no id.
8. **One mention makes one capture and one answer.** The key of the job has the connection, the channel, the thread, and the mention. The input and the step results hold only ids. A capture that fails for a moment runs again, at most 5 times, and only the last try answers that it failed. A team that nobody bound gets its answer without a job, because a job holds ids. To know a repeat, the table `verifications` keeps a SHA-256 hash of the request for one hour. The hash names no person, team, or tenant. When a job cannot start, the request gets a 503 and no answer, so that a repeat can start it.

### A capture

The worker reads the mention again. When a person deleted it, or it does not mention the bot any more, nothing is saved and no model reads it.

9. **Only the thread of the mention, and only in a channel that a source selects.** A source has the teams and their channels, at most 100 channels. A mention in another channel gets an answer that says how to select it. A source or a connection that goes away keeps its files, as for Slack: a thread cannot come again without a person. This is one setting, `keepFilesOnRemove`, in the adapter.
10. **File:** `teams/<team id>/channels/<channel>/threads/<date>-<message id>/thread.md` with `assets/`. A new capture writes the same file, and removes a message that a person deleted. In the graph it is a `Thread`. The URL of a Teams message in another mirrored file is an edge to it.
11. **Limits by size and time, not by count:** 500,000 characters for the file, 25 MiB for an image, and 100 MiB for the images of a thread. The read of the replies stops after 128 MiB or 30 minutes, and keeps what it has. The file and the answer say when the thread is not complete, and the file links to the thread in Teams.
12. **Not copied:** an attached file (only its name and link), a quote of another message (it can come from a channel that no source has), a card of an app, and the messages of the bot. The email and URL rules are the shared ones. A link that holds the address of a person is left out too, also the OneDrive of a person. The model that reads what a person asks gets the same cleaned text. **No typed text becomes a live image or link by itself:** after the last step, two Markdown parsers read each message. When they find an image, a link, or HTML that the converter did not make, the whole message is written as plain text (`services/teams/own-markdown.ts`). A URL in the text stays a link to itself. The same step reads the visible text, so an address with a part in bold is removed too.
13. **Shared parts.** Slack and Teams share the intent check and the links of the answer (`services/connectors/mention-capture.ts`). `services/connectors/mirror-text.ts` is the same file as in the SharePoint connector ([CTX-2296](https://linear.app/ctxpipe/issue/CTX-2296)), and Azure DevOps uses it too. `services/microsoft-graph/request.ts` differs only in one thing: here a redirect is an error.
14. **Settings:** the Entra app of ADR-089, and `MICROSOFT_TEAMS_BOT_TENANT_ID`, the tenant of the registration that the bot uses. Without it, the setup says that Teams is not set up. The operator makes the app package from the manifest template in the docs.
15. **No raise of `KNOWLEDGE_PROJECTION_CODE_VERSION`,** as for Google Drive (ADR-086, decision 14).

## Alternatives not taken

- **Reading with the sign-in of the person** (`ChannelMessage.Read.All`): an administrator must approve it, and it opens each channel of that person.
- **The Bot Framework SDK:** it brings a server adapter and a state store. We need one token check and two requests.
- **The team id that an administrator types:** it proves nothing.

## Hosted ctxpipe

One hosted bot must serve many tenants. The documentation does not say how a new single-tenant bot does this. **Only answers in the forum of Microsoft** say that such a bot can serve other tenants when its app is in the Teams Store, and they do not fully agree: [5882874](https://learn.microsoft.com/en-us/answers/questions/5882874/clarification-on-multi-tenant-support-for-single-t), [5555685](https://learn.microsoft.com/en-us/answers/questions/5555685/cross-tenant-usage-of-a-single-tenant-teams-bot-no), [5645637](https://learn.microsoft.com/en-us/answers/questions/5645637/how-to-enable-a-multi-tenant-one-on-one-bot-in-mic). We build nothing for the Store now. A self-hosted deployment in one tenant does not have this question.

## Consequences

- Everyone who can read a Workspace can read its captured threads. The setup, the answer in Teams, and the docs say so.
- ctxpipe receives messages that it does not need. It drops them, and the setup says so before a person installs the app.
- The terms of the Microsoft APIs ask for the deletion of data when a customer leaves, and for a local copy that follows the deletions ([terms, section 5](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use)). A captured thread stays in the Git repository of the customer. The owner decides whether decision 9 stays.
- A private or shared channel needs the app in that channel, and the connected person as a member.
- To confirm on a real tenant: the consent screens, the order of the replies, the name of the service URL claim (ctxpipe accepts each letter case), the team id in a request from a private channel, the id of a mentioned bot in Graph (the check expects the app id, which only forum answers show), the path of an image, the error when the consent is missing, and when Teams sends a request again. Microsoft has no official text for the last one.
