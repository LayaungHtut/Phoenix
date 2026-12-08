export * as PageRank from "./pagerank.js"

import type { SymbolDefinition } from "./symbol-extractor.js"

export interface GraphFile {
  readonly path: string
  readonly definitions: readonly SymbolDefinition[]
  readonly references: ReadonlySet<string>
}

export interface PageRankInput {
  readonly files: readonly GraphFile[]
  readonly focusFiles?: readonly string[]
  readonly focusSymbols?: readonly string[]
  readonly damping?: number
  readonly maxIterations?: number
  readonly tolerance?: number
}

export interface RankedFile {
  readonly path: string
  readonly score: number
  readonly definitions: readonly SymbolDefinition[]
}

export interface RankedSymbol {
  readonly path: string
  readonly symbol: SymbolDefinition
  readonly score: number
}

export interface PageRankResult {
  readonly files: readonly RankedFile[]
  readonly symbols: readonly RankedSymbol[]
}

const DEFAULT_DAMPING = 0.85
const DEFAULT_MAX_ITERATIONS = 30
const DEFAULT_TOLERANCE = 1e-6

/**
 * Computes Aider-style Personalized PageRank over a repository's file-symbol reference graph.
 * Files that define symbols referenced by many other files (or by focus files/symbols) rank highest.
 */
export function computeFilePageRank(input: PageRankInput): PageRankResult {
  const files = input.files
  const count = files.length
  if (count === 0) return { files: [], symbols: [] }

  const indexByPath = new Map(files.map((file, idx) => [file.path, idx]))
  const definersBySymbol = buildDefinerIndex(files)
  const { outgoing, outgoingWeight } = buildWeightedEdges(files, definersBySymbol, indexByPath)
  const personalization = buildPersonalization(files, input.focusFiles, input.focusSymbols, definersBySymbol, indexByPath)

  const damping = input.damping ?? DEFAULT_DAMPING
  const maxIterations = input.maxIterations ?? DEFAULT_MAX_ITERATIONS
  const tolerance = input.tolerance ?? DEFAULT_TOLERANCE

  const scores = runPowerIteration(count, outgoing, outgoingWeight, personalization, damping, maxIterations, tolerance)

  const rankedFiles: RankedFile[] = files
    .map((file, idx) => ({
      path: file.path,
      score: scores[idx] ?? 0,
      definitions: file.definitions,
    }))
    .toSorted((left, right) => right.score - left.score || left.path.localeCompare(right.path))

  const focusSymbolSet = new Set((input.focusSymbols ?? []).map((sym) => sym.toLowerCase()))
  const rankedSymbols: RankedSymbol[] = rankedFiles
    .flatMap((file) =>
      file.definitions.map((symbol) => {
        const exportBoost = symbol.exported ? 1.25 : 1.0
        const focusBoost = focusSymbolSet.has(symbol.name.toLowerCase()) ? 2.5 : 1.0
        const kindBoost = symbol.kind === "const" ? 0.85 : 1.0
        return {
          path: file.path,
          symbol,
          score: file.score * exportBoost * focusBoost * kindBoost,
        }
      }),
    )
    .toSorted(
      (left, right) =>
        right.score - left.score || left.path.localeCompare(right.path) || left.symbol.line - right.symbol.line,
    )

  return { files: rankedFiles, symbols: rankedSymbols }
}

function buildDefinerIndex(files: readonly GraphFile[]): Map<string, number[]> {
  const map = new Map<string, number[]>()
  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx]
    if (!file) continue
    const addedForFile = new Set<string>()
    for (const def of file.definitions) {
      if (addedForFile.has(def.name)) continue
      addedForFile.add(def.name)
      const list = map.get(def.name)
      if (list) {
        list.push(idx)
        continue
      }
      map.set(def.name, [idx])
    }
  }
  return map
}

