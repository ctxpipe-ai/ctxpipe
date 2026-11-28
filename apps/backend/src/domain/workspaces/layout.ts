import { parse as parseYaml } from "yaml"

import { linkedRepositoryUrlSchema } from "./linked-repository-url.js"

export const KNOWLEDGE_SKILL_PATH = ".agents/skills/ctxpipe-knowledge/SKILL.md"
const REPOSITORIES_DIR = "repositories"

export function greenfieldKnowledgePath(area: string, unit: string): string {
  return `knowledge/${slugSegment(area)}/${slugSegment(unit)}.md`
}

/** Knowledge folder for each object kind. */
export const KNOWLEDGE_KIND_FOLDERS: Readonly<Record<string, string>> = {
  Service: "services",
  App: "apps",
  Library: "libraries",
  API: "apis",
  Operation: "operations",
  Pattern: "patterns",
  Database: "databases",
  Infrastructure: "infrastructure",
  Stream: "streams",
  InstructionUnit: "instructions",
  Repository: "codebases",
  Decision: "decisions",
  Team: "teams",
  FeatureGate: "features",
}

/**
 * A part of the dependency list of a Service file,
 * `knowledge/services/<service>.dependencies-<n>.md` (CTX-1487). The
 * `dependencies` skill writes it when the identity lines of its resolved
 * candidates do not fit in the Service file. It is not a package file of a
 * root: the root-to-file map never lists it, so no skill writes a claim on it.
 */
export function isDependencyListPart(path: string): boolean {
  return /^knowledge\/services\/.+\.dependencies-\d+\.md$/.test(path)
}

export function knowledgeAreaFromObjectKind(kind: string): string {
  const mapped = KNOWLEDGE_KIND_FOLDERS[kind.trim()]
  if (mapped) return mapped
  const slug = slugSegment(kind)
  return slug === "item" ? "topics" : slug
}

export function isImportedKnowledgePath(path: string): boolean {
  return path.startsWith("knowledge/imported/")
}

/**
 * True when the path ends in `.md`. With `anyCase`, the extension can have
 * any case (`.MD`, `.Md`), as the knowledge plane reads it (CTX-1730).
 */
export function isMarkdownPath(
  path: string,
  { anyCase = false }: { anyCase?: boolean } = {},
): boolean {
  return (anyCase ? path.toLowerCase() : path).endsWith(".md")
}

/**
 * True when the path holds agent instructions (`AGENTS.md`, `.agents/`).
 * With `anyCase`, the names can have any case.
 */
export function isAgentInstructionPath(
  path: string,
  { anyCase = false }: { anyCase?: boolean } = {},
): boolean {
  const name = anyCase ? path.toLowerCase() : path
  return (
    name === (anyCase ? "agents.md" : "AGENTS.md") ||
    name.startsWith(".agents/")
  )
}

/** With a lowercase path, the check is without case, as the plane reads it. */
export function isLinkedRepositoryDeclaration(path: string): boolean {
  return (
    path.startsWith(`${REPOSITORIES_DIR}/`) &&
    path.endsWith(".md") &&
    !path.slice(REPOSITORIES_DIR.length + 1).includes("/")
  )
}

export function parseSimpleFrontMatter(raw: string): {
  attributes: Record<string, unknown>
  body: string
  malformed: boolean
} {
  const trimmed = raw.replace(/^\uFEFF/, "")
  if (!trimmed.startsWith("---")) {
    return { attributes: {}, body: raw, malformed: false }
  }
  const end = trimmed.indexOf("\n---", 3)
  if (end < 0) return { attributes: {}, body: trimmed, malformed: true }
  const yamlText = trimmed.slice(4, end).trim()
  const body = trimmed.slice(end + 4).replace(/^\n/, "")
  try {
    const parsed = parseYaml(yamlText)
    if (parsed == null) {
      return { attributes: {}, body, malformed: false }
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return { attributes: {}, body: trimmed, malformed: true }
    }
    return {
      attributes: parsed as Record<string, unknown>,
      body,
      malformed: false,
    }
  } catch {
    return { attributes: {}, body: trimmed, malformed: true }
  }
}

export function parseLinkedRepositoryMarkdown(raw: string): {
  git: string
  branch: string | null
  malformed: boolean
} {
  const parsed = parseSimpleFrontMatter(raw)
  if (parsed.malformed) return { git: "", branch: null, malformed: true }
  const git =
    typeof parsed.attributes.git === "string"
      ? parsed.attributes.git.trim()
      : ""
  if (!linkedRepositoryUrlSchema.safeParse(git).success)
    return { git: "", branch: null, malformed: true }
  const branch =
    typeof parsed.attributes.branch === "string"
      ? parsed.attributes.branch.trim() || null
      : null
  return { git, branch, malformed: false }
}

function slugSegment(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || "item"
}
