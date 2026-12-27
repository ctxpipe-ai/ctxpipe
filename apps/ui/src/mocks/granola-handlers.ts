import { HttpResponse, http } from "msw"

import type {
  GranolaConnectorStatus,
  GranolaFolder,
} from "@/features/connectors/queries/granola-connector"

/** The folders of the story workspace. "Weekly" is a subfolder. */
const GRANOLA_STORY_FOLDERS: GranolaFolder[] = [
  { id: "fol_Hiring00000000", name: "Hiring", parentId: null },
  { id: "fol_Product0000000", name: "Product decisions", parentId: null },
  { id: "fol_Weekly00000000", name: "Weekly", parentId: "fol_Product0000000" },
]

export const granolaStoryStatus = (
  overrides: Partial<GranolaConnectorStatus> = {},
): GranolaConnectorStatus => ({
  status: "installed",
  workspaceName: "Acme",
  webhookUrl:
    "https://app.example.com/api/v1/webhook/granola/con_story_granola",
  webhookConfigured: false,
  problem: null,
  ...overrides,
})

export function granolaStatusHandler(status: GranolaConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/granola/status",
      ),
    () => HttpResponse.json(status),
  )
}

/** The folder list of the scope picker. */
export const granolaFoldersHandler = http.get(
  ({ request }) =>
    new URL(request.url).pathname.endsWith(
      "/api/v1/connectors/granola/folders",
    ),
  () => HttpResponse.json({ items: GRANOLA_STORY_FOLDERS }),
)
