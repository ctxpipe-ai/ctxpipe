import {
  GOOGLE_DRIVE_MIME_TYPES,
  GOOGLE_DRIVE_SOURCE_MAX_FILES,
} from "backend/domain/workspace-sources/providers/google-drive"

/**
 * The part of the Google Picker API that ctxpipe uses
 * (https://developers.google.com/workspace/drive/picker/reference).
 */
type DocsView = {
  setIncludeFolders: (include: boolean) => DocsView
  setEnableDrives: (enabled: boolean) => DocsView
  setMimeTypes: (mimeTypes: string) => DocsView
}
type PickerBuilder = {
  addView: (view: DocsView) => PickerBuilder
  enableFeature: (feature: string) => PickerBuilder
  setAppId: (projectNumber: string) => PickerBuilder
  setCallback: (
    callback: (answer: {
      action: string
      docs?: Array<{ id: string }>
    }) => void,
  ) => PickerBuilder
  setDeveloperKey: (apiKey: string) => PickerBuilder
  setMaxItems: (max: number) => PickerBuilder
  setOAuthToken: (accessToken: string) => PickerBuilder
  build: () => { setVisible: (visible: boolean) => void; dispose: () => void }
}
type GoogleWindow = Window & {
  gapi?: {
    load: (
      library: "picker",
      options: { callback: () => void; onerror: () => void },
    ) => void
  }
  google?: {
    picker?: {
      DocsView: new (viewId: string) => DocsView
      PickerBuilder: new () => PickerBuilder
      ViewId: { DOCS: string }
      Feature: { MULTISELECT_ENABLED: string }
    }
  }
}

const LOAD_ERROR =
  "Could not load the Google Picker. Allow apis.google.com in your browser, then try again."

async function loadPicker() {
  const page: GoogleWindow = window
  if (!page.gapi)
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script")
      script.src = "https://apis.google.com/js/api.js"
      script.onload = () => resolve()
      script.onerror = () => {
        script.remove()
        reject(new Error(LOAD_ERROR))
      }
      document.head.append(script)
    })
  await new Promise<void>((resolve, reject) => {
    const onerror = () => reject(new Error(LOAD_ERROR))
    if (page.gapi) page.gapi.load("picker", { callback: resolve, onerror })
    else onerror()
  })
  if (!page.google?.picker) throw new Error(LOAD_ERROR)
  return page.google.picker
}

/**
 * Opens the Google Picker above the page, and gives the ids of the files that
 * the person picked. An empty list is a cancel.
 */
export async function pickGoogleDriveFiles(input: {
  accessToken: string
  apiKey: string
  projectNumber: string
}): Promise<string[]> {
  const api = await loadPicker()
  const view = () =>
    new api.DocsView(api.ViewId.DOCS)
      .setIncludeFolders(true)
      .setMimeTypes(Object.values(GOOGLE_DRIVE_MIME_TYPES).join(","))
  return new Promise((resolve, reject) => {
    const picker = new api.PickerBuilder()
      .addView(view())
      .addView(view().setEnableDrives(true))
      .enableFeature(api.Feature.MULTISELECT_ENABLED)
      .setMaxItems(GOOGLE_DRIVE_SOURCE_MAX_FILES)
      .setAppId(input.projectNumber)
      .setDeveloperKey(input.apiKey)
      .setOAuthToken(input.accessToken)
      .setCallback(({ action, docs }) => {
        // The other actions tell that the Picker loads or changes its view.
        if (!["picked", "cancel", "error"].includes(action)) return
        picker.dispose()
        if (action === "error")
          reject(new Error("The Google Picker stopped. Try again."))
        else
          resolve(action === "picked" ? (docs ?? []).map(({ id }) => id) : [])
      })
      .build()
    const before = new Set(document.body.children)
    picker.setVisible(true)
    // The Picker opens above our dialog. Without this mark, React Aria hides
    // it from assistive technology, takes the focus back, and closes the
    // dialog on a click in it. Its class names come later, so the mark goes
    // on each new element.
    for (const element of document.body.children)
      if (!before.has(element))
        element.setAttribute("data-react-aria-top-layer", "true")
  })
}
