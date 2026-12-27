# ADR-089: Azure DevOps connector for work items and wikis, and one Microsoft Entra sign-in

**Status:** Proposed (the owner evaluates it in a preview before the merge) | **Date:** 2026-12-27 | **Tags:** connectors, azure-devops, microsoft-entra, oauth, security, git, workspace-sources

Tickets: [CTX-2295](https://linear.app/ctxpipe/issue/CTX-2295), [CTX-2288](https://linear.app/ctxpipe/issue/CTX-2288).

## Context

Teams that use Azure DevOps keep their plans in work items (Boards) and their documents in wikis. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)), the asset rules of [ADR-028](ADR-028-git-native-connector-assets.md), and the shared OAuth parts of [ADR-086](ADR-086-google-drive-connector-picked-files.md). SharePoint and Teams come later and need the same sign-in.

Facts from the documentation of Microsoft (read 2026-12-27):

- A new app signs in with Microsoft Entra ID. The older Azure DevOps OAuth takes no new apps since April 2025 ([Entra OAuth](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra-oauth), [scopes](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/oauth)). An Entra app cannot use Azure DevOps for a personal Microsoft account.
- The delegated permissions of Azure DevOps can be small ones, such as `vso.work` ([announcement](https://devblogs.microsoft.com/devops/new-azure-devops-scopes-now-available-for-microsoft-identity-oauth-delegated-flow-apps)).
- A refresh token lives 90 days, and each use gives a new one ([refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens)). `tid` and `oid` identify a tenant and a person, and they do not change ([ID token](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference)).
- A tenant can let only an admin approve an app ([admin consent](https://learn.microsoft.com/en-us/entra/identity-platform/v2-admin-consent)).
- The batch read gives at most 200 work items and no comments ([batch](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/get-work-items-batch?view=azure-devops-rest-7.1)). The comments come for one work item in each request ([comments](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/comments/get-comments?view=azure-devops-rest-7.1)). There is no batch form.
- A query stops at 20,000 work items with no error. A work item has at most 100 attachments, and an attachment at most 60 MB ([limits](https://learn.microsoft.com/en-us/azure/devops/organizations/settings/work/object-limits)).
- One person can use 200 throughput units in five minutes. A response can ask for a wait with `Retry-After`, also with status 200 ([rate limits](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits)).
- The list of wiki pages gives only paths and ids ([pages batch](https://learn.microsoft.com/en-us/rest/api/azure/devops/wiki/pages-batch/get?view=azure-devops-rest-7.1)). The API can create a wiki attachment but not read one ([attachments](https://learn.microsoft.com/en-us/rest/api/azure/devops/wiki/attachments?view=azure-devops-rest-7.1)).
- The read of an attachment of a work item gives the bytes with status 200. The documentation names no redirect ([attachment](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/attachments/get?view=azure-devops-rest-7.1)).
- A service hook has no signature, needs the permission of a project administrator, and has no wiki event ([webhooks](https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks), [events](https://learn.microsoft.com/en-us/azure/devops/service-hooks/events)).
- `AB#<id>` in a commit message, or in the text of a GitHub issue or pull request, names a work item ([link from GitHub](https://learn.microsoft.com/en-us/azure/devops/boards/github/link-to-from-github)).

## Decision

### The Microsoft Entra sign-in

1. **One module, `services/microsoft-entra/`, for each connector of a Microsoft product.** A connector gives its connection type, its label, the resource of its API, and its permissions. The routes for the setup, the sign-in, the callback, and the removal are shared too (`routes/v1/connectors-microsoft.ts`). The module uses the shared OAuth parts of ADR-086 and does not change them. In the UI, Google Drive and Azure DevOps share one setup dialog and one card (`OAuthAccountSetupDialog`, `OAuthAccountConnectionCard`).
2. **One Entra app for the deployment:** `MICROSOFT_ENTRA_CLIENT_ID`, `MICROSOFT_ENTRA_CLIENT_SECRET`, and the optional `MICROSOFT_ENTRA_TENANT_ID`. Without the tenant, each work or school account can connect (`organizations`). With it, only the accounts of that tenant can. Without the first two, the setup says so, and a saved connection can still be removed.
3. **A connection belongs to one tenant.** The first sign-in saves `tid` and `oid`. A reconnect with another person of the same tenant is allowed, because the source names projects and not a person. A reconnect with another tenant is refused. A refresh goes to the token endpoint of the saved tenant.
4. **The tokens stay in the backend.** They are encrypted, no route gives them, and an error has only the short error codes of Microsoft.
5. **Removal deletes the row and its tokens.** Microsoft has no request that ends the access of one app for one person. The dialog tells the person where to end it.

### The Azure DevOps connector

6. **Permissions: `vso.work`, `vso.wiki`, and `vso.profile`.** The last one gives the lists of organizations and projects. ctxpipe asks for no permission to write.
7. **Scope: projects of one organization**, each with work items, the wiki, or both, and at most 50 projects in a source. A project has its id, which stays, and a name, which only names the folder. The hosts are fixed. The organization is lower case and has only the characters that Microsoft allows, so it cannot change the path of a request.
8. **Files:** `azure-devops/<organization>/<name>--<project id>/`, then `work-items/<id>.md` with `assets/<id>/`, and `wiki/<wiki>--<id>/` with one folder for each page, in the tree of the wiki. In the graph, a work item is an `Issue` and a wiki page is a `Page`. A parent link of a work item is `PART_OF`. The URL of a work item or a page, and `AB#<id>` in a mirrored GitHub issue or pull request, are edges. `AB#<id>` names no organization, so it gives no edge in a Workspace with sources of two organizations.
9. **Read only what changed.** Each project has a checkpoint in the connection: the time of the last read and a hash of its files in the repository. When the hash is the same, the sync reads the list of ids and the work items that changed since then. When it is not the same, it reads all of them. Each sync lists all ids, so a deleted or moved work item loses its file. The reason is the one request for the comments of each work item; only a work item with comments needs it. A wiki has no change time, so each sync reads all its pages.
10. **Limits by size:** 64 MiB of text for the work items, and 64 MiB for the wiki, of one project; 500,000 characters for one file. Above the limit, the newest work items (the highest ids) stay, and `index.md` in the folder says that content is missing. The next sync counts the text that is there: when room comes free, the next older work items come in. A batch that is too large for one response is split in two.
11. **A list that does not come to its end fails.** Its files stay, and the sync deletes no file of another list too. Azure DevOps gives the same empty list of work items to a person who lost the permission to read them. So for a project that has files, an empty list needs a proof: each work item is in the recycle bin ([recycle bin](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/recyclebin/get-deleted-work-item-shallow-references?view=azure-devops-rest-7.1)), or the person reads it in another project. Without the proof (also for a work item that was deleted permanently, and for an empty wiki), the files stay, and the source shows lost access. One lost project does not stop the others, and the source shows it.
12. **Daily sync and Sync now, no service hook.** A hook needs an administrator in each project, proves nothing about its sender, and does not report a wiki change.
13. **No email address and no private URL** in a mirrored file. A URL with a credential, and the download URL of an attachment, become a text, also in a title or the name of a file. ctxpipe copies only the files that belong to the work item: attached files, and images that its texts show. An image in code is only text. The email rule is the shared one of `services/connectors/customer-text.ts`.
14. **No raise of `KNOWLEDGE_PROJECTION_CODE_VERSION`.** The variant of a stored file holds whether the Workspace has an Azure DevOps source, as for Google Drive (ADR-086, decision 14).

## Alternatives not taken

- **A personal access token:** it is simple, but it ends within a year, many companies block it, and SharePoint and Teams cannot use it.
- **A service principal in the organization of the customer:** an admin must add it to Azure DevOps and give it a license. It can come later as a second way to connect. An account for ctxpipe with read access gives the same limit now.
- **Reading the comments of each work item in each sync:** a project with 20,000 work items would use the limit of the person for hours each day.

## Consequences

- Everyone who can read a Workspace can read its selected projects. The setup, the scope editor, and the docs say so.
- The connection can read each project that its account can open in the tenant. A person who can merge a source file can name any of them. The docs recommend an account that can read only the projects to share.
- The images and files of a wiki page are not in the mirror. The page says so.
- Hosted ctxpipe needs an Entra app with multiple tenants before the connector works there. Without a verified publisher, a tenant can refuse the consent of a person ([publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview)).
- To confirm on a real organization: whether the read of an attachment redirects (ctxpipe follows a redirect to Azure Blob Storage with no token; each other redirect is a refused token, as for the sign-in page), the id of a work item after a move to another project, whether an edit of a comment changes the date of its work item, the pages of a wiki that is published from a repository, and the short form of the work item URL without a project.
