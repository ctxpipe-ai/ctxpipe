# ADR-086: Google Drive connector with picked files, and the shared connector OAuth parts

**Status:** Proposed (the owner evaluates it in a preview before the merge) | **Date:** 2026-12-27 | **Tags:** connectors, google-drive, oauth, security, git, workspace-sources

Tickets: [CTX-68](https://linear.app/ctxpipe/issue/CTX-68), [CTX-2290](https://linear.app/ctxpipe/issue/CTX-2290).

## Context

A team keeps plans and decisions in Google Docs, Slides, and Sheets. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)) and the asset rules of [ADR-028](ADR-028-git-native-connector-assets.md).

Facts from the documentation of Google (read 2026-12-27):

- `drive.file` gives access only to the files that a person opens or shares with the app. It is non-sensitive. `drive.readonly` is restricted and needs a yearly security assessment ([scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)).
- Google exports a document as `text/markdown`, a presentation as `text/plain`, and only the first sheet of a spreadsheet as `text/csv` ([formats](https://developers.google.com/workspace/drive/api/guides/ref-export-formats)). An export has at most 10 MB ([files.export](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)).
- A watch on a file lives at most one day, and a watch on the changes at most one week. Google does not renew a watch ([push](https://developers.google.com/workspace/drive/api/guides/push)).
- A rate limit is a `403` or a `429`. The client waits 2^n seconds plus a random part ([limits](https://developers.google.com/workspace/drive/api/guides/limits), [errors](https://developers.google.com/workspace/drive/api/guides/handle-errors)).
- Google gives a refresh token only with a new consent ([web server flow](https://developers.google.com/identity/protocols/oauth2/web-server)). For an external app with the status Testing, the refresh token ends after seven days ([expiration](https://developers.google.com/identity/protocols/oauth2#expiration)).
- The Picker runs in the browser. It needs an access token, an API key, and the project number ([web Picker](https://developers.google.com/workspace/drive/picker/guides/web-picker)).

## Decision

### The shared OAuth parts

1. **One module for each part**, in `apps/backend/src/services/connectors/oauth/`: the signed state, PKCE, and the page that ends the popup. The state names its provider, the organization, the person, and a nonce, and it ends after a short time. It is signed. For Linear, PagerDuty and Google Drive its ids are encrypted too, because the provider does not need them; the state of Notion stays readable, as before. A state of one provider is not valid for another one. The PKCE verifier is in a cookie, so another browser cannot end the flow.
2. **One token refresh**, `models/connection-token-refresh.ts`. The HTTP call runs outside a database transaction. The save is a compare and set on the old tokens. When two refreshes run at the same time and the provider refuses the second one, it waits for the tokens of the first. The row holds a mark for each refresh that runs, so a refused caller with no other refresh beside it fails at once. When the other refresh does not end within a minute, the caller reports a temporary error and not a revoked access. No lock covers the HTTP call: it would hold a database connection open.
3. PagerDuty uses all of these parts. Linear uses the state, the page, and the refresh. Notion uses the state and the page. Their behavior stays the same, except that the refresh of PagerDuty holds no transaction open during its HTTP call.
4. A new OAuth provider gives its name, its settings, its URLs, and its token call. It does not change these parts.

### The Google Drive connector

5. **Scope: `drive.file`, and files that a person picks by hand.** The owner accepted picked files on 2026-12-25 ("Yes by hand is ok for now"). A selected folder is not in this version: the documentation does not say that `drive.file` then gives access to the files in it.
6. **An OAuth client and a Picker key of the deployment**, separate from the Google sign-in: `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_PICKER_API_KEY`. The project number is the first part of the client id. Without the settings, the setup says so, and a saved connection can still be removed.
7. **The connection keeps the list of its picked files.** Google gives the access to the app and the person, not to an organization. When a person uses two organizations, the token of each connection can read the files that they picked for both. So the adapter reads a file only when the list of its own connection has it.
8. **Only the person who connected can pick.** The Picker needs a token in the browser. The route gives it only to that person, for a browser session of an organization admin, with `Cache-Control: no-store`. The routes refuse a request with a bearer token or an API key, because such a request can name another person than the session cookie. This is safe for these reasons:
   - the person already has more access to these files in their own Google account;
   - the token has only `drive.file` (ctxpipe refuses a token with another scope), and it ends within one hour;
   - the refresh token and the client secret never leave the backend.

   The token can write to the picked files, because Google has no read-only form of `drive.file`. ctxpipe sends only GET requests to Drive.
9. **One Google account for each connection.** The account id is the `permissionId` of `about.get`, so the connector asks for no sign-in scope. A reconnect with another account is refused, because it cannot read the picked files. A reconnect checks the sources that lost their access and starts a sync at once.
10. **Content:** one folder for each file, `google-drive/files/<title>--<id>/`, with `index.md` and the images in `assets/`. The title comes from the source file, so a rename in Google Drive moves nothing. The images come from the `data:` URLs of the Markdown export. A document above the export limit gets a second try as plain text, then a file that links to Google. An image from another place becomes a text, and its URL does not go to Git. A Markdown parser finds these images, so such a document stops at 50,000 characters. Each other text stops at 500,000 characters, and one sync of a connection at 100 million. In the graph, a file is a `Document` and not a `Page`, because a Google file stands alone and a page has a place in a page tree. A link to a Google file URL is an edge.
11. **No email address** in a mirrored file, a title, an owner name, or the account name. The rule is the shared one of `services/connectors/customer-text.ts`.
12. **Daily sync and Sync now, no watch.** A watch needs a renewal job for each file and each day. The daily sync finds the same changes.
13. **Failures:** a file that is deleted, in the trash, not shared, or closed for downloads keeps its copy. After three sync cycles, the source shows the file and the reason, and the other files of the source still sync. When Google refuses the refresh token, the connection becomes revoked and all files stay. A rate limit that stays after five more tries ends the reads of that sync, and the files that were not read stay.
14. **No raise of `KNOWLEDGE_PROJECTION_CODE_VERSION` for the new link key.** A raise rebuilds each Workspace of each organization. In its place, the variant of a stored file ([ADR-071](ADR-071-knowledge-plane-branches.md), decision 2) holds whether the Workspace has a Google Drive source. The commit that adds the first one starts a full rebuild of that Workspace in any case ([ADR-067](ADR-067-knowledge-projection-applies-git-diff.md), decision 4), and that rebuild now writes the keys of the old files too.
15. **Removal deletes the row and its tokens. It does not revoke at Google**, because a revoke ends the access of that person for each organization on the deployment. The dialog tells the person how to end the access at Google.

## Alternatives not taken

- **`drive.readonly` with a list of folders:** it needs the yearly assessment. The owner has not decided on it.
- **A service account with domain-wide delegation:** an admin gives access to each Drive of the company. That is far more than the picked files.
- **The picked files only in the source file:** a person could then write the id of a file that the same person picked for another organization.
- **A desktop Picker flow in the popup of Google:** it returns the file ids in the callback, but Google documents it for desktop apps.

## Consequences

- Everyone who can read a Workspace can read its picked files. The setup, the scope editor, and the docs say so.
- When the person who connected leaves the company, their Google access ends and the connection needs a new one by another person, who must pick the files again.
- Hosted ctxpipe needs a Google Cloud project with a published consent screen before the connector works there.
- To confirm on a real Google account: the Picker with a token of the server flow, the form of the images in the Markdown export, the error of an export above 10 MB, and a picked folder.
