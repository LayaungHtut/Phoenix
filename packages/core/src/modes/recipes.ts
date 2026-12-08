export * as Recipes from "./recipes.js"

import fs from "fs/promises"
import path from "path"
import { CustomModes } from "./custom-modes.js"

export interface RecipeParameter {
  readonly name: string
  readonly description?: string
  readonly required: boolean
  readonly default?: string
}

export interface RecipeDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly mode?: string
  readonly extensions: readonly string[]
  readonly parameters: readonly RecipeParameter[]
  readonly prompt: string
  readonly source: "global" | "project"
  readonly filePath: string
}

export interface RenderedRecipe {
  readonly id: string
  readonly name: string
  readonly mode?: string
  readonly extensions: readonly string[]
  readonly prompt: string
  readonly resolvedParams: Readonly<Record<string, string>>
}

export async function discoverRecipes(options: {
  readonly workspaceDir: string
  readonly globalDir: string
}): Promise<readonly RecipeDefinition[]> {
  const byId = new Map<string, RecipeDefinition>()

  const globalDir = path.join(options.globalDir, "recipes")
  const projectDir = path.join(options.workspaceDir, ".phoenix", "recipes")

  for (const recipe of await loadRecipesFromDirectory(globalDir, "global")) {
    byId.set(recipe.id, recipe)
  }
  for (const recipe of await loadRecipesFromDirectory(projectDir, "project")) {
    byId.set(recipe.id, recipe)
  }

  return Array.from(byId.values()).toSorted((left, right) => left.id.localeCompare(right.id))
}

export function renderRecipe(
  recipe: RecipeDefinition,
  provided: Readonly<Record<string, string>> = {},
): RenderedRecipe {
  const resolved: Record<string, string> = {}
  const missing: string[] = []

  for (const param of recipe.parameters) {
    const value = provided[param.name] ?? param.default
    if (value === undefined || value === "") {
      if (param.required) missing.push(param.name)
      continue
    }
    resolved[param.name] = value
  }

  // Also include extra ad-hoc parameters passed by caller.
  for (const [key, value] of Object.entries(provided)) {
    if (!(key in resolved) && value !== undefined) resolved[key] = value
  }

  if (missing.length > 0) {
    throw new Error(`Recipe "${recipe.id}" is missing required parameter(s): ${missing.join(", ")}`)
  }

  const prompt = recipe.prompt.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (match, key: string) => {
    const replacement = resolved[key]
    return replacement !== undefined ? replacement : match
  })

  return {
    id: recipe.id,
    name: recipe.name,
    mode: recipe.mode,
    extensions: recipe.extensions,
    prompt,
    resolvedParams: resolved,
  }
}

async function loadRecipesFromDirectory(
  directory: string,
  source: "global" | "project",
): Promise<readonly RecipeDefinition[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
  const recipes: RecipeDefinition[] = []

  for (const entry of entries) {
    if (!entry.isFile()) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (ext !== ".json" && ext !== ".md" && ext !== ".yaml" && ext !== ".yml") continue

    const filePath = path.join(directory, entry.name)
    const raw = await fs.readFile(filePath, "utf8").catch(() => undefined)
    if (raw === undefined) continue

    const fallbackId = path.basename(entry.name, ext)
    const parsed = parseRecipeFile(raw, ext, fallbackId, source, filePath)
    if (parsed) recipes.push(parsed)
  }

  return recipes
}

function parseRecipeFile(
  raw: string,
  ext: string,
  fallbackId: string,
  source: "global" | "project",
  filePath: string,
): RecipeDefinition | undefined {
  if (ext === ".json") return parseJsonRecipe(raw, fallbackId, source, filePath)
  if (ext === ".md") return parseMarkdownRecipe(raw, fallbackId, source, filePath)
  return parseYamlRecipe(raw, fallbackId, source, filePath)
}

