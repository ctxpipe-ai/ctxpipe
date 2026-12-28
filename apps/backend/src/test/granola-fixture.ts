import { vi } from "vitest"

/**
 * Answers of the Granola API with made-up data. The shapes come from the
 * OpenAPI document of Granola:
 * https://docs.granola.ai/api-reference/openapi.json
 */

type Row = Record<string, unknown>

export const GRANOLA_FOLDER = "fol_AAAAAAAAAAAAAA"
export const GRANOLA_SUBFOLDER = "fol_BBBBBBBBBBBBBB"
export const GRANOLA_OTHER_FOLDER = "fol_CCCCCCCCCCCCCC"

/** Text that must never leave the client. */
export const GRANOLA_PRIVATE_TEXT = "Zebra private words"

export const granolaApiFolder = (overrides: Row = {}): Row => ({
  id: GRANOLA_FOLDER,
  object: "folder",
  name: "Product decisions",
  parent_folder_id: null,
  space_id: "spa_8kTq2mWxLp4Rz7",
  ...overrides,
})

/** A note id from a short number. */
export const granolaNoteId = (n: number) => `not_${String(n).padStart(14, "0")}`

/** A note in the list of a folder: it has no content. */
export const granolaApiListedNote = (overrides: Row = {}): Row => ({
  id: granolaNoteId(1),
  object: "note",
  title: "Checkout retry review",
  owner: { name: "Oat Benson", email: "oat@example.com" },
  created_at: "2026-10-20T15:30:00Z",
  updated_at: "2026-10-20T16:45:00Z",
  deleted_at: null,
  ...overrides,
})

/**
 * The full note, as a personal key of its owner gets it: with private notes,
 * and here also with a transcript, which ctxpipe never asks for.
 */
export const granolaApiNote = (overrides: Row = {}): Row => ({
  ...granolaApiListedNote(),
  web_url: "https://notes.granola.ai/d/f3e45e0f-24cc-480b-9a6c-8b1f5e3d7a2c",
  calendar_event: {
    event_title: `${GRANOLA_PRIVATE_TEXT} calendar`,
    invitees: [{ email: "raisin@example.com" }],
    organiser: "oat@example.com",
    calendar_event_id: "calendar-event-1",
    scheduled_start_time: "2026-10-20T15:30:00Z",
    scheduled_end_time: "2026-10-20T16:30:00Z",
  },
  attachments: [
    {
      id: "att_4y6LduVdwSKC27",
      object: "attachment",
      type: "screenshot",
      url: "https://files.example.com/signed?token=abc",
      width: 100,
      height: 100,
      description: `${GRANOLA_PRIVATE_TEXT} screenshot`,
    },
  ],
  attendees: [
    { name: "Oat Benson", email: "oat@example.com" },
    { name: null, email: "nameless@example.com" },
    { name: "raisin@example.com", email: "raisin@example.com" },
    { name: "Raisin Patel", email: "raisin@example.com" },
  ],
  folder_membership: [granolaApiFolder()],
  space_membership: [],
  summary_text: "We retry a checkout three times.",
  summary_markdown:
    "### Decisions\n\n- Retry a checkout **three** times, see [the change](https://github.com/acme/checkout-api/pull/12)\n- Tracked in ENG-42",
  links: [
    {
      url: "https://www.notion.so/acme/Retry-plan-1f2e3d4c5b6a49788695a4b3c2d1e0f9",
      label: "Notion - Retry plan",
    },
    { url: "https://acme.zoom.us/j/99999?pwd=abc", label: "Join the call" },
  ],
  private_notes_text: `${GRANOLA_PRIVATE_TEXT} text`,
  private_notes_markdown: `- ${GRANOLA_PRIVATE_TEXT} markdown`,
  transcript: [
    {
      speaker: { source: "microphone", attribution: "me" },
      text: `${GRANOLA_PRIVATE_TEXT} transcript`,
      start_time: "2026-10-20T15:30:00Z",
      end_time: "2026-10-20T15:30:04Z",
    },
  ],
  ...overrides,
})

/**
 * Let the requests of a sync start without their pace of 200 ms, so that a
 * test with many requests ends in time.
 */
export function withoutGranolaPace() {
  const wait = globalThis.setTimeout
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms = 0,
  ) => wait(run, ms <= 200 ? 0 : ms)) as typeof setTimeout)
}
