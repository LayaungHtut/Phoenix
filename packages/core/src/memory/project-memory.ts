export * as ProjectMemory from "./project-memory.js"

import crypto from "crypto"
import fs from "fs/promises"
import path from "path"

export type MemoryCategory = "architecture" | "convention" | "decision" | "gotcha" | "command" | "preference"

export interface MemoryEntry {
  readonly id: string
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly tags: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
}

export interface SaveMemoryInput {
  readonly id?: string
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly tags?: readonly string[]
}

interface MemoryStoreFile {
  readonly version: 1
  readonly entries: readonly MemoryEntry[]
}

export function memoryFilePath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), ".phoenix", "memory.json")
}

export async function loadMemories(workspaceDir: string): Promise<readonly MemoryEntry[]> {
  const filePath = memoryFilePath(workspaceDir)
  const raw = await fs.readFile(filePath, "utf8").catch(() => undefined)
  if (!raw) return []

  try {
    const parsed = JSON.parse(raw) as Partial<MemoryStoreFile>
    if (!Array.isArray(parsed.entries)) return []
    return parsed.entries.filter(isValidMemoryEntry)
  } catch {
    return []
  }
}

export async function saveMemory(workspaceDir: string, input: SaveMemoryInput): Promise<MemoryEntry> {
  const existing = await loadMemories(workspaceDir)
  const now = Date.now()
  const tags = normalizeTags(input.tags)
  const id = input.id?.trim() || generateMemoryId(input.title)

  const prior = existing.find((item) => item.id === id)
  const entry: MemoryEntry = {
    id,
    category: input.category,
    title: input.title.trim(),
    content: input.content.trim(),
    tags,
    createdAt: prior?.createdAt ?? now,
    updatedAt: now,
  }

  const next = [...existing.filter((item) => item.id !== id), entry].toSorted(
    (left, right) => right.updatedAt - left.updatedAt,
  )

  await writeMemories(workspaceDir, next)
  return entry
}

export async function deleteMemory(workspaceDir: string, id: string): Promise<boolean> {
  const existing = await loadMemories(workspaceDir)
  const filtered = existing.filter((item) => item.id !== id)
  if (filtered.length === existing.length) return false
  await writeMemories(workspaceDir, filtered)
  return true
}

export async function searchMemory(
  workspaceDir: string,
  options: { readonly query?: string; readonly category?: MemoryCategory; readonly limit?: number } = {},
): Promise<readonly MemoryEntry[]> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 20))
  const all = await loadMemories(workspaceDir)
  const byCategory = options.category ? all.filter((item) => item.category === options.category) : all

  const query = options.query?.trim().toLowerCase()
  if (!query) return byCategory.slice(0, limit)

  const tokens = query.split(/\s+/).filter((t) => t.length >= 2)
  const scored = byCategory
    .map((entry) => ({ entry, score: scoreMemory(entry, query, tokens) }))
    .filter((item) => item.score > 0)
    .toSorted((left, right) => right.score - left.score || right.entry.updatedAt - left.entry.updatedAt)

  return scored.slice(0, limit).map((item) => item.entry)
}

export function formatMemoryForPrompt(entries: readonly MemoryEntry[], maxChars = 2400): string {
  if (entries.length === 0) return ""
  const lines: string[] = ["# Phoenix Project Memory (persistent across sessions)"]
  let total = lines[0]?.length ?? 0

  for (const entry of entries) {
    const tagSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : ""
    const line = `- (${entry.category}) **${entry.title}**${tagSuffix}: ${entry.content}`
    if (total + line.length + 1 > maxChars) break
    lines.push(line)
    total += line.length + 1
  }

  return lines.length > 1 ? lines.join("\n") : ""
}

async function writeMemories(workspaceDir: string, entries: readonly MemoryEntry[]): Promise<void> {
  const filePath = memoryFilePath(workspaceDir)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const payload: MemoryStoreFile = { version: 1, entries }
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
}

function isValidMemoryEntry(value: unknown): value is MemoryEntry {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === "string" &&
    typeof record.category === "string" &&
    typeof record.title === "string" &&
    typeof record.content === "string" &&
    Array.isArray(record.tags) &&
    typeof record.createdAt === "number" &&
    typeof record.updatedAt === "number"
  )
}

function normalizeTags(tags: readonly string[] | undefined): readonly string[] {
  if (!tags) return []
  return Array.from(new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean)))
}

function generateMemoryId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
  const suffix = crypto.randomBytes(3).toString("hex")
  return slug ? `${slug}-${suffix}` : `mem-${suffix}`
}

function scoreMemory(entry: MemoryEntry, query: string, tokens: readonly string[]): number {
  const title = entry.title.toLowerCase()
  const content = entry.content.toLowerCase()
  const tags = entry.tags.join(" ").toLowerCase()

  let score = 0
  if (title.includes(query)) score += 10
  if (tags.includes(query)) score += 8
  if (content.includes(query)) score += 5

  for (const token of tokens) {
    if (title.includes(token)) score += 3
    if (tags.includes(token)) score += 2.5
    if (content.includes(token)) score += 1
  }
  return score
}
