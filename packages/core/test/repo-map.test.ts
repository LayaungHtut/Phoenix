import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { PageRank } from "../src/context/pagerank.js"
import { RepoMap } from "../src/context/repo-map.js"
import { SymbolExtractor } from "../src/context/symbol-extractor.js"

const tempDirs: string[] = []

async function createTempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "phoenix-repomap-"))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, "utf8")
  }
  return dir
}

afterEach(async () => {
  RepoMap.clearCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("SymbolExtractor", () => {
  test("extracts TypeScript definitions and ignores identifiers inside comments and strings", () => {
    const source = `
      // FakeCommentSymbol should not appear in references
      const label = "FakeStringSymbol"
      export interface AuthSession {
        token: string
      }
      export class AuthManager {
        verify(session: AuthSession) {
          return verifyJwtToken(session.token)
        }
      }
      export function createAuthManager(): AuthManager {
        return new AuthManager()
      }
    `
    const result = SymbolExtractor.extractSymbols("src/auth.ts", source)
    expect(result).toBeDefined()
    expect(result?.language).toBe("typescript")
    expect(result?.definitions.map((d) => `${d.kind}:${d.name}:${d.exported}`)).toEqual([
      "interface:AuthSession:true",
      "class:AuthManager:true",
      "function:createAuthManager:true",
    ])
    expect(result?.references.has("verifyJwtToken")).toBe(true)
    expect(result?.references.has("FakeCommentSymbol")).toBe(false)
    expect(result?.references.has("FakeStringSymbol")).toBe(false)
  })

  test("extracts symbols across Python, Go, and Rust", () => {
    const py = SymbolExtractor.extractSymbols(
      "worker.py",
      `class TaskRunner:\n    def execute_job(self, job):\n        return run_worker(job)\n\ndef start_daemon():\n    pass\n`,
    )
    expect(py?.definitions.map((d) => `${d.kind}:${d.name}`)).toEqual([
      "class:TaskRunner",
      "method:execute_job",
      "function:start_daemon",
    ])

    const go = SymbolExtractor.extractSymbols(
      "server.go",
      `type Router struct{}\nfunc (r *Router) ServeHTTP() {}\nfunc NewRouter() *Router { return nil }\n`,
    )
    expect(go?.definitions.map((d) => `${d.kind}:${d.name}:${d.exported}`)).toEqual([
      "struct:Router:true",
      "method:ServeHTTP:true",
      "function:NewRouter:true",
    ])

    const rs = SymbolExtractor.extractSymbols(
      "engine.rs",
      `pub struct Engine {}\npub trait Executor {}\npub async fn boot_engine() {}\n`,
    )
    expect(rs?.definitions.map((d) => `${d.kind}:${d.name}:${d.exported}`)).toEqual([
      "struct:Engine:true",
      "trait:Executor:true",
      "function:boot_engine:true",
    ])
  })
})

describe("PageRank", () => {
  test("ranks heavily referenced core hub files above leaf files and honors focus boosts", () => {
    const hub = SymbolExtractor.extractSymbols("src/core/hub.ts", "export function CoreHubEngine() {}")!
    const svcA = SymbolExtractor.extractSymbols("src/a.ts", "export function serviceA() { return CoreHubEngine() }")!
    const svcB = SymbolExtractor.extractSymbols("src/b.ts", "export function serviceB() { return CoreHubEngine() }")!
    const leaf = SymbolExtractor.extractSymbols("src/leaf.ts", "export function isolatedHelper() {}")!

    const files = [
      { path: "src/core/hub.ts", definitions: hub.definitions, references: hub.references },
      { path: "src/a.ts", definitions: svcA.definitions, references: svcA.references },
      { path: "src/b.ts", definitions: svcB.definitions, references: svcB.references },
      { path: "src/leaf.ts", definitions: leaf.definitions, references: leaf.references },
    ]

    const baseline = PageRank.computeFilePageRank({ files })
    expect(baseline.files[0]?.path).toBe("src/core/hub.ts")

    const focused = PageRank.computeFilePageRank({
      files,
      focusFiles: ["src/leaf.ts"],
      focusSymbols: ["isolatedHelper"],
    })
    expect(focused.files[0]?.path).toBe("src/leaf.ts")
    expect(focused.symbols[0]?.symbol.name).toBe("isolatedHelper")
  })
})

describe("RepoMap and hybrid code search", () => {
  test("builds token-budgeted repo maps, updates incrementally on edit, and ranks hybrid search hits", async () => {
    const root = await createTempWorkspace({
      "src/core/token-store.ts": `
        export interface TokenRecord { value: string }
        export function rotateApiToken(record: TokenRecord) { return record.value }
      `,
      "src/api/client.ts": `
        import { rotateApiToken } from "../core/token-store"
        export class PhoenixApiClient {
          call() { return rotateApiToken({ value: "abc" }) }
        }
      `,
      "src/cli/main.ts": `
        import { PhoenixApiClient } from "../api/client"
        export function runPhoenixCli() { return new PhoenixApiClient().call() }
      `,
      "node_modules/ignored/index.ts": `export function shouldNeverBeIndexed() {}`,
    })

    const mapResult = await RepoMap.buildRepoMap({ root, maxTokens: 600 })
    expect(mapResult.indexedFiles).toBe(3)
    expect(mapResult.map).toContain("src/core/token-store.ts:")
    expect(mapResult.map).toContain("rotateApiToken")
    expect(mapResult.map).not.toContain("shouldNeverBeIndexed")
    expect(mapResult.estimatedTokens).toBeLessThanOrEqual(600)

    const search = await RepoMap.searchCodeIndex({ root, query: "rotate token" })
    expect(search.hits[0]?.name).toBe("rotateApiToken")
    expect(search.hits[0]?.path).toBe("src/core/token-store.ts")

    const kindFiltered = await RepoMap.searchCodeIndex({ root, query: "phoenix", kind: "class" })
    expect(kindFiltered.hits.map((h) => h.name)).toEqual(["PhoenixApiClient"])

    // Verify incremental cache invalidation on file edit
    await Bun.sleep(15)
    await fs.writeFile(
      path.join(root, "src/cli/main.ts"),
      `export function runPhoenixCliV2() { return "updated" }\n`,
      "utf8",
    )
    const updatedSearch = await RepoMap.searchCodeIndex({ root, query: "runPhoenixCliV2" })
    expect(updatedSearch.hits[0]?.name).toBe("runPhoenixCliV2")
  })
})