function buildWeightedEdges(
  files: readonly GraphFile[],
  definersBySymbol: Map<string, number[]>,
  indexByPath: Map<string, number>,
): { outgoing: Map<number, number>[]; outgoingWeight: Float64Array } {
  const count = files.length
  const outgoing = Array.from({ length: count }, () => new Map<number, number>())
  const outgoingWeight = new Float64Array(count)

  for (let sourceIdx = 0; sourceIdx < count; sourceIdx++) {
    const source = files[sourceIdx]
    const edges = outgoing[sourceIdx]
    if (!source || !edges) continue

    for (const ref of source.references) {
      const definers = definersBySymbol.get(ref)
      if (!definers || definers.length === 0) continue

      // Rare symbols carry stronger structural signal than ubiquitous names.
      const weight = 1 / Math.sqrt(definers.length)
      for (const targetIdx of definers) {
        if (targetIdx === sourceIdx) continue
        edges.set(targetIdx, (edges.get(targetIdx) ?? 0) + weight)
        outgoingWeight[sourceIdx] = (outgoingWeight[sourceIdx] ?? 0) + weight
      }
    }

    // Preserve map reference to satisfy unused param guard if needed in future path-based edges.
    void indexByPath
  }

  return { outgoing, outgoingWeight }
}

function buildPersonalization(
  files: readonly GraphFile[],
  focusFiles: readonly string[] | undefined,
  focusSymbols: readonly string[] | undefined,
  definersBySymbol: Map<string, number[]>,
  indexByPath: Map<string, number>,
): Float64Array {
  const count = files.length
  const weights = new Float64Array(count)
  weights.fill(1)

  for (const focus of focusFiles ?? []) {
    const normalized = focus.replace(/\\/g, "/")
    const exactIdx = indexByPath.get(normalized)
    if (exactIdx !== undefined) {
      weights[exactIdx] = (weights[exactIdx] ?? 1) + 10
      continue
    }
    // Prefix match if focus is a directory
    for (let idx = 0; idx < count; idx++) {
      const filePath = files[idx]?.path
      if (filePath && (filePath.startsWith(`${normalized}/`) || filePath.endsWith(`/${normalized}`))) {
        weights[idx] = (weights[idx] ?? 1) + 4
      }
    }
  }

  for (const symbol of focusSymbols ?? []) {
    const definers = definersBySymbol.get(symbol)
    if (!definers) continue
    for (const idx of definers) {
      weights[idx] = (weights[idx] ?? 1) + 5
    }
  }

  let total = 0
  for (let idx = 0; idx < count; idx++) total += weights[idx] ?? 0
  if (total > 0) {
    for (let idx = 0; idx < count; idx++) weights[idx] = (weights[idx] ?? 0) / total
  }
  return weights
}

function runPowerIteration(
  count: number,
  outgoing: readonly Map<number, number>[],
  outgoingWeight: Float64Array,
  personalization: Float64Array,
  damping: number,
  maxIterations: number,
  tolerance: number,
): Float64Array {
  let current = new Float64Array(personalization)
  let next = new Float64Array(count)

  for (let iter = 0; iter < maxIterations; iter++) {
    next.fill(0)
    let danglingMass = 0

    for (let src = 0; src < count; src++) {
      const rank = current[src] ?? 0
      const totalOut = outgoingWeight[src] ?? 0
      if (totalOut === 0) {
        danglingMass += rank
        continue
      }
      const edges = outgoing[src]
      if (!edges) continue
      for (const [dst, weight] of edges) {
        next[dst] = (next[dst] ?? 0) + damping * rank * (weight / totalOut)
      }
    }

    let delta = 0
    for (let idx = 0; idx < count; idx++) {
      const p = personalization[idx] ?? 0
      const value = (next[idx] ?? 0) + (1 - damping + damping * danglingMass) * p
      next[idx] = value
      delta += Math.abs(value - (current[idx] ?? 0))
    }

    const swap = current
    current = next
    next = swap

    if (delta < tolerance) break
  }

  return current
}
