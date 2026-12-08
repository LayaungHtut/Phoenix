export * as RepoMap from "./repo-map.js"

import fs from "fs/promises"
import path from "path"
import { PageRank, type GraphFile, type RankedSymbol } from "./pagerank.js"
import { SymbolExtractor, type SymbolDefinition, type SymbolKind } from "./symbol-extractor.js"

export interface RepoMapOptions {
  readonly root: string
  readonly subPath?: string
  readonly focusFiles?: readonly string[]
  readonly focusSymbols?: readonly string[]
  readonly maxTokens?: number
  readonly maxFiles?: number
}

export interface RepoMapResult {
  readonly root: string
  readonly map: string
  readonly indexedFiles: number
  readonly includedFiles: number
  readonly includedSymbols: number
  readonly estimatedTokens: number
  readonly truncated: boolean
}

export interface CodeSearchOptions {
  readonly root: string
  readonly query: string
  readonly subPath?: string
  readonly kind?: SymbolKind
  readonly limit?: number
  readonly maxFiles?: number
}

export interface CodeSearchHit {
  readonly path: string
  readonly name: string
  readonly kind: SymbolKind
  readonly line: number
  readonly signature: string
  readonly exported: boolean
  readonly score: number
}

export interface CodeSearchResult {
  readonly hits: readonly CodeSearchHit[]
  readonly indexedFiles: number
  readonly totalMatches: number
}

interface CachedFileEntry {
  readonly mtimeMs: number
  readonly size: number
  readonly file: GraphFile
}

const DEFAULT_MAX_TOKENS = 1200
const DEFAULT_MAX_FILES = 2500
const MAX_FILE_BYTES = 256 * 1024
const CHARS_PER_TOKEN = 4

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "coverage",
  ".idea",
  ".vscode",
  ".opencode",
  "tmp",
])

/** Process-local incremental cache keyed by workspace root -> relativePath -> parsed entry. */
const workspaceCaches = new Map<string, Map<string, CachedFileEntry>>()

export function clearCache(root?: string) {
  if (root) {
    workspaceCaches.delete(path.resolve(root))
    return
  }
  workspaceCaches.clear()
}

export async function indexWorkspace(root: string, subPath?: string, maxFiles = DEFAULT_MAX_FILES): Promise<readonly GraphFile[]> {
  const resolvedRoot = path.resolve(root)
  const scanRoot = subPath ? path.resolve(resolvedRoot, subPath) : resolvedRoot
  const cache = getWorkspaceCache(resolvedRoot)

  const relativePaths = await discoverCodeFiles(resolvedRoot, scanRoot, maxFiles)
  const present = new Set(relativePaths)

  // Drop deleted files when indexing the full root.
  if (!subPath) {
    for (const cachedPath of cache.keys()) {
      if (!present.has(cachedPath)) cache.delete(cachedPath)
    }
  }

  const results: GraphFile[] = []
  const batchSize = 32
  for (let start = 0; start < relativePaths.length; start += batchSize) {
    const batch = relativePaths.slice(start, start + batchSize)
    const parsed = await Promise.all(
      batch.map(async (relPath) => {
        const absPath = path.join(resolvedRoot, relPath)
        const stat = await fs.stat(absPath).catch(() => undefined)
        if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined

        const cached = cache.get(relPath)
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          return cached.file
        }

        const content = await fs.readFile(absPath, "utf8").catch(() => undefined)
        if (content === undefined) return undefined

        const extracted = SymbolExtractor.extractSymbols(relPath, content)
        if (!extracted) return undefined

        const file: GraphFile = {
          path: relPath,
          definitions: extracted.definitions,
          references: extracted.references,
        }
        cache.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, file })
        return file
      }),
    )
    for (const item of parsed) {
      if (item) results.push(item)
    }
  }

  return results
}

export async function buildRepoMap(options: RepoMapOptions): Promise<RepoMapResult> {
  const maxTokens = Math.max(150, options.maxTokens ?? DEFAULT_MAX_TOKENS)
  const files = await indexWorkspace(options.root, options.subPath, options.maxFiles ?? DEFAULT_MAX_FILES)

  const ranked = PageRank.computeFilePageRank({
    files,
    focusFiles: options.focusFiles,
    focusSymbols: options.focusSymbols,
  })

  if (ranked.symbols.length === 0) {
    const fallback = files
      .slice(0, 40)
      .map((file) => file.path)
      .join("\n")
    return {
      root: path.resolve(options.root),
      map: fallback || "No supported source files found.",
      indexedFiles: files.length,
      includedFiles: Math.min(files.length, 40),
      includedSymbols: 0,
      estimatedTokens: estimateTokens(fallback),
      truncated: files.length > 40,
    }
  }

  const fitted = fitSymbolsToTokenBudget(ranked.symbols, maxTokens)
  return {
    root: path.resolve(options.root),
    map: fitted.text,
    indexedFiles: files.length,
    includedFiles: fitted.fileCount,
    includedSymbols: fitted.symbolCount,
    estimatedTokens: estimateTokens(fitted.text),
    truncated: fitted.symbolCount < ranked.symbols.length,
  }
}

