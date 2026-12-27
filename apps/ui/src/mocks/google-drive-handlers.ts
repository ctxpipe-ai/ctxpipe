import { HttpResponse, http } from "msw"

import type {
  GoogleDriveConnectorStatus,
  GoogleDrivePickedFiles,
} from "@/features/connectors/queries/google-drive-connector"

/** True for a request to this path of the Google Drive connector routes. */
export const googleDrivePath =
  (path: string) =>
  ({ request }: { request: Request }) =>
    new URL(request.url).pathname.endsWith(
      `/api/v1/connectors/google-drive${path}`,
    )

const DOCUMENT = "application/vnd.google-apps.document"

/** The files that a person picked for the story connection. */
export const GOOGLE_DRIVE_STORY_FILES = [
  { id: "1LaunchPlan0001", name: "Launch plan", mimeType: DOCUMENT },
  {
    id: "1RoadmapDeck002",
    name: "Roadmap 2027",
    mimeType: "application/vnd.google-apps.presentation",
  },
]

/** The file that the Google Picker of the stories picks. */
export const GOOGLE_DRIVE_STORY_PICK = {
  id: "1OnCallNotes003",
  name: "On-call handover notes",
  mimeType: DOCUMENT,
}

export const googleDriveSetupHandler = (isConfigured = true) =>
  http.get(googleDrivePath("/setup"), () => HttpResponse.json({ isConfigured }))

export const googleDriveStatusHandler = (
  status: GoogleDriveConnectorStatus["status"] = "installed",
) =>
  http.get(googleDrivePath("/status"), () =>
    HttpResponse.json({ status, accountName: "Robin Lee" }),
  )

export const googleDriveFilesHandler = (
  answer: Partial<GoogleDrivePickedFiles> = {},
) =>
  http.get(googleDrivePath("/files"), () =>
    HttpResponse.json({
      canPick: true,
      files: GOOGLE_DRIVE_STORY_FILES,
      ...answer,
    }),
  )

/**
 * A stand-in for the script of the Google Picker. As the real one, it adds
 * its elements to the page and calls back with the picked files.
 */
const PICKER_SCRIPT = `
  let callback
  const dialog = document.createElement("div")
  const picker = {
    dispose: () => dialog.remove(),
    setVisible: () => {
      dialog.replaceChildren()
      dialog.setAttribute("role", "dialog")
      dialog.setAttribute("aria-label", "Google Picker")
      for (const [label, answer] of [
        ["Select a file", { action: "picked", docs: [{ id: "${GOOGLE_DRIVE_STORY_PICK.id}" }] }],
        ["Cancel the Picker", { action: "cancel" }],
      ]) {
        const button = document.createElement("button")
        button.textContent = label
        button.onclick = () => callback(answer)
        dialog.append(button)
      }
      document.body.append(dialog)
      callback({ action: "loaded" })
    },
  }
  // Each method of a builder gives the builder.
  const builder = new Proxy({}, {
    get: (_, name) => (value) => {
      if (name === "setCallback") callback = value
      return name === "build" ? picker : builder
    },
  })
  window.gapi = { load: (_, options) => options.callback() }
  window.google = { picker: {
    DocsView: function () { return builder },
    PickerBuilder: function () { return builder },
    ViewId: { DOCS: "all" },
    Feature: { MULTISELECT_ENABLED: "multiselectEnabled" },
  } }
`

export const googlePickerHandlers = [
  http.get(
    "https://apis.google.com/js/api.js",
    () =>
      new HttpResponse(PICKER_SCRIPT, {
        headers: { "content-type": "text/javascript" },
      }),
  ),
  http.post(googleDrivePath("/picker-token"), () =>
    HttpResponse.json({
      accessToken: "story-token",
      apiKey: "story-key",
      projectNumber: "123456789012",
    }),
  ),
]
