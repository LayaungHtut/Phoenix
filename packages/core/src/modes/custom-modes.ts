export * as CustomModes from "./custom-modes.js"

import fs from "fs/promises"
import path from "path"

export interface CustomModeDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly kind: "primary" | "subagent"
  readonly instructions: string
  readonly allowTools: readonly string[]
  readonly denyTools: readonly string[]
  readonly fileGlobs: readonly string[]
  readonly source: "builtin" | "global" | "project"
  readonly filePath?: string
}

export const BUILTIN_MODES: readonly CustomModeDefinition[] = [
  {
    id: "architect",
    name: "Architect",
    description: "Read-only system designer using Repo Map and Code Search to design clean architectures before edits.",
    kind: "primary",
    instructions: [
      "You are in Phoenix Architect mode.",
      "Focus on high-level system design, module boundaries, trade-offs, and clear implementation plans.",
      "Use `repo_map` and `code_search` first to understand the codebase structure before proposing changes.",
      "Do not modify files directly in Architect mode; ask the user to switch to Build mode to implement.",
    ].join("\n"),
    allowTools: ["read", "glob", "grep", "repo_map", "code_search", "question"],
    denyTools: ["edit", "write", "patch", "shell"],
    fileGlobs: [],
    source: "builtin",
  },
  {
    id: "debug",
    name: "Debug",
    description: "Systematic bug investigator focused on root-cause analysis, minimal repros, and verified fixes.",
    kind: "primary",
    instructions: [
      "You are in Phoenix Debug mode.",
      "Reproduce the failure first, trace the exact root cause with evidence from logs/tests/code, and apply minimal targeted fixes.",
      "Always verify the fix by re-running the failing test or reproduction command.",
    ].join("\n"),
    allowTools: [],
    denyTools: [],
    fileGlobs: [],
    source: "builtin",
  },
  {
    id: "review",
    name: "Review",
    description: "Read-only code reviewer auditing diffs for bugs, security risks, regressions, and style consistency.",
    kind: "primary",
    instructions: [
      "You are in Phoenix Review mode.",
      "Inspect diffs and affected code paths for correctness, security issues, missing edge cases, and test coverage.",
      "Report concrete findings with file paths and line numbers. Do not edit files in Review mode.",
    ].join("\n"),
    allowTools: ["read", "glob", "grep", "repo_map", "code_search", "checkpoint_diff"],
    denyTools: ["edit", "write", "patch"],
    fileGlobs: [],
    source: "builtin",
  },
]

export function parseFrontmatterDocument(raw: string): {
  readonly attributes: Readonly<Record<string, string>>
  readonly body: string
} {
  const normalized = raw.replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) {
    return { attributes: {}, body: normalized.trim() }
  }
  const end = normalized.indexOf("\n---", 4)
  if (end === -1) {
    return { attributes: {}, body: normalized.trim() }
  }

  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).trim()
  const attributes: Record<string, string> = {}

  for (const line of header.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const sep = trimmed.indexOf(":")
    if (sep === -1) continue
    const key = trimmed.slice(0, sep).trim()
    const rawValue = trimmed.slice(sep + 1).trim()
    if (!key) continue
    attributes[key] = stripQuotes(rawValue)
  }

  return { attributes, body }
}

export function parseModeMarkdown(
  raw: string,
  fallbackId: string,
  source: "global" | "project",
  filePath: string,
): CustomModeDefinition {
  const { attributes, body } = parseFrontmatterDocument(raw)
  const id = sanitizeSlug(attributes.id || fallbackId)
  const name = attributes.name || toTitleCase(id)
  const description = attributes.description || `Custom Phoenix mode (${name})`
  const kind = attributes.mode === "subagent" ? "subagent" : "primary"

  return {
    id,
    name,
    description,
    kind,
    instructions: body || `You are operating in the ${name} custom mode.`,
    allowTools: parseCsvList(attributes.allowTools ?? attributes.allow_tools),
    denyTools: parseCsvList(attributes.denyTools ?? attributes.deny_tools),
    fileGlobs: parseCsvList(attributes.fileGlobs ?? attributes.file_globs),
    source,
    filePath,
  }
}

export async function discoverCustomModes(options: {
  readonly workspaceDir: string
  readonly globalDir: string
}): Promise<readonly CustomModeDefinition[]> {
  const byId = new Map<string, CustomModeDefinition>()
  for (const mode of BUILTIN_MODES) {
    byId.set(mode.id, mode)
  }

  const globalModesDir = path.join(options.globalDir, "modes")
  const projectModesDir = path.join(options.workspaceDir, ".phoenix", "modes")

  for (const mode of await loadModesFromDirectory(globalModesDir, "global")) {
    byId.set(mode.id, mode)
  }
  for (const mode of await loadModesFromDirectory(projectModesDir, "project")) {
    byId.set(mode.id, mode)
  }

  return Array.from(byId.values()).toSorted((left, right) => left.id.localeCompare(right.id))
}

async function loadModesFromDirectory(
  directory: string,
  source: "global" | "project",
): Promise<readonly CustomModeDefinition[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
  const modes: CustomModeDefinition[] = []

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue
    const filePath = path.join(directory, entry.name)
    const raw = await fs.readFile(filePath, "utf8").catch(() => undefined)
    if (raw === undefined) continue
    const fallbackId = path.basename(entry.name, path.extname(entry.name))
    modes.push(parseModeMarkdown(raw, fallbackId, source, filePath))
  }

  return modes
}

function parseCsvList(value: string | undefined): readonly string[] {
  if (!value) return []
  return value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((item) => stripQuotes(item.trim()))
    .filter(Boolean)
}

function stripQuotes(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

function sanitizeSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function toTitleCase(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`)
    .join(" ")
}