export async function searchCodeIndex(options: CodeSearchOptions): Promise<CodeSearchResult> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 20))
  const files = await indexWorkspace(options.root, options.subPath, options.maxFiles ?? DEFAULT_MAX_FILES)
  const queryTokens = tokenizeIdentifier(options.query)
  if (queryTokens.length === 0) {
    return { hits: [], indexedFiles: files.length, totalMatches: 0 }
  }

  const ranked = PageRank.computeFilePageRank({
    files,
    focusSymbols: queryTokens,
  })

  const fileRankMap = new Map(ranked.files.map((item) => [item.path, item.score]))
  const maxRank = ranked.files[0]?.score || 1

  const rawQuery = options.query.trim().toLowerCase()
  const matches: CodeSearchHit[] = []

  for (const file of files) {
    const normalizedRank = (fileRankMap.get(file.path) ?? 0) / maxRank
    const pathTokens = tokenizeIdentifier(file.path)

    for (const def of file.definitions) {
      if (options.kind && def.kind !== options.kind) continue

      const lexical = scoreSymbolMatch(rawQuery, queryTokens, def, file.path, pathTokens)
      if (lexical <= 0) continue

      const exportBoost = def.exported ? 1.15 : 1.0
      const structuralBoost = 1 + normalizedRank * 0.45
      const score = Number((lexical * exportBoost * structuralBoost).toFixed(4))

      matches.push({
        path: file.path,
        name: def.name,
        kind: def.kind,
        line: def.line,
        signature: def.signature,
        exported: def.exported,
        score,
      })
    }
  }

  const sorted = matches.toSorted(
    (left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.line - right.line,
  )

  return {
    hits: sorted.slice(0, limit),
    indexedFiles: files.length,
    totalMatches: sorted.length,
  }
}

function getWorkspaceCache(resolvedRoot: string): Map<string, CachedFileEntry> {
  const existing = workspaceCaches.get(resolvedRoot)
  if (existing) return existing
  const created = new Map<string, CachedFileEntry>()
  workspaceCaches.set(resolvedRoot, created)
  return created
}

async function discoverCodeFiles(root: string, scanRoot: string, maxFiles: number): Promise<string[]> {
  const results: string[] = []
  const queue: string[] = [scanRoot]

  while (queue.length > 0 && results.length < maxFiles) {
    const current = queue.shift()
    if (!current) continue

    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (results.length >= maxFiles) break
      if (entry.name.startsWith(".") && entry.isDirectory()) continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        queue.push(path.join(current, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (!SymbolExtractor.isSupportedCodeFile(entry.name)) continue
      const fullPath = path.join(current, entry.name)
      const relPath = path.relative(root, fullPath).replace(/\\/g, "/")
      results.push(relPath)
    }
  }

  return results
}

function fitSymbolsToTokenBudget(
  symbols: readonly RankedSymbol[],
  maxTokens: number,
): { text: string; fileCount: number; symbolCount: number } {
  let lo = 1
  let hi = symbols.length
  let bestCount = 1
  let bestText = renderSymbolSlice(symbols.slice(0, 1))

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const rendered = renderSymbolSlice(symbols.slice(0, mid))
    if (estimateTokens(rendered) <= maxTokens) {
      bestCount = mid
      bestText = rendered
      lo = mid + 1
      continue
    }
    hi = mid - 1
  }

  const chosen = symbols.slice(0, bestCount)
  const fileCount = new Set(chosen.map((item) => item.path)).size
  return { text: bestText, fileCount, symbolCount: bestCount }
}

function renderSymbolSlice(symbols: readonly RankedSymbol[]): string {
  const byFile = new Map<string, { maxScore: number; defs: SymbolDefinition[] }>()
  for (const entry of symbols) {
    const group = byFile.get(entry.path)
    if (group) {
      group.defs.push(entry.symbol)
      if (entry.score > group.maxScore) group.maxScore = entry.score
      continue
    }
    byFile.set(entry.path, { maxScore: entry.score, defs: [entry.symbol] })
  }

  const orderedFiles = Array.from(byFile.entries()).toSorted(
    (left, right) => right[1].maxScore - left[1].maxScore || left[0].localeCompare(right[0]),
  )

  return orderedFiles
    .map(([filePath, group]) => {
      const lines = group.defs
        .toSorted((a, b) => a.line - b.line)
        .map((def) => `  L${def.line}: ${def.signature}`)
      return `${filePath}:\n${lines.join("\n")}`
    })
    .join("\n\n")
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function tokenizeIdentifier(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2)
}

function scoreSymbolMatch(
  rawQuery: string,
  queryTokens: readonly string[],
  def: SymbolDefinition,
  filePath: string,
  pathTokens: readonly string[],
): number {
  const nameLower = def.name.toLowerCase()
  const sigLower = def.signature.toLowerCase()
  const pathLower = filePath.toLowerCase()
  const nameTokens = tokenizeIdentifier(def.name)
  const sigTokens = tokenizeIdentifier(def.signature)

  let score = 0
  if (nameLower === rawQuery) score += 12
  else if (nameLower.startsWith(rawQuery)) score += 8
  else if (nameLower.includes(rawQuery)) score += 5

  let matchedQueryTokens = 0
  for (const qToken of queryTokens) {
    if (nameTokens.includes(qToken)) {
      score += 4
      matchedQueryTokens++
      continue
    }
    if (nameLower.includes(qToken)) {
      score += 2.5
      matchedQueryTokens++
      continue
    }
    if (sigTokens.includes(qToken) || sigLower.includes(qToken)) {
      score += 1.5
      matchedQueryTokens++
      continue
    }
    if (pathTokens.includes(qToken) || pathLower.includes(qToken)) {
      score += 1.0
      matchedQueryTokens++
    }
  }

  if (matchedQueryTokens === 0) return 0
  const coverage = matchedQueryTokens / queryTokens.length
  return score * (0.5 + 0.5 * coverage)
}