function parseJsonRecipe(
  raw: string,
  fallbackId: string,
  source: "global" | "project",
  filePath: string,
): RecipeDefinition | undefined {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    const prompt = typeof data.prompt === "string" ? data.prompt : typeof data.instructions === "string" ? data.instructions : ""
    if (!prompt.trim()) return undefined

    const id = typeof data.id === "string" && data.id.trim() ? data.id.trim() : fallbackId
    const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : id
    const description = typeof data.description === "string" ? data.description.trim() : `Phoenix recipe (${name})`
    const mode = typeof data.mode === "string" && data.mode.trim() ? data.mode.trim() : undefined
    const extensions = Array.isArray(data.extensions)
      ? data.extensions.filter((item): item is string => typeof item === "string")
      : []
    const parameters = Array.isArray(data.parameters)
      ? data.parameters
          .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
          .map((item): RecipeParameter => ({
            name: String(item.name ?? ""),
            description: typeof item.description === "string" ? item.description : undefined,
            required: item.required === true,
            default: typeof item.default === "string" ? item.default : undefined,
          }))
          .filter((item) => item.name.length > 0)
      : inferParametersFromPrompt(prompt)

    return { id, name, description, mode, extensions, parameters, prompt: prompt.trim(), source, filePath }
  } catch {
    return undefined
  }
}

function parseMarkdownRecipe(
  raw: string,
  fallbackId: string,
  source: "global" | "project",
  filePath: string,
): RecipeDefinition | undefined {
  const { attributes, body } = CustomModes.parseFrontmatterDocument(raw)
  if (!body) return undefined

  const id = (attributes.id || fallbackId).trim()
  const name = (attributes.name || id).trim()
  const description = (attributes.description || `Phoenix recipe (${name})`).trim()
  const mode = attributes.mode?.trim() || undefined
  const extensions = splitCsv(attributes.extensions ?? attributes.mcp)
  const declaredParams = parseCompactParams(attributes.parameters)
  const parameters = declaredParams.length > 0 ? declaredParams : inferParametersFromPrompt(body)

  return { id, name, description, mode, extensions, parameters, prompt: body, source, filePath }
}

function parseYamlRecipe(
  raw: string,
  fallbackId: string,
  source: "global" | "project",
  filePath: string,
): RecipeDefinition | undefined {
  const normalized = raw.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  const attrs: Record<string, string> = {}
  let promptLines: string[] = []
  let inPromptBlock = false

  for (const line of lines) {
    if (inPromptBlock) {
      if (line.startsWith("  ") || line.startsWith("\t") || line.trim() === "") {
        promptLines.push(line.replace(/^(?:  |\t)/, ""))
        continue
      }
      inPromptBlock = false
    }

    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const sep = trimmed.indexOf(":")
    if (sep === -1) continue
    const key = trimmed.slice(0, sep).trim()
    const val = trimmed.slice(sep + 1).trim()
    if ((key === "prompt" || key === "instructions") && (val === "|" || val === ">")) {
      inPromptBlock = true
      promptLines = []
      continue
    }
    attrs[key] = stripQuotes(val)
  }

  const prompt = (promptLines.length > 0 ? promptLines.join("\n") : attrs.prompt ?? attrs.instructions ?? "").trim()
  if (!prompt) return undefined

  const id = (attrs.id || fallbackId).trim()
  const name = (attrs.name || id).trim()
  const description = (attrs.description || `Phoenix recipe (${name})`).trim()
  const mode = attrs.mode?.trim() || undefined
  const extensions = splitCsv(attrs.extensions ?? attrs.mcp)
  const declaredParams = parseCompactParams(attrs.parameters)
  const parameters = declaredParams.length > 0 ? declaredParams : inferParametersFromPrompt(prompt)

  return { id, name, description, mode, extensions, parameters, prompt, source, filePath }
}

function inferParametersFromPrompt(prompt: string): readonly RecipeParameter[] {
  const names = new Set<string>()
  for (const match of prompt.matchAll(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g)) {
    const name = match[1]
    if (name) names.add(name)
  }
  return Array.from(names).map((name) => ({ name, required: true }))
}

function parseCompactParams(raw: string | undefined): readonly RecipeParameter[] {
  if (!raw) return []
  return splitCsv(raw).map((token) => {
    const [left, defaultVal] = token.split("=")
    const cleanLeft = (left ?? "").trim()
    const optional = cleanLeft.endsWith("?") || defaultVal !== undefined
    const name = cleanLeft.replace(/\?$/, "")
    return {
      name,
      required: !optional,
      default: defaultVal !== undefined ? stripQuotes(defaultVal.trim()) : undefined,
    }
  }).filter((p) => p.name.length > 0)
}

function splitCsv(value: string | undefined): readonly string[] {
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
