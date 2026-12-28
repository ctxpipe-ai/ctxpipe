# ADR-092: Granola connector, Workspace sources only

**Status:** Proposed (built in [CTX-2298](https://linear.app/ctxpipe/issue/CTX-2298), in evaluation) | **Date:** 2026-12-27 | **Tags:** connectors, granola, webhooks, git, workspace-sources, personal-data

## Context

A team decides many things in a meeting, and the agent that builds the change does not see them. Granola writes an AI summary of each meeting. The connector starts on Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)): no sync repository on the connection, no `<slug>/config.yaml`. Its pattern is the Plain connector ([ADR-059](ADR-059-plain-connector-sources-only.md)).

Meeting notes are private text. The selected folder is the privacy limit.

Facts of the vendor that set the design, from its docs on 2026-12-27:

- **Plan and keys:** [API keys](https://docs.granola.ai/help-center/sharing/integrations/granola-api.md) and [webhooks](https://docs.granola.ai/webhooks.md) need the Business or Enterprise plan. A personal key reads what its owner can read. A workspace key belongs to the workspace, reads the spaces that an admin selects, and does not expire. No request names the workspace of a key.
- **Rate limit:** [25 requests in a burst, then 5 a second](https://docs.granola.ai/introduction.md#rate-limits), for a user or a workspace. The answer is a `429`. The docs name no `Retry-After` header.
- **List:** [`GET /v1/notes`](https://docs.granola.ai/api-reference/list-notes.md) gives at most 30 notes a page, with the title, the owner, `created_at`, and `updated_at`. It has no summary. `folder_id` gives the notes of the folder and of its child folders. The docs name no order. Some keys also get deleted notes (`deleted_at`).
- **Note:** [`GET /v1/notes/{id}`](https://docs.granola.ai/api-reference/get-note.md) gives the summary, the attendees, the links, and the folders with their parents. It always gives `private_notes_text` and `private_notes_markdown` to the key of the owner of the note, and `null` to a workspace key. It gives a transcript only for `include=transcript`.
- **Subfolders:** Granola has [one level of subfolders](https://docs.granola.ai/help-center/sharing/folders/spaces-and-folders), and a subfolder has the space and the sharing settings of its parent.
- **Webhooks:** the events are `note.generated`, `note.edited`, and `note.access_granted`. A payload has no content. There is no event for a deleted, renamed, or moved note. The signature follows [Standard Webhooks](https://docs.granola.ai/webhooks.md#verify-deliveries). Granola sends a failed event again for four days, then turns the webhook off.

## Decision

1. **Auth:** an organization owner or admin pastes an API key and a name for the connection. ctxpipe checks the key with the folder list. The key and the signing secret are encrypted on the connection. Hosted and self-hosted ctxpipe use the same flow, with no environment variable. The setup and the docs ask for a workspace key, because Granola never sends private notes to it. ctxpipe cannot tell the kind of a key, so it also works with a personal key.
2. **Reconnect:** ctxpipe refuses a key that can read none of the folders that the sources of the connection select. Such a key is from another workspace.
3. **Scope:** a source file `sources/granola/<name>.md` selects 1 to 20 folder ids. There is no value for all folders. A folder includes its subfolders: the list and the webhook filter of the vendor do the same, the answer does not tell which notes are only in a subfolder, and a subfolder has the access of its parent. The picker shows the subfolders of a selected folder as selected.
4. **Content:** one file for each note, `granola/folders/<folderId>/<date>-<title>--<noteId>.md`, with the title, the date, the folder name, the attendees by name, the summary, and the links of the note. The text goes through the shared redaction (`services/connectors/customer-text.ts`, policy `"full"`). An image becomes a text stub. An address that joins a call is a calendar detail and stays out of each text: the links, the summary, the titles, and the labels. ctxpipe knows the addresses of Zoom, Google Meet, Teams, Webex, Whereby, Jitsi Meet, Chime, and GoTo. A note with no summary gets no file. ctxpipe keeps its hash, and reads at most 100 such notes again in one sync.
5. **What never leaves the client:** ctxpipe never sends `include=transcript`. The schema of the answer names only the fields of the file, so the private notes, a transcript, the calendar event, the screenshots, and the email addresses end in the client. An error names a path without an id, a status, or a wrong field, and never a value of the answer. A workflow step stores no content.
6. **Reads:** a sync lists the folders, then each selected folder to its end, and then reads only the notes that are new or changed. The connection keeps one short hash for each copy: the path, the git blob, `updated_at`, the title, the folder name, and a version of the file format. An equal hash needs no read. A copy that a person changed, or that one Workspace does not have, is read again. A note in two selected folders is read one time. After each read, ctxpipe checks that the note is still in the folder.
7. **Limits:** the first sync takes the notes of the last 90 days. The oldest copy in git sets the start of the later lists, so a copy stays while its note stays in the folder. Each Workspace has its own start: a second Workspace that selects the folder does not get the older copies of the first one (`fileFilter` of the source adapter). The oldest note of each folder is read first, so its copy keeps the start when the other notes wait for a later day. A folder has no limit on its number of notes. A sync starts at most 5 requests a second. It reads at most 1,500 notes, about 5 minutes. The others wait for the next sync, and the card says so.
8. **A list that ctxpipe cannot read to its end fails the sync**, and no file changes: a page cap, a missing cursor, or a repeated cursor. A missing note is a delete, so ctxpipe must not take a partial list for a full one. All lists come before the first note.
9. **Live updates:** each connection has its own webhook URL, `/api/v1/webhook/granola/:connectionId`, as Buildkite does ([ADR-057](ADR-057-buildkite-connector-sources-only.md)). The route checks the form of the headers and the age (5 minutes) before it reads the connection, verifies the signature on the raw body, reads only the event name, and queues one full sync for each 10-minute window. The full sync also finds the notes that were deleted, renamed, or moved.
10. **Failures:**
    - 401 marks the connection revoked (compare-and-set on the key ciphertext) and keeps every file. When it stops a list, the sync also fails. A reconnect starts a sync at once.
    - 403 (the plan, a suspended account, or an IP allowlist) keeps the files and shows the reason on the card and on the source. When it stops a list, the sync also fails.
    - 404 for one note means that the key cannot read it any more: its file goes away.
    - Another failure for one note keeps its last copy. After five in a row, the sync stops reading notes.
    - A folder that the key cannot read keeps its files. After three cycles, the source shows the folder. The other folders of the source still sync.
11. **Graph:** a note is a `Document` unit, and search gives it the type `docs`. It is text that explains a decision, as a Notion page does. No new kind is necessary. Its links go to the tickets, documents, and pull requests that it names ([ADR-033](ADR-033-graph-ontology-v2.md)).

## Alternatives not taken

- **ctxpipe creates the webhook through the API:** it would save the admin one step, but ctxpipe would write to Granola, and the webhook of a personal key needs a choice of scopes.
- **Read only the note of the event:** it finds no deleted, renamed, or moved note. A full sync costs one request for each 30 notes when nothing changed.
- **A folder without its subfolders:** the vendor gives no filter for it, and a note can be in both.
- **A rolling window of 90 days:** a decision would go away after 90 days while its note is still in the folder.
- **`updated_after` in the list:** it hides the notes that did not change, so a deleted note looks the same as an unchanged one.
- **Refuse a personal key:** no request tells the kind of a key.

## Consequences

- **Everyone who can read the Workspace can read the summaries** of the selected folders, also people with no access in Granola. The setup, the picker, and the docs say so.
- **Git history keeps the old text** of a note that was deleted or moved.
- **A personal key** makes Granola send private notes to the memory of the worker. They go no further.
- **A deleted note** can stay up to a day, until the next event or the daily sync.
- **Unconfirmed until a run with a real workspace:** whether `updated_at` changes when only the attendees or the links of a note change, whether a `429` has `Retry-After`, and the form of the test event of a webhook.
