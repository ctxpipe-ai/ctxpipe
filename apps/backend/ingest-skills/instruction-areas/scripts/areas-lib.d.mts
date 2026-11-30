// The exports of areas-lib.mjs that the host uses (`joinAreaSource` in
// apps/backend/src/domain/ingestion/area-file.ts). The type check of the UI
// reads the backend sources and does not read a script, so the host needs
// this declaration.

type Evidence = {
  basis: "documented" | "inferred"
  paths: string[]
  pattern?: string
}
type Rule = {
  section: "rules" | "replaced"
  key: string
  value: string
  core: boolean
  text: string
  sources: Map<string, Evidence>
}
type AreaFile = {
  front: string
  sources: string[]
  area: {
    title: string
    summary: string
    rules: Rule[]
    notes: Array<{ source: string; text: string }>
  }
  human: string[]
}

export function parseAreaFile(text: string): AreaFile | { error: string }

export function compareRules(
  candidates: Rule[],
  fileRules: Rule[],
): { decision: "same" | "between" | "different"; conflicts: Rule[] }

export function joinSource(input: {
  file: Pick<AreaFile, "front" | "area" | "human">
  source: string
  rules: Rule[]
  notes: string[]
  keep?: boolean
}): {
  text: string | null
  leftOut: Array<{ limit: string; rule: string | null }>
}
